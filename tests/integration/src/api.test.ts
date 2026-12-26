import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import { buildApp, type AppDependencies } from "@openlifeboat/api";
import { hashPassword, resetPassword, runBackupJob, runRestoreJob, type Role } from "@openlifeboat/core";
import { restoreJobs } from "@openlifeboat/db";
import { createDatabase, createTenant, describeWithDatabase, useContext } from "./harness.js";

const PASSWORD = "correct horse battery";

describeWithDatabase("HTTP API", () => {
  const ctx = useContext();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let passwordHash: string;
  let restoreDir: string;

  beforeAll(async () => {
    restoreDir = await mkdtemp(join(tmpdir(), "olb-restore-"));
    process.env.OPENLIFEBOAT_RESTORE_DIR = restoreDir;
    passwordHash = await hashPassword(PASSWORD);
    const queues = { jobs: ctx.queue, connection: { ping: async () => "PONG" } };
    app = await buildApp({ db: ctx.db, storage: ctx.storage, queues: queues as unknown as AppDependencies["queues"] });
  }, 30_000);
  afterAll(async () => {
    await app?.close();
    await rm(restoreDir, { recursive: true, force: true });
  });

  let address = 0;
  async function login(role: Role = "owner") {
    const tenant = await createTenant(ctx.db, role, passwordHash);
    address += 1; // The sign-in rate limit is per address.
    const res = await app.inject({
      method: "POST", url: "/api/v1/auth/sign-in", remoteAddress: `10.0.0.${address}`,
      payload: { email: tenant.email.toUpperCase(), password: PASSWORD },
    });
    expect(res.statusCode).toBe(200);
    const cookie = `olb_session=${res.cookies[0]!.value}`;
    const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object, headers = {}) => {
      const r = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { cookie, "content-type": "application/json", ...headers } });
      return { status: r.statusCode, body: r.headers["content-type"]?.includes("json") ? r.json() : r.rawPayload, text: r.body };
    };
    return { ...tenant, call };
  }
  async function backedUp(session: Awaited<ReturnType<typeof login>>, connectorId = "fixture", secret = "top-s3cret", config: object = {}) {
    const created = await session.call("POST", "/integrations", { connectorId, displayName: "Demo", secret, config });
    expect(created.status).toBe(200);
    const integrationId = created.body.integration.id as string;
    const started = await session.call("POST", "/backup-jobs", { integrationId });
    const jobId = started.body.job.id as string;
    await runBackupJob(ctx.db, ctx.storage, jobId);
    const points = await session.call("GET", "/recovery-points");
    return { integrationId, jobId, manifestId: points.body.recoveryPoints[0]?.id as string };
  }

  it("answers bodyless POST requests that carry a JSON content type", async () => {
    const session = await login();
    const { integrationId } = await backedUp(session);
    expect((await session.call("POST", `/integrations/${integrationId}/validate`)).body).toEqual({ ok: true });
    expect((await session.call("POST", "/auth/sign-out")).status).toBe(200);
    expect((await session.call("GET", "/auth/me")).status).toBe(401);
  });

  it("returns consistent client errors", async () => {
    const session = await login();
    expect(await session.call("GET", "/backup-jobs/nope")).toMatchObject({ status: 400, body: { code: "VALIDATION_ERROR" } });
    expect(await session.call("GET", "/nothing-here")).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
    const broken = await app.inject({ method: "POST", url: "/api/v1/auth/sign-in", headers: { "content-type": "application/json" }, payload: "{" });
    expect(broken.statusCode).toBe(400);
    expect(await session.call("POST", "/integrations", { connectorId: "postgresql", displayName: "x", secret: "s", config: { databaseUrl: "postgres://u:pw@h/d" } }))
      .toMatchObject({ status: 400, body: { code: "CONFIG_INVALID" } });
  });

  it("never returns an integration secret, and rotates and deletes it", async () => {
    const session = await login();
    const { integrationId, manifestId } = await backedUp(session);
    const rotated = await session.call("PUT", `/integrations/${integrationId}/secret`, { secret: "n3w-s3cret" });
    const listed = await session.call("GET", "/integrations");
    for (const r of [rotated, listed]) {
      expect(r.status).toBe(200);
      expect(r.text).not.toMatch(/s3cret|encrypted/i);
    }
    expect((await session.call("DELETE", `/integrations/${integrationId}`)).status).toBe(200);
    expect((await session.call("GET", "/integrations")).body.integrations).toEqual([]);
    expect((await session.call("POST", "/backup-jobs", { integrationId })).status).toBe(404);
    // Deleting a connection must not take its recovery points with it.
    expect((await session.call("POST", "/restores/preview", { manifestId })).body.preview.supported).toHaveLength(1);
    const actions = (await session.call("GET", "/audit-events")).body.events.map((e: { action: string }) => e.action);
    expect(actions).toEqual(expect.arrayContaining(["integration.created", "integration.secret_rotated", "integration.deleted", "auth.signed_in"]));
  });

  it("isolates organizations", async () => {
    const owner = await login();
    const { integrationId, jobId, manifestId } = await backedUp(owner);
    const policy = await owner.call("POST", "/backup-policies", { integrationId, name: "p" });
    const { artifacts } = (await owner.call("GET", `/recovery-points/${manifestId}`)).body.recoveryPoint;
    const other = await login();
    const attempts = [
      other.call("GET", `/backup-jobs/${jobId}`),
      other.call("POST", "/backup-jobs", { integrationId }),
      other.call("POST", `/backup-jobs/${jobId}/cancel`),
      other.call("POST", `/backup-jobs/${jobId}/retry`),
      other.call("POST", "/backup-policies", { integrationId, name: "p" }),
      other.call("PATCH", `/backup-policies/${policy.body.policy.id}`, { paused: true }),
      other.call("POST", `/integrations/${integrationId}/validate`),
      other.call("PUT", `/integrations/${integrationId}/secret`, { secret: "x" }),
      other.call("DELETE", `/integrations/${integrationId}`),
      other.call("POST", `/manifests/${manifestId}/verify`),
      other.call("GET", `/recovery-points/${manifestId}`),
      other.call("PATCH", `/recovery-points/${manifestId}`, { protected: true }),
      other.call("GET", `/recovery-points/${manifestId}/manifest`),
      other.call("GET", `/recovery-points/${manifestId}/artifacts/${artifacts[0].id}`),
      other.call("POST", "/restores/preview", { manifestId }),
      other.call("POST", "/restores", { manifestId, confirmation: "RESTORE" }),
    ];
    expect((await Promise.all(attempts)).map((r) => r.status)).toEqual(attempts.map(() => 404));
    expect((await other.call("GET", "/backup-jobs")).body).toEqual({ jobs: [], total: 0 });
    // A policy of one integration cannot be used with another.
    const own = await owner.call("POST", "/integrations", { connectorId: "fixture", displayName: "Second", secret: "x" });
    expect(await owner.call("POST", "/backup-jobs", { integrationId: own.body.integration.id, policyId: policy.body.policy.id }))
      .toMatchObject({ status: 400, body: { code: "POLICY_MISMATCH" } });
  });

  it("enforces roles on the server", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const writes = [
      ["POST", "/integrations", {}], ["DELETE", `/integrations/${id}`], ["POST", "/backup-jobs", {}],
      ["POST", `/backup-jobs/${id}/retry`], ["POST", "/restores", {}], ["PATCH", `/recovery-points/${id}`, {}],
      ["GET", `/recovery-points/${id}/manifest`], ["POST", `/manifests/${id}/verify`], ["PATCH", `/backup-policies/${id}`, {}],
    ] as const;
    for (const role of ["viewer", "operator"] as const) {
      const session = await login(role);
      for (const [method, url, body] of writes) {
        expect((await session.call(method, url, body)).status, `${role} ${method} ${url}`).toBe(403);
      }
      expect((await session.call("GET", "/backup-jobs")).status).toBe(200);
    }
    expect((await app.inject({ url: "/api/v1/backup-jobs" })).statusCode).toBe(401);
  });

  it("rejects cross-site writes and limits sign-in attempts", async () => {
    const session = await login();
    expect((await session.call("POST", "/auth/sign-out", undefined, { origin: "https://evil.example" })).body.code).toBe("ORIGIN_REJECTED");
    expect((await session.call("POST", "/auth/sign-out", undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await session.call("GET", "/auth/me")).status).toBe(200);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const r = await app.inject({ method: "POST", url: "/api/v1/auth/sign-in", remoteAddress: "10.9.9.9", payload: { email: "a@b.c", password: "x" } });
      statuses.push(r.statusCode);
    }
    expect(statuses).toEqual([...Array(10).fill(401), 429]);
  });

  it("filters and pages the backup history", async () => {
    const session = await login();
    const { jobId } = await backedUp(session);
    const second = await backedUp(session);
    const list = async (query: string) => (await session.call("GET", `/backup-jobs?${query}`)).body;
    expect(await list("limit=1")).toMatchObject({ total: 2, jobs: [{ id: second.jobId, verificationStatus: "passed", integrationName: "Demo" }] });
    expect(await list("limit=1&offset=1")).toMatchObject({ jobs: [{ id: jobId }] });
    expect(await list("status=succeeded&connectorId=fixture&resource=DEMO")).toMatchObject({ total: 2 });
    expect(await list("resource=%25")).toMatchObject({ total: 0 });
    expect(await list("status=failed")).toMatchObject({ total: 0 });
    expect(await list(`to=${new Date(Date.now() - 86_400_000).toISOString()}`)).toMatchObject({ total: 0 });
    expect((await session.call("GET", "/backup-jobs?status=bogus")).status).toBe(400);
  });

  it("exports the manifest and artifacts, and refuses to export corrupted data", async () => {
    const session = await login();
    const { manifestId, jobId } = await backedUp(session, "fixture", "x", { seed: "exported" });
    const point = (await session.call("GET", `/recovery-points/${manifestId}`)).body.recoveryPoint;
    expect(JSON.parse((await session.call("GET", `/recovery-points/${manifestId}/manifest`)).text).backupId).toBe(jobId);
    const url = `/recovery-points/${manifestId}/artifacts/${point.artifacts[0].id}`;
    expect((await session.call("GET", url)).text).toBe("exported");
    const key = [...ctx.storage.store.keys()].find((k) => k.includes(jobId) && k.endsWith("demo.txt.enc"))!;
    ctx.storage.store.set(key, Buffer.from("tampered"));
    expect(await session.call("GET", url)).toMatchObject({ status: 409, body: { code: "ARTIFACT_CORRUPTED" } });
  });

  it("previews, confirms, runs and reports a restore, without silent overwrites", async () => {
    const session = await login();
    const { manifestId } = await backedUp(session, "fixture", "x", { seed: "restored" });
    const restore = async (destination: object, extra: object = {}) => {
      const res = await session.call("POST", "/restores", { manifestId, confirmation: "RESTORE", destination, ...extra });
      if (res.status !== 200) return res;
      await runRestoreJob(ctx.db, ctx.storage, res.body.restore.id);
      return session.call("GET", `/restores/${res.body.restore.id}`);
    };
    expect((await restore({ path: "out.txt" }, { confirmation: "yes" })).body.code).toBe("CONFIRMATION_REQUIRED");
    expect((await restore({ path: "../out.txt" })).body.code).toBe("RESTORE_BLOCKED");
    expect((await restore({ path: "/etc/out.txt" })).body.code).toBe("RESTORE_BLOCKED");
    expect((await restore({ path: "out.txt" }, { scope: { resources: [{ type: "file", id: "other" }] } })).body.code).toBe("RESOURCE_NOT_IN_BACKUP");

    expect((await restore({ path: "out.txt" })).body.restore).toMatchObject({ status: "succeeded", result: { validationStatus: "passed" } });
    expect(await readFile(join(restoreDir, "out.txt"), "utf8")).toBe("restored");

    await writeFile(join(restoreDir, "out.txt"), "precious");
    expect((await restore({ path: "out.txt" })).body.restore.status).toBe("failed");
    expect(await readFile(join(restoreDir, "out.txt"), "utf8")).toBe("precious");
    expect((await restore({ path: "out.txt", overwrite: true })).body.code).toBe("OVERWRITE_CONFIRMATION_REQUIRED");
    expect((await restore({ path: "out.txt", overwrite: true, overwriteConfirmed: true })).body.restore.status).toBe("succeeded");
  });

  it("blocks restores the connector does not support", async () => {
    const session = await login();
    const { manifestId } = await backedUp(session, "scripted");
    const { preview } = (await session.call("POST", "/restores/preview", { manifestId })).body;
    expect(preview.supported).toEqual([]);
    expect(preview.unsupported).toHaveLength(1);
    expect((await session.call("POST", "/restores", { manifestId, confirmation: "RESTORE" })).body.code).toBe("RESTORE_UNSUPPORTED");
  });

  it("backs up and restores a real PostgreSQL database without exposing its password", async () => {
    const [source, target] = await Promise.all([createDatabase(), createDatabase()]);
    try {
      const sourceSql = postgres(source.url, { max: 1 });
      await sourceSql`create table boats (id serial primary key, name text not null)`;
      await sourceSql`insert into boats (name) select 'boat ' || g from generate_series(1, 500) g`;
      await sourceSql.end();
      const password = new URL(target.url).password;

      const session = await login();
      const { integrationId, manifestId } = await backedUp(session, "postgresql", source.url);
      expect((await session.call("POST", `/integrations/${integrationId}/validate`)).body).toEqual({ ok: true });
      expect((await session.call("POST", "/restores", { manifestId, confirmation: "RESTORE" })).body.code).toBe("RESTORE_BLOCKED");

      const run = async () => {
        const created = await session.call("POST", "/restores", { manifestId, confirmation: "RESTORE", destination: { connectionUrl: target.url } });
        expect(created.status).toBe(200);
        expect(created.body.restore.destination.connectionUrl).toContain("[REDACTED]");
        const id = created.body.restore.id as string;
        const [queued] = await ctx.db.select().from(restoreJobs).where(eq(restoreJobs.id, id));
        expect(JSON.stringify(queued)).not.toContain(`:${password}@`);
        await runRestoreJob(ctx.db, ctx.storage, id);
        const [done] = await ctx.db.select().from(restoreJobs).where(eq(restoreJobs.id, id));
        expect(done!.encryptedDestination).toBeNull();
        return done!;
      };
      expect(await run()).toMatchObject({ status: "succeeded", result: { validationStatus: "unknown" } });
      const targetSql = postgres(target.url, { max: 1 });
      expect(await targetSql`select count(*)::int as n, max(name) as last from boats`).toMatchObject([{ n: 500 }]);
      // A second restore meets existing objects: it fails and changes nothing.
      expect((await run()).status).toBe("failed");
      expect(await targetSql`select count(*)::int as n from boats`).toMatchObject([{ n: 500 }]);
      await targetSql.end();
    } finally {
      await Promise.all([source.drop(), target.drop()]);
    }
  }, 30_000);

  it("reports readiness, and protects metrics", async () => {
    expect((await app.inject({ url: "/api/v1/ready" })).statusCode).toBe(200);
    const healthy = ctx.storage.healthCheck;
    ctx.storage.healthCheck = async () => false;
    const degraded = await app.inject({ url: "/api/v1/ready" });
    ctx.storage.healthCheck = healthy;
    expect(degraded.statusCode).toBe(503);
    expect(degraded.json().checks).toEqual({ database: true, redis: true, objectStorage: false });
    expect((await app.inject({ url: "/api/v1/metrics" })).statusCode).toBe(404);
  });

  it("resets a password and ends existing sessions", async () => {
    const session = await login();
    await expect(resetPassword(ctx.db, session.email, "short")).rejects.toThrow(/at least/);
    expect(await resetPassword(ctx.db, "nobody@example.com", "a long new password")).toBe(false);
    expect(await resetPassword(ctx.db, session.email, "a long new password")).toBe(true);
    expect((await session.call("GET", "/auth/me")).status).toBe(401);
  });
});
