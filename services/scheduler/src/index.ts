import { loadEnv, logger } from "@openlifeboat/observability";
loadEnv();
import { createDb } from "@openlifeboat/db";
import { dispatchDueSchedules } from "@openlifeboat/core";
import { createQueues } from "@openlifeboat/queue";

const TICK_MS = 15_000;
const db = createDb();
const queues = createQueues();
let ticking = false;

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    for (const jobId of await dispatchDueSchedules(db)) {
      logger.info("scheduled backup created", { jobId });
      await queues.jobs.enqueueBackup(jobId, 0);
    }
  } catch (error) {
    logger.error("scheduler tick failed", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    ticking = false;
  }
}

const timer = setInterval(() => void tick(), TICK_MS);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(timer);
    void queues.close().finally(() => process.exit(0));
  });
}
logger.info("OpenLifeboat scheduler started");
void tick();
