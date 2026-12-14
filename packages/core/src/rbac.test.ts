import { describe, expect, it } from "vitest";
import { hasPermission } from "./rbac.js";

describe("rbac", () => {
  it("grants restore to owner", () => {
    expect(hasPermission("owner", "restore:execute")).toBe(true);
  });

  it("denies restore to viewer", () => {
    expect(hasPermission("viewer", "restore:execute")).toBe(false);
  });

  it("allows operator cancel but not write", () => {
    expect(hasPermission("operator", "backup:cancel")).toBe(true);
    expect(hasPermission("operator", "backup:write")).toBe(false);
  });
});
