import { randomBytes } from "node:crypto";
import { and, asc, eq, ne } from "drizzle-orm";
import { memberships, organizations, sessions, users, type Database, type DbExecutor } from "@openlifeboat/db";
import { sha256Hex } from "@openlifeboat/crypto";
import { badRequest, conflict, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";
import { hashPassword, MIN_PASSWORD_LENGTH, verifyPassword } from "./auth.js";
import type { Role } from "./rbac.js";

type Actor = { organizationId: string; actorId: string };

const publicColumns = {
  id: users.id,
  email: users.email,
  displayName: users.displayName,
  role: memberships.role,
  canRestore: memberships.canRestore,
  status: memberships.status,
  mustChangePassword: users.mustChangePassword,
  createdAt: memberships.createdAt,
};

async function findMember(db: DbExecutor, organizationId: string, userId: string) {
  const [member] = await db
    .select(publicColumns)
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(and(eq(memberships.organizationId, organizationId), eq(memberships.userId, userId)))
    .limit(1);
  if (!member) throw notFound("MEMBER_NOT_FOUND", "User was not found");
  return member;
}

export async function listMembers(db: Database, organizationId: string) {
  return db
    .select(publicColumns)
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(eq(memberships.organizationId, organizationId))
    .orderBy(asc(memberships.createdAt));
}

const temporaryPassword = () => randomBytes(15).toString("base64url");

/** Adds a user with a generated password. It is returned once and must be changed at the first sign-in. */
export async function createMember(
  db: Database,
  input: Actor & { email: string; displayName: string; role: Role; canRestore: boolean },
) {
  const password = temporaryPassword();
  const passwordHash = await hashPassword(password);
  const member = await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({ email: input.email.trim().toLowerCase(), displayName: input.displayName, passwordHash, mustChangePassword: true })
      .onConflictDoNothing({ target: users.email })
      .returning({ id: users.id });
    if (!user) throw conflict("EMAIL_IN_USE", "An account with this email already exists");
    await tx
      .insert(memberships)
      .values({ userId: user.id, organizationId: input.organizationId, role: input.role, canRestore: input.canRestore });
    await recordAudit(tx, {
      ...input,
      action: "member.created",
      target: user.id,
      outcome: "success",
      metadata: { role: input.role, canRestore: input.canRestore },
    });
    return findMember(tx, input.organizationId, user.id);
  });
  return { member, temporaryPassword: password };
}

export async function updateMember(
  db: Database,
  input: Actor & { id: string; changes: { role?: Role; canRestore?: boolean; status?: "active" | "disabled" } },
) {
  return db.transaction(async (tx) => {
    // One change of members at a time, so that two owners cannot remove each other.
    await tx.select({ id: organizations.id }).from(organizations).where(eq(organizations.id, input.organizationId)).for("update");
    const before = await findMember(tx, input.organizationId, input.id);
    const after = { ...before, ...input.changes };
    if (before.role === "owner" && before.status === "active" && (after.role !== "owner" || after.status !== "active")) {
      const [other] = await tx
        .select({ id: memberships.id })
        .from(memberships)
        .innerJoin(users, eq(users.id, memberships.userId))
        .where(
          and(
            eq(memberships.organizationId, input.organizationId),
            eq(memberships.role, "owner"),
            eq(memberships.status, "active"),
            eq(users.status, "active"),
            ne(memberships.userId, input.id),
          ),
        )
        .limit(1);
      if (!other) throw conflict("LAST_OWNER", "Make someone else an owner first. There must always be one active owner");
    }
    await tx
      .update(memberships)
      .set(input.changes)
      .where(and(eq(memberships.organizationId, input.organizationId), eq(memberships.userId, input.id)));
    if (after.status !== "active") await tx.delete(sessions).where(eq(sessions.userId, input.id));
    await recordAudit(tx, { ...input, action: "member.updated", target: input.id, outcome: "success", metadata: input.changes });
    return findMember(tx, input.organizationId, input.id);
  });
}

/** Replaces a member's password with a generated one and ends their sessions. */
export async function resetMemberPassword(db: Database, input: Actor & { id: string }) {
  if (input.id === input.actorId) throw badRequest("OWN_PASSWORD", "Change your own password in the settings");
  const password = temporaryPassword();
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    await findMember(tx, input.organizationId, input.id);
    await tx.update(users).set({ passwordHash, mustChangePassword: true }).where(eq(users.id, input.id));
    await tx.delete(sessions).where(eq(sessions.userId, input.id));
    await recordAudit(tx, { ...input, action: "member.password_reset", target: input.id, outcome: "success" });
  });
  return { temporaryPassword: password };
}

/** Changes the user's own password and ends their other sessions. */
export async function changePassword(
  db: Database,
  input: Actor & { currentPassword: string; newPassword: string; sessionToken: string },
): Promise<void> {
  const [user] = await db.select().from(users).where(eq(users.id, input.actorId)).limit(1);
  if (!user || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
    throw badRequest("PASSWORD_INCORRECT", "The current password is incorrect");
  }
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    throw badRequest("PASSWORD_TOO_SHORT", `The new password must have at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (input.newPassword === input.currentPassword) throw badRequest("PASSWORD_UNCHANGED", "Choose a different password");
  const passwordHash = await hashPassword(input.newPassword);
  await db.transaction(async (tx) => {
    // Only if no reset happened in the meantime.
    const [changed] = await tx
      .update(users)
      .set({ passwordHash, mustChangePassword: false })
      .where(and(eq(users.id, user.id), eq(users.passwordHash, user.passwordHash)))
      .returning({ id: users.id });
    if (!changed) throw conflict("PASSWORD_CHANGED", "The password was changed elsewhere. Sign in again");
    await tx.delete(sessions).where(and(eq(sessions.userId, user.id), ne(sessions.tokenHash, sha256Hex(input.sessionToken))));
    await recordAudit(tx, { ...input, action: "user.password_changed", target: user.id, outcome: "success" });
  });
}
