import { Queue } from "bullmq";
import { Redis } from "ioredis";

export const BACKUP_QUEUE = "backup-jobs";
export const RESTORE_QUEUE = "restore-jobs";

export function createRedisConnection() {
  const url = process.env.REDIS_URL ?? "redis://localhost:6379";
  return new Redis(url, { maxRetriesPerRequest: null });
}

export function createQueues() {
  const connection = createRedisConnection();
  return {
    connection,
    backupQueue: new Queue(BACKUP_QUEUE, { connection }),
    restoreQueue: new Queue(RESTORE_QUEUE, { connection }),
  };
}
