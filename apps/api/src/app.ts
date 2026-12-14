import Fastify from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  ApiError,
  AuthzError,
  assertPermission,
  bootstrapIfNeeded,
  createRestoreJob,
  enqueueBackupJob,
  listRecoveryPoints,
  previewRestore,
  resolveSession,
  signIn,
  signOut,
  verifyManifest,
  type AuthUser,
} from "@openlifeboat/core";
import { createDb, auditEvents, backupJobs, backupPolicies, integrations, notifications, restoreJobs } from "@openlifeboat/db";
import { encryptSecret } from "@openlifeboat/crypto";
import { listConnectors, getConnector } from "@openlifeboat/connector-sdk";
import { createCorrelationId, logger } from "@openlifeboat/observability";
import { storageFromEnv } from "@openlifeboat/storage";
import { createQueues } from "./queue.js";
import "@openlifeboat/connector-fixture";
import "@openlifeboat/connector-github";
import "@openlifeboat/connector-postgresql";

declare module "fastify" {
  interface FastifyRequest {
    user?: AuthUser;
    correlationId: string;
  }
}

const SESSION_COOKIE = "olb_session";

export async function buildApp() {
  const app = Fastify({ logger: false });
  const db = createDb();
  const storage = storageFromEnv();
  const queues = createQueues();

  await app.register(cors, {
    origin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
    credentials: true,
  });
  await app.register(cookie, {
    secret: process.env.SESSION_SECRET ?? "dev-session-secret",
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: "OpenLifeboat API",
        version: "0.1.0",
        description: "Control plane API for backup, verification, and recovery",
      },
      servers: [{ url: "/api/v1" }],
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  await bootstrapIfNeeded(db);

  app.addHook("onRequest", async (req) => {
    req.correlationId = createCorrelationId();
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError || err instanceof AuthzError) {
      const status = "status" in err ? err.status : 403;
      const code = "code" in err ? err.code : "FORBIDDEN";
      return reply.status(status).send({ code, message: err.message, status });
    }
    logger.error("unhandled error", {
      correlationId: req.correlationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return reply.status(500).send({
      code: "INTERNAL_ERROR",
      message: "Something went wrong. Please try again.",
      status: 500,
    });
  });

  async function requireUser(req: import("fastify").FastifyRequest): Promise<AuthUser> {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) throw new ApiError("UNAUTHORIZED", "Authentication required", 401);
    const user = await resolveSession(token, db);
    if (!user) throw new ApiError("UNAUTHORIZED", "Session expired or invalid", 401);
    req.user = user;
    return user;
  }

  app.get("/api/v1/health", async () => {
    let database = false;
    let objectStorage = false;
    let redis = false;
    try {
      await db.execute(sql`select 1`);
      database = true;
    } catch {
      database = false;
    }
    try {
      objectStorage = await storage.healthCheck();
    } catch {
      objectStorage = false;
    }
    try {
      const pong = await queues.connection.ping();
      redis = pong === "PONG";
    } catch {
      redis = false;
    }
    const ok = database && redis;
    return {
      status: ok ? "ok" : "degraded",
      checks: { database, redis, objectStorage },
    };
  });

  app.post("/api/v1/auth/sign-in", async (req, reply) => {
    const body = req.body as { email?: string; password?: string };
    if (!body.email || !body.password) {
      throw new ApiError("VALIDATION_ERROR", "Email and password are required", 400);
    }
    const result = await signIn(body.email, body.password, db);
    if (!result) throw new ApiError("INVALID_CREDENTIALS", "Email or password is incorrect", 401);
    reply.setCookie(SESSION_COOKIE, result.token, {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: 60 * 60 * 24 * 7,
    });
    return { user: result.user };
  });

  app.post("/api/v1/auth/sign-out", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await signOut(token, db);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  app.get("/api/v1/auth/me", async (req) => {
    const user = await requireUser(req);
    return { user };
  });

  app.get("/api/v1/connectors", async (req) => {
    await requireUser(req);
    return {
      connectors: listConnectors().map((c) => ({
        id: c.id,
        version: c.version,
        displayName: c.displayName,
        capabilities: c.getCapabilities(),
        configSchema: c.configSchema,
      })),
    };
  });

  app.get("/api/v1/integrations", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "integration:read", user.canRestore);
    const rows = await db
      .select({
        id: integrations.id,
        connectorId: integrations.connectorId,
        displayName: integrations.displayName,
        status: integrations.status,
        config: integrations.config,
        createdAt: integrations.createdAt,
      })
      .from(integrations)
      .where(eq(integrations.organizationId, user.organizationId));
    return { integrations: rows };
  });

  app.post("/api/v1/integrations", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "integration:write", user.canRestore);
    const body = req.body as {
      connectorId?: string;
      displayName?: string;
      secret?: string;
      config?: Record<string, unknown>;
    };
    if (!body.connectorId || !body.displayName || !body.secret) {
      throw new ApiError("VALIDATION_ERROR", "connectorId, displayName, and secret are required", 400);
    }
    const connector = getConnector(body.connectorId);
    if (!connector) throw new ApiError("CONNECTOR_NOT_FOUND", "Connector is not installed", 404);

    const [row] = await db
      .insert(integrations)
      .values({
        organizationId: user.organizationId,
        connectorId: body.connectorId,
        displayName: body.displayName,
        encryptedSecret: encryptSecret(body.secret),
        config: body.config ?? {},
      })
      .returning({
        id: integrations.id,
        connectorId: integrations.connectorId,
        displayName: integrations.displayName,
        status: integrations.status,
        createdAt: integrations.createdAt,
      });

    return { integration: row };
  });

  app.post("/api/v1/integrations/:id/validate", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "integration:write", user.canRestore);
    const { id } = req.params as { id: string };
    const [integration] = await db
      .select()
      .from(integrations)
      .where(and(eq(integrations.id, id), eq(integrations.organizationId, user.organizationId)))
      .limit(1);
    if (!integration) throw new ApiError("INTEGRATION_NOT_FOUND", "Integration was not found", 404);
    const connector = getConnector(integration.connectorId);
    if (!connector) throw new ApiError("CONNECTOR_NOT_FOUND", "Connector is not installed", 404);
    const { decryptSecret } = await import("@openlifeboat/crypto");
    const result = await connector.validateConnection(integration.config, decryptSecret(integration.encryptedSecret));
    return result;
  });

  app.post("/api/v1/backup-policies", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:write", user.canRestore);
    const body = req.body as {
      integrationId?: string;
      name?: string;
      resourceScope?: Record<string, unknown>;
      scheduleCron?: string;
      retentionDays?: number;
    };
    if (!body.integrationId || !body.name) {
      throw new ApiError("VALIDATION_ERROR", "integrationId and name are required", 400);
    }
    const [policy] = await db
      .insert(backupPolicies)
      .values({
        organizationId: user.organizationId,
        integrationId: body.integrationId,
        name: body.name,
        resourceScope: body.resourceScope ?? {},
        scheduleCron: body.scheduleCron,
        retentionDays: body.retentionDays ?? 30,
      })
      .returning();
    return { policy };
  });

  app.get("/api/v1/backup-policies", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:read", user.canRestore);
    const policies = await db
      .select()
      .from(backupPolicies)
      .where(eq(backupPolicies.organizationId, user.organizationId));
    return { policies };
  });

  app.get("/api/v1/backup-jobs", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:read", user.canRestore);
    const jobs = await db
      .select()
      .from(backupJobs)
      .where(eq(backupJobs.organizationId, user.organizationId))
      .orderBy(desc(backupJobs.createdAt));
    return { jobs };
  });

  app.post("/api/v1/backup-jobs", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:write", user.canRestore);
    const body = req.body as { integrationId?: string; policyId?: string };
    if (!body.integrationId) throw new ApiError("VALIDATION_ERROR", "integrationId is required", 400);
    const job = await enqueueBackupJob(db, {
      organizationId: user.organizationId,
      integrationId: body.integrationId,
      policyId: body.policyId,
      actorId: user.id,
    });
    await queues.backupQueue.add("backup", { jobId: job.id }, { jobId: job.id, removeOnComplete: 100, removeOnFail: 100 });
    return { job };
  });

  app.get("/api/v1/backup-jobs/:id", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:read", user.canRestore);
    const { id } = req.params as { id: string };
    const [job] = await db
      .select()
      .from(backupJobs)
      .where(and(eq(backupJobs.id, id), eq(backupJobs.organizationId, user.organizationId)))
      .limit(1);
    if (!job) throw new ApiError("BACKUP_JOB_NOT_FOUND", "Backup job was not found", 404);
    return { job };
  });

  app.post("/api/v1/backup-jobs/:id/cancel", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:cancel", user.canRestore);
    const { id } = req.params as { id: string };
    const [job] = await db
      .select()
      .from(backupJobs)
      .where(and(eq(backupJobs.id, id), eq(backupJobs.organizationId, user.organizationId)))
      .limit(1);
    if (!job) throw new ApiError("BACKUP_JOB_NOT_FOUND", "Backup job was not found", 404);
    if (!["queued", "running", "verification_pending"].includes(job.status)) {
      throw new ApiError("JOB_NOT_CANCELLABLE", "This job cannot be cancelled", 400);
    }
    const [updated] = await db
      .update(backupJobs)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(eq(backupJobs.id, id))
      .returning();
    return { job: updated };
  });

  app.post("/api/v1/manifests/:id/verify", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:write", user.canRestore);
    const { id } = req.params as { id: string };
    const run = await verifyManifest(db, storage, id);
    return { verification: run };
  });

  app.get("/api/v1/recovery-points", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "backup:read", user.canRestore);
    const points = await listRecoveryPoints(db, user.organizationId);
    return { recoveryPoints: points };
  });

  app.post("/api/v1/restores/preview", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "restore:preview", user.canRestore);
    const body = req.body as { manifestId?: string; destination?: Record<string, unknown> };
    if (!body.manifestId) throw new ApiError("VALIDATION_ERROR", "manifestId is required", 400);
    const preview = await previewRestore(db, {
      organizationId: user.organizationId,
      manifestId: body.manifestId,
      destination: body.destination ?? {},
    });
    return { preview };
  });

  app.post("/api/v1/restores", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "restore:execute", user.canRestore);
    const body = req.body as {
      manifestId?: string;
      scope?: Record<string, unknown>;
      destination?: Record<string, unknown>;
      confirmation?: string;
    };
    if (!body.manifestId || !body.confirmation) {
      throw new ApiError("VALIDATION_ERROR", "manifestId and confirmation are required", 400);
    }
    const restore = await createRestoreJob(db, {
      organizationId: user.organizationId,
      manifestId: body.manifestId,
      actorId: user.id,
      scope: body.scope ?? {},
      destination: body.destination ?? {},
      confirmation: body.confirmation,
    });
    await queues.restoreQueue.add(
      "restore",
      { restoreId: restore.id },
      { jobId: restore.id, removeOnComplete: 100, removeOnFail: 100 },
    );
    return { restore };
  });

  app.get("/api/v1/restores", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "restore:preview", user.canRestore);
    const rows = await db
      .select()
      .from(restoreJobs)
      .where(eq(restoreJobs.organizationId, user.organizationId))
      .orderBy(desc(restoreJobs.createdAt));
    return { restores: rows };
  });

  app.get("/api/v1/audit-events", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "audit:read", user.canRestore);
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.organizationId, user.organizationId))
      .orderBy(desc(auditEvents.createdAt))
      .limit(200);
    return { events };
  });

  app.get("/api/v1/notifications", async (req) => {
    const user = await requireUser(req);
    assertPermission(user.role, "notification:read", user.canRestore);
    const rows = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.recipientId, user.id), eq(notifications.organizationId, user.organizationId)))
      .orderBy(desc(notifications.createdAt))
      .limit(100);
    return { notifications: rows };
  });

  app.get("/api/v1/setup", async (req) => {
    const user = await requireUser(req);
    const [integrationCount] = await db
      .select()
      .from(integrations)
      .where(eq(integrations.organizationId, user.organizationId))
      .limit(1);
    const [jobCount] = await db
      .select()
      .from(backupJobs)
      .where(eq(backupJobs.organizationId, user.organizationId))
      .limit(1);
    return {
      checklist: [
        { id: "account", label: "Sign in to your organization", done: true },
        { id: "integration", label: "Connect a supported integration", done: Boolean(integrationCount) },
        { id: "backup", label: "Run a manual test backup", done: Boolean(jobCount) },
        { id: "verify", label: "Confirm integrity verification passed", done: false },
      ],
      organization: {
        id: user.organizationId,
        name: user.organizationName,
      },
    };
  });

  return app;
}
