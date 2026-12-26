import { expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ConnectorError } from "@openlifeboat/connector-sdk";
import {
  cancelBackupJob,
  enqueueBackupJob,
  listRecoveryPoints,
  MAX_BACKUP_ATTEMPTS,
  reconcileJobs,
  retryBackupJob,
  runBackupJob,
  STALE_AFTER_MS,
  verifyManifest,
} from "@openlifeboat/core";
import { auditEvents, backupJobs, backupManifests, integrations, notifications } from "@openlifeboat/db";
import { addIntegration, captureOne, createTenant, decrypted, describeWithDatabase, script, useContext } from "./harness.js";

describeWithDatabase("backup jobs", () => {
  const ctx = useContext();

  async function start(run = captureOne) {
    const tenant = await createTenant(ctx.db);
    const integration = await addIntegration(ctx.db, tenant.organizationId, "scripted", "s3cret", script(run));
    const job = await enqueueBackupJob(ctx.db, { ...tenant, integrationId: integration.id });
    return { tenant, integration, job };
  }
  const read = async (id: string) => (await ctx.db.select().from(backupJobs).where(eq(backupJobs.id, id)))[0]!;
  const manifestOf = async (jobId: string) =>
    (await ctx.db.select().from(backupManifests).where(eq(backupManifests.jobId, jobId)))[0];
  const objectsOf = (jobId: string) => [...ctx.storage.store.keys()].filter((k) => k.includes(jobId));
  /** Makes the job look as if its worker stopped responding. */
  const abandon = (id: string, extra: Partial<typeof backupJobs.$inferInsert> = {}) =>
    ctx.db
      .update(backupJobs)
      .set({ status: "running", heartbeatAt: new Date(Date.now() - STALE_AFTER_MS - 1000), ...extra })
      .where(eq(backupJobs.id, id));

  it("stores artifacts and a manifest, verifies them, and only then succeeds", async () => {
    const { job } = await start();
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "succeeded" });
    const manifest = (await manifestOf(job.id))!;
    expect(manifest.verificationStatus).toBe("passed");
    const document = JSON.parse((await decrypted(ctx.storage.store.get(manifest.documentKey!)!)).toString());
    expect(document).toMatchObject({ backupId: job.id, connectorId: "scripted", connectorVersion: "1.0.0", completionStatus: "complete" });
    expect(document.artifacts[0].checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(document)).not.toContain("s3cret");
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "skipped" });
  });

  it("detects altered artifacts, altered manifests, and missing artifacts", async () => {
    for (const damage of ["artifact", "manifest", "missing"] as const) {
      const { job, tenant } = await start();
      await runBackupJob(ctx.db, ctx.storage, job.id);
      const manifest = (await manifestOf(job.id))!;
      const artifactKey = objectsOf(job.id).find((k) => k.endsWith("one.txt.enc"))!;
      if (damage === "artifact") ctx.storage.store.set(artifactKey, Buffer.from("tampered"));
      if (damage === "manifest") ctx.storage.store.set(manifest.documentKey!, Buffer.from("{}"));
      if (damage === "missing") ctx.storage.store.delete(artifactKey);
      expect((await verifyManifest(ctx.db, ctx.storage, tenant.organizationId, manifest.id)).status, damage).toBe("failed");
    }
  });

  it("does not record a storage outage as a failed integrity check", async () => {
    const { job, tenant } = await start();
    await runBackupJob(ctx.db, ctx.storage, job.id);
    const manifest = (await manifestOf(job.id))!;
    const down = { ...ctx.storage, getObject: async () => Promise.reject(new Error("connect ECONNREFUSED")) };
    await expect(verifyManifest(ctx.db, down, tenant.organizationId, manifest.id)).rejects.toMatchObject({ code: "STORAGE_UNAVAILABLE" });
    expect((await manifestOf(job.id))!.verificationStatus).toBe("passed");
  });

  it("stays verification_pending during an outage and is settled by maintenance", async () => {
    const { job } = await start();
    const down = { ...ctx.storage, getObject: async () => Promise.reject(new Error("timeout")) };
    expect(await runBackupJob(ctx.db, down, job.id)).toEqual({ status: "verification_pending" });
    expect((await read(job.id)).status).toBe("verification_pending");
    await reconcileJobs(ctx.db, ctx.storage, ctx.queue, new Date(Date.now() + STALE_AFTER_MS + 1000));
    expect((await read(job.id)).status).toBe("succeeded");
  });

  it("cancels a running job without letting the worker overwrite it", async () => {
    const started = await start(async (c) => {
      await c.writeArtifact({ relativePath: "partial.txt", data: Buffer.from("partial") });
      await cancelBackupJob(ctx.db, { ...started.tenant, id: c.jobId });
      return captureOne(c);
    });
    const { job } = started;
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "cancelled" });
    expect(await read(job.id)).toMatchObject({ status: "cancelled" });
    expect(await manifestOf(job.id)).toBeUndefined();
    expect(objectsOf(job.id)).toEqual([]);
  });

  it("cancels a queued job at once, and refuses to cancel a finished one", async () => {
    const { job, tenant } = await start();
    await cancelBackupJob(ctx.db, { ...tenant, id: job.id });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "skipped" });
    await expect(cancelBackupJob(ctx.db, { ...tenant, id: job.id })).rejects.toMatchObject({ code: "JOB_NOT_CANCELLABLE" });
  });

  it("retries transient errors a bounded number of times and honours retry-after", async () => {
    const { job } = await start(async () => {
      throw new ConnectorError("slow down", "rate_limit", 120_000);
    });
    for (let attempt = 1; attempt < MAX_BACKUP_ATTEMPTS; attempt += 1) {
      expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "retry", attempt, delayMs: 120_000 });
      expect(await runBackupJob(ctx.db, ctx.storage, job.id), "too early").toEqual({ status: "skipped" });
      await ctx.db.update(backupJobs).set({ nextAttemptAt: new Date() }).where(eq(backupJobs.id, job.id));
    }
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "failed" });
    expect(await read(job.id)).toMatchObject({ errorCode: "PROVIDER_RATE_LIMITED", attempt: MAX_BACKUP_ATTEMPTS });
  });

  it("does not retry a rejected credential, marks the integration, and redacts the error", async () => {
    let calls = 0;
    const { job, tenant, integration } = await start(async () => {
      calls += 1;
      throw new ConnectorError("denied for postgresql://bob:hunter2@db/app", "auth");
    });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "failed" });
    const failed = await read(job.id);
    expect(failed.errorCode).toBe("REAUTHORIZATION_REQUIRED");
    expect(failed.errorMessage).not.toContain("hunter2");
    const [stored] = await ctx.db.select().from(integrations).where(eq(integrations.id, integration.id));
    expect(stored!.status).toBe("needs_reauthorization");
    const again = await retryBackupJob(ctx.db, { ...tenant, id: job.id });
    expect(await runBackupJob(ctx.db, ctx.storage, again.id)).toEqual({ status: "failed" });
    expect(calls).toBe(1);
    const sent = await ctx.db.select().from(notifications).where(eq(notifications.organizationId, tenant.organizationId));
    expect(sent.map((n) => n.eventType)).toEqual(["backup.failed", "backup.failed"]);
    expect(JSON.stringify(sent)).not.toContain("hunter2");
  });

  it("reports partial backups as partial, and empty backups as failed", async () => {
    const partial = await start(async (c) => ({
      ...(await captureOne(c)),
      failed: [{ type: "item", id: "two", reason: "no access" }],
    }));
    expect(await runBackupJob(ctx.db, ctx.storage, partial.job.id)).toEqual({ status: "partially_succeeded" });
    const manifest = (await manifestOf(partial.job.id))!;
    const document = JSON.parse((await decrypted(ctx.storage.store.get(manifest.documentKey!)!)).toString());
    expect(document).toMatchObject({ completionStatus: "partial", failedResources: [{ id: "two", reason: "no access" }] });

    const empty = await start(async () => ({ resources: [], completionStatus: "complete" }));
    expect(await runBackupJob(ctx.db, ctx.storage, empty.job.id)).toEqual({ status: "failed" });
  });

  it("rejects artifact paths that leave the job's folder", async () => {
    for (const path of ["../x", "a/../../x", "/x", "manifest.json", ""]) {
      const { job } = await start(async (c) => {
        await c.writeArtifact({ relativePath: path, data: Buffer.from("x") });
        return captureOne(c);
      });
      expect(await runBackupJob(ctx.db, ctx.storage, job.id), path).toEqual({ status: "failed" });
    }
  });

  it("queues an interrupted job again, removes its partial artifacts, and never calls it successful", async () => {
    const { job, tenant } = await start();
    const partial = `org/${tenant.organizationId}/jobs/${job.id}/attempt-1/partial.txt`;
    ctx.storage.store.set(partial, Buffer.from("partial"));
    await abandon(job.id, { attempt: 1 });
    await reconcileJobs(ctx.db, ctx.storage, ctx.queue);
    expect(await read(job.id)).toMatchObject({ status: "queued", attempt: 1 });
    expect(ctx.storage.store.has(partial)).toBe(false);
    expect(ctx.queue.backups).toContainEqual({ jobId: job.id, attempt: 1 });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "succeeded" });
  });

  it("gives up after the last attempt, and finishes a cancellation the worker never saw", async () => {
    const exhausted = await start();
    await abandon(exhausted.job.id, { attempt: MAX_BACKUP_ATTEMPTS });
    const cancelled = await start();
    await abandon(cancelled.job.id, { attempt: 1, cancelRequestedAt: new Date() });
    await reconcileJobs(ctx.db, ctx.storage, ctx.queue);
    expect(await read(exhausted.job.id)).toMatchObject({ status: "interrupted", errorCode: "WORKER_INTERRUPTED" });
    expect((await read(cancelled.job.id)).status).toBe("cancelled");
  });

  it("stops a slow worker from finishing a job that another attempt took over", async () => {
    const { job, tenant } = await start(async (c) => {
      await abandon(c.jobId);
      await reconcileJobs(ctx.db, ctx.storage, ctx.queue);
      return captureOne(c);
    });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "skipped" });
    expect((await read(job.id)).status).toBe("queued");
    expect(await listRecoveryPoints(ctx.db, tenant.organizationId)).toEqual([]);
  });

  it("stops a slow worker while the attempt that replaced it is running", async () => {
    let runs = 0;
    let second: Promise<unknown> | undefined;
    let finishSecond = () => {};
    const { job } = await start(async (c) => {
      runs += 1;
      if (runs === 2) {
        await new Promise<void>((resolve) => (finishSecond = resolve));
        return captureOne(c);
      }
      await abandon(c.jobId);
      await reconcileJobs(ctx.db, ctx.storage, ctx.queue);
      second = runBackupJob(ctx.db, ctx.storage, c.jobId);
      await vi.waitFor(() => expect(runs).toBe(2));
      return captureOne(c);
    });
    expect(await runBackupJob(ctx.db, ctx.storage, job.id)).toEqual({ status: "skipped" });
    expect(await read(job.id)).toMatchObject({ status: "running", attempt: 2 });
    finishSecond();
    expect(await second).toEqual({ status: "succeeded" });
    expect(await ctx.db.select().from(backupManifests).where(eq(backupManifests.jobId, job.id))).toHaveLength(1);
    expect(objectsOf(job.id).every((k) => k.includes("/attempt-2/"))).toBe(true);
  });

  it("leaves healthy running jobs alone and announces queued jobs whose message was lost", async () => {
    const healthy = await start();
    await abandon(healthy.job.id, { heartbeatAt: new Date() });
    const lost = await start();
    await ctx.db.update(backupJobs).set({ createdAt: new Date(Date.now() - 120_000) }).where(eq(backupJobs.id, lost.job.id));
    await reconcileJobs(ctx.db, ctx.storage, ctx.queue);
    expect((await read(healthy.job.id)).status).toBe("running");
    expect(ctx.queue.backups).toContainEqual({ jobId: lost.job.id, attempt: 0 });
  });

  it("audits who started a job", async () => {
    const { job, tenant } = await start();
    const events = await ctx.db.select().from(auditEvents).where(eq(auditEvents.target, job.id));
    expect(events).toMatchObject([{ action: "backup_job.created", actorId: tenant.actorId }]);
  });
});
