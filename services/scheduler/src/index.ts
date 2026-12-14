import { Queue } from "bullmq";
import { Redis } from "ioredis";
import { eq } from "drizzle-orm";
import { CronExpressionParser } from "cron-parser";
import { loadEnv, logger } from "@openlifeboat/observability";
loadEnv();
import { createDb, backupPolicies } from "@openlifeboat/db";
import { enqueueBackupJob } from "@openlifeboat/core";

const connection = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
  maxRetriesPerRequest: null,
});
const backupQueue = new Queue("backup-jobs", { connection });
const db = createDb();
const lastFired = new Map<string, number>();

async function tick() {
  const policies = await db.select().from(backupPolicies).where(eq(backupPolicies.paused, false));
  const now = Date.now();
  for (const policy of policies) {
    if (!policy.scheduleCron) continue;
    try {
      const interval = CronExpressionParser.parse(policy.scheduleCron, { currentDate: new Date(now - 60_000) });
      const next = interval.next().toDate().getTime();
      const prev = lastFired.get(policy.id) ?? 0;
      if (next <= now && prev < next) {
        const job = await enqueueBackupJob(db, {
          organizationId: policy.organizationId,
          integrationId: policy.integrationId,
          policyId: policy.id,
          actorId: policy.organizationId,
        });
        await backupQueue.add("backup", { jobId: job.id }, { jobId: `${job.id}`, removeOnComplete: 100 });
        lastFired.set(policy.id, now);
        logger.info("scheduled backup enqueued", { policyId: policy.id, jobId: job.id });
      }
    } catch (error) {
      logger.warn("invalid schedule", {
        policyId: policy.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

setInterval(() => {
  void tick();
}, 30_000);

logger.info("OpenLifeboat scheduler started");
void tick();
