import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp, type AppDependencies } from "@openlifeboat/api";
import { hashPassword, updateMember } from "@openlifeboat/core";
import { memberships } from "@openlifeboat/db";
import { eq } from "drizzle-orm";
import { createTenant, describeWithDatabase, useContext } from "./harness.js";

const PASSWORD = "correct horse battery";

describeWithDatabase("users and roles", () => {
  const ctx = useContext();
  let app: Awaited<ReturnType<typeof buildApp>>;
  let passwordHash: string;
  beforeAll(async () => {
    passwordHash = await hashPassword(PASSWORD);
    const queues = { jobs: ctx.queue, connection: { ping: async () => "PONG" } };
    app = await buildApp({ db: ctx.db, storage: ctx.storage, queues: queues as unknown as AppDependencies["queues"] });
  }, 30_000);
  afterAll(() => app?.close());

  let address = 0;
  async function signIn(email: string, password: string) {
    address += 1;
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/sign-in", remoteAddress: `10.1.0.${address}`, payload: { email, password } });
    const cookie = `olb_session=${res.cookies[0]?.value}`;
    const call = async (method: "GET" | "POST" | "PATCH", url: string, payload?: object) => {
      const r = await app.inject({ method, url: `/api/v1${url}`, payload, headers: { cookie } });
      return { status: r.statusCode, body: r.json(), text: r.body };
    };
    return { status: res.statusCode, call };
  }
  async function owner() {
    const tenant = await createTenant(ctx.db, "owner", passwordHash);
    return { ...tenant, ...(await signIn(tenant.email, PASSWORD)) };
  }
  let n = 0;
  async function invite(session: Awaited<ReturnType<typeof owner>>, extra: object = {}) {
    n += 1;
    const email = `new${n}@example.com`;
    const res = await session.call("POST", "/members", { email: email.toUpperCase(), displayName: "New", role: "viewer", ...extra });
    expect(res.status).toBe(200);
    return { email, id: res.body.member.id as string, password: res.body.temporaryPassword as string, body: res.body };
  }

  it("lets a new user in only after they chose their own password", async () => {
    const boss = await owner();
    const { email, password } = await invite(boss);
    const user = await signIn(email, password);
    expect((await user.call("GET", "/auth/me")).body.user).toMatchObject({ email, role: "viewer", mustChangePassword: true });
    for (const url of ["/backup-jobs", "/connectors", "/setup"]) {
      expect(await user.call("GET", url)).toMatchObject({ status: 403, body: { code: "PASSWORD_CHANGE_REQUIRED" } });
    }
    const other = await signIn(email, password);
    const change = (currentPassword: string, newPassword: string) => user.call("POST", "/auth/password", { currentPassword, newPassword });
    expect((await change("wrong", "my own password")).body.code).toBe("PASSWORD_INCORRECT");
    expect((await change(password, "short")).body.code).toBe("PASSWORD_TOO_SHORT");
    expect((await change(password, password)).body.code).toBe("PASSWORD_UNCHANGED");
    expect((await change(password, "my own password")).status).toBe(200);
    expect((await user.call("GET", "/backup-jobs")).status).toBe(200);
    expect((await other.call("GET", "/auth/me")).status, "other sessions end").toBe(401);
    expect((await signIn(email, password)).status).toBe(401);
  });

  it("lists users without password hashes, and refuses duplicates", async () => {
    const boss = await owner();
    const { email, password } = await invite(boss);
    const list = await boss.call("GET", "/members");
    expect(list.body.members).toHaveLength(2);
    expect(list.text).not.toMatch(/argon2|hash/i);
    expect(list.text).not.toContain(password);
    expect((await boss.call("POST", "/members", { email, displayName: "x", role: "viewer" })).body.code).toBe("EMAIL_IN_USE");
    expect((await boss.call("POST", "/members", { email: "x", displayName: "x", role: "viewer" })).status).toBe(400);
    expect((await boss.call("POST", "/members", { email: "x@example.com", displayName: "x", role: "god" })).status).toBe(400);
    const audit = (await boss.call("GET", "/audit-events")).text;
    expect(audit).toContain("member.created");
    expect(audit).not.toContain(password);
  });

  it("applies role changes at once, and ends the sessions of a disabled user", async () => {
    const boss = await owner();
    const { email, id, password } = await invite(boss);
    const user = await signIn(email, password);
    await user.call("POST", "/auth/password", { currentPassword: password, newPassword: "my own password" });
    const restore = () => user.call("POST", "/restores", {});
    expect((await restore()).status).toBe(403);
    expect((await boss.call("PATCH", `/members/${id}`, { canRestore: true })).status).toBe(200);
    expect((await restore()).status, "allowed, but the body is invalid").toBe(400);
    expect((await user.call("GET", "/alert-channels")).status).toBe(403);
    await boss.call("PATCH", `/members/${id}`, { role: "backup_admin" });
    expect((await user.call("GET", "/alert-channels")).status).toBe(200);
    expect((await user.call("GET", "/members")).status, "only owners manage users").toBe(403);
    expect((await user.call("PATCH", `/members/${id}`, { role: "owner" })).status).toBe(403);
    await boss.call("PATCH", `/members/${id}`, { status: "disabled" });
    expect((await user.call("GET", "/auth/me")).status).toBe(401);
    expect((await signIn(email, "my own password")).status).toBe(401);
    await boss.call("PATCH", `/members/${id}`, { status: "active" });
    expect((await signIn(email, "my own password")).status).toBe(200);
    const reset = await boss.call("POST", `/members/${id}/reset-password`);
    expect((await signIn(email, "my own password")).status).toBe(401);
    expect((await signIn(email, reset.body.temporaryPassword)).status).toBe(200);
  });

  it("always keeps one active owner, even when two leave at the same time", async () => {
    const boss = await owner();
    for (const change of [{ role: "viewer" }, { status: "disabled" }]) {
      expect(await boss.call("PATCH", `/members/${boss.actorId}`, change)).toMatchObject({ status: 409, body: { code: "LAST_OWNER" } });
    }
    const second = await invite(boss, { role: "owner" });
    const leave = (id: string) => updateMember(ctx.db, { organizationId: boss.organizationId, actorId: boss.actorId, id, changes: { role: "viewer" } });
    const results = await Promise.allSettled([leave(boss.actorId), leave(second.id)]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const rows = await ctx.db.select().from(memberships).where(eq(memberships.organizationId, boss.organizationId));
    expect(rows.filter((r) => r.role === "owner")).toHaveLength(1);
  });

  it("is limited to the own organization", async () => {
    const [boss, stranger] = [await owner(), await owner()];
    const { id } = await invite(boss);
    expect((await stranger.call("PATCH", `/members/${id}`, { role: "owner" })).status).toBe(404);
    expect((await stranger.call("POST", `/members/${id}/reset-password`)).status).toBe(404);
    expect((await stranger.call("GET", "/members")).body.members).toHaveLength(1);
  });
});
