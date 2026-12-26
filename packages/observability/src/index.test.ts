import { describe, expect, it } from "vitest";
import { redactObject, redactText } from "./index.js";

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

  it("redacts credentials inside free text", () => {
    expect(redactText("connect postgresql://bob:p%40ss@db/app failed")).toBe("connect postgresql://[REDACTED]@db/app failed");
    expect(redactText("password=hunter2 host=db")).toBe("password=[REDACTED] host=db");
    expect(redactText("bad ghp_abcdefghijklmnop")).toBe("bad [REDACTED]");
    expect(redactText("see https://example.com/a@b")).toBe("see https://example.com/a@b");
  });
});
