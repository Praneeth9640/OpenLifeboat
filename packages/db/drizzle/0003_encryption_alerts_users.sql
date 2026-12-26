-- How the stored manifest document is encrypted. Empty for backups made before 0.4.0.
ALTER TABLE "backup_manifests" ADD COLUMN "encryption_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;

-- Set for accounts whose password was generated for them.
ALTER TABLE "users" ADD COLUMN "must_change_password" boolean DEFAULT false NOT NULL;

CREATE TABLE "alert_channels" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "type" text NOT NULL,
  "name" text NOT NULL,
  "target" text NOT NULL,
  "encrypted_config" text NOT NULL,
  "events" text DEFAULT 'problems' NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "last_sent_at" timestamp with time zone,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "alert_channels_organization_idx" ON "alert_channels" ("organization_id");

-- Written together with the event, then sent by a worker, so that a crash cannot lose an alert.
CREATE TABLE "alert_deliveries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "channel_id" uuid NOT NULL REFERENCES "alert_channels"("id") ON DELETE CASCADE,
  "event_type" text NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "attempt" integer DEFAULT 0 NOT NULL,
  "next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX "alert_deliveries_due_idx" ON "alert_deliveries" ("next_attempt_at") WHERE "status" = 'pending';
CREATE INDEX "alert_deliveries_channel_idx" ON "alert_deliveries" ("channel_id");
