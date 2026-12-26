import { describe, expect, it } from "vitest";
import { classifyPostgresError, connectionEnv, dumpedRowCounts, portableDump, postgresqlConnector } from "./index.js";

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

  it("removes the header setting that servers before 17 reject, and nothing else", () => {
    const setting = "SET transaction_timeout = 0;\n";
    const rest = `SET client_encoding = 'UTF8';\n${"-- padding\n".repeat(300)}COPY t FROM stdin;\n${setting}\\.\n`;
    expect(portableDump(Buffer.from(`SET lock_timeout = 0;\n${setting}${rest}`)).toString()).toBe(`SET lock_timeout = 0;\n${rest}`);
    expect(portableDump(Buffer.from(rest)).toString()).toBe(rest);
  });

  it("counts the rows of each table in a dump", () => {
    const dump = [
      "COPY public.boats (id, name) FROM stdin;", "1\tCOPY public.x (a) FROM stdin;", "2\tb", "\\.", "",
      'COPY public."Odd ""name. x" (id) FROM stdin;', "\\.", "SELECT 1;",
    ].join("\n");
    expect([...dumpedRowCounts(Buffer.from(dump))]).toEqual([["public.boats", 2], ['public."Odd ""name. x"', 0]]);
  });

  it("requires a destination and refuses to overwrite", async () => {
    const preview = (destination: Record<string, unknown>) =>
      postgresqlConnector.previewRestore!({}, "", [{ type: "database", id: "app" }], destination);
    expect((await preview({})).blockers).toHaveLength(1);
    expect((await preview({ connectionUrl: "postgresql://h/db" })).blockers).toEqual([]);
    expect((await preview({ connectionUrl: "postgresql://h/db", overwrite: true })).blockers).toHaveLength(1);
  });
});
