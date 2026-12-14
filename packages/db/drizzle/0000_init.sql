CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TYPE "public"."membership_role" AS ENUM('owner', 'backup_admin', 'operator', 'viewer');
CREATE TYPE "public"."job_status" AS ENUM('queued', 'running', 'succeeded', 'partially_succeeded', 'failed', 'cancelled', 'verification_pending', 'interrupted');
CREATE TYPE "public"."verification_status" AS ENUM('pending', 'passed', 'failed');

CREATE TABLE "users" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "email" text NOT NULL UNIQUE,
  "display_name" text NOT NULL,
  "password_hash" text NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "organizations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "slug" text NOT NULL UNIQUE,
  "settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "memberships" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id"),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "role" "membership_role" NOT NULL,
  "can_restore" boolean DEFAULT false NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX "memberships_user_org" ON "memberships" ("user_id","organization_id");

CREATE TABLE "sessions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL REFERENCES "users"("id"),
  "token_hash" text NOT NULL UNIQUE,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "integrations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "connector_id" text NOT NULL,
  "display_name" text NOT NULL,
  "encrypted_secret" text NOT NULL,
  "config" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" text DEFAULT 'active' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "backup_policies" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "integration_id" uuid NOT NULL REFERENCES "integrations"("id"),
  "name" text NOT NULL,
  "resource_scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "schedule_cron" text,
  "retention_days" integer DEFAULT 30 NOT NULL,
  "paused" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "backup_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "policy_id" uuid REFERENCES "backup_policies"("id"),
  "integration_id" uuid NOT NULL REFERENCES "integrations"("id"),
  "status" "job_status" DEFAULT 'queued' NOT NULL,
  "progress" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "error_code" text,
  "error_message" text,
  "started_at" timestamp with time zone,
  "finished_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "backup_manifests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "job_id" uuid NOT NULL REFERENCES "backup_jobs"("id"),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "schema_version" text NOT NULL,
  "connector_id" text NOT NULL,
  "connector_version" text NOT NULL,
  "resource_index" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "checksums" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "completion_status" text DEFAULT 'complete' NOT NULL,
  "verification_status" "verification_status" DEFAULT 'pending' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "backup_artifacts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "manifest_id" uuid NOT NULL REFERENCES "backup_manifests"("id"),
  "storage_key" text NOT NULL,
  "size_bytes" integer DEFAULT 0 NOT NULL,
  "checksum" text NOT NULL,
  "encryption_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "verification_runs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "manifest_id" uuid NOT NULL REFERENCES "backup_manifests"("id"),
  "status" "verification_status" DEFAULT 'pending' NOT NULL,
  "findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "checked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "restore_jobs" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "manifest_id" uuid NOT NULL REFERENCES "backup_manifests"("id"),
  "requested_by" uuid NOT NULL REFERENCES "users"("id"),
  "scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "destination" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" "job_status" DEFAULT 'queued' NOT NULL,
  "result" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "confirmation_token" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "finished_at" timestamp with time zone
);

CREATE TABLE "audit_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "actor_id" uuid REFERENCES "users"("id"),
  "action" text NOT NULL,
  "target" text,
  "outcome" text NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE "notifications" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "recipient_id" uuid NOT NULL REFERENCES "users"("id"),
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id"),
  "event_type" text NOT NULL,
  "title" text NOT NULL,
  "body" text NOT NULL,
  "status" text DEFAULT 'unread' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
