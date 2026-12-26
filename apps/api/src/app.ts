import { timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  ApiError,
  AuthzError,
  assertPermission,
  bootstrapIfNeeded,
  cancelBackupJob,
  changePassword,
  createAlertChannel,
  createDrill,
  createIntegration,
  createMember,
  createPolicy,
  createRestoreJob,
  deleteAlertChannel,
  deleteIntegration,
  emailConfigured,
  enqueueBackupJob,
  exportFromRecoveryPoint,
  getBackupJob,
  getRecoveryPoint,
  getRestore,
  listAlertChannels,
  listBackupJobs,
  listDrills,
  listIntegrations,
  listMembers,
  listPolicies,
  listRecoveryPoints,
  listRestores,
  previewRestore,
  recordAudit,
  resetMemberPassword,
  resolveSession,
  retryBackupJob,
  rotateIntegrationSecret,
  setRecoveryPointProtection,
  signIn,
  signOut,
  testAlertChannel,
  unauthorized,
  updateAlertChannel,
  updateMember,
  updatePolicy,
  validateIntegration,
  verifyManifest,
  type AuthUser,
  type Download,
  type Permission,
} from "@openlifeboat/core";
import {
  auditEvents,
  backupJobs,
  backupManifests,
  createDb,
  integrations,
  notifications,
  recoveryDrills,
  type Database,
} from "@openlifeboat/db";
import { usesExampleKey } from "@openlifeboat/crypto";
import { listConnectors } from "@openlifeboat/connector-sdk";
import { createCorrelationId, logger } from "@openlifeboat/observability";
import { createQueues, type Queues } from "@openlifeboat/queue";
import { storageFromEnv, type ObjectStorage } from "@openlifeboat/storage";
import * as schemas from "./schemas.js";
import { parse } from "./schemas.js";
import "@openlifeboat/connector-fixture";
import "@openlifeboat/connector-github";
import "@openlifeboat/connector-postgresql";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
  }
}

const SESSION_COOKIE = "olb_session";
const HEALTH_TIMEOUT_MS = 3_000;

export type AppDependencies = {
  db: Database;
  storage: ObjectStorage;
  queues: Pick<Queues, "jobs" | "connection" | "backupQueue" | "restoreQueue">;
};

async function succeeds(check: () => Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timed out")), HEALTH_TIMEOUT_MS);
    });
    return (await Promise.race([check(), timeout])) !== false;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function buildApp(deps?: AppDependencies) {
  const { db, storage, queues } = deps ?? { db: createDb(), storage: storageFromEnv(), queues: createQueues() };
  const webOrigin = process.env.WEB_ORIGIN ?? "http://localhost:5173";
  const app = Fastify({ logger: false, trustProxy: process.env.TRUST_PROXY === "true" });

  // The error handler comes first so that it also covers the plugins below.
  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, req, reply) => {
    if (err instanceof ApiError || err instanceof AuthzError) {
      return reply.status(err.status).send({ code: err.code, message: err.message, status: err.status });
    }
    const status = err.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      const code = status === 429 ? "RATE_LIMITED" : "BAD_REQUEST";
      return reply.status(status).send({ code, message: err.message, status });
    }
    logger.error("unhandled error", { correlationId: req.correlationId, error: err.message });
    return reply.status(500).send({
      code: "INTERNAL_ERROR",
      message: "Something went wrong. Please try again.",
      status: 500,
      correlationId: req.correlationId,
    });
  });
  app.setNotFoundHandler((_req, reply) =>
    reply.status(404).send({ code: "NOT_FOUND", message: "This endpoint does not exist", status: 404 }),
  );
  // Clients commonly send a JSON content type on requests without a body.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    if (body === "") return done(null, undefined);
    try {
      done(null, JSON.parse(body as string));
    } catch {
      done(new ApiError("INVALID_JSON", "The request body is not valid JSON", 400));
    }
  });

  app.addHook("onRequest", async (req, reply) => {
    req.correlationId = createCorrelationId();
    reply.header("x-correlation-id", req.correlationId);
  });
  // CSRF protection for the session cookie. Browsers always send Origin on cross-site writes.
  app.addHook("onRequest", async (req) => {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return;
    const origin = req.headers.origin;
    const sameHost = origin === `${req.protocol}://${req.headers.host}`;
    if ((origin && origin !== webOrigin && !sameHost) || (!origin && req.headers["sec-fetch-site"] === "cross-site")) {
      throw new ApiError("ORIGIN_REJECTED", "This request came from an untrusted origin", 403);
    }
  });
  app.addHook("onResponse", async (req, reply) => {
    logger.info("request", {
      correlationId: req.correlationId,
      method: req.method,
      route: req.routeOptions.url,
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime),
    });
  });

  await app.register(cors, { origin: webOrigin, credentials: true, methods: ["GET", "POST", "PATCH", "PUT", "DELETE"] });
  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: "1 minute" });
  await app.register(swagger, {
    openapi: {
      info: {
        title: "OpenLifeboat API",
        version: "0.4.0",
        description: "Control plane API for backup, verification, and recovery",
      },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  if (usesExampleKey()) {
    logger.warn("OPENLIFEBOAT_ENCRYPTION_KEY is the public example value, so stored credentials and backups are not protected");
  }
  await bootstrapIfNeeded(db);
  await storage.ensureBucket().catch((error: Error) => {
    logger.warn("object storage is not ready", { error: error.message });
  });

  async function currentUser(req: FastifyRequest, allowGeneratedPassword = false): Promise<AuthUser> {
    const token = req.cookies[SESSION_COOKIE];
    if (!token) throw unauthorized();
    const user = await resolveSession(token, db);
    if (!user) throw unauthorized("Session expired or invalid");
    if (user.mustChangePassword && !allowGeneratedPassword) {
      throw new ApiError("PASSWORD_CHANGE_REQUIRED", "Choose your own password first", 403);
    }
    return user;
  }
  async function authorize(req: FastifyRequest, permission: Permission) {
    const user = await currentUser(req);
    assertPermission(user.role, permission, user.canRestore);
    return { user, actor: { organizationId: user.organizationId, actorId: user.id } };
  }
  // A lost message is not a lost job: maintenance announces jobs that stay queued.
  async function announce(send: Promise<void>, target: string) {
    await send.catch((error: Error) => logger.error("could not enqueue; will retry", { target, error: error.message }));
  }

  async function checkHealth() {
    const [database, redis, objectStorage] = await Promise.all([
      succeeds(() => db.execute(sql`select 1`)),
      succeeds(() => queues.connection.ping()),
      succeeds(() => storage.healthCheck()),
    ]);
    const ok = database && redis && objectStorage;
    return { ok, body: { status: ok ? "ok" : "degraded", checks: { database, redis, objectStorage } } };
  }
  app.get("/api/v1/health", async () => (await checkHealth()).body);
  app.get("/api/v1/ready", async (_req, reply) => {
    const { ok, body } = await checkHealth();
    return reply.status(ok ? 200 : 503).send(body);
  });

  app.get("/api/v1/metrics", async (req, reply) => {
    const expected = process.env.METRICS_TOKEN;
    if (!expected) throw new ApiError("NOT_FOUND", "Metrics are disabled. Set METRICS_TOKEN to enable them", 404);
    const given = Buffer.from(req.headers.authorization ?? "");
    const wanted = Buffer.from(`Bearer ${expected}`);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) throw unauthorized("A valid metrics token is required");

    const [byStatus, byVerification, [totals], waiting, workers] = await Promise.all([
      db.select({ status: backupJobs.status, count: sql<number>`count(*)::int` }).from(backupJobs).groupBy(backupJobs.status),
      db
        .select({ status: backupManifests.verificationStatus, count: sql<number>`count(*)::int` })
        .from(backupManifests)
        .groupBy(backupManifests.verificationStatus),
      db
        .select({
          seconds: sql<number>`coalesce(sum(extract(epoch from ${backupJobs.finishedAt} - ${backupJobs.startedAt})), 0)::float8`,
        })
        .from(backupJobs)
        .where(eq(backupJobs.status, "succeeded")),
      Promise.all([queues.backupQueue, queues.restoreQueue].map((q) => q.getJobCountByTypes("waiting", "delayed"))),
      queues.backupQueue.getWorkersCount(),
    ]);
    const lines = [
      "# TYPE openlifeboat_backup_jobs gauge",
      ...byStatus.map((r) => `openlifeboat_backup_jobs{status="${r.status}"} ${r.count}`),
      "# TYPE openlifeboat_recovery_points gauge",
      ...byVerification.map((r) => `openlifeboat_recovery_points{verification="${r.status}"} ${r.count}`),
      "# TYPE openlifeboat_successful_backup_seconds_sum gauge",
      `openlifeboat_successful_backup_seconds_sum ${totals.seconds}`,
      "# TYPE openlifeboat_queue_depth gauge",
      `openlifeboat_queue_depth{queue="backup"} ${waiting[0]}`,
      `openlifeboat_queue_depth{queue="restore"} ${waiting[1]}`,
      "# TYPE openlifeboat_workers gauge",
      `openlifeboat_workers ${workers}`,
    ];
    return reply.type("text/plain; version=0.0.4").send(`${lines.join("\n")}\n`);
  });

  app.post(
    "/api/v1/auth/sign-in",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = parse(schemas.signInBody, req.body);
      const result = await signIn(body.email, body.password, db);
      if (!result) throw new ApiError("INVALID_CREDENTIALS", "Email or password is incorrect", 401);
      await recordAudit(db, {
        organizationId: result.user.organizationId,
        actorId: result.user.id,
        action: "auth.signed_in",
        outcome: "success",
      });
      reply.setCookie(SESSION_COOKIE, result.token, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        maxAge: 60 * 60 * 24 * 7,
      });
      return { user: result.user };
    },
  );
  app.post("/api/v1/auth/sign-out", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await signOut(token, db);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });
  app.get("/api/v1/auth/me", async (req) => ({ user: await currentUser(req, true) }));
  app.post("/api/v1/auth/password", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const user = await currentUser(req, true);
    await changePassword(db, {
      organizationId: user.organizationId,
      actorId: user.id,
      ...parse(schemas.changePasswordBody, req.body),
      sessionToken: req.cookies[SESSION_COOKIE]!,
    });
    return { ok: true };
  });

  app.get("/api/v1/members", async (req) => {
    const { user } = await authorize(req, "org:admin");
    return { members: await listMembers(db, user.organizationId) };
  });
  app.post("/api/v1/members", async (req, reply) => {
    const { actor } = await authorize(req, "org:admin");
    reply.header("cache-control", "no-store");
    return createMember(db, { ...actor, ...parse(schemas.createMemberBody, req.body) });
  });
  app.patch("/api/v1/members/:id", async (req) => {
    const { actor } = await authorize(req, "org:admin");
    const { id } = parse(schemas.idParams, req.params);
    return { member: await updateMember(db, { ...actor, id, changes: parse(schemas.updateMemberBody, req.body) }) };
  });
  app.post("/api/v1/members/:id/reset-password", async (req, reply) => {
    const { actor } = await authorize(req, "org:admin");
    reply.header("cache-control", "no-store");
    return resetMemberPassword(db, { ...actor, ...parse(schemas.idParams, req.params) });
  });

  app.get("/api/v1/alert-channels", async (req) => {
    const { user } = await authorize(req, "alert:write");
    return { channels: await listAlertChannels(db, user.organizationId), emailConfigured: emailConfigured() };
  });
  app.post("/api/v1/alert-channels", async (req) => {
    const { actor } = await authorize(req, "alert:write");
    return { channel: await createAlertChannel(db, { ...actor, ...parse(schemas.createAlertChannelBody, req.body) }) };
  });
  app.patch("/api/v1/alert-channels/:id", async (req) => {
    const { actor } = await authorize(req, "alert:write");
    const { id } = parse(schemas.idParams, req.params);
    return { channel: await updateAlertChannel(db, { ...actor, id, changes: parse(schemas.updateAlertChannelBody, req.body) }) };
  });
  app.delete("/api/v1/alert-channels/:id", async (req) => {
    const { actor } = await authorize(req, "alert:write");
    await deleteAlertChannel(db, { ...actor, ...parse(schemas.idParams, req.params) });
    return { ok: true };
  });
  app.post("/api/v1/alert-channels/:id/test", async (req) => {
    const { actor } = await authorize(req, "alert:write");
    return testAlertChannel(db, { ...actor, ...parse(schemas.idParams, req.params) });
  });

  app.get("/api/v1/connectors", async (req) => {
    await currentUser(req);
    return {
      connectors: listConnectors().map((c) => ({
        id: c.id,
        version: c.version,
        displayName: c.displayName,
        capabilities: c.getCapabilities(),
        configSchema: c.configSchema,
        drill: { supported: Boolean(c.drill), blocker: c.drillBlocker?.() ?? null },
      })),
    };
  });

  app.get("/api/v1/integrations", async (req) => {
    const { user } = await authorize(req, "integration:read");
    return { integrations: await listIntegrations(db, user.organizationId) };
  });
  app.post("/api/v1/integrations", async (req) => {
    const { actor } = await authorize(req, "integration:write");
    return { integration: await createIntegration(db, { ...actor, ...parse(schemas.createIntegrationBody, req.body) }) };
  });
  app.post("/api/v1/integrations/:id/validate", async (req) => {
    const { actor } = await authorize(req, "integration:write");
    return validateIntegration(db, { ...actor, ...parse(schemas.idParams, req.params) });
  });
  app.put("/api/v1/integrations/:id/secret", async (req) => {
    const { actor } = await authorize(req, "integration:write");
    const { id } = parse(schemas.idParams, req.params);
    const { secret } = parse(schemas.rotateSecretBody, req.body);
    return { integration: await rotateIntegrationSecret(db, { ...actor, id, secret }) };
  });
  app.delete("/api/v1/integrations/:id", async (req) => {
    const { actor } = await authorize(req, "integration:write");
    await deleteIntegration(db, { ...actor, ...parse(schemas.idParams, req.params) });
    return { ok: true };
  });

  app.get("/api/v1/backup-policies", async (req) => {
    const { user } = await authorize(req, "backup:read");
    return { policies: await listPolicies(db, user.organizationId) };
  });
  app.post("/api/v1/backup-policies", async (req) => {
    const { actor } = await authorize(req, "backup:write");
    return { policy: await createPolicy(db, { ...actor, ...parse(schemas.createPolicyBody, req.body) }) };
  });
  app.patch("/api/v1/backup-policies/:id", async (req) => {
    const { user, actor } = await authorize(req, "backup:write");
    const { id } = parse(schemas.idParams, req.params);
    const changes = parse(schemas.updatePolicyBody, req.body);
    if (changes.retentionDays !== undefined) assertPermission(user.role, "retention:write", user.canRestore);
    return { policy: await updatePolicy(db, { ...actor, id, changes }) };
  });

  app.get("/api/v1/backup-jobs", async (req) => {
    const { user } = await authorize(req, "backup:read");
    return listBackupJobs(db, user.organizationId, parse(schemas.jobsQuery, req.query));
  });
  app.post("/api/v1/backup-jobs", async (req) => {
    const { actor } = await authorize(req, "backup:write");
    const job = await enqueueBackupJob(db, { ...actor, ...parse(schemas.createBackupBody, req.body) });
    await announce(queues.jobs.enqueueBackup(job.id, job.attempt), job.id);
    return { job };
  });
  app.get("/api/v1/backup-jobs/:id", async (req) => {
    const { user } = await authorize(req, "backup:read");
    return { job: await getBackupJob(db, user.organizationId, parse(schemas.idParams, req.params).id) };
  });
  app.post("/api/v1/backup-jobs/:id/cancel", async (req) => {
    const { actor } = await authorize(req, "backup:cancel");
    return { job: await cancelBackupJob(db, { ...actor, ...parse(schemas.idParams, req.params) }) };
  });
  app.post("/api/v1/backup-jobs/:id/retry", async (req) => {
    const { actor } = await authorize(req, "backup:write");
    const job = await retryBackupJob(db, { ...actor, ...parse(schemas.idParams, req.params) });
    await announce(queues.jobs.enqueueBackup(job.id, job.attempt), job.id);
    return { job };
  });

  app.post("/api/v1/manifests/:id/verify", async (req) => {
    const { user, actor } = await authorize(req, "backup:write");
    const { id } = parse(schemas.idParams, req.params);
    const verification = await verifyManifest(db, storage, user.organizationId, id);
    await recordAudit(db, {
      ...actor,
      action: "recovery_point.verified",
      target: id,
      outcome: verification.status === "passed" ? "success" : "failure",
    });
    return { verification };
  });

  app.get("/api/v1/recovery-points", async (req) => {
    const { user } = await authorize(req, "backup:read");
    return { recoveryPoints: await listRecoveryPoints(db, user.organizationId, parse(schemas.page, req.query)) };
  });
  app.get("/api/v1/recovery-points/:id", async (req) => {
    const { user } = await authorize(req, "backup:read");
    return { recoveryPoint: await getRecoveryPoint(db, user.organizationId, parse(schemas.idParams, req.params).id) };
  });
  app.patch("/api/v1/recovery-points/:id", async (req) => {
    const { actor } = await authorize(req, "retention:write");
    const { id } = parse(schemas.idParams, req.params);
    const body = parse(schemas.protectionBody, req.body);
    return { recoveryPoint: await setRecoveryPointProtection(db, { ...actor, id, protected: body.protected }) };
  });
  app.get("/api/v1/recovery-points/:id/drills", async (req) => {
    const { user } = await authorize(req, "backup:read");
    return { drills: await listDrills(db, user.organizationId, parse(schemas.idParams, req.params).id) };
  });
  app.post("/api/v1/recovery-points/:id/drills", async (req) => {
    const { actor } = await authorize(req, "backup:write");
    const drill = await createDrill(db, { ...actor, manifestId: parse(schemas.idParams, req.params).id });
    await announce(queues.jobs.enqueueDrill(drill.id), drill.id);
    return { drill };
  });
  function sendDownload(reply: FastifyReply, file: Download) {
    return reply
      .type("application/octet-stream")
      .header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`)
      .header("x-content-type-options", "nosniff")
      .header("cache-control", "no-store")
      // If the artifact turns out to be damaged, the connection ends early and the length shows it.
      .header("content-length", file.sizeBytes)
      .send(Buffer.isBuffer(file.data) ? file.data : Readable.from(file.data, { objectMode: false }));
  }
  app.get("/api/v1/recovery-points/:id/manifest", async (req, reply) => {
    const { actor } = await authorize(req, "backup:export");
    return sendDownload(reply, await exportFromRecoveryPoint(db, storage, { ...actor, ...parse(schemas.idParams, req.params) }));
  });
  app.get("/api/v1/recovery-points/:id/artifacts/:artifactId", async (req, reply) => {
    const { actor } = await authorize(req, "backup:export");
    return sendDownload(reply, await exportFromRecoveryPoint(db, storage, { ...actor, ...parse(schemas.artifactParams, req.params) }));
  });

  app.post("/api/v1/restores/preview", async (req) => {
    const { user } = await authorize(req, "restore:preview");
    const body = parse(schemas.previewRestoreBody, req.body);
    return { preview: await previewRestore(db, { organizationId: user.organizationId, ...body }) };
  });
  app.post("/api/v1/restores", async (req) => {
    const { actor } = await authorize(req, "restore:execute");
    const restore = await createRestoreJob(db, { ...actor, ...parse(schemas.createRestoreBody, req.body) });
    await announce(queues.jobs.enqueueRestore(restore.id), restore.id);
    return { restore };
  });
  app.get("/api/v1/restores", async (req) => {
    const { user } = await authorize(req, "restore:preview");
    return { restores: await listRestores(db, user.organizationId, parse(schemas.page, req.query)) };
  });
  app.get("/api/v1/restores/:id", async (req) => {
    const { user } = await authorize(req, "restore:preview");
    return { restore: await getRestore(db, user.organizationId, parse(schemas.idParams, req.params).id) };
  });

  app.get("/api/v1/audit-events", async (req) => {
    const { user } = await authorize(req, "audit:read");
    const { limit, offset } = parse(schemas.page, req.query);
    const events = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.organizationId, user.organizationId))
      .orderBy(desc(auditEvents.createdAt), desc(auditEvents.id))
      .limit(limit)
      .offset(offset);
    return { events };
  });

  app.get("/api/v1/notifications", async (req) => {
    const { user } = await authorize(req, "notification:read");
    const rows = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.recipientId, user.id), eq(notifications.organizationId, user.organizationId)))
      .orderBy(desc(notifications.createdAt))
      .limit(100);
    return { notifications: rows };
  });

  app.get("/api/v1/setup", async (req) => {
    const user = await currentUser(req);
    const [[integration], [job], [verified], [tested]] = await Promise.all([
      db.select({ id: integrations.id }).from(integrations).where(eq(integrations.organizationId, user.organizationId)).limit(1),
      db.select({ id: backupJobs.id }).from(backupJobs).where(eq(backupJobs.organizationId, user.organizationId)).limit(1),
      db
        .select({ id: backupManifests.id })
        .from(backupManifests)
        .where(and(eq(backupManifests.organizationId, user.organizationId), eq(backupManifests.verificationStatus, "passed")))
        .limit(1),
      db
        .select({ id: recoveryDrills.id })
        .from(recoveryDrills)
        .where(and(eq(recoveryDrills.organizationId, user.organizationId), eq(recoveryDrills.status, "passed")))
        .limit(1),
    ]);
    return {
      checklist: [
        { id: "account", label: "Sign in to your organization", done: true },
        { id: "integration", label: "Connect a supported integration", done: Boolean(integration) },
        { id: "backup", label: "Run a manual test backup", done: Boolean(job) },
        { id: "verify", label: "Confirm integrity verification passed", done: Boolean(verified) },
        { id: "drill", label: "Prove a backup restores with a recovery drill", done: Boolean(tested) },
      ],
      organization: { id: user.organizationId, name: user.organizationName },
    };
  });

  return app;
}
