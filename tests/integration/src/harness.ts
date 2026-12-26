import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe } from "vitest";
import postgres from "postgres";
import { createDb, integrations, memberships, organizations, runMigrations, users, type Database } from "@openlifeboat/db";
import { decryptStream, encryptSecret, encryptStream } from "@openlifeboat/crypto";
import { registerConnector, type BackupContext, type BackupResult } from "@openlifeboat/connector-sdk";
import type { JobQueue, Role } from "@openlifeboat/core";
import { createMemoryStorage } from "@openlifeboat/storage";

const adminUrl = process.env.TEST_DATABASE_URL;
if (!adminUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required in CI");
process.env.OPENLIFEBOAT_ENCRYPTION_KEY ??= Buffer.alloc(32, 7).toString("base64");

/** Skipped locally when TEST_DATABASE_URL is not set; CI always runs it. */
export const describeWithDatabase: (name: string, run: () => void) => void = (name, run) => {
  describe.skipIf(!adminUrl)(name, run);
};

export type Context = {
  db: Database;
  url: string;
  storage: ReturnType<typeof createMemoryStorage>;
  queue: JobQueue & { backups: Array<{ jobId: string; attempt: number }>; restores: string[]; drills: string[] };
};

export async function createDatabase(): Promise<{ url: string; drop: () => Promise<void> }> {
  const name = `olb_test_${randomUUID().replaceAll("-", "")}`;
  const admin = postgres(adminUrl!, { max: 1 });
  await admin.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(adminUrl!);
  url.pathname = `/${name}`;
  return {
    url: url.toString(),
    drop: async () => {
      await admin.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}

/** Gives a test file its own migrated database, in-memory storage, and a queue that records messages. */
export function useContext(): Context {
  const ctx = {} as Context;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    const database = await createDatabase();
    drop = database.drop;
    await runMigrations(database.url);
    const backups: Context["queue"]["backups"] = [];
    const restores: string[] = [];
    const drills: string[] = [];
    Object.assign(ctx, {
      db: createDb(database.url),
      url: database.url,
      storage: createMemoryStorage(),
      queue: {
        backups,
        restores,
        drills,
        enqueueBackup: async (jobId: string, attempt: number) => void backups.push({ jobId, attempt }),
        enqueueRestore: async (id: string) => void restores.push(id),
        enqueueDrill: async (id: string) => void drills.push(id),
      },
    });
  }, 30_000);
  afterAll(async () => {
    await ctx.db?.$client.end({ timeout: 2 });
    await drop?.();
  }, 30_000);
  return ctx;
}

export async function createTenant(db: Database, role: Role = "owner", passwordHash = "unused") {
  const suffix = randomUUID();
  const [org] = await db.insert(organizations).values({ name: "Test", slug: suffix }).returning();
  const [user] = await db
    .insert(users)
    .values({ email: `${suffix}@example.com`, displayName: "Test", passwordHash })
    .returning();
  await db.insert(memberships).values({ organizationId: org.id, userId: user.id, role });
  return { organizationId: org.id, actorId: user.id, email: user.email };
}

export async function addIntegration(
  db: Database,
  organizationId: string,
  connectorId = "scripted",
  secret = "s3cret",
  config: Record<string, unknown> = {},
) {
  const [row] = await db
    .insert(integrations)
    .values({ organizationId, connectorId, displayName: connectorId, encryptedSecret: encryptSecret(secret), config })
    .returning();
  return row;
}

type Script = (ctx: BackupContext) => Promise<BackupResult>;
const scripts = new Map<string, Script>();

/** Decides what the `scripted` connector does for integrations that carry this script name. */
export function script(run: Script): Record<string, unknown> {
  const name = randomUUID();
  scripts.set(name, run);
  return { script: name };
}

export const captureOne: Script = async (ctx) => {
  await ctx.writeArtifact({ relativePath: "one.txt", data: Buffer.from("one") });
  return { resources: [{ type: "item", id: "one", artifactPath: "one.txt" }], completionStatus: "complete" };
};

registerConnector({
  id: "scripted",
  version: "1.0.0",
  displayName: "Scripted",
  configSchema: { fields: [{ name: "script", type: "string", required: false }] },
  getCapabilities: () => [
    { resourceType: "item", backup: true, export: true, verify: true, restore: false },
  ],
  validateConnection: async () => ({ ok: true }),
  enumerateResources: async () => [{ type: "item", id: "one" }],
  backup: (config, _secret, ctx) => (scripts.get(String(config.script)) ?? captureOne)(ctx),
});

async function collect(source: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function* once(data: Buffer) {
  yield data;
}
export const encrypted = (data: Buffer) => collect(encryptStream(once(data)));
export const decrypted = (data: Buffer) => collect(decryptStream(once(data)));
