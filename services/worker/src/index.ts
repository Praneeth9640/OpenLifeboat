import { Worker } from "bullmq";
import { Redis } from "ioredis";
import { loadEnv, logger } from "@openlifeboat/observability";
loadEnv();
import { createDb } from "@openlifeboat/db";
import { runBackupJob, runRestoreJob } from "@openlifeboat/core";
import { storageFromEnv } from "@openlifeboat/storage";
import "@openlifeboat/connector-fixture";
import "@openlifeboat/connector-github";
import "@openlifeboat/connector-postgresql";

const connection = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: null,
});
const db = createDb();
const storage = storageFromEnv();

const backupWorker = new Worker(
  "backup-jobs",
  async (job) => {
    const jobId = String(job.data.jobId);
    logger.info("processing backup job", { jobId });
    await runBackupJob(db, storage, jobId);
  },
  { connection },
);

const restoreWorker = new Worker(
  "restore-jobs",
  async (job) => {
    const restoreId = String(job.data.restoreId);
    logger.info("processing restore job", { restoreId });
    await runRestoreJob(db, storage, restoreId);
  },
  { connection },
);

backupWorker.on("failed", (job, err) => {
  logger.error("backup worker failed", { jobId: job?.id, error: err.message });
});
restoreWorker.on("failed", (job, err) => {
  logger.error("restore worker failed", { jobId: job?.id, error: err.message });
});

logger.info("OpenLifeboat worker started");
