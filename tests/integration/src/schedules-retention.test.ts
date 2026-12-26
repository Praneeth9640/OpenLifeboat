import { expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  applyRetention,
  createPolicy,
  deleteIntegration,
  dispatchDueSchedules,
  enqueueBackupJob,
  previousOccurrence,
  runBackupJob,
  setRecoveryPointProtection,
  updatePolicy,
} from "@openlifeboat/core";
import { backupJobs, backupManifests, restoreJobs, type Database } from "@openlifeboat/db";
import { addIntegration, createTenant, describeWithDatabase, useContext } from "./harness.js";

const DAY = 24 * 60 * 60 * 1000;

describeWithDatabase("schedules and retention", () => {
  const ctx = useContext();

  async function setup(scheduleCron: string | null = "* * * * *", retentionDays = 7) {
    const tenant = await createTenant(ctx.db);
    const integration = await addIntegration(ctx.db, tenant.organizationId);
    const policy = await createPolicy(ctx.db, {
      ...tenant, integrationId: integration.id, name: "p", resourceScope: {}, scheduleCron, retentionDays,
    });
    return { tenant, integration, policy };
  }
  const jobsOf = (policyId: string) => ctx.db.select().from(backupJobs).where(eq(backupJobs.policyId, policyId));
  const inMinutes = (n: number) => new Date(Date.now() + n * 60_000);

  it("evaluates schedules in UTC", () => {
    expect(previousOccurrence("0 2 * * *", new Date("2026-03-10T02:00:00Z")).toISOString()).toBe("2026-03-10T02:00:00.000Z");
    expect(previousOccurrence("0 2 * * *", new Date("2026-03-10T01:59:59Z")).toISOString()).toBe("2026-03-09T02:00:00.000Z");
  });

  it("creates one job per occurrence, even with two schedulers, and it can run", async () => {
    const { policy } = await setup();
    const now = inMinutes(2);
    await Promise.all([dispatchDueSchedules(ctx.db, now), dispatchDueSchedules(ctx.db, now)]);
    await dispatchDueSchedules(ctx.db, now);
    const jobs = await jobsOf(policy.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ trigger: "scheduled", status: "queued" });
    expect(await runBackupJob(ctx.db, ctx.storage, jobs[0]!.id)).toEqual({ status: "succeeded" });
    await dispatchDueSchedules(ctx.db, inMinutes(3));
    expect(await jobsOf(policy.id)).toHaveLength(2);
  });

  it("does not start a run while the previous one is active", async () => {
    const { policy } = await setup();
    await dispatchDueSchedules(ctx.db, inMinutes(2));
    await dispatchDueSchedules(ctx.db, inMinutes(5));
    expect(await jobsOf(policy.id)).toHaveLength(1);
  });

  it("pauses, and does not make up missed runs on resume", async () => {
    const { policy, tenant } = await setup();
    await updatePolicy(ctx.db, { ...tenant, id: policy.id, changes: { paused: true } });
    await dispatchDueSchedules(ctx.db, inMinutes(10));
    expect(await jobsOf(policy.id)).toHaveLength(0);
    await updatePolicy(ctx.db, { ...tenant, id: policy.id, changes: { paused: false } });
    await dispatchDueSchedules(ctx.db, new Date());
    expect(await jobsOf(policy.id)).toHaveLength(0);
    await dispatchDueSchedules(ctx.db, inMinutes(2));
    expect(await jobsOf(policy.id)).toHaveLength(1);
  });

  it("rejects bad schedules and stops schedules of a deleted integration", async () => {
    await expect(setup("not a cron")).rejects.toMatchObject({ code: "SCHEDULE_INVALID" });
    await expect(setup("* * * * * *")).rejects.toMatchObject({ code: "SCHEDULE_INVALID" });
    const { policy, tenant, integration } = await setup();
    await deleteIntegration(ctx.db, { ...tenant, id: integration.id });
    await dispatchDueSchedules(ctx.db, inMinutes(5));
    expect(await jobsOf(policy.id)).toHaveLength(0);
    await expect(updatePolicy(ctx.db, { ...tenant, id: policy.id, changes: { paused: false } })).rejects.toMatchObject({
      code: "INTEGRATION_NOT_FOUND",
    });
  });

  async function backupAged(db: Database, s: Awaited<ReturnType<typeof setup>>, ageDays: number, policyId: string | null = s.policy.id) {
    const job = await enqueueBackupJob(db, { ...s.tenant, integrationId: s.integration.id, policyId });
    await runBackupJob(db, ctx.storage, job.id);
    const [manifest] = await db
      .update(backupManifests)
      .set({ createdAt: new Date(Date.now() - ageDays * DAY) })
      .where(eq(backupManifests.jobId, job.id))
      .returning();
    return manifest!;
  }
  const isExpired = async (id: string) =>
    (await ctx.db.select().from(backupManifests).where(eq(backupManifests.id, id)))[0]!.expiredAt !== null;

  it("expires only old, unprotected, unused recovery points and deletes their artifacts", async () => {
    const s = await setup(null, 7);
    const expired = await backupAged(ctx.db, s, 30);
    const protectedPoint = await backupAged(ctx.db, s, 30);
    await setRecoveryPointProtection(ctx.db, { ...s.tenant, id: protectedPoint.id, protected: true });
    const restoring = await backupAged(ctx.db, s, 30);
    await ctx.db.insert(restoreJobs).values({
      organizationId: s.tenant.organizationId, manifestId: restoring.id, requestedBy: s.tenant.actorId, status: "queued",
    });
    const withoutPolicy = await backupAged(ctx.db, s, 400, null);
    const recent = await backupAged(ctx.db, s, 1);

    await applyRetention(ctx.db, ctx.storage);
    expect(await isExpired(expired.id)).toBe(true);
    for (const kept of [protectedPoint, restoring, withoutPolicy, recent]) {
      expect(await isExpired(kept.id)).toBe(false);
      expect(ctx.storage.store.has(kept.documentKey!)).toBe(true);
    }
    expect([...ctx.storage.store.keys()].filter((k) => k.includes(expired.jobId))).toEqual([]);
  });

  it("keeps the newest verified recovery point however old it is", async () => {
    const s = await setup(null, 7);
    const older = await backupAged(ctx.db, s, 60);
    const newest = await backupAged(ctx.db, s, 50);
    await applyRetention(ctx.db, ctx.storage);
    expect(await isExpired(older.id)).toBe(true);
    expect(await isExpired(newest.id)).toBe(false);
  });

  it("tries again when storage cannot delete", async () => {
    const s = await setup(null, 7);
    const old = await backupAged(ctx.db, s, 60);
    await backupAged(ctx.db, s, 1);
    const down = { ...ctx.storage, deleteObject: async () => Promise.reject(new Error("offline")) };
    await applyRetention(ctx.db, down);
    expect(ctx.storage.store.has(old.documentKey!)).toBe(true);
    await applyRetention(ctx.db, ctx.storage);
    expect(ctx.storage.store.has(old.documentKey!)).toBe(false);
  });
});
