import { afterAll, beforeAll, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";
import postgres from "postgres";
import {
  createDrill,
  createRestoreJob,
  enqueueBackupJob,
  exportFromRecoveryPoint,
  runBackupJob,
  runDrill,
  runRestoreJob,
  verifyManifest,
} from "@openlifeboat/core";
import { backupArtifacts, backupManifests, recoveryDrills, restoreJobs } from "@openlifeboat/db";
import { sha256Hex } from "@openlifeboat/crypto";
import "@openlifeboat/connector-postgresql";
import { addIntegration, createDatabase, createTenant, decrypted, describeWithDatabase, useContext } from "./harness.js";

describeWithDatabase("encryption and streaming", () => {
  const ctx = useContext();
  let source: Awaited<ReturnType<typeof createDatabase>>;
  let target: Awaited<ReturnType<typeof createDatabase>>;
  let targetSql: postgres.Sql;
  const key = process.env.OPENLIFEBOAT_ENCRYPTION_KEY;

  beforeAll(async () => {
    [source, target] = await Promise.all([createDatabase(), createDatabase()]);
    process.env.OPENLIFEBOAT_DRILL_DATABASE_URL = process.env.TEST_DATABASE_URL;
    const sql = postgres(source.url, { max: 1 });
    await sql`create table customers (id int, note text)`;
    // About 5 MB, so that it spans several frames.
    await sql`insert into customers select g, 'private note ' || repeat(md5(g::text), 4) from generate_series(1, 35000) g`;
    await sql.end();
    targetSql = postgres(target.url, { max: 1 });
  }, 30_000);
  afterAll(async () => {
    await targetSql?.end();
    await Promise.all([source?.drop(), target?.drop()]);
  });

  async function backup() {
    const tenant = await createTenant(ctx.db);
    const integration = await addIntegration(ctx.db, tenant.organizationId, "postgresql", source.url);
    const job = await enqueueBackupJob(ctx.db, { ...tenant, integrationId: integration.id });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "succeeded" });
    const [manifest] = await ctx.db.select().from(backupManifests).where(eq(backupManifests.jobId, job.id));
    const [artifact] = await ctx.db
      .select()
      .from(backupArtifacts)
      .where(and(eq(backupArtifacts.manifestId, manifest!.id), like(backupArtifacts.relativePath, "dump.sql")));
    return { tenant, job, manifest: manifest!, artifact: artifact! };
  }
  async function restore({ tenant, manifest }: Awaited<ReturnType<typeof backup>>) {
    const created = await createRestoreJob(ctx.db, {
      ...tenant, manifestId: manifest.id, scope: {}, destination: { connectionUrl: target.url }, confirmation: "RESTORE",
    });
    await runRestoreJob(ctx.db, ctx.storage, created.id);
    return (await ctx.db.select().from(restoreJobs).where(eq(restoreJobs.id, created.id)))[0]!;
  }
  const targetTables = async () => (await targetSql`select tablename from pg_tables where schemaname = 'public'`).length;
  /** Turns a backup into one from before 0.4.0, which stored files as they are. */
  async function makeLegacy({ artifact, manifest }: Awaited<ReturnType<typeof backup>>) {
    const plain = await decrypted(ctx.storage.store.get(artifact.storageKey)!);
    ctx.storage.store.set(artifact.storageKey, plain);
    await ctx.db.update(backupArtifacts).set({ checksum: sha256Hex(plain), encryptionMetadata: {} }).where(eq(backupArtifacts.id, artifact.id));
    const document = JSON.parse((await decrypted(ctx.storage.store.get(manifest.documentKey!)!)).toString());
    document.artifacts[0].checksum = sha256Hex(plain);
    const bytes = Buffer.from(JSON.stringify(document));
    ctx.storage.store.set(manifest.documentKey!, bytes);
    await ctx.db
      .update(backupManifests)
      .set({ encryptionMetadata: {}, checksums: { [manifest.documentKey!]: sha256Hex(bytes) } })
      .where(eq(backupManifests.id, manifest.id));
    return plain;
  }

  it("stores nothing readable, and records what is needed to check and decrypt it", async () => {
    const { job, manifest, artifact } = await backup();
    const objects = [...ctx.storage.store].filter(([k]) => k.includes(job.id));
    expect(objects).toHaveLength(2);
    for (const [name, data] of objects) {
      expect(name).toMatch(/\.enc$/);
      expect(data.subarray(0, 8).toString()).toBe("OLBENC1\n");
      expect(data.includes("private note") || data.includes("dump.sql")).toBe(false);
    }
    const dump = await decrypted(ctx.storage.store.get(artifact.storageKey)!);
    expect(dump.includes("private note")).toBe(true);
    expect(artifact.sizeBytes).toBe(dump.length);
    expect(artifact.encryptionMetadata).toMatchObject({ format: "OLBENC1", contentChecksum: sha256Hex(dump) });
    expect(manifest.encryptionMetadata).toMatchObject({ format: "OLBENC1" });
  });

  it("never commits a damaged backup to the restore destination", async () => {
    for (const kind of ["encrypted", "legacy"] as const) {
      const made = await backup();
      if (kind === "legacy") await makeLegacy(made);
      const data = Buffer.from(ctx.storage.store.get(made.artifact.storageKey)!);
      const flipped = Buffer.from(data);
      flipped[data.length - 100] = flipped[data.length - 100]! ^ 1;
      // Ends at a complete line, so that the remaining SQL would be valid.
      const cut = data.subarray(0, kind === "legacy" ? data.indexOf("\\.\n") + 3 : data.length - 1_000_000);
      for (const [name, damaged] of Object.entries({ flipped, cut })) {
        ctx.storage.store.set(made.artifact.storageKey, damaged);
        const done = await restore(made);
        expect(done.status, `${kind} ${name}`).toBe("failed");
        expect(done.result.error).toMatch(/checksum/);
        expect(await targetTables(), `${kind} ${name}`).toBe(0);
        const drill = await createDrill(ctx.db, { ...made.tenant, manifestId: made.manifest.id });
        await runDrill(ctx.db, ctx.storage, drill.id);
        const [result] = await ctx.db.select().from(recoveryDrills).where(eq(recoveryDrills.id, drill.id));
        expect(result!.status, `${kind} ${name}`).toBe("failed");
      }
    }
  }, 60_000);

  it("breaks off the download of a large damaged artifact", async () => {
    const { tenant, manifest, artifact } = await backup();
    const data = Buffer.from(ctx.storage.store.get(artifact.storageKey)!);
    data[data.length - 100] = data[data.length - 100]! ^ 1;
    ctx.storage.store.set(artifact.storageKey, data);
    const file = await exportFromRecoveryPoint(ctx.db, ctx.storage, { ...tenant, id: manifest.id, artifactId: artifact.id });
    let received = 0;
    await expect((async () => { for await (const chunk of file.data as AsyncIterable<Uint8Array>) received += chunk.length; })())
      .rejects.toMatchObject({ code: "ARTIFACT_CORRUPTED" });
    expect(received).toBeLessThan(file.sizeBytes);
  });

  it("still verifies and restores backups from before encryption", async () => {
    const made = await backup();
    const plain = await makeLegacy(made);
    expect((await verifyManifest(ctx.db, ctx.storage, made.tenant.organizationId, made.manifest.id)).status).toBe("passed");
    const file = await exportFromRecoveryPoint(ctx.db, ctx.storage, { ...made.tenant, id: made.manifest.id, artifactId: made.artifact.id });
    const chunks: Uint8Array[] = [];
    for await (const chunk of file.data as AsyncIterable<Uint8Array>) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(plain)).toBe(true);
    expect((await restore(made)).status).toBe("succeeded");
    expect(await targetSql`select count(*)::int as n from customers`).toMatchObject([{ n: 35_000 }]);
    await targetSql`drop table customers`;
  });

  it("does not blame a backup for a wrong key", async () => {
    const made = await backup();
    const drill = await createDrill(ctx.db, { ...made.tenant, manifestId: made.manifest.id });
    process.env.OPENLIFEBOAT_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    try {
      await runDrill(ctx.db, ctx.storage, drill.id);
      await expect(verifyManifest(ctx.db, ctx.storage, made.tenant.organizationId, made.manifest.id))
        .rejects.toMatchObject({ code: "ENCRYPTION_KEY_MISMATCH" });
    } finally {
      process.env.OPENLIFEBOAT_ENCRYPTION_KEY = key;
    }
    const [result] = await ctx.db.select().from(recoveryDrills).where(eq(recoveryDrills.id, drill.id));
    expect(result).toMatchObject({ status: "error", message: expect.stringContaining("different OPENLIFEBOAT_ENCRYPTION_KEY") });
    expect((await verifyManifest(ctx.db, ctx.storage, made.tenant.organizationId, made.manifest.id)).status).toBe("passed");
  });
});
