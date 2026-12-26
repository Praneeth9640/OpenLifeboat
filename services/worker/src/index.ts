import { Worker } from "bullmq";
import { loadEnv, logger } from "@openlifeboat/observability";
loadEnv();
import { createDb } from "@openlifeboat/db";
import {
  applyRetention,
  createPolicyDrill,
  deliverAlerts,
  reconcileJobs,
  removeOldDeliveries,
  runBackupJob,
  runDrill,
  runRestoreJob,
} from "@openlifeboat/core";
import { BACKUP_QUEUE, createQueues, createRedisConnection, DRILL_QUEUE, RESTORE_QUEUE } from "@openlifeboat/queue";
import { storageFromEnv } from "@openlifeboat/storage";
import "@openlifeboat/connector-fixture";
import "@openlifeboat/connector-github";
import "@openlifeboat/connector-postgresql";

const RECONCILE_MS = 30_000;
const ALERTS_MS = 5_000;
const RETENTION_MS = 60 * 60 * 1000;
const concurrency = Math.max(1, Number(process.env.WORKER_CONCURRENCY) || 2);

const db = createDb();
const storage = storageFromEnv();
const queues = createQueues();
const connection = createRedisConnection();

const backupWorker = new Worker(
  BACKUP_QUEUE,
  async (message) => {
    const jobId = String(message.data.jobId);
    logger.info("processing backup job", { jobId });
    const outcome = await runBackupJob(db, storage, jobId);
    if (outcome.status === "retry" && "delayMs" in outcome) {
      await queues.jobs.enqueueBackup(jobId, outcome.attempt, outcome.delayMs);
    }
    if (outcome.status === "succeeded") {
      const drillId = await createPolicyDrill(db, jobId);
      if (drillId) await queues.jobs.enqueueDrill(drillId);
    }
    logger.info("backup job handled", { jobId, ...outcome });
  },
  { connection, concurrency },
);
const restoreWorker = new Worker(
  RESTORE_QUEUE,
  async (message) => {
    const restoreId = String(message.data.restoreId);
    logger.info("processing restore job", { restoreId });
    await runRestoreJob(db, storage, restoreId);
  },
  { connection, concurrency: 1 },
);
const drillWorker = new Worker(
  DRILL_QUEUE,
  async (message) => {
    const drillId = String(message.data.drillId);
    logger.info("processing recovery drill", { drillId });
    await runDrill(db, storage, drillId);
  },
  { connection, concurrency: 1 },
);
for (const worker of [backupWorker, restoreWorker, drillWorker]) {
  worker.on("failed", (message, error) => logger.error("job handler failed", { messageId: message?.id, error: error.message }));
  worker.on("error", (error) => logger.error("worker error", { error: error.message }));
}

/** Runs `task` now and then on an interval, never twice at once in this process. */
function repeat(name: string, intervalMs: number, task: () => Promise<unknown>) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await task();
    } catch (error) {
      logger.error(`${name} failed`, { error: error instanceof Error ? error.message : String(error) });
    } finally {
      running = false;
    }
  };
  void run();
  return setInterval(() => void run(), intervalMs);
}
const timers = [
  repeat("job reconciliation", RECONCILE_MS, () => reconcileJobs(db, storage, queues.jobs)),
  repeat("alert delivery", ALERTS_MS, () => deliverAlerts(db)),
  repeat("retention", RETENTION_MS, async () => {
    const result = await applyRetention(db, storage);
    if (result.expired || result.purged) logger.info("retention applied", result);
    await removeOldDeliveries(db);
  }),
];

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    logger.info("worker stopping; waiting for active jobs");
    timers.forEach(clearInterval);
    void Promise.all([backupWorker.close(), restoreWorker.close(), drillWorker.close()])
      .then(() => queues.close())
      .finally(() => process.exit(0));
  });
}
logger.info("OpenLifeboat worker started", { concurrency });
