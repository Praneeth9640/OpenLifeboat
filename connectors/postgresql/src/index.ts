import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ConnectorError, registerConnector, type Connector, type DrillCheck } from "@openlifeboat/connector-sdk";

/**
 * Converts a connection URL to libpq environment variables. Command-line arguments are visible to
 * every local user, so the password must never be one of them.
 */
export function connectionEnv(connectionUrl: string): Record<string, string> {
  let url: URL;
  try {
    url = new URL(connectionUrl);
  } catch {
    throw new ConnectorError("The connection URL is not valid", "validation");
  }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new ConnectorError("A postgres:// or postgresql:// URL is required", "validation");
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!url.hostname || !database) throw new ConnectorError("The connection URL needs a host and a database", "validation");
  const env: Record<string, string> = {
    PGHOST: url.hostname.replace(/^\[|\]$/g, ""),
    PGPORT: url.port || "5432",
    PGDATABASE: database,
    PGCONNECT_TIMEOUT: "15",
  };
  if (url.username) env.PGUSER = decodeURIComponent(url.username);
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  for (const [param, name] of [
    ["sslmode", "PGSSLMODE"],
    ["sslrootcert", "PGSSLROOTCERT"],
    ["options", "PGOPTIONS"],
  ]) {
    const value = url.searchParams.get(param);
    if (value) env[name] = value;
  }
  return env;
}

export function classifyPostgresError(stderr: string): ConnectorError {
  const message = stderr.trim().split("\n").slice(0, 3).join(" ").slice(0, 400) || "The PostgreSQL client failed";
  if (/password authentication failed|no password supplied|role ".*" does not exist/i.test(stderr)) {
    return new ConnectorError(message, "auth");
  }
  if (/permission denied/i.test(stderr)) return new ConnectorError(message, "permission");
  if (/database ".*" does not exist|server version mismatch|extension ".*" is not available|could not open extension control file|could not translate host name/i.test(stderr)) {
    return new ConnectorError(message, "validation");
  }
  if (/connection refused|timeout expired|timed out|closed the connection|starting up|shutting down|too many clients/i.test(stderr)) {
    return new ConnectorError(message, "transient");
  }
  return new ConnectorError(message, "fatal");
}

function run(command: string, args: string[], connectionUrl: string, input?: Buffer, signal?: AbortSignal): Promise<Buffer> {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", ...connectionEnv(connectionUrl) };
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, signal, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(0, 20_000);
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(
        error.code === "ENOENT"
          ? new ConnectorError(`${command} is not installed on this host`, "fatal")
          : new ConnectorError(error.message, "fatal"),
      );
    });
    child.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(classifyPostgresError(stderr))));
    // The client may exit before reading everything; its exit code already reports why.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

/**
 * pg_dump 17 and later start every dump with a setting that older servers reject, which would make
 * a backup of an older server impossible to restore. The value is the default, so it can go.
 * Only the header is searched: the same text further down would be user data.
 */
export function portableDump(dump: Buffer): Buffer {
  const line = Buffer.from("\nSET transaction_timeout = 0;\n");
  const at = dump.subarray(0, 2_000).indexOf(line);
  return at === -1 ? dump : Buffer.concat([dump.subarray(0, at), dump.subarray(at + line.length - 1)]);
}

/** Rows per table in a plain-format dump, taken from its COPY blocks. Names are quoted as in SQL. */
export function dumpedRowCounts(dump: Buffer): Map<string, number> {
  const counts = new Map<string, number>();
  let table: string | null = null;
  let rows = 0;
  for (let start = 0; start < dump.length; ) {
    let end = dump.indexOf(10, start);
    if (end === -1) end = dump.length;
    if (table !== null) {
      if (end - start === 2 && dump[start] === 92 && dump[start + 1] === 46) {
        counts.set(table, rows);
        table = null;
      } else rows += 1;
    } else if (dump[start] === 67 && dump.subarray(start, start + 5).toString() === "COPY ") {
      const match = /^COPY ((?:"(?:[^"]|"")+"|[^\s."]+)\.(?:"(?:[^"]|"")+"|[^\s."]+)) (?:\(.*\) )?FROM stdin;$/.exec(
        dump.subarray(start, end).toString("utf8"),
      );
      if (match) {
        table = match[1]!;
        rows = 0;
      }
    }
    start = end + 1;
  }
  return counts;
}

function drillServer(): string | undefined {
  return process.env.OPENLIFEBOAT_DRILL_DATABASE_URL || undefined;
}

const PSQL = ["--no-psqlrc", "--no-password", "--quiet", "--set=ON_ERROR_STOP=1"];

export const postgresqlConnector: Connector = {
  id: "postgresql",
  version: "0.3.0",
  displayName: "PostgreSQL",
  configSchema: {
    fields: [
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
          "The dump is held in worker memory, so very large databases are not suitable yet",
          "Roles, tablespaces, ownership and grants are not included",
          "Restore needs an empty destination database; existing objects are never replaced",
          "Extensions and cross-version restores need operator validation",
        ],
      },
    ];
  },
  async validateConnection(_config, secret) {
    try {
      await run("psql", [...PSQL, "--command=select 1"], secret);
      return { ok: true };
    } catch (error) {
      if (error instanceof ConnectorError) return { ok: false, message: error.message };
      throw error;
    }
  },
  async enumerateResources(_config, secret) {
    const name = connectionEnv(secret).PGDATABASE;
    return [{ type: "database", id: name, name }];
  },
  async backup(config, secret, ctx) {
    const [database] = await this.enumerateResources(config, secret, ctx.resourceScope);
    await ctx.reportProgress("pg_dump");
    const dump = await run("pg_dump", ["--no-owner", "--no-acl", "--no-password", "--format=plain"], secret, undefined, ctx.signal);
    await ctx.writeArtifact({ relativePath: "dump.sql", data: dump, contentType: "application/sql" });
    return { resources: [{ ...database, artifactPath: "dump.sql" }], completionStatus: "complete" };
  },
  async previewRestore(_config, _secret, resources, destination) {
    const blockers: string[] = [];
    if (!destination.connectionUrl) blockers.push("destination.connectionUrl is required");
    else {
      try {
        connectionEnv(String(destination.connectionUrl));
      } catch (error) {
        blockers.push(`destination.connectionUrl: ${error instanceof Error ? error.message : "invalid"}`);
      }
    }
    if (destination.overwrite) blockers.push("Overwriting is not supported. Restore into an empty database");
    return {
      supported: resources,
      unsupported: [],
      warnings: [
        "Runs the backed-up SQL against the destination database",
        "Runs in one transaction: if any object already exists, nothing is changed",
      ],
      blockers,
      destructive: false,
    };
  },
  async restore(_config, _secret, ctx, resources) {
    const destinationUrl = String(ctx.destination.connectionUrl ?? "");
    const dump = portableDump(await ctx.readArtifact("dump.sql"));
    await run("psql", [...PSQL, "--single-transaction", "--output=/dev/null"], destinationUrl, dump);
    // psql confirms that every statement ran. It does not compare the data, so this is not "passed".
    return { succeeded: resources, failed: [], skipped: [], validationStatus: "unknown" };
  },
  drillBlocker() {
    return drillServer() ? null : "Set OPENLIFEBOAT_DRILL_DATABASE_URL to a disposable PostgreSQL server to run drills";
  },
  async drill(ctx) {
    const server = drillServer();
    if (!server) throw new ConnectorError("No drill server is configured", "validation");
    const dump = portableDump(await ctx.readArtifact("dump.sql"));
    const expected = [...dumpedRowCounts(dump)];
    const name = `olb_drill_${randomUUID().replaceAll("-", "")}`;
    const target = new URL(server);
    target.pathname = `/${name}`;

    await run("psql", [...PSQL, `--command=create database ${name} template template0`], server).catch((error: Error) => {
      // A problem of the drill server says nothing about the backup.
      throw new ConnectorError(`The drill server is not usable: ${error.message}`, "transient");
    });
    try {
      await run("psql", [...PSQL, "--single-transaction", "--output=/dev/null"], target.toString(), dump);
      const checks: DrillCheck[] = [{ name: "restore", ok: true, detail: "Every statement of the backup ran" }];
      if (expected.length) {
        const sql = expected.map(([table], i) => `select ${i}, count(*) from only ${table};`).join("\n");
        const out = await run("psql", [...PSQL, "--tuples-only", "--no-align"], target.toString(), Buffer.from(sql));
        const actual = new Map(out.toString().trim().split("\n").map((l) => l.split("|") as [string, string]));
        expected.forEach(([table, rows], i) => {
          const found = Number(actual.get(String(i)));
          checks.push({ name: table, ok: found === rows, detail: `${found} of ${rows} rows` });
        });
      }
      return checks;
    } finally {
      await run("psql", [...PSQL, `--command=drop database if exists ${name} with (force)`], server).catch(() => {
        // The result of the drill matters more than a leftover database on a disposable server.
      });
    }
  },
};

registerConnector(postgresqlConnector);
