import { describe, expect, it } from "vitest";
import { hasPermission } from "@openlifeboat/core";

describe("api authz contract", () => {
  it("keeps restore separate from viewer role", () => {
    expect(hasPermission("viewer", "backup:read")).toBe(true);
    expect(hasPermission("viewer", "restore:execute")).toBe(false);
  });
});
