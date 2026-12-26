-- Job safety, durable scheduling, retention protection, and restore credential hygiene.

ALTER TABLE "backup_policies" ADD COLUMN "last_scheduled_at" timestamp with time zone;

ALTER TABLE "backup_jobs" ADD COLUMN "trigger" text DEFAULT 'manual' NOT NULL;
ALTER TABLE "backup_jobs" ADD COLUMN "attempt" integer DEFAULT 0 NOT NULL;
ALTER TABLE "backup_jobs" ADD COLUMN "heartbeat_at" timestamp with time zone;
ALTER TABLE "backup_jobs" ADD COLUMN "next_attempt_at" timestamp with time zone;
ALTER TABLE "backup_jobs" ADD COLUMN "cancel_requested_at" timestamp with time zone;
-- 0.1.0 reported a failed integrity check as "verification_pending".
UPDATE "backup_jobs" SET "status" = 'failed'
  WHERE "status" = 'verification_pending' AND "error_code" = 'VERIFICATION_FAILED';

ALTER TABLE "backup_manifests" ADD COLUMN "protected" boolean DEFAULT false NOT NULL;
ALTER TABLE "backup_manifests" ADD COLUMN "expired_at" timestamp with time zone;
ALTER TABLE "backup_manifests" ADD COLUMN "purged_at" timestamp with time zone;
ALTER TABLE "backup_manifests" ADD COLUMN "document_key" text;

ALTER TABLE "backup_artifacts" ALTER COLUMN "size_bytes" TYPE bigint;
ALTER TABLE "backup_artifacts" ADD COLUMN "relative_path" text;
UPDATE "backup_artifacts" SET "relative_path" = regexp_replace("storage_key", '^org/[^/]+/jobs/[^/]+/', '');
ALTER TABLE "backup_artifacts" ALTER COLUMN "relative_path" SET NOT NULL;

-- Destinations may hold connection URLs with passwords. Plaintext copies are removed here;
-- new restores keep the full destination encrypted and only until the job ends.
ALTER TABLE "restore_jobs" ADD COLUMN "encrypted_destination" text;
ALTER TABLE "restore_jobs" ADD COLUMN "heartbeat_at" timestamp with time zone;
UPDATE "restore_jobs" SET "destination" = "destination" - 'connectionUrl';
UPDATE "restore_jobs"
  SET "status" = 'interrupted', "finished_at" = now(),
      "result" = '{"error":"Interrupted by an upgrade. Start the restore again."}'::jsonb
  WHERE "status" IN ('queued', 'running');
UPDATE "integrations" SET "config" = "config" - 'databaseUrl' WHERE "connector_id" = 'postgresql';

CREATE INDEX "backup_jobs_org_created_idx" ON "backup_jobs" ("organization_id", "created_at" DESC);
CREATE INDEX "backup_jobs_status_idx" ON "backup_jobs" ("status");
CREATE INDEX "backup_manifests_job_idx" ON "backup_manifests" ("job_id");
CREATE INDEX "backup_artifacts_manifest_idx" ON "backup_artifacts" ("manifest_id");
CREATE INDEX "restore_jobs_manifest_idx" ON "restore_jobs" ("manifest_id");
CREATE INDEX "audit_events_org_created_idx" ON "audit_events" ("organization_id", "created_at" DESC);
