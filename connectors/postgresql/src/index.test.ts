import { describe, expect, it } from "vitest";
import { classifyPostgresError, connectionEnv, portableDump, postgresqlConnector, RowCounter, streamOutput } from "./index.js";

async function* pieces(text: string, size: number) {
  const data = Buffer.from(text);
  for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size);
}
async function collect(source: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

describe("postgresql connector", () => {
  it("declares restore for database dumps", () => {
    const cap = postgresqlConnector.getCapabilities()[0];
    expect(cap?.backup).toBe(true);
    expect(cap?.restore).toBe(true);
  });

  it("passes connection details through the environment", () => {
    expect(connectionEnv("postgresql://bob:p%40ss@db.example:6543/app?sslmode=require")).toEqual({
      PGHOST: "db.example",
      PGPORT: "6543",
      PGDATABASE: "app",
      PGUSER: "bob",
      PGPASSWORD: "p@ss",
      PGSSLMODE: "require",
      PGCONNECT_TIMEOUT: "15",
    });
  });

  it("rejects unusable URLs without contacting anything", async () => {
    for (const url of ["mysql://localhost/db", "postgresql://localhost", "nonsense", ""]) {
      expect((await postgresqlConnector.validateConnection({}, url)).ok, url).toBe(false);
    }
  });

  it("classifies client errors", () => {
    const classOf = (text: string) => classifyPostgresError(text).errorClass;
    expect(classOf('FATAL:  password authentication failed for user "x"')).toBe("auth");
    expect(classOf("connection refused")).toBe("transient");
    expect(classOf("permission denied for table t")).toBe("permission");
    expect(classOf('FATAL:  database "x" does not exist')).toBe("validation");
    expect(classOf('ERROR:  relation "t" already exists')).toBe("fatal");
  });

  it("removes the header setting that servers before 17 reject, and nothing else", async () => {
    const setting = "SET transaction_timeout = 0;\n";
    const rest = `SET client_encoding = 'UTF8';\n${"-- padding\n".repeat(300)}COPY t FROM stdin;\n${setting}\\.\n`;
    for (const size of [1, 7, 1_999, 100_000]) {
      const strip = (text: string) => collect(portableDump(pieces(text, size)));
      expect(await strip(`SET lock_timeout = 0;\n${setting}${rest}`)).toBe(`SET lock_timeout = 0;\n${rest}`);
      expect(await strip(rest)).toBe(rest);
      expect(await strip(`x\n${setting}`)).toBe("x\n");
    }
  });

  it("counts the rows of each table while a dump passes through", async () => {
    const dump = [
      "SELECT 'COPY ';", "COPY public.boats (id, name) FROM stdin;", "1\tCOPY public.x (a) FROM stdin;", "2\tb", "", "\\.x", "\\.", "",
      'COPY public."Odd ""name. x" (id) FROM stdin;', "\\.", `COPY public.wide (${"column, ".repeat(5_000)}z) FROM stdin;`, "1", "\\.", "SELECT 1;",
    ].join("\n");
    for (const size of [1, 2, 3, 13, 4_096, 1_000_000]) {
      const counter = new RowCounter();
      expect(await collect(counter.watch(pieces(dump, size)))).toBe(dump);
      expect([...counter.counts], String(size)).toEqual([["public.boats", 4], ['public."Odd ""name. x"', 0], ["public.wide", 1]]);
    }
  });

  it("reports a client that fails after it produced output", async () => {
    const source = streamOutput("sh", ["-c", "echo partial; echo 'connection refused' >&2; exit 1"], "postgresql://h/db");
    expect((await source.next()).value?.toString()).toBe("partial\n");
    await expect(source.next()).rejects.toMatchObject({ errorClass: "transient" });
    await expect(collect(streamOutput("no-such-client", [], "postgresql://h/db"))).rejects.toThrow(/not installed/);
  });

  it("requires a destination and refuses to overwrite", async () => {
    const preview = (destination: Record<string, unknown>) =>
      postgresqlConnector.previewRestore!({}, "", [{ type: "database", id: "app" }], destination);
    expect((await preview({})).blockers).toHaveLength(1);
    expect((await preview({ connectionUrl: "postgresql://h/db" })).blockers).toEqual([]);
    expect((await preview({ connectionUrl: "postgresql://h/db", overwrite: true })).blockers).toHaveLength(1);
  });
});
