import { and, desc, eq, inArray, isNotNull, isNull, lt } from "drizzle-orm";
import { backupArtifacts, backupJobs, backupManifests, backupPolicies, recoveryDrills, restoreJobs, type Database } from "@openlifeboat/db";
import type { ObjectStorage } from "@openlifeboat/storage";
import { logger } from "@openlifeboat/observability";
import { recordAudit } from "./audit.js";
import { safeErrorMessage } from "./jobs.js";
import { activeRestore } from "./restores.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Expires recovery points older than their policy's retentionDays, then deletes their artifacts.
 *
 * Always kept: protected recovery points, those a queued or running restore or drill uses, backups without
 * a policy, and the newest verified recovery point of each policy, whatever its age. Expired rows
 * stay as history. If storage deletion fails the next run tries again.
 */
export async function applyRetention(
  db: Database,
  storage: ObjectStorage,
  now = new Date(),
): Promise<{ expired: number; purged: number }> {
  let expired = 0;
  const policies = await db.select().from(backupPolicies);
  for (const policy of policies) {
    const [newestVerified] = await db
      .select({ id: backupManifests.id })
      .from(backupManifests)
      .innerJoin(backupJobs, eq(backupJobs.id, backupManifests.jobId))
      .where(
        and(
          eq(backupJobs.policyId, policy.id),
          eq(backupManifests.verificationStatus, "passed"),
          isNull(backupManifests.expiredAt),
        ),
      )
      .orderBy(desc(backupManifests.createdAt), desc(backupManifests.id))
      .limit(1);
    const candidates = await db
      .select({ id: backupManifests.id, jobStatus: backupJobs.status })
      .from(backupManifests)
      .innerJoin(backupJobs, eq(backupJobs.id, backupManifests.jobId))
      .where(
        and(
          eq(backupJobs.policyId, policy.id),
          isNull(backupManifests.expiredAt),
          eq(backupManifests.protected, false),
          lt(backupManifests.createdAt, new Date(now.getTime() - policy.retentionDays * DAY_MS)),
        ),
      );
    for (const candidate of candidates) {
      if (candidate.id === newestVerified?.id || candidate.jobStatus === "verification_pending") continue;
      if (await expire(db, policy.organizationId, policy.id, candidate.id, now)) expired += 1;
    }
  }

  let purged = 0;
  const pending = await db
    .select({ id: backupManifests.id, documentKey: backupManifests.documentKey })
    .from(backupManifests)
    .where(and(isNotNull(backupManifests.expiredAt), isNull(backupManifests.purgedAt)));
  for (const manifest of pending) {
    try {
      const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, manifest.id));
      for (const artifact of artifacts) await storage.deleteObject(artifact.storageKey);
      if (manifest.documentKey) await storage.deleteObject(manifest.documentKey);
      await db.update(backupManifests).set({ purgedAt: new Date() }).where(eq(backupManifests.id, manifest.id));
      purged += 1;
    } catch (error) {
      logger.warn("could not delete expired artifacts", { manifestId: manifest.id, error: safeErrorMessage(error, "unknown") });
    }
  }
  return { expired, purged };
}

async function expire(db: Database, organizationId: string, policyId: string, manifestId: string, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Rechecked under the lock that restore creation also takes.
    const [manifest] = await tx.select().from(backupManifests).where(eq(backupManifests.id, manifestId)).for("update");
    if (!manifest || manifest.protected || manifest.expiredAt) return false;
    const [inUse] = await tx
      .select({ id: restoreJobs.id })
      .from(restoreJobs)
      .where(and(eq(restoreJobs.manifestId, manifestId), activeRestore))
      .limit(1);
    if (inUse) return false;
    const [inDrill] = await tx
      .select({ id: recoveryDrills.id })
      .from(recoveryDrills)
      .where(and(eq(recoveryDrills.manifestId, manifestId), inArray(recoveryDrills.status, ["queued", "running"])))
      .limit(1);
    if (inDrill) return false;
    await tx.update(backupManifests).set({ expiredAt: now }).where(eq(backupManifests.id, manifestId));
    await recordAudit(tx, {
      organizationId,
      action: "recovery_point.expired",
      target: manifestId,
      outcome: "success",
      metadata: { policyId },
    });
    return true;
  });
}
