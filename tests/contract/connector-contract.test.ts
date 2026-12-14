import { describe, expect, it } from "vitest";
import { listConnectors } from "@openlifeboat/connector-sdk";
import "@openlifeboat/connector-fixture";
import "@openlifeboat/connector-github";
import "@openlifeboat/connector-postgresql";

describe("connector contract", () => {
  it("registers fixture, github, and postgresql", () => {
    const ids = listConnectors().map((c) => c.id).sort();
    expect(ids).toEqual(["fixture", "github", "postgresql"].sort());
  });

  it("never infers restore from backup", () => {
    for (const connector of listConnectors()) {
      for (const cap of connector.getCapabilities()) {
        if (cap.restore) expect(cap.backup).toBe(true);
        // restore must be explicit boolean on capability object
        expect(typeof cap.restore).toBe("boolean");
      }
    }
  });
});
