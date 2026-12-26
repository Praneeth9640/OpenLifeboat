import { and, desc, eq, gte, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import {
  backupArtifacts,
  backupJobs,
  backupManifests,
  backupPolicies,
  integrations,
  verificationRuns,
  type Database,
  type DbExecutor,
} from "@openlifeboat/db";
import { ConnectorError, getConnector } from "@openlifeboat/connector-sdk";
import {
  buildManifest,
  validateManifest,
  type BackupManifestDocument,
  type VerificationFinding,
} from "@openlifeboat/manifest";
import type { ObjectStorage } from "@openlifeboat/storage";
import { logger, redactText } from "@openlifeboat/observability";
import { artifactKeyId, ENCRYPTION_FORMAT } from "@openlifeboat/crypto";
import { checkStored, readArtifact, StorageUnavailable, storeEncrypted } from "./artifacts.js";
import { ApiError, badRequest, conflict, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";
import { findIntegration, integrationSecret } from "./integrations.js";
import { notifyOrg } from "./notify.js";

export const MAX_BACKUP_ATTEMPTS = 3;
export const HEARTBEAT_INTERVAL_MS = 5_000;
/** Marks stored objects that need the encryption key, for people who look into the storage. */
const ENCRYPTED_SUFFIX = ".enc";
const BASE_RETRY_DELAY_MS = 5_000;
const MAX_RETRY_DELAY_MS = 60 * 60 * 1000;

export type BackupJob = typeof backupJobs.$inferSelect;
export type JobStatus = BackupJob["status"];

export type BackupOutcome =
  /** Another worker owns the job, or it is no longer queued. Nothing was done. */
  | { status: "skipped" }
  /** A transient error. The job is queued again and must be enqueued after `delayMs`. */
  | { status: "retry"; delayMs: number; attempt: number }
  | { status: JobStatus };

class JobCancelled extends Error {}
class OwnershipLost extends Error {}

/** Queue message id. The attempt is part of it, so enqueueing the same attempt twice is harmless. */
export function backupMessageId(jobId: string, attempt: number): string {
  return `${jobId}-${attempt}`;
}

export function safeErrorMessage(error: unknown, fallback: string): string {
  return redactText(error instanceof Error && error.message ? error.message : fallback).slice(0, 500);
}

export async function insertBackupJob(
  db: DbExecutor,
  input: {
    organizationId: string;
    integrationId: string;
    policyId?: string | null;
    actorId: string | null;
    trigger: "manual" | "scheduled";
    retryOf?: string;
  },
): Promise<BackupJob> {
  const [job] = await db
    .insert(backupJobs)
    .values({
      organizationId: input.organizationId,
      integrationId: input.integrationId,
      policyId: input.policyId ?? null,
      trigger: input.trigger,
      progress: input.retryOf ? { stage: "queued", retryOf: input.retryOf } : { stage: "queued" },
    })
    .returning();
  await recordAudit(db, {
    organizationId: input.organizationId,
    actorId: input.actorId,
    action: "backup_job.created",
    target: job.id,
    outcome: "success",
    metadata: { trigger: input.trigger, ...(input.retryOf ? { retryOf: input.retryOf } : {}) },
  });
  return job;
}

export async function enqueueBackupJob(
  db: Database,
  input: { organizationId: string; integrationId: string; policyId?: string | null; actorId: string; retryOf?: string },
): Promise<BackupJob> {
  return db.transaction(async (tx) => {
    // Shares the lock that integration deletion takes exclusively, then checks the current state.
    await tx
      .select({ id: integrations.id })
      .from(integrations)
      .where(eq(integrations.id, input.integrationId))
      .for("share");
    await findIntegration(tx, input.organizationId, input.integrationId);
    if (input.policyId) {
      const [policy] = await tx
        .select({ integrationId: backupPolicies.integrationId })
        .from(backupPolicies)
        .where(and(eq(backupPolicies.id, input.policyId), eq(backupPolicies.organizationId, input.organizationId)))
        .limit(1);
      if (!policy) throw notFound("BACKUP_POLICY_NOT_FOUND", "Backup policy was not found");
      if (policy.integrationId !== input.integrationId) {
        throw badRequest("POLICY_MISMATCH", "The backup policy belongs to a different integration");
      }
    }
    return insertBackupJob(tx, { ...input, trigger: "manual" });
  });
}

export async function getBackupJob(db: DbExecutor, organizationId: string, id: string): Promise<BackupJob> {
  const [job] = await db
    .select()
    .from(backupJobs)
    .where(and(eq(backupJobs.id, id), eq(backupJobs.organizationId, organizationId)))
    .limit(1);
  if (!job) throw notFound("BACKUP_JOB_NOT_FOUND", "Backup job was not found");
  return job;
}

export async function listBackupJobs(
  db: Database,
  organizationId: string,
  filter: {
    status?: JobStatus;
    connectorId?: string;
    integrationId?: string;
    policyId?: string;
    resource?: string;
    from?: Date;
    to?: Date;
    limit: number;
    offset: number;
  },
) {
  const conditions: Array<SQL | undefined> = [
    eq(backupJobs.organizationId, organizationId),
    filter.status && eq(backupJobs.status, filter.status),
    filter.connectorId ? eq(integrations.connectorId, filter.connectorId) : undefined,
    filter.integrationId ? eq(backupJobs.integrationId, filter.integrationId) : undefined,
    filter.policyId ? eq(backupJobs.policyId, filter.policyId) : undefined,
    filter.from && gte(backupJobs.createdAt, filter.from),
    filter.to && lte(backupJobs.createdAt, filter.to),
  ];
  if (filter.resource) {
    const pattern = `%${filter.resource.replace(/[\\%_]/g, "\\$&")}%`;
    conditions.push(
      sql`exists (select 1 from jsonb_array_elements(${backupManifests.resourceIndex}) r
        where r->>'id' ilike ${pattern} or r->>'name' ilike ${pattern})`,
    );
  }
  const where = and(...conditions);
  const [rows, [count]] = await Promise.all([
    db
      .select({
        job: backupJobs,
        connectorId: integrations.connectorId,
        integrationName: integrations.displayName,
        manifestId: backupManifests.id,
        verificationStatus: backupManifests.verificationStatus,
        resources: backupManifests.resourceIndex,
      })
      .from(backupJobs)
      .innerJoin(integrations, eq(integrations.id, backupJobs.integrationId))
      .leftJoin(backupManifests, eq(backupManifests.jobId, backupJobs.id))
      .where(where)
      .orderBy(desc(backupJobs.createdAt), desc(backupJobs.id))
      .limit(filter.limit)
      .offset(filter.offset),
    db
      .select({ total: sql<number>`count(*)::int` })
      .from(backupJobs)
      .innerJoin(integrations, eq(integrations.id, backupJobs.integrationId))
      .leftJoin(backupManifests, eq(backupManifests.jobId, backupJobs.id))
      .where(where),
  ]);
  return { jobs: rows.map(({ job, ...rest }) => ({ ...job, ...rest })), total: count.total };
}

/**
 * A queued job is cancelled at once. A running job is asked to stop and becomes `cancelled`
 * when its worker reaches a safe boundary, so the worker can never overwrite the cancellation.
 */
export async function cancelBackupJob(
  db: Database,
  input: { organizationId: string; actorId: string; id: string },
): Promise<BackupJob> {
  await getBackupJob(db, input.organizationId, input.id);
  return db.transaction(async (tx) => {
    const now = new Date();
    let [job] = await tx
      .update(backupJobs)
      .set({ status: "cancelled", finishedAt: now, cancelRequestedAt: now, nextAttemptAt: null })
      .where(and(eq(backupJobs.id, input.id), eq(backupJobs.status, "queued")))
      .returning();
    if (!job) {
      [job] = await tx
        .update(backupJobs)
        .set({ cancelRequestedAt: now })
        .where(and(eq(backupJobs.id, input.id), eq(backupJobs.status, "running")))
        .returning();
    }
    if (!job) throw conflict("JOB_NOT_CANCELLABLE", "This job has already finished or is being verified");
    await recordAudit(tx, { ...input, action: "backup_job.cancel_requested", target: input.id, outcome: "success" });
    return job;
  });
}

/** Starts a new job with the same settings, so the failed one stays in the history. */
export async function retryBackupJob(db: Database, input: { organizationId: string; actorId: string; id: string }) {
  const job = await getBackupJob(db, input.organizationId, input.id);
  if (!["failed", "interrupted", "cancelled", "partially_succeeded"].includes(job.status)) {
    throw conflict("JOB_NOT_RETRYABLE", "Only failed, interrupted, cancelled or partial jobs can be retried");
  }
  return enqueueBackupJob(db, {
    organizationId: job.organizationId,
    integrationId: job.integrationId,
    policyId: job.policyId,
    actorId: input.actorId,
    retryOf: job.id,
  });
}

export function classifyFailure(error: unknown): { code: string; retryable: boolean; retryAfterMs?: number } {
  if (error instanceof StorageUnavailable) return { code: "STORAGE_UNAVAILABLE", retryable: true };
  if (error instanceof ApiError) return { code: error.code, retryable: false };
  if (error instanceof ConnectorError) {
    switch (error.errorClass) {
      case "transient":
        return { code: "PROVIDER_UNAVAILABLE", retryable: true, retryAfterMs: error.retryAfterMs };
      case "rate_limit":
        return { code: "PROVIDER_RATE_LIMITED", retryable: true, retryAfterMs: error.retryAfterMs };
      case "auth":
        return { code: "REAUTHORIZATION_REQUIRED", retryable: false };
      case "permission":
        return { code: "PERMISSION_DENIED", retryable: false };
      case "unsupported":
        return { code: "UNSUPPORTED", retryable: false };
      case "validation":
        return { code: "INVALID_CONFIGURATION", retryable: false };
      case "fatal":
        return { code: "BACKUP_FAILED", retryable: false };
    }
  }
  return { code: "BACKUP_FAILED", retryable: false };
}

export function retryDelayMs(attempt: number, retryAfterMs = 0): number {
  return Math.min(Math.max(retryAfterMs, BASE_RETRY_DELAY_MS * 4 ** (attempt - 1)), MAX_RETRY_DELAY_MS);
}

/** Every attempt writes under its own prefix, so a late write cannot mix with a newer attempt. */
export function attemptPrefix(job: Pick<BackupJob, "organizationId" | "id" | "attempt">): string {
  return `org/${job.organizationId}/jobs/${job.id}/attempt-${job.attempt}/`;
}

export async function discardAttempt(storage: ObjectStorage, prefix: string): Promise<number> {
  try {
    const objects = await storage.listObjects(prefix);
    for (const object of objects) await storage.deleteObject(object.key);
    return objects.length;
  } catch (error) {
    logger.warn("could not remove partial artifacts", { prefix, error: safeErrorMessage(error, "unknown") });
    return 0;
  }
}

function assertSafeArtifactPath(path: string, taken: Set<string>): void {
  const parts = path.split("/");
  if (!path || path.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new ConnectorError(`Unsafe artifact path: ${path}`, "fatal");
  }
  if (path === "manifest.json" || taken.has(path)) {
    throw new ConnectorError(`Artifact path is already used: ${path}`, "fatal");
  }
  taken.add(path);
}

export async function runBackupJob(db: Database, storage: ObjectStorage, jobId: string): Promise<BackupOutcome> {
  const now = new Date();
  const [job] = await db
    .update(backupJobs)
    .set({
      status: "running",
      attempt: sql`${backupJobs.attempt} + 1`,
      startedAt: now,
      heartbeatAt: now,
      nextAttemptAt: null,
      errorCode: null,
      errorMessage: null,
      progress: { stage: "starting" },
    })
    .where(
      and(
        eq(backupJobs.id, jobId),
        eq(backupJobs.status, "queued"),
        or(isNull(backupJobs.nextAttemptAt), lte(backupJobs.nextAttemptAt, new Date(now.getTime() + 1_000))),
      ),
    )
    .returning();
  if (!job) return { status: "skipped" };

  // Each write below applies only while this attempt still owns the job.
  const owned = and(eq(backupJobs.id, jobId), eq(backupJobs.attempt, job.attempt), eq(backupJobs.status, "running"));
  const controller = new AbortController();
  const heartbeat = async (progress?: Record<string, unknown>) => {
    const [row] = await db
      .update(backupJobs)
      .set({ heartbeatAt: new Date(), ...(progress ? { progress } : {}) })
      .where(owned)
      .returning({ cancelRequestedAt: backupJobs.cancelRequestedAt });
    if (!row) controller.abort(new OwnershipLost("Another worker took over this job"));
    else if (row.cancelRequestedAt) controller.abort(new JobCancelled("Cancelled"));
  };
  const timer = setInterval(() => {
    heartbeat().catch((error) => logger.warn("heartbeat failed", { jobId, error: safeErrorMessage(error, "unknown") }));
  }, HEARTBEAT_INTERVAL_MS);

  const prefix = attemptPrefix(job);
  let connectorVersion: string | undefined;
  try {
    const [integration] = await db.select().from(integrations).where(eq(integrations.id, job.integrationId)).limit(1);
    if (!integration || integration.status === "deleted") {
      throw notFound("INTEGRATION_NOT_FOUND", "The integration was deleted");
    }
    if (integration.status === "needs_reauthorization") {
      throw new ConnectorError("The credential was rejected earlier. Rotate it or validate the integration again", "auth");
    }
    const connector = getConnector(integration.connectorId);
    if (!connector) throw badRequest("CONNECTOR_NOT_FOUND", "Connector is not installed");
    connectorVersion = connector.version;

    let resourceScope: Record<string, unknown> = {};
    if (job.policyId) {
      const [policy] = await db.select().from(backupPolicies).where(eq(backupPolicies.id, job.policyId)).limit(1);
      resourceScope = policy?.resourceScope ?? {};
    }
    await storage.ensureBucket().catch((error) => {
      throw new StorageUnavailable(safeErrorMessage(error, "Storage is unavailable"));
    });

    const artifacts: Array<{ relativePath: string } & Awaited<ReturnType<typeof storeEncrypted>>> = [];
    const paths = new Set<string>();
    const result = await connector.backup(integration.config, integrationSecret(integration), {
      jobId,
      resourceScope,
      signal: controller.signal,
      reportProgress: async (stage, detail) => {
        await heartbeat({ stage, ...detail });
        controller.signal.throwIfAborted();
      },
      writeArtifact: async (artifact) => {
        controller.signal.throwIfAborted();
        assertSafeArtifactPath(artifact.relativePath, paths);
        const written = await storeEncrypted(storage, prefix + artifact.relativePath + ENCRYPTED_SUFFIX, artifact.data, controller.signal);
        artifacts.push({ relativePath: artifact.relativePath, ...written });
        return written;
      },
    });
    controller.signal.throwIfAborted();
    if (!artifacts.length || !result.resources.length) {
      const reason = result.failed?.[0]?.reason;
      throw new ConnectorError(
        reason ? `No resource could be backed up: ${reason}` : "No resources matched the backup scope",
        "validation",
      );
    }

    const document = buildManifest({
      backupId: jobId,
      connectorId: connector.id,
      connectorVersion: connector.version,
      sourceIdentity: `${connector.id}:${integration.id}`,
      createdAt: new Date().toISOString(),
      resources: result.resources.map((r) => ({ type: r.type, id: r.id, name: r.name, artifactPath: r.artifactPath })),
      artifacts: artifacts.map(({ relativePath, storageKey, sizeBytes, checksum, encryption }) => ({
        relativePath,
        storageKey,
        sizeBytes,
        checksum,
        checksumAlgorithm: "sha256",
        contentChecksum: encryption.contentChecksum,
      })),
      encryptionMetadata: { format: ENCRYPTION_FORMAT, keyId: artifactKeyId() },
      completionStatus: result.failed?.length ? "partial" : result.completionStatus,
      failedResources: (result.failed ?? []).map(({ type, id, name, reason }) => ({ type, id, name, reason: redactText(reason) })),
      skippedResources: (result.skipped ?? []).map(({ type, id, name, reason }) => ({ type, id, name, reason: redactText(reason) })),
    });
    const validation = validateManifest(document);
    if (!validation.ok) throw new ApiError("MANIFEST_INVALID", validation.errors.join("; "), 500);
    const documentKey = `${prefix}manifest.json${ENCRYPTED_SUFFIX}`;
    const stored = await storeEncrypted(storage, documentKey, Buffer.from(JSON.stringify(document, null, 2)));

    await db.transaction(async (tx) => {
      const [row] = await tx
        .update(backupJobs)
        .set({ status: "verification_pending", heartbeatAt: new Date(), progress: { stage: "verifying" } })
        .where(and(owned, isNull(backupJobs.cancelRequestedAt)))
        .returning({ id: backupJobs.id });
      if (!row) {
        const [current] = await tx.select().from(backupJobs).where(owned).limit(1);
        throw current ? new JobCancelled("Cancelled") : new OwnershipLost("Another worker took over this job");
      }
      const [manifest] = await tx
        .insert(backupManifests)
        .values({
          jobId,
          organizationId: job.organizationId,
          schemaVersion: document.schemaVersion,
          connectorId: connector.id,
          connectorVersion: connector.version,
          resourceIndex: document.resources,
          checksums: Object.fromEntries([
            ...artifacts.map((a) => [a.storageKey, a.checksum]),
            [documentKey, stored.checksum],
          ]),
          completionStatus: document.completionStatus,
          documentKey,
          encryptionMetadata: stored.encryption,
        })
        .returning({ id: backupManifests.id });
      await tx.insert(backupArtifacts).values(
        artifacts.map(({ relativePath, storageKey, sizeBytes, checksum, encryption }) => ({
          manifestId: manifest.id,
          relativePath,
          storageKey,
          sizeBytes,
          checksum,
          encryptionMetadata: encryption,
        })),
      );
    });
  } catch (caught) {
    clearInterval(timer);
    const error = controller.signal.aborted ? controller.signal.reason : caught;
    return handleBackupFailure(db, storage, job, error, connectorVersion);
  } finally {
    clearInterval(timer);
  }
  return finishVerification(db, storage, jobId);
}

export async function sourceName(db: DbExecutor, job: { integrationId: string }): Promise<string> {
  const [row] = await db
    .select({ name: integrations.displayName })
    .from(integrations)
    .where(eq(integrations.id, job.integrationId))
    .limit(1);
  return row ? `"${row.name}"` : "a deleted integration";
}

async function handleBackupFailure(
  db: Database,
  storage: ObjectStorage,
  job: BackupJob,
  error: unknown,
  connectorVersion?: string,
): Promise<BackupOutcome> {
  const owned = and(eq(backupJobs.id, job.id), eq(backupJobs.attempt, job.attempt), eq(backupJobs.status, "running"));
  const discarded = await discardAttempt(storage, attemptPrefix(job));
  if (error instanceof OwnershipLost) {
    logger.warn("backup attempt abandoned", { jobId: job.id, attempt: job.attempt });
    return { status: "skipped" };
  }
  if (error instanceof JobCancelled) {
    await db
      .update(backupJobs)
      .set({ status: "cancelled", finishedAt: new Date(), progress: { stage: "cancelled", discardedArtifacts: discarded } })
      .where(owned);
    return { status: "cancelled" };
  }

  const failure = classifyFailure(error);
  const errorMessage = safeErrorMessage(error, "Backup failed");
  logger.error("backup attempt failed", { jobId: job.id, attempt: job.attempt, code: failure.code, connectorVersion, error: errorMessage });
  if (failure.code === "REAUTHORIZATION_REQUIRED") {
    await db
      .update(integrations)
      .set({ status: "needs_reauthorization" })
      .where(and(eq(integrations.id, job.integrationId), eq(integrations.status, "active")));
  }

  if (failure.retryable && job.attempt < MAX_BACKUP_ATTEMPTS) {
    const delayMs = retryDelayMs(job.attempt, failure.retryAfterMs);
    const [queued] = await db
      .update(backupJobs)
      .set({
        status: "queued",
        nextAttemptAt: new Date(Date.now() + delayMs),
        errorCode: failure.code,
        errorMessage,
        progress: { stage: "waiting_to_retry", attempt: job.attempt, maxAttempts: MAX_BACKUP_ATTEMPTS },
      })
      .where(and(owned, isNull(backupJobs.cancelRequestedAt)))
      .returning({ id: backupJobs.id });
    if (queued) return { status: "retry", delayMs, attempt: job.attempt };
    // A cancellation arrived while the attempt was failing.
    const [cancelled] = await db
      .update(backupJobs)
      .set({ status: "cancelled", finishedAt: new Date(), progress: { stage: "cancelled", discardedArtifacts: discarded } })
      .where(owned)
      .returning({ id: backupJobs.id });
    return { status: cancelled ? "cancelled" : "skipped" };
  }

  const [failed] = await db
    .update(backupJobs)
    .set({
      status: "failed",
      finishedAt: new Date(),
      errorCode: failure.code,
      errorMessage,
      progress: { stage: "failed", attempt: job.attempt, discardedArtifacts: discarded },
    })
    .where(owned)
    .returning({ id: backupJobs.id });
  if (!failed) return { status: "skipped" };
  await notifyOrg(db, job.organizationId, "backup.failed", `Backup of ${await sourceName(db, job)} failed`, `${errorMessage}\nJob ${job.id}`);
  return { status: "failed" };
}

/**
 * Verifies a finalized backup and only then settles its status. If storage cannot be reached the
 * job stays `verification_pending` and maintenance tries again.
 */
export async function finishVerification(db: Database, storage: ObjectStorage, jobId: string): Promise<BackupOutcome> {
  const [row] = await db
    .select({ job: backupJobs, manifest: backupManifests })
    .from(backupJobs)
    .innerJoin(backupManifests, eq(backupManifests.jobId, backupJobs.id))
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.status, "verification_pending")))
    .limit(1);
  if (!row) return { status: "skipped" };

  // Reading a large backup again takes a while. Without a heartbeat, maintenance would start over.
  const timer = setInterval(() => {
    db.update(backupJobs)
      .set({ heartbeatAt: new Date() })
      .where(and(eq(backupJobs.id, jobId), eq(backupJobs.status, "verification_pending")))
      .catch((error) => logger.warn("heartbeat failed", { jobId, error: safeErrorMessage(error, "unknown") }));
  }, HEARTBEAT_INTERVAL_MS);
  let passed: boolean;
  try {
    const run = await verifyManifest(db, storage, row.job.organizationId, row.manifest.id);
    passed = run.status === "passed";
  } catch (error) {
    logger.warn("verification postponed", { jobId, error: safeErrorMessage(error, "unknown") });
    return { status: "verification_pending" };
  } finally {
    clearInterval(timer);
  }

  const status: JobStatus = !passed ? "failed" : row.manifest.completionStatus === "partial" ? "partially_succeeded" : "succeeded";
  const [settled] = await db
    .update(backupJobs)
    .set({
      status,
      finishedAt: new Date(),
      progress: { stage: "completed", verification: passed ? "passed" : "failed" },
      errorCode: passed ? null : "VERIFICATION_FAILED",
      errorMessage: passed ? null : "Integrity verification failed",
    })
    .where(and(eq(backupJobs.id, jobId), eq(backupJobs.status, "verification_pending")))
    .returning({ id: backupJobs.id });
  if (!settled) return { status: "skipped" };
  await notifyOrg(
    db,
    row.job.organizationId,
    !passed ? "backup.failed" : status === "partially_succeeded" ? "backup.partial" : "backup.completed",
    `Backup of ${await sourceName(db, row.job)} ${!passed ? "failed" : status === "partially_succeeded" ? "is incomplete" : "succeeded"}`,
    `${!passed ? "The stored files did not pass the integrity check" : status === "partially_succeeded" ? "Some resources were not captured" : "The stored files passed the integrity check"}\nJob ${jobId}`,
  );
  return { status };
}

export async function verifyManifest(db: Database, storage: ObjectStorage, organizationId: string, manifestId: string) {
  const [manifest] = await db
    .select()
    .from(backupManifests)
    .where(
      and(
        eq(backupManifests.id, manifestId),
        eq(backupManifests.organizationId, organizationId),
        isNull(backupManifests.expiredAt),
      ),
    )
    .limit(1);
  if (!manifest) throw notFound("MANIFEST_NOT_FOUND", "Recovery point was not found");
  const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, manifestId));

  const findings: VerificationFinding[] = [];
  const check = async (storageKey: string, expected: string) => {
    const status = await checkStored(storage, storageKey, expected);
    findings.push({ storageKey, expected, status });
    return status === "matched";
  };

  for (const artifact of artifacts) await check(artifact.storageKey, artifact.checksum);
  if (manifest.documentKey) {
    const checksum = manifest.checksums[manifest.documentKey] ?? "";
    if (await check(manifest.documentKey, checksum)) {
      const data = await readArtifact(storage, {
        storageKey: manifest.documentKey,
        checksum,
        encryption: manifest.encryptionMetadata,
      });
      // The stored manifest and the database must describe the same artifacts.
      const listed = new Map((JSON.parse(data.toString("utf8")) as BackupManifestDocument).artifacts.map((a) => [a.storageKey, a.checksum]));
      const agrees = listed.size === artifacts.length && artifacts.every((a) => listed.get(a.storageKey) === a.checksum);
      if (!agrees) {
        findings.push({ storageKey: manifest.documentKey, expected: "artifact list", status: "mismatched" });
      }
    }
  }

  const status = artifacts.length > 0 && findings.every((f) => f.status === "matched") ? "passed" : "failed";
  return db.transaction(async (tx) => {
    const [run] = await tx
      .insert(verificationRuns)
      .values({ manifestId, status, findings, checkedAt: new Date() })
      .returning();
    await tx.update(backupManifests).set({ verificationStatus: status }).where(eq(backupManifests.id, manifestId));
    return run;
  });
}
