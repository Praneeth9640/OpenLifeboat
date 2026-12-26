import { runMigrations } from "./migrations.js";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
for (const file of await runMigrations(connectionString)) console.log(`Applied ${file}`);
console.log("Migrations complete");
