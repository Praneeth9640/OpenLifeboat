import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  backupArtifacts,
  backupJobs,
  backupManifests,
  integrations,
  restoreJobs,
  type Database,
} from "@openlifeboat/db";
import { decryptSecret, encryptSecret } from "@openlifeboat/crypto";
import { getConnector, type ResourceRef, type RestorePreview, type RestoreResult } from "@openlifeboat/connector-sdk";
import { isSupportedSchemaVersion } from "@openlifeboat/manifest";
import type { ObjectStorage } from "@openlifeboat/storage";
import { logger, redactObject } from "@openlifeboat/observability";
import { artifactReader } from "./artifacts.js";
import { badRequest, conflict, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";
import { integrationSecret } from "./integrations.js";
import { HEARTBEAT_INTERVAL_MS, safeErrorMessage } from "./jobs.js";
import { notifyOrg } from "./notify.js";

export type RestoreScope = { resources?: Array<{ type: string; id: string }> };

/** Everything about a restore that is safe to return. The full destination stays encrypted. */
const publicColumns = {
  id: restoreJobs.id,
  manifestId: restoreJobs.manifestId,
  requestedBy: restoreJobs.requestedBy,
  scope: restoreJobs.scope,
  destination: restoreJobs.destination,
  status: restoreJobs.status,
  result: restoreJobs.result,
  createdAt: restoreJobs.createdAt,
  finishedAt: restoreJobs.finishedAt,
};

function selectResources(index: unknown[], scope: RestoreScope): ResourceRef[] {
  const all = index as ResourceRef[];
  if (!scope.resources) return all;
  return scope.resources.map((wanted) => {
    const match = all.find((r) => r.type === wanted.type && r.id === wanted.id);
    if (!match) throw badRequest("RESOURCE_NOT_IN_BACKUP", `${wanted.type} ${wanted.id} is not in this recovery point`);
    return match;
  });
}

export async function previewRestore(
  db: Database,
  input: { organizationId: string; manifestId: string; scope: RestoreScope; destination: Record<string, unknown> },
) {
  const [row] = await db
    .select({ manifest: backupManifests, integration: integrations })
    .from(backupManifests)
    .innerJoin(backupJobs, eq(backupJobs.id, backupManifests.jobId))
    .innerJoin(integrations, eq(integrations.id, backupJobs.integrationId))
    .where(
      and(
        eq(backupManifests.id, input.manifestId),
        eq(backupManifests.organizationId, input.organizationId),
        isNull(backupManifests.expiredAt),
      ),
    )
    .limit(1);
  if (!row) throw notFound("MANIFEST_NOT_FOUND", "Recovery point was not found");
  const { manifest, integration } = row;
  if (manifest.verificationStatus !== "passed") {
    throw badRequest("MANIFEST_NOT_VERIFIED", "Only verified recovery points can be restored");
  }
  if (!isSupportedSchemaVersion(manifest.schemaVersion)) {
    throw badRequest("MANIFEST_INCOMPATIBLE", `Manifest schema ${manifest.schemaVersion} is not supported by this version`);
  }
  const connector = getConnector(manifest.connectorId);
  if (!connector) throw badRequest("CONNECTOR_NOT_FOUND", "Connector is not installed");

  // Declared capabilities decide what may be restored; a connector preview can only narrow that.
  const caps = new Map(connector.getCapabilities().map((c) => [c.resourceType, c]));
  const resources = selectResources(manifest.resourceIndex, input.scope);
  const restorable = connector.restore ? resources.filter((r) => caps.get(r.type)?.restore) : [];
  const undeclared = resources
    .filter((r) => !restorable.includes(r))
    .map((r) => ({ ...r, reason: "The connector does not support restoring this resource type" }));

  let preview: RestorePreview = {
    supported: restorable,
    unsupported: [],
    warnings: [],
    destructive: Boolean(input.destination.overwrite),
  };
  if (connector.previewRestore && restorable.length) {
    preview = await connector.previewRestore(
      integration.config,
      integrationSecret(integration),
      restorable,
      input.destination,
    );
  }
  return {
    ...preview,
    blockers: preview.blockers ?? [],
    unsupported: [...undeclared, ...preview.unsupported],
    warnings: [
      ...(manifest.completionStatus === "partial" ? ["This is a partial backup. Some resources were not captured."] : []),
      ...preview.warnings,
    ],
    limitations: [...new Set(restorable.flatMap((r) => caps.get(r.type)?.limitations ?? []))],
    recoveryPoint: {
      id: manifest.id,
      createdAt: manifest.createdAt,
      connectorId: manifest.connectorId,
      connectorVersion: manifest.connectorVersion,
      completionStatus: manifest.completionStatus,
    },
    destination: redactObject(input.destination),
  };
}

export async function createRestoreJob(
  db: Database,
  input: {
    organizationId: string;
    manifestId: string;
    actorId: string;
    scope: RestoreScope;
    destination: Record<string, unknown>;
    confirmation: string;
  },
) {
  if (input.confirmation !== "RESTORE") {
    throw badRequest("CONFIRMATION_REQUIRED", "Type RESTORE to confirm this restore operation");
  }
  const preview = await previewRestore(db, input);
  if (!preview.supported.length) throw badRequest("RESTORE_UNSUPPORTED", "No supported resources to restore");
  if (preview.blockers.length) throw badRequest("RESTORE_BLOCKED", preview.blockers.join("; "));
  if (preview.destructive && input.destination.overwriteConfirmed !== true) {
    throw badRequest("OVERWRITE_CONFIRMATION_REQUIRED", "Destructive restore requires overwriteConfirmed=true");
  }

  return db.transaction(async (tx) => {
    // Retention locks the same row, so a recovery point cannot expire while a restore is being created.
    const [manifest] = await tx
      .select({ expiredAt: backupManifests.expiredAt, verificationStatus: backupManifests.verificationStatus })
      .from(backupManifests)
      .where(eq(backupManifests.id, input.manifestId))
      .for("update");
    if (!manifest || manifest.expiredAt || manifest.verificationStatus !== "passed") {
      throw conflict("RECOVERY_POINT_CHANGED", "This recovery point is no longer available");
    }
    const [restore] = await tx
      .insert(restoreJobs)
      .values({
        organizationId: input.organizationId,
        manifestId: input.manifestId,
        requestedBy: input.actorId,
        scope: { resources: preview.supported.map(({ type, id }) => ({ type, id })) },
        destination: preview.destination,
        encryptedDestination: encryptSecret(JSON.stringify(input.destination)),
      })
      .returning(publicColumns);
    await recordAudit(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      action: "restore.created",
      target: restore.id,
      outcome: "success",
      metadata: { manifestId: input.manifestId, destructive: preview.destructive },
    });
    return restore;
  });
}

export async function listRestores(db: Database, organizationId: string, page = { limit: 100, offset: 0 }) {
  return db
    .select(publicColumns)
    .from(restoreJobs)
    .where(eq(restoreJobs.organizationId, organizationId))
    .orderBy(desc(restoreJobs.createdAt), desc(restoreJobs.id))
    .limit(page.limit)
    .offset(page.offset);
}

export async function getRestore(db: Database, organizationId: string, id: string) {
  const [restore] = await db
    .select(publicColumns)
    .from(restoreJobs)
    .where(and(eq(restoreJobs.id, id), eq(restoreJobs.organizationId, organizationId)))
    .limit(1);
  if (!restore) throw notFound("RESTORE_NOT_FOUND", "Restore job was not found");
  return restore;
}

function restoreStatus(result: RestoreResult) {
  if (!result.succeeded.length || result.validationStatus === "failed") return "failed" as const;
  return result.failed.length || result.skipped.length ? ("partially_succeeded" as const) : ("succeeded" as const);
}

/** Runs a queued restore once. A restore is never retried automatically: it may have changed the destination. */
export async function runRestoreJob(db: Database, storage: ObjectStorage, restoreId: string): Promise<void> {
  const [restore] = await db
    .update(restoreJobs)
    .set({ status: "running", heartbeatAt: new Date() })
    .where(and(eq(restoreJobs.id, restoreId), eq(restoreJobs.status, "queued")))
    .returning();
  if (!restore) return;
  const timer = setInterval(() => {
    db.update(restoreJobs)
      .set({ heartbeatAt: new Date() })
      .where(and(eq(restoreJobs.id, restoreId), eq(restoreJobs.status, "running")))
      .catch((error) => logger.warn("heartbeat failed", { restoreId, error: safeErrorMessage(error, "unknown") }));
  }, HEARTBEAT_INTERVAL_MS);

  let status: "succeeded" | "partially_succeeded" | "failed";
  let result: Record<string, unknown>;
  try {
    const [row] = await db
      .select({ manifest: backupManifests, integration: integrations })
      .from(backupManifests)
      .innerJoin(backupJobs, eq(backupJobs.id, backupManifests.jobId))
      .innerJoin(integrations, eq(integrations.id, backupJobs.integrationId))
      .where(eq(backupManifests.id, restore.manifestId))
      .limit(1);
    const connector = row && getConnector(row.manifest.connectorId);
    if (!connector?.restore) throw new Error("Restore is not supported by this connector");
    const caps = connector.getCapabilities();
    const resources = selectResources(row.manifest.resourceIndex, restore.scope as RestoreScope);
    if (!resources.length || resources.some((r) => !caps.find((c) => c.resourceType === r.type)?.restore)) {
      throw new Error("The scope contains a resource type that cannot be restored");
    }
    if (!restore.encryptedDestination) throw new Error("The restore destination is no longer available");
    const destination = JSON.parse(decryptSecret(restore.encryptedDestination)) as Record<string, unknown>;
    const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, row.manifest.id));

    const outcome = await connector.restore(
      row.integration.config,
      integrationSecret(row.integration),
      {
        jobId: restoreId,
        scope: restore.scope,
        destination,
        ...artifactReader(storage, artifacts, (path) => new Error(`Artifact not found: ${path}`)),
      },
      resources,
    );
    status = restoreStatus(outcome);
    result = { ...outcome, failed: outcome.failed.map((f) => ({ ...f, error: safeErrorMessage(new Error(f.error), "failed") })) };
  } catch (error) {
    status = "failed";
    result = { error: safeErrorMessage(error, "Restore failed"), validationStatus: "unknown" };
    logger.error("restore failed", { restoreId, error: result.error });
  } finally {
    clearInterval(timer);
  }

  const [settled] = await db
    .update(restoreJobs)
    .set({ status, result, finishedAt: new Date(), encryptedDestination: null })
    .where(and(eq(restoreJobs.id, restoreId), eq(restoreJobs.status, "running")))
    .returning({ id: restoreJobs.id });
  if (!settled) return;
  await recordAudit(db, {
    organizationId: restore.organizationId,
    actorId: restore.requestedBy,
    action: "restore.finished",
    target: restoreId,
    outcome: status === "failed" ? "failure" : "success",
    metadata: { status },
  });
  await notifyOrg(
    db,
    restore.organizationId,
    status === "failed" ? "restore.failed" : status === "partially_succeeded" ? "restore.partial" : "restore.completed",
    status === "failed" ? "A restore failed" : status === "partially_succeeded" ? "A restore is incomplete" : "A restore succeeded",
    `${result.error ? `${String(result.error)}\n` : ""}Restore ${restoreId}`,
  );
}

export const activeRestore = inArray(restoreJobs.status, ["queued", "running"]);
