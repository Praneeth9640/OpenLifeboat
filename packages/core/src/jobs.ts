import { and, desc, eq } from "drizzle-orm";
import {
  backupArtifacts,
  backupJobs,
  backupManifests,
  backupPolicies,
  integrations,
  memberships,
  notifications,
  restoreJobs,
  verificationRuns,
  type Database,
} from "@openlifeboat/db";
import { decryptSecret } from "@openlifeboat/crypto";
import { getConnector, type ResourceRef } from "@openlifeboat/connector-sdk";
import { buildManifest, validateManifest, verifyArtifactBuffer, type VerificationFinding } from "@openlifeboat/manifest";
import type { ObjectStorage } from "@openlifeboat/storage";
import { logger } from "@openlifeboat/observability";
import { ApiError, badRequest, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";

export async function enqueueBackupJob(
  db: Database,
  input: {
    organizationId: string;
    integrationId: string;
    policyId?: string;
    actorId: string;
  },
) {
  const [job] = await db
    .insert(backupJobs)
    .values({
      organizationId: input.organizationId,
      integrationId: input.integrationId,
      policyId: input.policyId,
      status: "queued",
    })
    .returning();

  await recordAudit(db, {
    organizationId: input.organizationId,
    actorId: input.actorId,
    action: "backup_job.created",
    target: job.id,
    outcome: "success",
  });

  return job;
}

export async function runBackupJob(db: Database, storage: ObjectStorage, jobId: string): Promise<void> {
  const [job] = await db.select().from(backupJobs).where(eq(backupJobs.id, jobId)).limit(1);
  if (!job) throw notFound("BACKUP_JOB_NOT_FOUND", "Backup job was not found");

  const [integration] = await db.select().from(integrations).where(eq(integrations.id, job.integrationId)).limit(1);
  if (!integration) throw notFound("INTEGRATION_NOT_FOUND", "Integration was not found");

  const connector = getConnector(integration.connectorId);
  if (!connector) throw badRequest("CONNECTOR_NOT_FOUND", "Connector is not installed");

  let policyScope: Record<string, unknown> = {};
  if (job.policyId) {
    const [policy] = await db.select().from(backupPolicies).where(eq(backupPolicies.id, job.policyId)).limit(1);
    policyScope = policy?.resourceScope ?? {};
  }

  await db
    .update(backupJobs)
    .set({ status: "running", startedAt: new Date(), progress: { stage: "starting" } })
    .where(eq(backupJobs.id, jobId));

  try {
    const secret = decryptSecret(integration.encryptedSecret);
    await storage.ensureBucket();

    const artifacts: Array<{
      relativePath: string;
      storageKey: string;
      sizeBytes: number;
      checksum: string;
      checksumAlgorithm: "sha256";
    }> = [];

    const result = await connector.backup(integration.config, secret, {
      jobId,
      resourceScope: policyScope,
      reportProgress: async (stage, detail) => {
        await db
          .update(backupJobs)
          .set({ progress: { stage, ...detail } })
          .where(eq(backupJobs.id, jobId));
      },
      writeArtifact: async (artifact) => {
        const chunks: Buffer[] = [];
        if (Buffer.isBuffer(artifact.data)) {
          chunks.push(artifact.data);
        } else {
          for await (const chunk of artifact.data) chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);
        const storageKey = `org/${job.organizationId}/jobs/${jobId}/${artifact.relativePath}`;
        const written = await storage.putObject(storageKey, buffer, artifact.contentType);
        artifacts.push({
          relativePath: artifact.relativePath,
          storageKey,
          sizeBytes: written.sizeBytes,
          checksum: written.checksum,
          checksumAlgorithm: "sha256",
        });
        return { storageKey, sizeBytes: written.sizeBytes, checksum: written.checksum };
      },
    });

    const manifestDoc = buildManifest({
      backupId: jobId,
      connectorId: connector.id,
      connectorVersion: connector.version,
      sourceIdentity: `${connector.id}:${integration.id}`,
      createdAt: new Date().toISOString(),
      resources: result.resources.map((r) => ({
        type: r.type,
        id: r.id,
        name: r.name,
        artifactPath: artifacts.find((a) => a.relativePath.includes(r.id))?.relativePath,
      })),
      artifacts,
      encryptionMetadata: { atRest: "storage-provider" },
      completionStatus: result.completionStatus,
    });

    const validation = validateManifest(manifestDoc);
    if (!validation.ok) {
      throw new ApiError("MANIFEST_INVALID", validation.errors.join("; "), 500);
    }

    const [manifest] = await db
      .insert(backupManifests)
      .values({
        jobId,
        organizationId: job.organizationId,
        schemaVersion: manifestDoc.schemaVersion,
        connectorId: connector.id,
        connectorVersion: connector.version,
        resourceIndex: manifestDoc.resources,
        checksums: Object.fromEntries(artifacts.map((a) => [a.storageKey, a.checksum])),
        completionStatus: result.completionStatus,
        verificationStatus: "pending",
      })
      .returning();

    for (const artifact of artifacts) {
      await db.insert(backupArtifacts).values({
        manifestId: manifest.id,
        storageKey: artifact.storageKey,
        sizeBytes: artifact.sizeBytes,
        checksum: artifact.checksum,
        encryptionMetadata: {},
      });
    }

    const verification = await verifyManifest(db, storage, manifest.id);
    const finalStatus =
      result.completionStatus === "partial"
        ? "partially_succeeded"
        : verification.status === "passed"
          ? "succeeded"
          : "failed";

    await db
      .update(backupJobs)
      .set({
        status: finalStatus === "failed" ? "verification_pending" : finalStatus,
        finishedAt: new Date(),
        progress: { stage: "completed", verification: verification.status },
        errorCode: verification.status === "failed" ? "VERIFICATION_FAILED" : null,
        errorMessage: verification.status === "failed" ? "Integrity verification failed" : null,
      })
      .where(eq(backupJobs.id, jobId));

    if (verification.status === "passed") {
      await db.update(backupJobs).set({ status: finalStatus }).where(eq(backupJobs.id, jobId));
    }

    await notifyOrg(
      db,
      job.organizationId,
      finalStatus === "succeeded" || finalStatus === "partially_succeeded" ? "backup.completed" : "backup.failed",
      `Backup job ${jobId}`,
      `Status: ${finalStatus}`,
    );
  } catch (error) {
    logger.error("backup job failed", {
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
    await db
      .update(backupJobs)
      .set({
        status: "failed",
        finishedAt: new Date(),
        errorCode: "BACKUP_FAILED",
        errorMessage: error instanceof Error ? error.message : "Backup failed",
      })
      .where(eq(backupJobs.id, jobId));
    await notifyOrg(db, job.organizationId, "backup.failed", `Backup job ${jobId} failed`, "See job details");
    throw error;
  }
}

export async function verifyManifest(db: Database, storage: ObjectStorage, manifestId: string) {
  const [manifest] = await db.select().from(backupManifests).where(eq(backupManifests.id, manifestId)).limit(1);
  if (!manifest) throw notFound("MANIFEST_NOT_FOUND", "Manifest was not found");

  const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, manifestId));
  const findings: VerificationFinding[] = [];

  for (const artifact of artifacts) {
    try {
      const data = await storage.getObject(artifact.storageKey);
      const matched = verifyArtifactBuffer(data, artifact.checksum);
      findings.push({
        storageKey: artifact.storageKey,
        expected: artifact.checksum,
        actual: matched ? artifact.checksum : "mismatch",
        status: matched ? "matched" : "mismatched",
      });
    } catch {
      findings.push({
        storageKey: artifact.storageKey,
        expected: artifact.checksum,
        status: "missing",
      });
    }
  }

  const status = findings.every((f) => f.status === "matched") ? "passed" : "failed";
  const [run] = await db
    .insert(verificationRuns)
    .values({
      manifestId,
      status,
      findings,
      checkedAt: new Date(),
    })
    .returning();

  await db.update(backupManifests).set({ verificationStatus: status }).where(eq(backupManifests.id, manifestId));
  return run;
}

export async function previewRestore(
  db: Database,
  input: {
    organizationId: string;
    manifestId: string;
    destination: Record<string, unknown>;
  },
) {
  const [manifest] = await db
    .select()
    .from(backupManifests)
    .where(and(eq(backupManifests.id, input.manifestId), eq(backupManifests.organizationId, input.organizationId)))
    .limit(1);
  if (!manifest) throw notFound("MANIFEST_NOT_FOUND", "Recovery point was not found");
  if (manifest.verificationStatus !== "passed") {
    throw badRequest("MANIFEST_NOT_VERIFIED", "Only verified recovery points can be restored by default");
  }

  const [job] = await db.select().from(backupJobs).where(eq(backupJobs.id, manifest.jobId)).limit(1);
  const [integration] = await db.select().from(integrations).where(eq(integrations.id, job.integrationId)).limit(1);
  const connector = getConnector(manifest.connectorId);
  if (!connector || !integration) throw badRequest("CONNECTOR_NOT_FOUND", "Connector is not available");

  const resources = (manifest.resourceIndex as ResourceRef[]) ?? [];
  const secret = decryptSecret(integration.encryptedSecret);

  if (connector.previewRestore) {
    return connector.previewRestore(integration.config, secret, resources, input.destination);
  }

  const caps = connector.getCapabilities();
  const supported: ResourceRef[] = [];
  const unsupported: Array<ResourceRef & { reason: string }> = [];
  for (const resource of resources) {
    const cap = caps.find((c) => c.resourceType === resource.type);
    if (cap?.restore) supported.push(resource);
    else unsupported.push({ ...resource, reason: "Restore not declared for this resource type" });
  }
  return {
    supported,
    unsupported,
    warnings: unsupported.length ? ["Some resources cannot be restored"] : [],
    destructive: Boolean(input.destination.overwrite),
  };
}

export async function createRestoreJob(
  db: Database,
  input: {
    organizationId: string;
    manifestId: string;
    actorId: string;
    scope: Record<string, unknown>;
    destination: Record<string, unknown>;
    confirmation: string;
  },
) {
  if (input.confirmation !== "RESTORE") {
    throw badRequest("CONFIRMATION_REQUIRED", "Type RESTORE to confirm this restore operation");
  }

  const preview = await previewRestore(db, {
    organizationId: input.organizationId,
    manifestId: input.manifestId,
    destination: input.destination,
  });

  if (preview.supported.length === 0) {
    throw badRequest("RESTORE_UNSUPPORTED", "No supported resources to restore");
  }

  if (preview.destructive && input.destination.overwriteConfirmed !== true) {
    throw badRequest("OVERWRITE_CONFIRMATION_REQUIRED", "Destructive restore requires overwriteConfirmed=true");
  }

  const [restore] = await db
    .insert(restoreJobs)
    .values({
      organizationId: input.organizationId,
      manifestId: input.manifestId,
      requestedBy: input.actorId,
      scope: input.scope,
      destination: input.destination,
      status: "queued",
      confirmationToken: input.confirmation,
    })
    .returning();

  await recordAudit(db, {
    organizationId: input.organizationId,
    actorId: input.actorId,
    action: "restore.created",
    target: restore.id,
    outcome: "success",
    metadata: { manifestId: input.manifestId },
  });

  return restore;
}

export async function runRestoreJob(db: Database, storage: ObjectStorage, restoreId: string): Promise<void> {
  const [restore] = await db.select().from(restoreJobs).where(eq(restoreJobs.id, restoreId)).limit(1);
  if (!restore) throw notFound("RESTORE_NOT_FOUND", "Restore job was not found");

  const [manifest] = await db.select().from(backupManifests).where(eq(backupManifests.id, restore.manifestId)).limit(1);
  const [backupJob] = await db.select().from(backupJobs).where(eq(backupJobs.id, manifest.jobId)).limit(1);
  const [integration] = await db.select().from(integrations).where(eq(integrations.id, backupJob.integrationId)).limit(1);
  const connector = getConnector(manifest.connectorId);
  if (!connector?.restore || !integration) {
    await db
      .update(restoreJobs)
      .set({
        status: "failed",
        result: { error: "Restore not supported by connector" },
        finishedAt: new Date(),
      })
      .where(eq(restoreJobs.id, restoreId));
    return;
  }

  await db.update(restoreJobs).set({ status: "running" }).where(eq(restoreJobs.id, restoreId));

  try {
    const secret = decryptSecret(integration.encryptedSecret);
    const resources = ((restore.scope.resources as ResourceRef[]) ?? (manifest.resourceIndex as ResourceRef[])) || [];
    const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, manifest.id));

    const result = await connector.restore(
      integration.config,
      secret,
      {
        jobId: restoreId,
        scope: restore.scope,
        destination: restore.destination,
        readArtifact: async (relativePath) => {
          const artifact = artifacts.find((a) => a.storageKey.endsWith(`/${relativePath}`) || a.storageKey.includes(relativePath));
          if (!artifact) throw new Error(`Artifact not found: ${relativePath}`);
          return storage.getObject(artifact.storageKey);
        },
      },
      resources,
    );

    await db
      .update(restoreJobs)
      .set({
        status: result.failed.length ? "partially_succeeded" : "succeeded",
        result,
        finishedAt: new Date(),
      })
      .where(eq(restoreJobs.id, restoreId));

    await notifyOrg(
      db,
      restore.organizationId,
      "restore.completed",
      `Restore ${restoreId}`,
      `Succeeded: ${result.succeeded.length}, failed: ${result.failed.length}`,
    );
  } catch (error) {
    await db
      .update(restoreJobs)
      .set({
        status: "failed",
        result: { error: error instanceof Error ? error.message : "Restore failed" },
        finishedAt: new Date(),
      })
      .where(eq(restoreJobs.id, restoreId));
    await notifyOrg(db, restore.organizationId, "restore.failed", `Restore ${restoreId} failed`, "See restore details");
    throw error;
  }
}

export async function listRecoveryPoints(db: Database, organizationId: string) {
  return db
    .select()
    .from(backupManifests)
    .where(eq(backupManifests.organizationId, organizationId))
    .orderBy(desc(backupManifests.createdAt));
}

async function notifyOrg(db: Database, organizationId: string, eventType: string, title: string, body: string) {
  const members = await db.select().from(memberships).where(eq(memberships.organizationId, organizationId));
  for (const member of members) {
    await db.insert(notifications).values({
      recipientId: member.userId,
      organizationId,
      eventType,
      title,
      body,
      status: "unread",
    });
  }
}
