import { and, eq, isNull, lt, sql } from "drizzle-orm";
import { backupJobs, recoveryDrills, restoreJobs, type Database } from "@openlifeboat/db";
import type { ObjectStorage } from "@openlifeboat/storage";
import { logger } from "@openlifeboat/observability";
import { attemptPrefix, discardAttempt, finishVerification, MAX_BACKUP_ATTEMPTS, sourceName } from "./jobs.js";
import { createPolicyDrill } from "./drills.js";
import { notifyOrg } from "./notify.js";

/** A job whose worker has been silent for this long is treated as abandoned. */
export const STALE_AFTER_MS = 90_000;
/** A queued job this old is announced to the queue again, in case the first message was lost. */
export const REQUEUE_AFTER_MS = 60_000;

export type JobQueue = {
  enqueueBackup(jobId: string, attempt: number, delayMs?: number): Promise<void>;
  enqueueRestore(restoreId: string): Promise<void>;
  enqueueDrill(drillId: string): Promise<void>;
};

/**
 * Repairs work left behind by a crash or a lost queue message. PostgreSQL is the authority on job
 * state; queue messages are only hints, so repeating one is harmless.
 */
export async function reconcileJobs(db: Database, storage: ObjectStorage, queue: JobQueue, now = new Date()): Promise<void> {
  const staleBefore = new Date(now.getTime() - STALE_AFTER_MS);
  const lastSeen = sql`coalesce(${backupJobs.heartbeatAt}, ${backupJobs.startedAt}, ${backupJobs.createdAt})`;
  const isStale = lt(lastSeen, sql`${staleBefore.toISOString()}::timestamptz`);

  const abandoned = await db.select().from(backupJobs).where(and(eq(backupJobs.status, "running"), isStale));
  for (const job of abandoned) {
    const cancelled = job.cancelRequestedAt !== null;
    const retry = !cancelled && job.attempt < MAX_BACKUP_ATTEMPTS;
    const [updated] = await db
      .update(backupJobs)
      .set(
        retry
          ? { status: "queued", nextAttemptAt: now, progress: { stage: "waiting_to_retry", attempt: job.attempt, maxAttempts: MAX_BACKUP_ATTEMPTS } }
          : { status: cancelled ? "cancelled" : "interrupted", finishedAt: now, progress: { stage: cancelled ? "cancelled" : "interrupted" } },
      )
      .where(
        and(
          eq(backupJobs.id, job.id),
          eq(backupJobs.status, "running"),
          eq(backupJobs.attempt, job.attempt),
          isStale,
          // A cancellation that arrived since the read is handled on the next pass.
          retry ? isNull(backupJobs.cancelRequestedAt) : undefined,
        ),
      )
      .returning({ id: backupJobs.id });
    if (!updated) continue;
    logger.warn("recovered an abandoned backup job", { jobId: job.id, attempt: job.attempt, retry });
    await discardAttempt(storage, attemptPrefix(job));
    if (!retry && !cancelled) {
      await db
        .update(backupJobs)
        .set({ errorCode: "WORKER_INTERRUPTED", errorMessage: "The worker stopped before the backup finished" })
        .where(eq(backupJobs.id, job.id));
      await notifyOrg(db, job.organizationId, "backup.failed", `Backup of ${await sourceName(db, job)} was interrupted`, `The worker stopped before the backup finished\nJob ${job.id}`);
    }
  }

  const unverified = await db
    .update(backupJobs)
    .set({ heartbeatAt: now })
    .where(and(eq(backupJobs.status, "verification_pending"), isStale))
    .returning({ id: backupJobs.id });
  for (const { id } of unverified) {
    const outcome = await finishVerification(db, storage, id);
    if (outcome.status === "succeeded") await createPolicyDrill(db, id);
  }

  const requeueBefore = new Date(now.getTime() - REQUEUE_AFTER_MS);
  const waiting = await db
    .select({ id: backupJobs.id, attempt: backupJobs.attempt, nextAttemptAt: backupJobs.nextAttemptAt, createdAt: backupJobs.createdAt })
    .from(backupJobs)
    .where(eq(backupJobs.status, "queued"));
  for (const job of waiting) {
    const justRecovered = job.nextAttemptAt?.getTime() === now.getTime();
    if (justRecovered || (job.nextAttemptAt ?? job.createdAt) < requeueBefore) await queue.enqueueBackup(job.id, job.attempt);
  }

  const lostRestores = await db
    .update(restoreJobs)
    .set({
      status: "interrupted",
      finishedAt: now,
      encryptedDestination: null,
      result: {
        error: "The worker stopped during this restore. The destination may be incomplete; check it before restoring again.",
        validationStatus: "unknown",
      },
    })
    .where(
      and(
        eq(restoreJobs.status, "running"),
        lt(sql`coalesce(${restoreJobs.heartbeatAt}, ${restoreJobs.createdAt})`, sql`${staleBefore.toISOString()}::timestamptz`),
      ),
    )
    .returning();
  for (const restore of lostRestores) {
    await notifyOrg(db, restore.organizationId, "restore.failed", `Restore ${restore.id} was interrupted`, "Check the destination before restoring again");
  }
  const waitingRestores = await db
    .select({ id: restoreJobs.id })
    .from(restoreJobs)
    .where(and(eq(restoreJobs.status, "queued"), lt(restoreJobs.createdAt, requeueBefore)));
  for (const { id } of waitingRestores) await queue.enqueueRestore(id);

  // A drill only touches its throwaway target, so unlike a restore it can simply run again.
  await db
    .update(recoveryDrills)
    .set({ status: "queued", heartbeatAt: null })
    .where(
      and(eq(recoveryDrills.status, "running"), lt(recoveryDrills.heartbeatAt, staleBefore)),
    );
  const waitingDrills = await db
    .select({ id: recoveryDrills.id })
    .from(recoveryDrills)
    .where(and(eq(recoveryDrills.status, "queued"), lt(recoveryDrills.createdAt, requeueBefore)));
  for (const { id } of waitingDrills) await queue.enqueueDrill(id);
}
