import { spawn } from "node:child_process";
import { ConnectorError, registerConnector, type Connector } from "@openlifeboat/connector-sdk";

function runPgDump(connectionUrl: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("pg_dump", ["--no-owner", "--no-acl", "--format=plain", connectionUrl], {
      env: process.env,
    });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    child.stdout.on("data", (c) => chunks.push(Buffer.from(c)));
    child.stderr.on("data", (c) => errors.push(Buffer.from(c)));
    child.on("error", (err) => reject(new ConnectorError(err.message, "fatal")));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new ConnectorError(Buffer.concat(errors).toString("utf8") || "pg_dump failed", "fatal"));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
  });
}

export const postgresqlConnector: Connector = {
  id: "postgresql",
  version: "0.1.0",
  displayName: "PostgreSQL",
  configSchema: {
    fields: [
      {
        name: "databaseUrl",
        type: "string",
        required: false,
        description: "Optional override; secret usually holds the connection URL",
      },
      {
        name: "connectionUrl",
        type: "secret",
        required: true,
        description: "PostgreSQL connection URL for pg_dump",
      },
    ],
  },
  getCapabilities() {
    return [
      {
        resourceType: "database",
        backup: true,
        export: true,
        verify: true,
        restore: true,
        limitations: [
          "Uses pg_dump logical export (plain SQL)",
          "Roles, tablespaces, and some extension state may not restore fully",
          "Large objects and cross-version restores need operator validation",
        ],
      },
    ];
  },
  async validateConnection(config, secret) {
    const url = secret || String(config.databaseUrl ?? "");
    if (!url.startsWith("postgres")) {
      return { ok: false, message: "A postgres:// or postgresql:// URL is required" };
    }
    return { ok: true };
  },
  async enumerateResources(config, secret) {
    const url = new URL(secret || String(config.databaseUrl ?? "postgresql://localhost/db"));
    const dbName = url.pathname.replace(/^\//, "") || "database";
    return [{ type: "database", id: dbName, name: dbName }];
  },
  async backup(config, secret, ctx) {
    await ctx.reportProgress("pg_dump");
    const url = secret || String(config.databaseUrl ?? "");
    const dump = await runPgDump(url);
    const resources = await this.enumerateResources(config, secret, ctx.resourceScope);
    await ctx.writeArtifact({
      relativePath: "dump.sql",
      data: dump,
      contentType: "application/sql",
    });
    return { resources, completionStatus: "complete" };
  },
  async previewRestore(_config, _secret, resources, destination) {
    return {
      supported: resources.filter((r) => r.type === "database"),
      unsupported: resources.filter((r) => r.type !== "database").map((r) => ({ ...r, reason: "Unsupported" })),
      warnings: [
        "Restore executes SQL against the destination URL",
        destination.overwrite ? "Overwrite mode can be destructive" : "Non-overwrite restore may fail on existing objects",
      ],
      destructive: Boolean(destination.overwrite),
    };
  },
  async restore(_config, _secret, ctx, resources) {
    const dump = await ctx.readArtifact("dump.sql");
    const destinationUrl = String(ctx.destination.connectionUrl ?? "");
    if (!destinationUrl) {
      return {
        succeeded: [],
        failed: resources.map((r) => ({ ...r, error: "destination.connectionUrl required" })),
        skipped: [],
        validationStatus: "failed",
      };
    }

    await new Promise<void>((resolve, reject) => {
      const child = spawn("psql", [destinationUrl, "-v", "ON_ERROR_STOP=1"], { env: process.env });
      child.stdin.write(dump);
      child.stdin.end();
      let stderr = "";
      child.stderr.on("data", (c) => {
        stderr += String(c);
      });
      child.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new ConnectorError(stderr || "psql restore failed", "fatal"));
      });
    });

    return {
      succeeded: resources,
      failed: [],
      skipped: [],
      validationStatus: "passed",
    };
  },
};

registerConnector(postgresqlConnector);
