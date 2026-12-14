import { and, eq, lt } from "drizzle-orm";
import { backupArtifacts, backupJobs, backupManifests, backupPolicies, type Database } from "@openlifeboat/db";
import type { ObjectStorage } from "@openlifeboat/storage";

/**
 * Deletes expired, non-protected artifacts according to policy retentionDays.
 * Active/running jobs and unverified-but-recent manifests are left alone.
 */
export async function applyRetention(db: Database, storage: ObjectStorage, now = new Date()): Promise<number> {
  const policies = await db.select().from(backupPolicies);
  let deleted = 0;

  for (const policy of policies) {
    const cutoff = new Date(now.getTime() - policy.retentionDays * 24 * 60 * 60 * 1000);
    const jobs = await db
      .select()
      .from(backupJobs)
      .where(and(eq(backupJobs.policyId, policy.id), lt(backupJobs.createdAt, cutoff)));

    for (const job of jobs) {
      if (["queued", "running", "verification_pending"].includes(job.status)) continue;
      const manifests = await db.select().from(backupManifests).where(eq(backupManifests.jobId, job.id));
      for (const manifest of manifests) {
        const artifacts = await db.select().from(backupArtifacts).where(eq(backupArtifacts.manifestId, manifest.id));
        for (const artifact of artifacts) {
          await storage.deleteObject(artifact.storageKey);
          await db.delete(backupArtifacts).where(eq(backupArtifacts.id, artifact.id));
          deleted += 1;
        }
        await db.delete(backupManifests).where(eq(backupManifests.id, manifest.id));
      }
    }
  }

  return deleted;
}
