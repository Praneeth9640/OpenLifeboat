import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { backupMessageId, type JobQueue } from "@openlifeboat/core";

export const BACKUP_QUEUE = "backup-jobs";
export const RESTORE_QUEUE = "restore-jobs";
export const DRILL_QUEUE = "recovery-drills";

export function createRedisConnection(): Redis {
  return new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: null });
}

/** Messages are removed once handled: PostgreSQL holds the job state and decides on retries. */
const options = { removeOnComplete: true, removeOnFail: true };

export function createQueues(connection = createRedisConnection()) {
  const backupQueue = new Queue(BACKUP_QUEUE, { connection });
  const restoreQueue = new Queue(RESTORE_QUEUE, { connection });
  const drillQueue = new Queue(DRILL_QUEUE, { connection });
  const jobs: JobQueue = {
    async enqueueBackup(jobId, attempt, delayMs = 0) {
      await backupQueue.add("backup", { jobId }, { ...options, jobId: backupMessageId(jobId, attempt), delay: delayMs });
    },
    async enqueueRestore(restoreId) {
      await restoreQueue.add("restore", { restoreId }, { ...options, jobId: restoreId });
    },
    async enqueueDrill(drillId) {
      await drillQueue.add("drill", { drillId }, { ...options, jobId: drillId });
    },
  };
  return {
    connection,
    backupQueue,
    restoreQueue,
    jobs,
    async close() {
      await Promise.all([backupQueue.close(), restoreQueue.close(), drillQueue.close()]);
      connection.disconnect();
    },
  };
}

export type Queues = ReturnType<typeof createQueues>;
