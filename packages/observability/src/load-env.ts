import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function loadEnv(candidates: string[] = []): void {
  const paths = [
    ...candidates,
    resolve(process.cwd(), ".env"),
    resolve(process.cwd(), "../../.env"),
    resolve(process.cwd(), "../../../.env"),
  ];
  for (const path of paths) {
    if (!existsSync(path)) continue;
    const text = readFileSync(path, "utf8");
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      // Services run from different directories, so a relative path must mean the same place for all of them.
      if (key === "LOCAL_STORAGE_DIR" || key === "OPENLIFEBOAT_RESTORE_DIR") value = resolve(dirname(path), value);
      if (process.env[key] === undefined) process.env[key] = value;
    }
    return;
  }
}
