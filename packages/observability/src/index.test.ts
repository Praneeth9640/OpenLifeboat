import { describe, expect, it } from "vitest";
import { redactObject } from "./index.js";

describe("observability", () => {
  it("redacts secrets", () => {
    const redacted = redactObject({
      password: "hunter2",
      token: "abc",
      nested: { apiKey: "xyz", ok: "fine" },
    });
    expect(redacted.password).toBe("[REDACTED]");
    expect(redacted.token).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).apiKey).toBe("[REDACTED]");
    expect((redacted.nested as Record<string, unknown>).ok).toBe("fine");
  });
});
