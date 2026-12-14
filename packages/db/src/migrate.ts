import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const migrationsFolder = join(__dirname, "..", "drizzle");

const sql = postgres(connectionString, { max: 1 });

await sql`
  CREATE TABLE IF NOT EXISTS openlifeboat_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )
`;

const files = (await readdir(migrationsFolder))
  .filter((f) => f.endsWith(".sql"))
  .sort();

for (const file of files) {
  const already = await sql<{ id: string }[]>`SELECT id FROM openlifeboat_migrations WHERE id = ${file}`;
  if (already.length) continue;
  const body = await readFile(join(migrationsFolder, file), "utf8");
  await sql.begin(async (tx) => {
    await tx.unsafe(body);
    await tx`INSERT INTO openlifeboat_migrations (id) VALUES (${file})`;
  });
  console.log(`Applied ${file}`);
}

await sql.end();
console.log("Migrations complete");
