import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { backupArtifacts, backupJobs, backupManifests, integrations, type Database } from "@openlifeboat/db";
import { getConnector } from "@openlifeboat/connector-sdk";
import type { ObjectStorage } from "@openlifeboat/storage";
import { openArtifact, readArtifact } from "./artifacts.js";
import { badRequest, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";

type Actor = { organizationId: string; actorId: string };

export async function listRecoveryPoints(db: Database, organizationId: string, page = { limit: 100, offset: 0 }) {
  return db
    .select({
      id: backupManifests.id,
      jobId: backupManifests.jobId,
      connectorId: backupManifests.connectorId,
      connectorVersion: backupManifests.connectorVersion,
      schemaVersion: backupManifests.schemaVersion,
      integrationName: integrations.displayName,
      resourceIndex: backupManifests.resourceIndex,
      completionStatus: backupManifests.completionStatus,
      verificationStatus: backupManifests.verificationStatus,
      protected: backupManifests.protected,
      createdAt: backupManifests.createdAt,
      lastDrill: sql<{ status: string; finishedAt: string | null } | null>`(
        select json_build_object('status', d.status, 'finishedAt', d.finished_at)
        from recovery_drills d where d.manifest_id = "backup_manifests"."id"
        order by d.created_at desc limit 1)`,
    })
    .from(backupManifests)
    .innerJoin(backupJobs, eq(backupJobs.id, backupManifests.jobId))
    .innerJoin(integrations, eq(integrations.id, backupJobs.integrationId))
    .where(and(eq(backupManifests.organizationId, organizationId), isNull(backupManifests.expiredAt)))
    .orderBy(desc(backupManifests.createdAt), desc(backupManifests.id))
    .limit(page.limit)
    .offset(page.offset);
}

async function findManifest(db: Database, organizationId: string, id: string) {
  const [manifest] = await db
    .select()
    .from(backupManifests)
    .where(
      and(
        eq(backupManifests.id, id),
        eq(backupManifests.organizationId, organizationId),
        isNull(backupManifests.expiredAt),
      ),
    )
    .limit(1);
  if (!manifest) throw notFound("MANIFEST_NOT_FOUND", "Recovery point was not found");
  return manifest;
}

export async function getRecoveryPoint(db: Database, organizationId: string, id: string) {
  const { documentKey: _documentKey, checksums: _checksums, encryptionMetadata, ...recoveryPoint } = await findManifest(
    db,
    organizationId,
    id,
  );
  const rows = await db
    .select({
      id: backupArtifacts.id,
      relativePath: backupArtifacts.relativePath,
      sizeBytes: backupArtifacts.sizeBytes,
      checksum: backupArtifacts.checksum,
      encryption: backupArtifacts.encryptionMetadata,
    })
    .from(backupArtifacts)
    .where(eq(backupArtifacts.manifestId, id))
    .orderBy(backupArtifacts.relativePath);
  // `checksum` is the SHA-256 of the file as downloaded.
  const artifacts = rows.map(({ checksum, encryption, ...artifact }) => ({
    ...artifact,
    checksum: String(encryption.contentChecksum ?? checksum),
  }));
  return { ...recoveryPoint, encrypted: Boolean(encryptionMetadata.format), artifacts };
}

/** Protected recovery points are never removed by retention. */
export async function setRecoveryPointProtection(db: Database, input: Actor & { id: string; protected: boolean }) {
  await findManifest(db, input.organizationId, input.id);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(backupManifests)
      .set({ protected: input.protected })
      .where(and(eq(backupManifests.id, input.id), isNull(backupManifests.expiredAt)))
      .returning({ id: backupManifests.id, protected: backupManifests.protected });
    if (!row) throw notFound("MANIFEST_NOT_FOUND", "Recovery point was not found");
    await recordAudit(tx, {
      ...input,
      action: input.protected ? "recovery_point.protected" : "recovery_point.unprotected",
      target: input.id,
      outcome: "success",
    });
    return row;
  });
}

/** Waits for the first chunk, so that a missing or small damaged artifact is an error response, not a broken download. */
async function started(source: AsyncGenerator<Uint8Array>): Promise<AsyncIterable<Uint8Array>> {
  const first = await source.next();
  return (async function* () {
    try {
      if (!first.done) yield first.value;
      yield* source;
    } finally {
      await source.return(undefined);
    }
  })();
}

export type Download = { fileName: string; data: Buffer | AsyncIterable<Uint8Array>; sizeBytes: number };

/** Opens the manifest (no `artifactId`) or one artifact, decrypted and checked against its recorded checksum. */
export async function exportFromRecoveryPoint(
  db: Database,
  storage: ObjectStorage,
  input: Actor & { id: string; artifactId?: string },
): Promise<Download> {
  const manifest = await findManifest(db, input.organizationId, input.id);
  if (!getConnector(manifest.connectorId)?.getCapabilities().some((c) => c.export)) {
    throw badRequest("EXPORT_UNSUPPORTED", "This connector does not support export");
  }

  let result: Download;
  if (input.artifactId) {
    const [artifact] = await db
      .select()
      .from(backupArtifacts)
      .where(and(eq(backupArtifacts.id, input.artifactId), eq(backupArtifacts.manifestId, manifest.id)))
      .limit(1);
    if (!artifact) throw notFound("ARTIFACT_NOT_FOUND", "Artifact was not found");
    result = {
      fileName: artifact.relativePath.replaceAll("/", "__"),
      data: await started(openArtifact(storage, { ...artifact, encryption: artifact.encryptionMetadata })),
      sizeBytes: artifact.sizeBytes,
    };
  } else {
    if (!manifest.documentKey) {
      throw notFound("MANIFEST_DOCUMENT_NOT_FOUND", "This backup predates stored manifest documents");
    }
    const data = await readArtifact(storage, {
      storageKey: manifest.documentKey,
      checksum: manifest.checksums[manifest.documentKey] ?? "",
      encryption: manifest.encryptionMetadata,
    });
    result = { fileName: `manifest-${manifest.id}.json`, data, sizeBytes: data.length };
  }
  await recordAudit(db, {
    ...input,
    action: "recovery_point.exported",
    target: manifest.id,
    outcome: "success",
    metadata: { artifactId: input.artifactId ?? "manifest" },
  });
  return result;
}
