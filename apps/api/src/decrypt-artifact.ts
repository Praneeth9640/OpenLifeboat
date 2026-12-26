import { loadEnv } from "@openlifeboat/observability";
loadEnv();
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { decryptStream } from "@openlifeboat/crypto";

// Reads an encrypted file from the backup storage without needing the metadata database. It uses
// only OPENLIFEBOAT_ENCRYPTION_KEY, so backups stay readable if the rest of OpenLifeboat is lost.
if (process.stdin.isTTY) {
  console.error("Usage: decrypt-artifact < dump.sql.enc > dump.sql");
  process.exit(1);
}
try {
  await pipeline(Readable.from(decryptStream(process.stdin)), process.stdout);
} catch (error) {
  console.error(`${error instanceof Error ? error.message : "Decryption failed"}. Do not use the output.`);
  process.exit(1);
}
