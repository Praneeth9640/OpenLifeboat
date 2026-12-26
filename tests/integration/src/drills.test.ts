import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import postgres from "postgres";
import {
  applyRetention,
  createDrill,
  createPolicy,
  createPolicyDrill,
  enqueueBackupJob,
  listRecoveryPoints,
  reconcileJobs,
  runBackupJob,
  runDrill,
  STALE_AFTER_MS,
} from "@openlifeboat/core";
import { backupManifests, notifications, recoveryDrills } from "@openlifeboat/db";
import "@openlifeboat/connector-fixture";
import "@openlifeboat/connector-postgresql";
import { addIntegration, createDatabase, createTenant, describeWithDatabase, encrypted, useContext } from "./harness.js";

describeWithDatabase("recovery drills", () => {
  const ctx = useContext();
  let source: Awaited<ReturnType<typeof createDatabase>>;
  beforeAll(async () => {
    source = await createDatabase();
    process.env.OPENLIFEBOAT_DRILL_DATABASE_URL = process.env.TEST_DATABASE_URL;
    const sql = postgres(source.url, { max: 1 });
    await sql`create table boats (id serial primary key, name text)`;
    await sql`insert into boats (name) select 'line one' || chr(10) || g from generate_series(1, 300) g`;
    await sql`create table "Empty Table" (id int references boats (id))`;
    await sql.end();
  }, 30_000);
  afterAll(async () => source?.drop());

  async function backup(connectorId = "postgresql", drillAfterBackup = false) {
    const tenant = await createTenant(ctx.db);
    const integration = await addIntegration(ctx.db, tenant.organizationId, connectorId, source.url);
    const policy = await createPolicy(ctx.db, {
      ...tenant, integrationId: integration.id, name: "p", resourceScope: {}, retentionDays: 1, drillAfterBackup,
    });
    const job = await enqueueBackupJob(ctx.db, { ...tenant, integrationId: integration.id, policyId: policy.id });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "succeeded" });
    const [manifest] = await ctx.db.select().from(backupManifests).where(eq(backupManifests.jobId, job.id));
    return { tenant, job, manifestId: manifest!.id, manifest: manifest! };
  }
  const read = async (id: string) => (await ctx.db.select().from(recoveryDrills).where(eq(recoveryDrills.id, id)))[0]!;
  const leftovers = async () => {
    const sql = postgres(process.env.TEST_DATABASE_URL!, { max: 1 });
    const rows = await sql`select datname from pg_database where datname like 'olb_drill_%'`;
    await sql.end();
    return rows.length;
  };

  it("restores a database, compares every table, and cleans up", async () => {
    const { tenant, manifestId } = await backup();
    const drill = await createDrill(ctx.db, { ...tenant, manifestId });
    await expect(createDrill(ctx.db, { ...tenant, manifestId })).rejects.toMatchObject({ code: "DRILL_ACTIVE" });
    await runDrill(ctx.db, ctx.storage, drill.id);
    const done = await read(drill.id);
    expect(done).toMatchObject({ status: "passed", message: null });
    expect(done.checks).toEqual(expect.arrayContaining([
      { name: "public.boats", ok: true, detail: "300 of 300 rows" },
      { name: 'public."Empty Table"', ok: true, detail: "0 of 0 rows" },
    ]));
    expect(await leftovers()).toBe(0);
    const [point] = await listRecoveryPoints(ctx.db, tenant.organizationId);
    expect(point!.lastDrill).toMatchObject({ status: "passed" });
  });

  it("fails when the backup does not restore, tells people, and cleans up", async () => {
    const { tenant, manifestId, job } = await backup();
    const { backupArtifacts } = await import("@openlifeboat/db");
    const { sha256Hex } = await import("@openlifeboat/crypto");
    // Intact according to its checksum, but not restorable: exactly what verification cannot see.
    const broken = await encrypted(Buffer.from("create table a (id int);\ncreate table a (id int);\n"));
    const key = [...ctx.storage.store.keys()].find((k) => k.includes(job.id) && k.endsWith("dump.sql.enc"))!;
    ctx.storage.store.set(key, broken);
    await ctx.db.update(backupArtifacts).set({ checksum: sha256Hex(broken) }).where(eq(backupArtifacts.storageKey, key));
    const drill = await createDrill(ctx.db, { ...tenant, manifestId });
    await runDrill(ctx.db, ctx.storage, drill.id);
    expect(await read(drill.id)).toMatchObject({ status: "failed", message: expect.stringContaining("already exists") });
    expect(await leftovers()).toBe(0);
    const sent = await ctx.db.select().from(notifications).where(eq(notifications.organizationId, tenant.organizationId));
    expect(sent.map((n) => n.eventType)).toContain("recovery_drill.failed");
  });

  it("does not blame the backup when the drill server is unavailable", async () => {
    const { tenant, manifestId } = await backup();
    const drill = await createDrill(ctx.db, { ...tenant, manifestId });
    const server = process.env.OPENLIFEBOAT_DRILL_DATABASE_URL;
    process.env.OPENLIFEBOAT_DRILL_DATABASE_URL = "postgresql://bob:hunter2@127.0.0.1:1/postgres";
    await runDrill(ctx.db, ctx.storage, drill.id);
    delete process.env.OPENLIFEBOAT_DRILL_DATABASE_URL;
    await expect(createDrill(ctx.db, { ...tenant, manifestId })).rejects.toMatchObject({ code: "DRILL_NOT_CONFIGURED" });
    process.env.OPENLIFEBOAT_DRILL_DATABASE_URL = server;
    const done = await read(drill.id);
    expect(done.status).toBe("error");
    expect(done.message).not.toContain("hunter2");
  });

  it("runs after a backup only if the policy asks for it", async () => {
    const off = await backup("fixture");
    expect(await createPolicyDrill(ctx.db, off.job.id)).toBeNull();
    const on = await backup("fixture", true);
    const id = (await createPolicyDrill(ctx.db, on.job.id))!;
    await runDrill(ctx.db, ctx.storage, id);
    expect((await read(id)).status).toBe("passed");
  });

  it("is scoped to the organization and to connectors that support it", async () => {
    const { manifestId } = await backup("fixture");
    const other = await createTenant(ctx.db);
    await expect(createDrill(ctx.db, { ...other, manifestId })).rejects.toMatchObject({ status: 404 });
    const scripted = await backup("scripted");
    await expect(createDrill(ctx.db, { ...scripted.tenant, manifestId: scripted.manifestId })).rejects.toMatchObject({ code: "DRILL_UNSUPPORTED" });
  });

  it("runs an abandoned drill again, and holds back retention meanwhile", async () => {
    const { tenant, manifestId } = await backup("fixture");
    const drill = await createDrill(ctx.db, { ...tenant, manifestId });
    const long = new Date(Date.now() - STALE_AFTER_MS - 1000);
    await ctx.db.update(recoveryDrills).set({ status: "running", heartbeatAt: long, createdAt: long }).where(eq(recoveryDrills.id, drill.id));
    await ctx.db.update(backupManifests).set({ createdAt: new Date(0), protected: false }).where(eq(backupManifests.id, manifestId));
    await applyRetention(ctx.db, ctx.storage);
    await reconcileJobs(ctx.db, ctx.storage, ctx.queue);
    expect(ctx.queue.drills).toContain(drill.id);
    await runDrill(ctx.db, ctx.storage, drill.id);
    expect((await read(drill.id)).status).toBe("passed");
  });
});
