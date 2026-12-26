import { defineConfig } from "vitest/config";

// The code under test logs JSON lines; showing them only for failures keeps results readable.
export default defineConfig({ test: { silent: "passed-only", testTimeout: 15_000 } });
