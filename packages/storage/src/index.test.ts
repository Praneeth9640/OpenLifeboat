import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFilesystemStorage, createMemoryStorage, createS3Storage, ObjectNotFoundError, type ObjectStorage } from "./index.js";

async function read(storage: ObjectStorage, key: string) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of await storage.getObject(key)) chunks.push(chunk);
  return Buffer.concat(chunks);
}
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const root = await mkdtemp(join(tmpdir(), "olb-storage-"));
afterAll(() => rm(root, { recursive: true, force: true }));

const s3Endpoint = process.env.TEST_S3_ENDPOINT;
if (!s3Endpoint && process.env.CI) throw new Error("TEST_S3_ENDPOINT is required in CI");
const drivers: Record<string, (() => ObjectStorage) | null> = {
  memory: createMemoryStorage,
  filesystem: () => createFilesystemStorage(root),
  // A real S3 server, such as MinIO. Skipped locally when TEST_S3_ENDPOINT is not set.
  s3: s3Endpoint
    ? () =>
        createS3Storage({
          endpoint: s3Endpoint,
          accessKeyId: process.env.TEST_S3_ACCESS_KEY_ID ?? "minioadmin",
          secretAccessKey: process.env.TEST_S3_SECRET_ACCESS_KEY ?? "minioadmin",
          bucket: `olb-test-${randomUUID()}`,
        })
    : null,
};

for (const [name, create] of Object.entries(drivers)) {
  describe.skipIf(!create)(`${name} storage`, () => {
    let storage: ObjectStorage;
    beforeAll(async () => {
      storage = create!();
      await storage.ensureBucket();
      await storage.ensureBucket();
    });

    it("stores, lists and deletes objects", async () => {
      const data = Buffer.from("payload");
      expect(await storage.healthCheck()).toBe(true);
      expect(await storage.putObject("a/b c.txt", data)).toEqual({ sizeBytes: 7, checksum: sha256(data) });
      await storage.putObject("a/empty", Buffer.alloc(0));
      await storage.putObject("b/other", data);
      expect(await read(storage, "a/b c.txt")).toEqual(data);
      expect((await read(storage, "a/empty")).length).toBe(0);
      expect((await storage.listObjects("a/")).map((o) => [o.key, o.size]).sort()).toEqual([["a/b c.txt", 7], ["a/empty", 0]]);
      await storage.deleteObject("a/b c.txt");
      await storage.deleteObject("a/b c.txt");
      await expect(storage.getObject("a/b c.txt")).rejects.toBeInstanceOf(ObjectNotFoundError);
    });

    it("streams an object of several parts", async () => {
      const chunk = randomBytes(1024 * 1024);
      const hash = createHash("sha256");
      const stored = await storage.putObject(
        "large",
        (async function* () {
          for (let i = 0; i < 70; i += 1) {
            hash.update(chunk);
            yield chunk;
          }
        })(),
      );
      const expected = hash.digest("hex");
      expect(stored).toEqual({ sizeBytes: 70 * chunk.length, checksum: expected });
      expect(sha256(await read(storage, "large"))).toBe(expected);
    }, 60_000);

    it("stores nothing when the source fails", async () => {
      for (const chunks of [1, 40]) {
        const source = (async function* () {
          for (let i = 0; i < chunks; i += 1) yield Buffer.alloc(1024 * 1024);
          throw new Error("source broke");
        })();
        await expect(storage.putObject("broken/file", source)).rejects.toThrow("source broke");
      }
      expect(await storage.listObjects("broken/")).toEqual([]);
    }, 60_000);
  });
}

it("refuses keys outside the storage directory", async () => {
  await expect(createFilesystemStorage(root).putObject("../escape.txt", Buffer.from("x"))).rejects.toThrow(/escapes/);
});
