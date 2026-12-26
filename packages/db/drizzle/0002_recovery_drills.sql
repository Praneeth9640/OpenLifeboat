-- Recovery drills: proof that a recovery point was really restored, in an isolated target.
ALTER TABLE "backup_policies" ADD COLUMN "drill_after_backup" boolean DEFAULT false NOT NULL;

CREATE TABLE "recovery_drills" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "manifest_id" uuid NOT NULL REFERENCES "backup_manifests"("id"),
  "requested_by" uuid REFERENCES "users"("id"),
  "status" text DEFAULT 'queued' NOT NULL,
  "checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "message" text,
  "heartbeat_at" timestamp with time zone,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "recovery_drills_manifest_idx" ON "recovery_drills" ("manifest_id", "created_at" DESC);
-- At most one active drill per recovery point.
CREATE UNIQUE INDEX "recovery_drills_active_idx" ON "recovery_drills" ("manifest_id") WHERE "status" IN ('queued', 'running');
