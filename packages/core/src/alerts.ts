import { and, asc, eq, inArray, lt, lte, sql } from "drizzle-orm";
import { createTransport } from "nodemailer";
import { alertChannels, alertDeliveries, type Database } from "@openlifeboat/db";
import { decryptSecret, encryptSecret, hmacSha256Hex } from "@openlifeboat/crypto";
import { logger } from "@openlifeboat/observability";
import { badRequest, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";
import { safeErrorMessage } from "./jobs.js";

type Actor = { organizationId: string; actorId: string };
export type AlertChannelInput =
  | { type: "webhook"; url: string; secret?: string }
  | { type: "slack"; url: string }
  | { type: "email"; address: string };
export type AlertMessage = { id: string; eventType: string; title: string; body: string; createdAt: Date };
export type AlertSender = (channel: AlertChannelInput, message: AlertMessage) => Promise<void>;

export const MAX_ALERT_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 10_000;
/** While an alert is being sent, no other worker may pick it up. */
const LEASE_MS = 2 * 60_000;
const RETRY_BASE_MS = 30_000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/** The URL is a credential for most services, so only its host is ever returned. */
const publicColumns = {
  id: alertChannels.id,
  type: alertChannels.type,
  name: alertChannels.name,
  target: alertChannels.target,
  events: alertChannels.events,
  enabled: alertChannels.enabled,
  lastSentAt: alertChannels.lastSentAt,
  lastError: alertChannels.lastError,
  createdAt: alertChannels.createdAt,
};

export function emailConfigured(): boolean {
  return Boolean(process.env.SMTP_URL && process.env.SMTP_FROM);
}

function displayTarget(channel: AlertChannelInput): string {
  if (channel.type === "email") {
    if (!emailConfigured()) throw badRequest("EMAIL_NOT_CONFIGURED", "Set SMTP_URL and SMTP_FROM to send alerts by email");
    return channel.address;
  }
  const url = URL.canParse(channel.url) ? new URL(channel.url) : null;
  if (!url || !["http:", "https:"].includes(url.protocol)) throw badRequest("ALERT_URL_INVALID", "Enter an http:// or https:// URL");
  if (url.username || url.password) throw badRequest("ALERT_URL_INVALID", "The URL must not contain a user name or password");
  return url.host;
}

async function post(url: string, body: string, headers: Record<string, string> = {}): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "OpenLifeboat", ...headers },
      body,
      // A redirect could lead the message, and its signature, somewhere the user did not choose.
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (error) {
    const cause = error instanceof Error ? (error.cause as { code?: string } | undefined)?.code ?? error.name : "unknown";
    throw new Error(`No answer (${cause})`);
  }
  await response.body?.cancel();
  if (!response.ok) throw new Error(`Answered with status ${response.status}`);
}

export const sendAlert: AlertSender = async (channel, message) => {
  if (channel.type === "email") {
    if (!emailConfigured()) throw new Error("SMTP_URL and SMTP_FROM are not set");
    const transport = createTransport({
      url: process.env.SMTP_URL,
      connectionTimeout: SEND_TIMEOUT_MS,
      greetingTimeout: SEND_TIMEOUT_MS,
      socketTimeout: SEND_TIMEOUT_MS,
    });
    try {
      await transport.sendMail({
        from: process.env.SMTP_FROM,
        to: channel.address,
        subject: `[OpenLifeboat] ${message.title}`,
        text: `${message.title}\n\n${message.body}\n\n${message.eventType}, ${message.createdAt.toISOString()}\n`,
      });
    } finally {
      transport.close();
    }
    return;
  }
  if (channel.type === "slack") {
    const text = `*${message.title}*\n${message.body}`.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    return post(channel.url, JSON.stringify({ text }));
  }
  const body = JSON.stringify({
    id: message.id,
    event: message.eventType,
    title: message.title,
    message: message.body,
    createdAt: message.createdAt.toISOString(),
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  return post(
    channel.url,
    body,
    channel.secret
      ? {
          "x-openlifeboat-timestamp": timestamp,
          "x-openlifeboat-signature": `sha256=${hmacSha256Hex(`${timestamp}.${body}`, channel.secret)}`,
        }
      : {},
  );
};

const owned = (input: { organizationId: string; id: string }) =>
  and(eq(alertChannels.id, input.id), eq(alertChannels.organizationId, input.organizationId));
const missing = () => notFound("ALERT_CHANNEL_NOT_FOUND", "Alert channel was not found");

export async function listAlertChannels(db: Database, organizationId: string) {
  return db
    .select(publicColumns)
    .from(alertChannels)
    .where(eq(alertChannels.organizationId, organizationId))
    .orderBy(asc(alertChannels.createdAt));
}

export async function createAlertChannel(
  db: Database,
  input: Actor & { name: string; events: "problems" | "all"; channel: AlertChannelInput },
) {
  const target = displayTarget(input.channel);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(alertChannels)
      .values({
        organizationId: input.organizationId,
        type: input.channel.type,
        name: input.name,
        target,
        events: input.events,
        encryptedConfig: encryptSecret(JSON.stringify(input.channel)),
      })
      .returning(publicColumns);
    await recordAudit(tx, {
      ...input,
      action: "alert_channel.created",
      target: row.id,
      outcome: "success",
      metadata: { type: row.type },
    });
    return row;
  });
}

export async function updateAlertChannel(
  db: Database,
  input: Actor & { id: string; changes: { name?: string; events?: "problems" | "all"; enabled?: boolean } },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.update(alertChannels).set(input.changes).where(owned(input)).returning(publicColumns);
    if (!row) throw missing();
    // Alerts from before a pause would be confusing when they arrive after it.
    if (input.changes.enabled === false) {
      await tx.delete(alertDeliveries).where(and(eq(alertDeliveries.channelId, row.id), eq(alertDeliveries.status, "pending")));
    }
    await recordAudit(tx, { ...input, action: "alert_channel.updated", target: row.id, outcome: "success", metadata: input.changes });
    return row;
  });
}

export async function deleteAlertChannel(db: Database, input: Actor & { id: string }): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx.delete(alertChannels).where(owned(input)).returning({ id: alertChannels.id });
    if (!row) throw missing();
    await recordAudit(tx, { ...input, action: "alert_channel.deleted", target: row.id, outcome: "success" });
  });
}

const configOf = (channel: { encryptedConfig: string }) => JSON.parse(decryptSecret(channel.encryptedConfig)) as AlertChannelInput;

/** Sends a test message now and reports what happened, instead of retrying in the background. */
export async function testAlertChannel(
  db: Database,
  input: Actor & { id: string },
  send: AlertSender = sendAlert,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const [channel] = await db.select().from(alertChannels).where(owned(input)).limit(1);
  if (!channel) throw missing();
  let lastError: string | null = null;
  try {
    await send(configOf(channel), {
      id: channel.id,
      eventType: "alert.test",
      title: "Test alert",
      body: "Alerts from OpenLifeboat will arrive here.",
      createdAt: new Date(),
    });
  } catch (error) {
    lastError = safeErrorMessage(error, "The alert could not be sent");
  }
  await db
    .update(alertChannels)
    .set({ lastError, ...(lastError ? {} : { lastSentAt: new Date() }) })
    .where(owned(input));
  await recordAudit(db, { ...input, action: "alert_channel.tested", target: channel.id, outcome: lastError ? "failure" : "success" });
  return lastError ? { ok: false, message: lastError } : { ok: true };
}

/** Sends the alerts that are due. Safe to run in several workers. Returns how many were sent. */
export async function deliverAlerts(db: Database, send: AlertSender = sendAlert, now = new Date()): Promise<number> {
  const claimed = await db.transaction(async (tx) => {
    const due = await tx
      .select({ id: alertDeliveries.id })
      .from(alertDeliveries)
      .where(and(eq(alertDeliveries.status, "pending"), lte(alertDeliveries.nextAttemptAt, now)))
      .orderBy(asc(alertDeliveries.nextAttemptAt))
      .limit(20)
      .for("update", { skipLocked: true });
    if (!due.length) return [];
    return tx
      .update(alertDeliveries)
      .set({ attempt: sql`${alertDeliveries.attempt} + 1`, nextAttemptAt: new Date(now.getTime() + LEASE_MS) })
      .where(inArray(alertDeliveries.id, due.map((d) => d.id)))
      .returning();
  });
  const sent = await Promise.all(
    claimed.map(async (delivery) => {
      const [channel] = await db.select().from(alertChannels).where(eq(alertChannels.id, delivery.channelId)).limit(1);
      if (!channel) return 0;
      try {
        await send(configOf(channel), delivery);
      } catch (error) {
        const lastError = safeErrorMessage(error, "The alert could not be sent");
        const final = delivery.attempt >= MAX_ALERT_ATTEMPTS;
        await db
          .update(alertDeliveries)
          .set(final ? { status: "failed" } : { nextAttemptAt: new Date(now.getTime() + RETRY_BASE_MS * 4 ** (delivery.attempt - 1)) })
          .where(eq(alertDeliveries.id, delivery.id));
        await db.update(alertChannels).set({ lastError }).where(eq(alertChannels.id, channel.id));
        logger.warn("alert not delivered", { channelId: channel.id, attempt: delivery.attempt, final, error: lastError });
        return 0;
      }
      await db.update(alertDeliveries).set({ status: "sent" }).where(eq(alertDeliveries.id, delivery.id));
      await db.update(alertChannels).set({ lastSentAt: new Date(), lastError: null }).where(eq(alertChannels.id, channel.id));
      return 1;
    }),
  );
  return sent.reduce<number>((total, n) => total + n, 0);
}

export async function removeOldDeliveries(db: Database, now = new Date()): Promise<void> {
  await db
    .delete(alertDeliveries)
    .where(and(inArray(alertDeliveries.status, ["sent", "failed"]), lt(alertDeliveries.createdAt, new Date(now.getTime() - KEEP_MS))));
}
