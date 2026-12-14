import { describe, expect, it } from "vitest";
import { githubConnector } from "./index.js";

describe("github connector", () => {
  it("does not infer restore from backup", () => {
    for (const cap of githubConnector.getCapabilities()) {
      expect(cap.backup).toBe(true);
      expect(cap.restore).toBe(false);
    }
  });
});
