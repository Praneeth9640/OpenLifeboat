import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const migrationsFolder = join(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");
const LOCK_ID = 7_310_442;

/** Applies pending migrations in file order, each in its own transaction. Returns those applied. */
export async function runMigrations(connectionString: string): Promise<string[]> {
  const sql = postgres(connectionString, { max: 1, onnotice: () => {} });
  const applied: string[] = [];
  try {
    await sql`SELECT pg_advisory_lock(${LOCK_ID})`;
    await sql`
      CREATE TABLE IF NOT EXISTS openlifeboat_migrations (
        id text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;
    const files = (await readdir(migrationsFolder)).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const already = await sql<{ id: string }[]>`SELECT id FROM openlifeboat_migrations WHERE id = ${file}`;
      if (already.length) continue;
      const body = await readFile(join(migrationsFolder, file), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(body);
        await tx`INSERT INTO openlifeboat_migrations (id) VALUES (${file})`;
      });
      applied.push(file);
    }
    return applied;
  } finally {
    await sql.end();
  }
}
