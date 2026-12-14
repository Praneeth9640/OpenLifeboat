import { describe, expect, it } from "vitest";
import { fixtureConnector } from "./index.js";

describe("fixture connector", () => {
  it("declares restore separately", () => {
    const caps = fixtureConnector.getCapabilities();
    expect(caps[0]?.backup).toBe(true);
    expect(caps[0]?.restore).toBe(true);
  });

  it("backs up synthetic content", async () => {
    const artifacts: string[] = [];
    const result = await fixtureConnector.backup({ seed: "abc" }, "token", {
      jobId: "j1",
      resourceScope: {},
      reportProgress: async () => {},
      writeArtifact: async (a) => {
        artifacts.push(a.relativePath);
        return { storageKey: a.relativePath, sizeBytes: 3, checksum: "x" };
      },
    });
    expect(result.completionStatus).toBe("complete");
    expect(artifacts).toContain("demo.txt");
  });
});
