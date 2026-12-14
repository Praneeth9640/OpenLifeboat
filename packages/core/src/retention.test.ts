import { describe, expect, it } from "vitest";
import { applyRetention } from "./retention.js";

describe("retention", () => {
  it("exports applyRetention", () => {
    expect(typeof applyRetention).toBe("function");
  });
});
