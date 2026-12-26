import { auditEvents, type DbExecutor } from "@openlifeboat/db";

export async function recordAudit(
  db: DbExecutor,
  input: {
    organizationId: string;
    actorId?: string | null;
    action: string;
    target?: string;
    outcome: string;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  await db.insert(auditEvents).values({
    organizationId: input.organizationId,
    actorId: input.actorId ?? null,
    action: input.action,
    target: input.target,
    outcome: input.outcome,
    metadata: input.metadata ?? {},
  });
}
