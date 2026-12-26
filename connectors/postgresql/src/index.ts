import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";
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

type Source = AsyncIterable<Uint8Array>;

function start(command: string, args: string[], connectionUrl: string, signal?: AbortSignal) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: "C", ...connectionEnv(connectionUrl) };
  const child = spawn(command, args, { env, signal, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    if (stderr.length < 20_000) stderr += chunk.toString("utf8");
  });
  // The client may exit before reading everything; its exit code already reports why.
  child.stdin.on("error", () => {});
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", (error: NodeJS.ErrnoException) => {
      reject(new ConnectorError(error.code === "ENOENT" ? `${command} is not installed on this host` : error.message, "fatal"));
    });
    child.on("close", (code) => (code === 0 ? resolve() : reject(classifyPostgresError(stderr))));
  });
  // Awaited later; until then a failure must not count as unhandled.
  done.catch(() => {});
  return { child, done };
}

/** Streams the output of a client. Throws at the end if the client failed, so output is never taken as complete. */
export async function* streamOutput(command: string, args: string[], connectionUrl: string, signal?: AbortSignal): AsyncGenerator<Buffer> {
  const { child, done } = start(command, args, connectionUrl, signal);
  child.stdin.end();
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer;
    await done;
  } finally {
    child.kill();
  }
}

/** Runs a client with small output. */
async function run(command: string, args: string[], connectionUrl: string, input?: Source): Promise<Buffer> {
  const { child, done } = start(command, args, connectionUrl);
  const out: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  let inputError: { error: unknown } | undefined;
  if (input) {
    const guarded = async function* () {
      try {
        yield* input;
      } catch (error) {
        // Before the pipe closes: psql would take the end of its input as the end of the backup and commit.
        child.kill("SIGKILL");
        inputError = { error };
        throw error;
      }
    };
    await pipeline(Readable.from(guarded()), child.stdin).catch(() => {});
  } else child.stdin.end();
  try {
    await done;
  } catch (error) {
    throw inputError ? inputError.error : error;
  }
  if (!child.stdout.readableEnded) await finished(child.stdout);
  return Buffer.concat(out);
}

/**
 * pg_dump 17 and later start every dump with a setting that older servers reject, which would make
 * a backup of an older server impossible to restore. The value is the default, so it can go.
 * Only the header is searched: the same text further down would be user data.
 */
export async function* portableDump(dump: Source): AsyncGenerator<Uint8Array> {
  const line = Buffer.from("\nSET transaction_timeout = 0;\n");
  let header: Buffer | null = Buffer.alloc(0);
  const strip = (data: Buffer) => {
    const at = data.subarray(0, 2_000).indexOf(line);
    return at === -1 ? data : Buffer.concat([data.subarray(0, at), data.subarray(at + line.length - 1)]);
  };
  for await (const chunk of dump) {
    if (!header) {
      yield chunk;
      continue;
    }
    header = Buffer.concat([header, chunk]);
    if (header.length >= 2_000) {
      yield strip(header);
      header = null;
    }
  }
  if (header) yield strip(header);
}

const COPY_START = "COPY ";
const MAX_COPY_STATEMENT = 1024 * 1024;

/** Counts the rows per table in a plain-format dump while it passes through. Names are quoted as in SQL. */
export class RowCounter {
  readonly counts = new Map<string, number>();
  private table: string | null = null;
  private rows = 0;
  /** The start of a line that continues in the next chunk, as far as it matters. */
  private partial = Buffer.alloc(0);
  private inLine = false;

  async *watch(dump: Source): AsyncGenerator<Uint8Array> {
    for await (const chunk of dump) {
      this.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length));
      yield chunk;
    }
    if (this.inLine) this.line(this.partial);
  }

  private push(chunk: Buffer): void {
    for (let start = 0; start < chunk.length; ) {
      const end = chunk.indexOf(10, start);
      const piece = chunk.subarray(start, end === -1 ? chunk.length : end);
      if (end === -1) {
        this.keep(piece);
        this.inLine = true;
        return;
      }
      if (this.inLine) {
        this.keep(piece);
        this.line(this.partial);
        this.partial = Buffer.alloc(0);
        this.inLine = false;
      } else this.line(piece);
      start = end + 1;
    }
  }

  private keep(piece: Buffer): void {
    const relevant =
      this.table === null && (this.partial.length < COPY_START.length || this.partial.toString("latin1", 0, 5) === COPY_START);
    // Inside a table only the end marker matters, and outside only COPY statements do.
    const limit = this.table !== null ? 3 : relevant ? MAX_COPY_STATEMENT : COPY_START.length;
    if (this.partial.length < limit) this.partial = Buffer.concat([this.partial, piece.subarray(0, limit - this.partial.length)]);
  }

  private line(text: Buffer): void {
    if (this.table !== null) {
      if (text.length === 2 && text[0] === 92 && text[1] === 46) {
        this.counts.set(this.table, this.rows);
        this.table = null;
      } else this.rows += 1;
    } else if (text[0] === 67 && text.toString("latin1", 0, 5) === COPY_START) {
      const match = /^COPY ((?:"(?:[^"]|"")+"|[^\s."]+)\.(?:"(?:[^"]|"")+"|[^\s."]+)) (?:\(.*\) )?FROM stdin;$/.exec(text.toString("utf8"));
      if (match) {
        this.table = match[1]!;
        this.rows = 0;
      }
    }
  }
}

function drillServer(): string | undefined {
  return process.env.OPENLIFEBOAT_DRILL_DATABASE_URL || undefined;
}

const PSQL = ["--no-psqlrc", "--no-password", "--quiet", "--set=ON_ERROR_STOP=1"];

export const postgresqlConnector: Connector = {
  id: "postgresql",
  version: "0.4.0",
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
    const dump = streamOutput("pg_dump", ["--no-owner", "--no-acl", "--no-password", "--format=plain"], secret, ctx.signal);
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
    const dump = portableDump(ctx.openArtifact("dump.sql"));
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
    const name = `olb_drill_${randomUUID().replaceAll("-", "")}`;
    const target = new URL(server);
    target.pathname = `/${name}`;

    await run("psql", [...PSQL, `--command=create database ${name} template template0`], server).catch((error: Error) => {
      // A problem of the drill server says nothing about the backup.
      throw new ConnectorError(`The drill server is not usable: ${error.message}`, "transient");
    });
    try {
      const counter = new RowCounter();
      const dump = portableDump(ctx.openArtifact("dump.sql"));
      await run("psql", [...PSQL, "--single-transaction", "--output=/dev/null"], target.toString(), counter.watch(dump));
      const expected = [...counter.counts];
      const checks: DrillCheck[] = [{ name: "restore", ok: true, detail: "Every statement of the backup ran" }];
      if (expected.length) {
        const sql = expected.map(([table], i) => `select ${i}, count(*) from only ${table};`).join("\n");
        const out = await run("psql", [...PSQL, "--tuples-only", "--no-align"], target.toString(), Readable.from([Buffer.from(sql)]));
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
