import { describe, expect, it } from "vitest";
import { ConnectorError, assertRestoreSupported, registerConnector, listConnectors, type Connector } from "./index.js";

const fixture: Connector = {
  id: "test",
  version: "0.0.1",
  displayName: "Test",
  configSchema: { fields: [] },
  getCapabilities: () => [{ resourceType: "file", backup: true, export: true, verify: true, restore: false }],
  validateConnection: async () => ({ ok: true }),
  enumerateResources: async () => [],
  backup: async () => ({ resources: [], completionStatus: "complete" }),
};

describe("connector-sdk", () => {
  it("registers connectors", () => {
    registerConnector(fixture);
    expect(listConnectors().some((c) => c.id === "test")).toBe(true);
  });

  it("blocks unsupported restore", () => {
    expect(() => assertRestoreSupported(fixture, "file")).toThrow(ConnectorError);
  });
});
