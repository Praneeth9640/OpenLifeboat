import { createServer, type IncomingHttpHeaders } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  createAlertChannel,
  deleteAlertChannel,
  deliverAlerts,
  enqueueBackupJob,
  listAlertChannels,
  MAX_ALERT_ATTEMPTS,
  notifyOrg,
  runBackupJob,
  testAlertChannel,
  updateAlertChannel,
  type AlertChannelInput,
} from "@openlifeboat/core";
import { alertChannels, alertDeliveries } from "@openlifeboat/db";
import { hmacSha256Hex } from "@openlifeboat/crypto";
import { ConnectorError } from "@openlifeboat/connector-sdk";
import { addIntegration, createTenant, describeWithDatabase, script, useContext } from "./harness.js";

describeWithDatabase("alerts", () => {
  const ctx = useContext();
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const run of cleanup.splice(0)) await run();
    await ctx.db.delete(alertDeliveries);
  });

  async function receiver(status = 200, headers: Record<string, string> = {}) {
    const received: Array<{ body: string; headers: IncomingHttpHeaders }> = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push({ body, headers: req.headers });
        res.writeHead(status, headers).end("details that must not be shown");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => server.close());
    return { received, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/s3cret-path` };
  }
  async function channel(config: AlertChannelInput, events: "problems" | "all" = "problems") {
    const tenant = await createTenant(ctx.db);
    const row = await createAlertChannel(ctx.db, { ...tenant, name: "Ops", events, channel: config });
    return { tenant, id: row.id, row };
  }
  const deliveries = (id: string) => ctx.db.select().from(alertDeliveries).where(eq(alertDeliveries.channelId, id));

  it("sends a signed webhook when a backup fails, without credentials", async () => {
    const hook = await receiver();
    const { tenant, id } = await channel({ type: "webhook", url: hook.url, secret: "signing" });
    const integration = await addIntegration(ctx.db, tenant.organizationId, "scripted", "x", script(async () => {
      throw new ConnectorError("denied for postgresql://bob:hunter2@db/app", "permission");
    }));
    const job = await enqueueBackupJob(ctx.db, { ...tenant, integrationId: integration.id });
    await runBackupJob(ctx.db, ctx.storage, job.id);
    expect(await deliverAlerts(ctx.db)).toBe(1);
    expect(await deliverAlerts(ctx.db)).toBe(0);
    const [{ body, headers }] = hook.received as [(typeof hook.received)[number]];
    expect(JSON.parse(body)).toMatchObject({ event: "backup.failed", title: 'Backup of "scripted" failed', message: expect.stringContaining(job.id) });
    expect(body).not.toContain("hunter2");
    expect(headers["x-openlifeboat-signature"]).toBe(`sha256=${hmacSha256Hex(`${headers["x-openlifeboat-timestamp"]}.${body}`, "signing")}`);
    expect((await deliveries(id))[0]!.status).toBe("sent");
  });

  it("sends only what a channel asked for", async () => {
    const tenant = await createTenant(ctx.db);
    const other = await createTenant(ctx.db);
    const add = (t: typeof tenant, name: string, events: "problems" | "all") =>
      createAlertChannel(ctx.db, { ...t, name, events, channel: { type: "slack", url: "https://hooks.example/x" } });
    const [problems, all, paused, foreign] = [
      await add(tenant, "problems", "problems"), await add(tenant, "all", "all"), await add(tenant, "paused", "all"), await add(other, "foreign", "all"),
    ];
    await notifyOrg(ctx.db, tenant.organizationId, "backup.failed", "early", "x");
    await updateAlertChannel(ctx.db, { ...tenant, id: paused.id, changes: { enabled: false } });
    for (const event of ["backup.completed", "backup.partial", "recovery_drill.error"]) await notifyOrg(ctx.db, tenant.organizationId, event, "t", "b");
    const events = async (id: string) => (await deliveries(id)).map((d) => d.eventType).sort();
    expect(await events(problems.id)).toEqual(["backup.failed", "backup.partial", "recovery_drill.error"]);
    expect(await events(all.id)).toHaveLength(4);
    expect(await events(paused.id)).toEqual([]);
    expect(await events(foreign.id)).toEqual([]);
    await deleteAlertChannel(ctx.db, { ...tenant, id: all.id });
    expect(await events(all.id)).toEqual([]);
  });

  it("tries again later, gives up in the end, and shows why", async () => {
    const hook = await receiver(500);
    const { tenant, id } = await channel({ type: "webhook", url: hook.url });
    await notifyOrg(ctx.db, tenant.organizationId, "restore.failed", "t", "b");
    let now = new Date();
    for (let attempt = 1; attempt <= MAX_ALERT_ATTEMPTS; attempt += 1) {
      await deliverAlerts(ctx.db, undefined, now);
      await deliverAlerts(ctx.db, undefined, now);
      expect(hook.received, "no immediate retry").toHaveLength(attempt);
      now = new Date(now.getTime() + 24 * 60 * 60_000);
    }
    await deliverAlerts(ctx.db, undefined, now);
    expect(hook.received).toHaveLength(MAX_ALERT_ATTEMPTS);
    expect((await deliveries(id))[0]!.status).toBe("failed");
    const [listed] = await listAlertChannels(ctx.db, tenant.organizationId);
    expect(listed!.lastError).toBe("Answered with status 500");
  });

  it("sends an alert at once even if the database clock is ahead", async () => {
    const { tenant, id } = await channel({ type: "slack", url: "https://hooks.example/x" });
    await ctx.db.execute(sql`alter table alert_deliveries alter column next_attempt_at set default now() + interval '1 minute'`);
    try {
      await notifyOrg(ctx.db, tenant.organizationId, "backup.failed", "t", "b");
    } finally {
      await ctx.db.execute(sql`alter table alert_deliveries alter column next_attempt_at set default now()`);
    }
    expect(await deliverAlerts(ctx.db, async () => {})).toBe(1);
    expect((await deliveries(id))[0]!.status).toBe("sent");
  });

  it("does not send an alert twice when several workers look at the same time", async () => {
    const { tenant } = await channel({ type: "slack", url: "https://hooks.example/x" });
    for (let i = 0; i < 10; i += 1) await notifyOrg(ctx.db, tenant.organizationId, "backup.failed", String(i), "b");
    const sent: string[] = [];
    const send = async (_c: AlertChannelInput, m: { title: string }) => void sent.push(m.title);
    await Promise.all(Array.from({ length: 5 }, () => deliverAlerts(ctx.db, send)));
    await deliverAlerts(ctx.db, send);
    expect(sent.sort()).toEqual(Array.from({ length: 10 }, (_, i) => String(i)));
  });

  it("keeps the URL secret, and does not follow redirects", async () => {
    const elsewhere = await receiver();
    const hook = await receiver(302, { location: elsewhere.url });
    const { tenant, id, row } = await channel({ type: "slack", url: hook.url });
    const result = await testAlertChannel(ctx.db, { ...tenant, id });
    expect(result).toEqual({ ok: false, message: "Answered with status 302" });
    expect(elsewhere.received).toHaveLength(0);
    const [stored] = await ctx.db.select().from(alertChannels).where(eq(alertChannels.id, id));
    expect(JSON.stringify([row, stored, await listAlertChannels(ctx.db, tenant.organizationId)])).not.toContain("s3cret-path");
    const create = (url: string) => createAlertChannel(ctx.db, { ...tenant, name: "x", events: "all", channel: { type: "webhook", url } });
    for (const url of ["file:///etc/passwd", "nonsense", "https://user:pw@h/"]) await expect(create(url)).rejects.toMatchObject({ code: "ALERT_URL_INVALID" });
    const stranger = await createTenant(ctx.db);
    await expect(testAlertChannel(ctx.db, { ...stranger, id })).rejects.toMatchObject({ status: 404 });
    await expect(deleteAlertChannel(ctx.db, { ...stranger, id })).rejects.toMatchObject({ status: 404 });
  });

  it("escapes text for Slack", async () => {
    const hook = await receiver();
    const { tenant, id } = await channel({ type: "slack", url: hook.url });
    await notifyOrg(ctx.db, tenant.organizationId, "backup.failed", "<!channel> & co", "b");
    await deliverAlerts(ctx.db);
    expect(JSON.parse(hook.received[0]!.body)).toEqual({ text: "*&lt;!channel&gt; &amp; co*\nb" });
    expect((await deliveries(id))[0]!.status).toBe("sent");
  });

  it("sends email through SMTP, and needs it to be configured", async () => {
    delete process.env.SMTP_URL;
    await expect(channel({ type: "email", address: "ops@example.com" })).rejects.toMatchObject({ code: "EMAIL_NOT_CONFIGURED" });
    let transcript = "";
    const server = createTcpServer((socket) => {
      let inData = false;
      socket.write("220 test\r\n");
      socket.on("data", (chunk) => {
        const text = chunk.toString();
        transcript += text;
        if (inData) {
          if (text.endsWith("\r\n.\r\n")) { inData = false; socket.write("250 stored\r\n"); }
        } else if (text.startsWith("DATA")) { inData = true; socket.write("354 go\r\n"); }
        else if (text.startsWith("QUIT")) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      });
      socket.on("error", () => {});
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.SMTP_URL = `smtp://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.SMTP_FROM = "OpenLifeboat <backup@example.com>";
    cleanup.push(() => { delete process.env.SMTP_URL; delete process.env.SMTP_FROM; server.close(); });
    const { tenant, id } = await channel({ type: "email", address: "ops@example.com" });
    expect(await testAlertChannel(ctx.db, { ...tenant, id })).toEqual({ ok: true });
    expect(transcript).toContain("RCPT TO:<ops@example.com>");
    expect(transcript).toContain("Subject: [OpenLifeboat] Test alert");
  });
});
