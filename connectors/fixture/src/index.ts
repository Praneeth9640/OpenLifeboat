import type { Connector, ResourceRef } from "@openlifeboat/connector-sdk";
import { registerConnector } from "@openlifeboat/connector-sdk";

export const fixtureConnector: Connector = {
  id: "fixture",
  version: "0.1.0",
  displayName: "Fixture Demo",
  configSchema: {
    fields: [
      { name: "seed", type: "string", required: false, description: "Optional seed content" },
      { name: "token", type: "secret", required: true, description: "Demo secret" },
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
        limitations: ["Demo only; stores synthetic content"],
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
    await ctx.reportProgress("enumerating");
    const content = String(config.seed ?? "hello-openlifeboat");
    const resources: ResourceRef[] = [{ type: "file", id: "demo", name: "demo.txt" }];
    await ctx.reportProgress("writing");
    await ctx.writeArtifact({
      relativePath: "demo.txt",
      data: Buffer.from(content, "utf8"),
      contentType: "text/plain",
    });
    await ctx.writeArtifact({
      relativePath: "meta.json",
      data: Buffer.from(JSON.stringify({ resources }, null, 2), "utf8"),
      contentType: "application/json",
    });
    return { resources, completionStatus: "complete" };
  },
  async previewRestore(_config, _secret, resources, destination) {
    return {
      supported: resources.filter((r) => r.type === "file"),
      unsupported: resources.filter((r) => r.type !== "file").map((r) => ({ ...r, reason: "Unsupported type" })),
      warnings: destination.overwrite ? ["Overwrite enabled"] : [],
      destructive: Boolean(destination.overwrite),
    };
  },
  async restore(_config, _secret, ctx, resources) {
    const data = await ctx.readArtifact("demo.txt");
    const restoredPath = String(ctx.destination.path ?? "/tmp/openlifeboat-restore-demo.txt");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(restoredPath, data);
    return {
      succeeded: resources.filter((r) => r.type === "file"),
      failed: [],
      skipped: resources.filter((r) => r.type !== "file").map((r) => ({ ...r, reason: "Unsupported" })),
      validationStatus: "passed",
    };
  },
};

registerConnector(fixtureConnector);
