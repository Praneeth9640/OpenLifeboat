import { and, eq } from "drizzle-orm";
import { memberships, notifications, type DbExecutor } from "@openlifeboat/db";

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
  if (!members.length) return;
  await db
    .insert(notifications)
    .values(members.map((m) => ({ recipientId: m.userId, organizationId, eventType, title, body })));
}
