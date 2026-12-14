import { describe, expect, it } from "vitest";
import { postgresqlConnector } from "./index.js";

describe("postgresql connector", () => {
  it("declares restore for database dumps", () => {
    const cap = postgresqlConnector.getCapabilities()[0];
    expect(cap?.backup).toBe(true);
    expect(cap?.restore).toBe(true);
  });

  it("validates connection urls", async () => {
    const ok = await postgresqlConnector.validateConnection({}, "postgresql://localhost/db");
    expect(ok.ok).toBe(true);
    const bad = await postgresqlConnector.validateConnection({}, "mysql://localhost/db");
    expect(bad.ok).toBe(false);
  });
});
