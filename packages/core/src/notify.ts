import { and, eq } from "drizzle-orm";
import { alertChannels, alertDeliveries, memberships, notifications, type DbExecutor } from "@openlifeboat/db";

/** Events that need someone's attention. Everything else goes only to channels that want all events. */
function isProblem(eventType: string): boolean {
  return /\.(failed|error|partial)$/.test(eventType);
}

/** Tells every member in the app, and queues an alert for each channel that wants this event. */
export async function notifyOrg(
  db: DbExecutor,
  organizationId: string,
  eventType: string,
  title: string,
  body: string,
): Promise<void> {
  const members = await db
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.organizationId, organizationId), eq(memberships.status, "active")));
  if (members.length) {
    await db
      .insert(notifications)
      .values(members.map((m) => ({ recipientId: m.userId, organizationId, eventType, title, body })));
  }
  const channels = await db
    .select({ id: alertChannels.id })
    .from(alertChannels)
    .where(
      and(
        eq(alertChannels.organizationId, organizationId),
        eq(alertChannels.enabled, true),
        isProblem(eventType) ? undefined : eq(alertChannels.events, "all"),
      ),
    );
  if (channels.length) {
    // Due by the same clock that deliverAlerts reads. The database clock can be slightly ahead of it.
    const nextAttemptAt = new Date();
    await db
      .insert(alertDeliveries)
      .values(channels.map((c) => ({ channelId: c.id, eventType, title, body, nextAttemptAt })));
  }
}
