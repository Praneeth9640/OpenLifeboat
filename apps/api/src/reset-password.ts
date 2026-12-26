import { loadEnv } from "@openlifeboat/observability";
loadEnv();
import { createInterface } from "node:readline/promises";
import { createDb } from "@openlifeboat/db";
import { resetPassword } from "@openlifeboat/core";

// Reads the password from standard input, so it does not end up in shell history or process lists.
const email = process.argv[2];
if (!email) {
  console.error("Usage: pnpm --filter @openlifeboat/api reset-password <email>   (the new password is read from standard input)");
  process.exit(1);
}
const input = createInterface({ input: process.stdin });
if (process.stdin.isTTY) console.log("New password (it is visible while you type):");
const { value } = await input[Symbol.asyncIterator]().next();
input.close();
try {
  const found = await resetPassword(createDb(), email, String(value ?? "").trim());
  console.log(found ? "Password changed. All sessions of this account were ended." : "No account has this email.");
  process.exit(found ? 0 : 1);
} catch (error) {
  console.error(error instanceof Error ? error.message : "Password reset failed");
  process.exit(1);
}
