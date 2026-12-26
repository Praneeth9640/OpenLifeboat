import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Database = ReturnType<typeof createDb>;

/** The database or an open transaction on it. */
export type DbExecutor = Database | Parameters<Parameters<Database["transaction"]>[0]>[0];

export function createDb(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error("DATABASE_URL is required");
  }
  const client = postgres(connectionString, { max: 10 });
  return drizzle(client, { schema });
}
