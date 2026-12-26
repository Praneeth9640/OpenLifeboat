import argon2 from "argon2";
import { and, eq, gt } from "drizzle-orm";
import { createDb, memberships, organizations, sessions, users, type Database } from "@openlifeboat/db";
import { randomToken, sha256Hex } from "@openlifeboat/crypto";
import { recordAudit } from "./audit.js";
import type { Role } from "./rbac.js";

export type AuthUser = {
  id: string;
  email: string;
  displayName: string;
  organizationId: string;
  organizationName: string;
  role: Role;
  canRestore: boolean;
  /** Nothing else is allowed until a generated password has been replaced. */
  mustChangePassword: boolean;
};

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2.verify(hash, password);
}

const DEFAULT_BOOTSTRAP_PASSWORD = "ChangeMeNow!";
export const MIN_PASSWORD_LENGTH = 12;

/** Operator-run account recovery: sets a new password and ends every session of the account. */
export async function resetPassword(db: Database, email: string, newPassword: string): Promise<boolean> {
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`The new password must have at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const passwordHash = await hashPassword(newPassword);
  return db.transaction(async (tx) => {
    const [user] = await tx
      .update(users)
      .set({ passwordHash, mustChangePassword: false })
      .where(eq(users.email, email.trim().toLowerCase()))
      .returning({ id: users.id });
    if (!user) return false;
    await tx.delete(sessions).where(eq(sessions.userId, user.id));
    const orgs = await tx.select().from(memberships).where(eq(memberships.userId, user.id));
    for (const org of orgs) {
      await recordAudit(tx, {
        organizationId: org.organizationId,
        action: "user.password_reset",
        target: user.id,
        outcome: "success",
        metadata: { via: "operator_cli" },
      });
    }
    return true;
  });
}

export async function bootstrapIfNeeded(db: Database = createDb()): Promise<void> {
  const existing = await db.select({ id: users.id }).from(users).limit(1);
  if (existing.length > 0) return;

  const email = (process.env.BOOTSTRAP_EMAIL ?? "admin@example.com").trim().toLowerCase();
  const password = process.env.BOOTSTRAP_PASSWORD ?? DEFAULT_BOOTSTRAP_PASSWORD;
  if (process.env.NODE_ENV === "production" && password === DEFAULT_BOOTSTRAP_PASSWORD) {
    throw new Error("Set BOOTSTRAP_PASSWORD to a private value before the first production start");
  }
  const orgName = process.env.BOOTSTRAP_ORG_NAME ?? "OpenLifeboat";
  const slug = orgName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "openlifeboat";

  const [user] = await db
    .insert(users)
    .values({
      email,
      displayName: "Owner",
      passwordHash: await hashPassword(password),
    })
    .returning();

  const [org] = await db
    .insert(organizations)
    .values({
      name: orgName,
      slug,
      settings: { singleTenant: true },
    })
    .returning();

  await db.insert(memberships).values({
    userId: user.id,
    organizationId: org.id,
    role: "owner",
    canRestore: true,
  });
}

export async function signIn(
  email: string,
  password: string,
  db: Database = createDb(),
): Promise<{ token: string; user: AuthUser } | null> {
  const [row] = await db.select().from(users).where(and(eq(users.email, email.trim().toLowerCase()), eq(users.status, "active"))).limit(1);
  if (!row) return null;
  const ok = await verifyPassword(row.passwordHash, password);
  if (!ok) return null;

  const [membership] = await db
    .select({
      organizationId: memberships.organizationId,
      role: memberships.role,
      canRestore: memberships.canRestore,
      organizationName: organizations.name,
    })
    .from(memberships)
    .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
    .where(and(eq(memberships.userId, row.id), eq(memberships.status, "active")))
    .limit(1);

  if (!membership) return null;

  const token = randomToken(32);
  const expiresAt = new Date(Date.now() + 1000 * 60 * 60 * 24 * 7);
  await db.insert(sessions).values({
    userId: row.id,
    tokenHash: sha256Hex(token),
    expiresAt,
  });

  return {
    token,
    user: {
      id: row.id,
      email: row.email,
      displayName: row.displayName,
      organizationId: membership.organizationId,
      organizationName: membership.organizationName,
      role: membership.role as Role,
      canRestore: membership.canRestore,
      mustChangePassword: row.mustChangePassword,
    },
  };
}

export async function signOut(token: string, db: Database = createDb()): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256Hex(token)));
}

export async function resolveSession(token: string, db: Database = createDb()): Promise<AuthUser | null> {
  const [session] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, sha256Hex(token)), gt(sessions.expiresAt, new Date())))
    .limit(1);
  if (!session) return null;

  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      mustChangePassword: users.mustChangePassword,
      organizationId: memberships.organizationId,
      organizationName: organizations.name,
      role: memberships.role,
      canRestore: memberships.canRestore,
    })
    .from(users)
    .innerJoin(memberships, eq(memberships.userId, users.id))
    .innerJoin(organizations, eq(organizations.id, memberships.organizationId))
    .where(and(eq(users.id, session.userId), eq(users.status, "active"), eq(memberships.status, "active")))
    .limit(1);

  if (!row) return null;
  return {
    ...row,
    role: row.role as Role,
  };
}
