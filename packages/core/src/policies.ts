import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { CronExpressionParser } from "cron-parser";
import { backupJobs, backupPolicies, integrations, type Database } from "@openlifeboat/db";
import { logger } from "@openlifeboat/observability";
import { badRequest, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";
import { findIntegration } from "./integrations.js";
import { insertBackupJob } from "./jobs.js";

type Actor = { organizationId: string; actorId: string };

/** The latest time at or before `now` when the schedule was due. Schedules are evaluated in UTC. */
export function previousOccurrence(cron: string, now: Date): Date {
  return CronExpressionParser.parse(cron, { currentDate: new Date(now.getTime() + 1), tz: "UTC" }).prev().toDate();
}

export function assertValidCron(cron: string): void {
  try {
    if (cron.trim().split(/\s+/).length !== 5) throw new Error("expected five fields");
    previousOccurrence(cron, new Date());
  } catch {
    throw badRequest("SCHEDULE_INVALID", "The schedule must be a five-field cron expression, such as 0 2 * * *");
  }
}

export async function listPolicies(db: Database, organizationId: string) {
  return db.select().from(backupPolicies).where(eq(backupPolicies.organizationId, organizationId));
}

export async function createPolicy(
  db: Database,
  input: Actor & {
    integrationId: string;
    name: string;
    resourceScope: Record<string, unknown>;
    scheduleCron?: string | null;
    retentionDays: number;
    drillAfterBackup?: boolean;
  },
) {
  await findIntegration(db, input.organizationId, input.integrationId);
  if (input.scheduleCron) assertValidCron(input.scheduleCron);
  return db.transaction(async (tx) => {
    const [policy] = await tx
      .insert(backupPolicies)
      .values({
        organizationId: input.organizationId,
        integrationId: input.integrationId,
        name: input.name,
        resourceScope: input.resourceScope,
        scheduleCron: input.scheduleCron || null,
        retentionDays: input.retentionDays,
        drillAfterBackup: input.drillAfterBackup ?? false,
        lastScheduledAt: new Date(),
      })
      .returning();
    await recordAudit(tx, {
      ...input,
      action: "backup_policy.created",
      target: policy.id,
      outcome: "success",
      metadata: { scheduleCron: policy.scheduleCron, retentionDays: policy.retentionDays },
    });
    return policy;
  });
}

export async function updatePolicy(
  db: Database,
  input: Actor & {
    id: string;
    changes: {
      name?: string;
      resourceScope?: Record<string, unknown>;
      scheduleCron?: string | null;
      retentionDays?: number;
      paused?: boolean;
      drillAfterBackup?: boolean;
    };
  },
) {
  const { changes } = input;
  if (changes.scheduleCron) assertValidCron(changes.scheduleCron);
  const [current] = await db
    .select()
    .from(backupPolicies)
    .where(and(eq(backupPolicies.id, input.id), eq(backupPolicies.organizationId, input.organizationId)))
    .limit(1);
  if (!current) throw notFound("BACKUP_POLICY_NOT_FOUND", "Backup policy was not found");
  if (changes.paused === false) await findIntegration(db, input.organizationId, current.integrationId);

  // Resuming or rescheduling starts from now, so runs missed while paused are not made up.
  const restartClock = changes.paused === false || changes.scheduleCron !== undefined;
  return db.transaction(async (tx) => {
    const [policy] = await tx
      .update(backupPolicies)
      .set({ ...changes, ...(restartClock ? { lastScheduledAt: new Date() } : {}) })
      .where(eq(backupPolicies.id, current.id))
      .returning();
    await recordAudit(tx, {
      ...input,
      action: "backup_policy.updated",
      target: policy.id,
      outcome: "success",
      metadata: { ...changes },
    });
    return policy;
  });
}

/**
 * Creates a job for every policy that is due and returns the job ids to enqueue. The claimed
 * occurrence is stored with the job in one transaction, so a restart or a second scheduler
 * neither repeats nor loses a run. Several missed runs collapse into one.
 */
export async function dispatchDueSchedules(db: Database, now = new Date()): Promise<string[]> {
  const policies = await db
    .select({ policy: backupPolicies })
    .from(backupPolicies)
    .innerJoin(integrations, eq(integrations.id, backupPolicies.integrationId))
    .where(
      and(eq(backupPolicies.paused, false), isNotNull(backupPolicies.scheduleCron), ne(integrations.status, "deleted")),
    );

  const jobIds: string[] = [];
  for (const { policy } of policies) {
    try {
      const due = previousOccurrence(policy.scheduleCron!, now);
      if (due <= (policy.lastScheduledAt ?? policy.createdAt)) continue;
      const jobId = await db.transaction(async (tx) => {
        const [claimed] = await tx
          .update(backupPolicies)
          .set({ lastScheduledAt: due })
          .where(
            and(
              eq(backupPolicies.id, policy.id),
              eq(backupPolicies.paused, false),
              policy.lastScheduledAt
                ? eq(backupPolicies.lastScheduledAt, policy.lastScheduledAt)
                : isNull(backupPolicies.lastScheduledAt),
            ),
          )
          .returning({ id: backupPolicies.id });
        if (!claimed) return null;
        const [active] = await tx
          .select({ id: backupJobs.id })
          .from(backupJobs)
          .where(
            and(
              eq(backupJobs.policyId, policy.id),
              inArray(backupJobs.status, ["queued", "running", "verification_pending"]),
            ),
          )
          .limit(1);
        if (active) {
          logger.warn("scheduled backup skipped: the previous run is still active", { policyId: policy.id, jobId: active.id });
          return null;
        }
        const job = await insertBackupJob(tx, {
          organizationId: policy.organizationId,
          integrationId: policy.integrationId,
          policyId: policy.id,
          actorId: null,
          trigger: "scheduled",
        });
        return job.id;
      });
      if (jobId) jobIds.push(jobId);
    } catch (error) {
      logger.error("could not dispatch a scheduled backup", {
        policyId: policy.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return jobIds;
}
