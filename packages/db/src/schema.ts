import {
  bigint,
  boolean,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export const roleEnum = pgEnum("membership_role", [
  "owner",
  "backup_admin",
  "operator",
  "viewer",
]);

export const jobStatusEnum = pgEnum("job_status", [
  "queued",
  "running",
  "succeeded",
  "partially_succeeded",
  "failed",
  "cancelled",
  "verification_pending",
  "interrupted",
]);

export const verificationStatusEnum = pgEnum("verification_status", [
  "pending",
  "passed",
  "failed",
]);

export const users = pgTable("users", {
  id: uuid("id").defaultRandom().primaryKey(),
  email: text("email").notNull().unique(),
  displayName: text("display_name").notNull(),
  passwordHash: text("password_hash").notNull(),
  status: text("status").notNull().default("active"),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const organizations = pgTable("organizations", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    role: roleEnum("role").notNull(),
    canRestore: boolean("can_restore").notNull().default(false),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("memberships_user_org").on(t.userId, t.organizationId)],
);

export const sessions = pgTable("sessions", {
  id: uuid("id").defaultRandom().primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  tokenHash: text("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const integrations = pgTable("integrations", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  connectorId: text("connector_id").notNull(),
  displayName: text("display_name").notNull(),
  encryptedSecret: text("encrypted_secret").notNull(),
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const backupPolicies = pgTable("backup_policies", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  integrationId: uuid("integration_id")
    .notNull()
    .references(() => integrations.id),
  name: text("name").notNull(),
  resourceScope: jsonb("resource_scope").$type<Record<string, unknown>>().notNull().default({}),
  scheduleCron: text("schedule_cron"),
  retentionDays: integer("retention_days").notNull().default(30),
  paused: boolean("paused").notNull().default(false),
  drillAfterBackup: boolean("drill_after_backup").notNull().default(false),
  lastScheduledAt: timestamp("last_scheduled_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const backupJobs = pgTable("backup_jobs", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  policyId: uuid("policy_id").references(() => backupPolicies.id),
  integrationId: uuid("integration_id")
    .notNull()
    .references(() => integrations.id),
  status: jobStatusEnum("status").notNull().default("queued"),
  trigger: text("trigger").$type<"manual" | "scheduled">().notNull().default("manual"),
  attempt: integer("attempt").notNull().default(0),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
  cancelRequestedAt: timestamp("cancel_requested_at", { withTimezone: true }),
  progress: jsonb("progress").$type<Record<string, unknown>>().notNull().default({}),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const backupManifests = pgTable("backup_manifests", {
  id: uuid("id").defaultRandom().primaryKey(),
  jobId: uuid("job_id")
    .notNull()
    .references(() => backupJobs.id),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  schemaVersion: text("schema_version").notNull(),
  connectorId: text("connector_id").notNull(),
  connectorVersion: text("connector_version").notNull(),
  resourceIndex: jsonb("resource_index").$type<unknown[]>().notNull().default([]),
  checksums: jsonb("checksums").$type<Record<string, string>>().notNull().default({}),
  completionStatus: text("completion_status").notNull().default("complete"),
  verificationStatus: verificationStatusEnum("verification_status").notNull().default("pending"),
  protected: boolean("protected").notNull().default(false),
  expiredAt: timestamp("expired_at", { withTimezone: true }),
  purgedAt: timestamp("purged_at", { withTimezone: true }),
  documentKey: text("document_key"),
  encryptionMetadata: jsonb("encryption_metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const backupArtifacts = pgTable("backup_artifacts", {
  id: uuid("id").defaultRandom().primaryKey(),
  manifestId: uuid("manifest_id")
    .notNull()
    .references(() => backupManifests.id),
  relativePath: text("relative_path").notNull(),
  storageKey: text("storage_key").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
  checksum: text("checksum").notNull(),
  encryptionMetadata: jsonb("encryption_metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verificationRuns = pgTable("verification_runs", {
  id: uuid("id").defaultRandom().primaryKey(),
  manifestId: uuid("manifest_id")
    .notNull()
    .references(() => backupManifests.id),
  status: verificationStatusEnum("status").notNull().default("pending"),
  findings: jsonb("findings").$type<unknown[]>().notNull().default([]),
  checkedAt: timestamp("checked_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const restoreJobs = pgTable("restore_jobs", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  manifestId: uuid("manifest_id")
    .notNull()
    .references(() => backupManifests.id),
  requestedBy: uuid("requested_by")
    .notNull()
    .references(() => users.id),
  scope: jsonb("scope").$type<Record<string, unknown>>().notNull().default({}),
  destination: jsonb("destination").$type<Record<string, unknown>>().notNull().default({}),
  encryptedDestination: text("encrypted_destination"),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  status: jobStatusEnum("status").notNull().default("queued"),
  result: jsonb("result").$type<Record<string, unknown>>().notNull().default({}),
  confirmationToken: text("confirmation_token"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

export const recoveryDrills = pgTable("recovery_drills", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  manifestId: uuid("manifest_id")
    .notNull()
    .references(() => backupManifests.id),
  requestedBy: uuid("requested_by").references(() => users.id),
  status: text("status").$type<"queued" | "running" | "passed" | "failed" | "error">().notNull().default("queued"),
  checks: jsonb("checks").$type<Array<{ name: string; ok: boolean; detail: string }>>().notNull().default([]),
  message: text("message"),
  heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  actorId: uuid("actor_id").references(() => users.id),
  action: text("action").notNull(),
  target: text("target"),
  outcome: text("outcome").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const notifications = pgTable("notifications", {
  id: uuid("id").defaultRandom().primaryKey(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => users.id),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  eventType: text("event_type").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  status: text("status").notNull().default("unread"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const alertChannels = pgTable("alert_channels", {
  id: uuid("id").defaultRandom().primaryKey(),
  organizationId: uuid("organization_id")
    .notNull()
    .references(() => organizations.id),
  type: text("type").$type<"webhook" | "slack" | "email">().notNull(),
  name: text("name").notNull(),
  /** Safe to show: an email address, or only the host of a URL. */
  target: text("target").notNull(),
  encryptedConfig: text("encrypted_config").notNull(),
  events: text("events").$type<"problems" | "all">().notNull().default("problems"),
  enabled: boolean("enabled").notNull().default(true),
  lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  lastError: text("last_error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const alertDeliveries = pgTable("alert_deliveries", {
  id: uuid("id").defaultRandom().primaryKey(),
  channelId: uuid("channel_id")
    .notNull()
    .references(() => alertChannels.id, { onDelete: "cascade" }),
  eventType: text("event_type").notNull(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  status: text("status").$type<"pending" | "sent" | "failed">().notNull().default("pending"),
  attempt: integer("attempt").notNull().default(0),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).notNull().defaultNow(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
