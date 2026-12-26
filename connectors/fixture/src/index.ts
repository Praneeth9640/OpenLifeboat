import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { registerConnector, type Connector } from "@openlifeboat/connector-sdk";

export function restoreDirectory(): string {
  return resolve(process.env.OPENLIFEBOAT_RESTORE_DIR ?? join(tmpdir(), "openlifeboat-restores"));
}

/** Resolves a user-supplied file name inside the restore directory, or returns null if it leaves it. */
export function resolveRestorePath(path: unknown): string | null {
  const name = path === undefined || path === "" ? "demo.txt" : String(path);
  const root = restoreDirectory();
  const full = resolve(root, name);
  return isAbsolute(name) || !full.startsWith(root + sep) ? null : full;
}

export const fixtureConnector: Connector = {
  id: "fixture",
  version: "0.3.0",
  displayName: "Fixture Demo",
  configSchema: {
    fields: [
      { name: "seed", type: "string", required: false, description: "Optional seed content" },
      { name: "token", type: "secret", required: true, description: "Demo secret (any value)" },
    ],
  },
  getCapabilities() {
    return [
      {
        resourceType: "file",
        backup: true,
        export: true,
        verify: true,
        restore: true,
        limitations: ["Demo only; stores synthetic content", "Restores only into the worker's restore directory"],
      },
    ];
  },
  async validateConnection(_config, secret) {
    if (!secret) return { ok: false, message: "Secret is required" };
    return { ok: true };
  },
  async enumerateResources() {
    return [{ type: "file", id: "demo", name: "demo.txt" }];
  },
  async backup(config, _secret, ctx) {
    await ctx.reportProgress("writing");
    await ctx.writeArtifact({
      relativePath: "demo.txt",
      data: Buffer.from(String(config.seed ?? "hello-openlifeboat"), "utf8"),
      contentType: "text/plain",
    });
    return {
      resources: [{ type: "file", id: "demo", name: "demo.txt", artifactPath: "demo.txt" }],
      completionStatus: "complete",
    };
  },
  async previewRestore(_config, _secret, resources, destination) {
    return {
      supported: resources,
      unsupported: [],
      warnings: destination.overwrite
        ? ["An existing file at the destination will be replaced"]
        : ["The restore fails if the destination file already exists"],
      blockers: resolveRestorePath(destination.path)
        ? []
        : ["destination.path must be a relative path inside the restore directory"],
      destructive: Boolean(destination.overwrite),
    };
  },
  async restore(_config, _secret, ctx, resources) {
    const path = resolveRestorePath(ctx.destination.path);
    if (!path) throw new Error("destination.path must be a relative path inside the restore directory");
    const data = await ctx.readArtifact("demo.txt");
    await mkdir(dirname(path), { recursive: true });
    try {
      await writeFile(path, data, { flag: ctx.destination.overwrite ? "w" : "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      return {
        succeeded: [],
        failed: resources.map((r) => ({ ...r, error: "The destination file already exists" })),
        skipped: [],
        validationStatus: "unknown",
      };
    }
    const matches = (await readFile(path)).equals(data);
    return { succeeded: resources, failed: [], skipped: [], validationStatus: matches ? "passed" : "failed" };
  },
  async drill(ctx) {
    const data = await ctx.readArtifact("demo.txt");
    const folder = await mkdtemp(join(tmpdir(), "olb-drill-"));
    try {
      const path = join(folder, "demo.txt");
      await writeFile(path, data);
      const ok = (await readFile(path)).equals(data);
      return [{ name: "demo.txt", ok, detail: `${data.length} bytes restored and compared` }];
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  },
};

registerConnector(fixtureConnector);
