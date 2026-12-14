import { describe, expect, it } from "vitest";
import { createMemoryStorage } from "./index.js";
import { sha256Hex } from "@openlifeboat/crypto";

describe("memory storage", () => {
  it("puts and gets objects", async () => {
    const storage = createMemoryStorage();
    const data = Buffer.from("payload");
    const result = await storage.putObject("a/b.txt", data);
    expect(result.checksum).toBe(sha256Hex(data));
    expect(await storage.getObject("a/b.txt")).toEqual(data);
    expect((await storage.listObjects("a/")).length).toBe(1);
  });
});
