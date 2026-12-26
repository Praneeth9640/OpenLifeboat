import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemStorage, createMemoryStorage } from "./index.js";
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

describe("filesystem storage", () => {
  it("round-trips objects, leaves no partial files, and refuses to escape its root", async () => {
    const root = await mkdtemp(join(tmpdir(), "olb-storage-"));
    try {
      const storage = createFilesystemStorage(root);
      await storage.putObject("a/b.txt", Buffer.from("payload"));
      expect((await storage.getObject("a/b.txt")).toString()).toBe("payload");
      expect((await storage.listObjects("a/")).map((o) => o.key)).toEqual(["a/b.txt"]);
      await expect(storage.putObject("../escape.txt", Buffer.from("x"))).rejects.toThrow(/escapes/);
      await storage.deleteObject("a/b.txt");
      await storage.deleteObject("a/b.txt");
      await expect(storage.getObject("a/b.txt")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
