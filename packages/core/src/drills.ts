import { and, desc, eq, isNull } from "drizzle-orm";
import {
  backupArtifacts,
  backupJobs,
  backupManifests,
  backupPolicies,
  recoveryDrills,
  type Database,
  type DbExecutor,
} from "@openlifeboat/db";
import { ConnectorError, getConnector, type DrillCheck, type ResourceRef } from "@openlifeboat/connector-sdk";
import type { ObjectStorage } from "@openlifeboat/storage";
import { logger } from "@openlifeboat/observability";
import { ApiError, badRequest, conflict, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";
import { HEARTBEAT_INTERVAL_MS, safeErrorMessage } from "./jobs.js";
import { notifyOrg } from "./notify.js";
import { readVerified } from "./recovery-points.js";

async function insertDrill(
  db: DbExecutor,
  input: { organizationId: string; manifestId: string; actorId: string | null },
) {
  const [drill] = await db
    .insert(recoveryDrills)
    .values({ organizationId: input.organizationId, manifestId: input.manifestId, requestedBy: input.actorId })
    .onConflictDoNothing()
    .returning();
  if (!drill) return null;
  await recordAudit(db, {
    organizationId: input.organizationId,
    actorId: input.actorId,
    action: "recovery_drill.created",
    target: drill.id,
    outcome: "success",
    metadata: { manifestId: input.manifestId },
  });
  return drill;
}

/** Queues a test restore of a recovery point into the connector's isolated target. */
export async function createDrill(db: Database, input: { organizationId: string; manifestId: string; actorId: string }) {
  return db.transaction(async (tx) => {
    // Retention takes the same lock, so the recovery point cannot expire in between.
    const [manifest] = await tx
      .select()
      .from(backupManifests)
      .where(
        and(
          eq(backupManifests.id, input.manifestId),
          eq(backupManifests.organizationId, input.organizationId),
          isNull(backupManifests.expiredAt),
        ),
      )
      .for("update");
    if (!manifest) throw notFound("MANIFEST_NOT_FOUND", "Recovery point was not found");
    if (manifest.verificationStatus !== "passed") {
      throw badRequest("MANIFEST_NOT_VERIFIED", "Only verified recovery points can be tested");
    }
    const connector = getConnector(manifest.connectorId);
    if (!connector?.drill) throw badRequest("DRILL_UNSUPPORTED", "This connector does not support recovery drills");
    const blocker = connector.drillBlocker?.();
    if (blocker) throw badRequest("DRILL_NOT_CONFIGURED", blocker);
    const drill = await insertDrill(tx, input);
    if (!drill) throw conflict("DRILL_ACTIVE", "A drill of this recovery point is already queued or running");
    return drill;
  });
}

/** Queues the drill that a policy asks for after a successful backup. Returns its id, if any. */
export async function createPolicyDrill(db: Database, jobId: string): Promise<string | null> {
  const [row] = await db
    .select({ manifest: backupManifests })
    .from(backupJobs)
    .innerJoin(backupPolicies, eq(backupPolicies.id, backupJobs.policyId))
    .innerJoin(backupManifests, eq(backupManifests.jobId, backupJobs.id))
    .where(
      and(
        eq(backupJobs.id, jobId),
        eq(backupPolicies.drillAfterBackup, true),
        eq(backupManifests.verificationStatus, "passed"),
        isNull(backupManifests.expiredAt),
      ),
    )
    .limit(1);
  if (!row || !getConnector(row.manifest.connectorId)?.drill) return null;
  const drill = await insertDrill(db, {
    organizationId: row.manifest.organizationId,
    manifestId: row.manifest.id,
    actorId: null,
  });
  return drill?.id ?? null;
}

export async function listDrills(db: Database, organizationId: string, manifestId: string) {
  return db
    .select()
    .from(recoveryDrills)
    .where(and(eq(recoveryDrills.organizationId, organizationId), eq(recoveryDrills.manifestId, manifestId)))
    .orderBy(desc(recoveryDrills.createdAt))
    .limit(50);
}

/** `failed` means the backup did not restore. `error` means the test could not be carried out. */
function drillOutcome(error: unknown): "failed" | "error" {
  if (error instanceof ConnectorError) return error.errorClass === "fatal" ? "failed" : "error";
  if (error instanceof ApiError) return error.code.startsWith("ARTIFACT_") ? "failed" : "error";
  return "error";
}

export async function runDrill(db: Database, storage: ObjectStorage, drillId: string): Promise<void> {
  const now = new Date();
  const [drill] = await db
    .update(recoveryDrills)
    .set({ status: "running", startedAt: now, heartbeatAt: now })
    .where(and(eq(recoveryDrills.id, drillId), eq(recoveryDrills.status, "queued")))
    .returning();
  if (!drill) return;
  const running = and(eq(recoveryDrills.id, drillId), eq(recoveryDrills.status, "running"));
  const timer = setInterval(() => {
    db.update(recoveryDrills)
      .set({ heartbeatAt: new Date() })
      .where(running)
      .catch((error) => logger.warn("heartbeat failed", { drillId, error: safeErrorMessage(error, "unknown") }));
  }, HEARTBEAT_INTERVAL_MS);

  let status: "passed" | "failed" | "error";
  let checks: DrillCheck[] = [];
  let message: string | null = null;
  try {
    const [manifest] = await db.select().from(backupManifests).where(eq(backupManifests.id, drill.manifestId)).limit(1);
    const connector = manifest && getConnector(manifest.connectorId);
    if (!connector?.drill) throw new Error("This connector does not support recovery drills");
    const blocker = connector.drillBlocker?.();
    if (blocker) throw new Error(blocker);
    const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, manifest.id));
    checks = await connector.drill({
      drillId,
      resources: manifest.resourceIndex as ResourceRef[],
      readArtifact: async (relativePath) => {
        const artifact = artifacts.find((a) => a.relativePath === relativePath);
        if (!artifact) throw new ConnectorError(`The backup has no ${relativePath}`, "fatal");
        return readVerified(storage, artifact.storageKey, artifact.checksum);
      },
    });
    status = checks.length > 0 && checks.every((c) => c.ok) ? "passed" : "failed";
    if (status === "failed") message = checks.length ? "The restored data does not match the backup" : "Nothing was checked";
  } catch (error) {
    status = drillOutcome(error);
    message = safeErrorMessage(error, "The drill failed");
    logger.error("recovery drill did not pass", { drillId, status, error: message });
  } finally {
    clearInterval(timer);
  }

  const [settled] = await db
    .update(recoveryDrills)
    .set({ status, checks, message, finishedAt: new Date() })
    .where(running)
    .returning({ id: recoveryDrills.id });
  if (!settled) return;
  await recordAudit(db, {
    organizationId: drill.organizationId,
    actorId: drill.requestedBy,
    action: "recovery_drill.finished",
    target: drillId,
    outcome: status === "passed" ? "success" : "failure",
    metadata: { status, manifestId: drill.manifestId },
  });
  if (status !== "passed") {
    const title = status === "failed" ? "A backup did not restore" : "A recovery drill could not run";
    await notifyOrg(db, drill.organizationId, `recovery_drill.${status}`, title, message ?? "See the drill report");
  }
}
