import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, resolve as resolvePath, sep } from "node:path";
import { Readable } from "node:stream";

export type ObjectMeta = {
  key: string;
  size?: number;
  etag?: string;
};

/** The object does not exist, as opposed to storage being unreachable. */
export class ObjectNotFoundError extends Error {
  constructor(key: string) {
    super(`Object not found: ${key}`);
    this.name = "ObjectNotFoundError";
  }
}

export type ObjectBody = Buffer | AsyncIterable<Uint8Array>;

/** Passes a body through while computing its size and SHA-256. */
function measured(body: ObjectBody) {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  async function* chunks(): AsyncGenerator<Uint8Array> {
    for await (const chunk of Buffer.isBuffer(body) ? [body] : body) {
      hash.update(chunk);
      sizeBytes += chunk.length;
      yield chunk;
    }
  }
  return { chunks: chunks(), result: () => ({ sizeBytes, checksum: hash.digest("hex") }) };
}

// S3 allows 10,000 parts, so this part size allows objects of about 312 GiB. Each upload holds
// a few parts in memory.
const S3_PART_BYTES = 32 * 1024 * 1024;
const S3_PARALLEL_PARTS = 2;

export interface ObjectStorage {
  ensureBucket(): Promise<void>;
  /** Stores the object in constant memory. If `body` throws, nothing is stored under `key`. */
  putObject(key: string, body: ObjectBody, contentType?: string): Promise<{ sizeBytes: number; checksum: string }>;
  /** Rejects with ObjectNotFoundError before returning a stream if the object does not exist. */
  getObject(key: string): Promise<AsyncIterable<Uint8Array>>;
  deleteObject(key: string): Promise<void>;
  listObjects(prefix: string): Promise<ObjectMeta[]>;
  healthCheck(): Promise<boolean>;
}

export type S3StorageConfig = {
  endpoint?: string;
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  forcePathStyle?: boolean;
};

export function createS3Storage(config: S3StorageConfig): ObjectStorage {
  const client = new S3Client({
    region: config.region ?? "us-east-1",
    endpoint: config.endpoint,
    forcePathStyle: config.forcePathStyle ?? true,
    // Not every S3-compatible provider supports the newer checksum headers. OpenLifeboat checks
    // the SHA-256 of every object itself.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });

  return {
    async ensureBucket() {
      try {
        await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
      } catch {
        await client.send(new CreateBucketCommand({ Bucket: config.bucket }));
      }
    },

    async putObject(key, body, contentType = "application/octet-stream") {
      const { chunks, result } = measured(body);
      // Uses a single request for small objects, and removes the parts of a failed upload.
      await new Upload({
        client,
        params: { Bucket: config.bucket, Key: key, Body: Readable.from(chunks), ContentType: contentType },
        partSize: S3_PART_BYTES,
        queueSize: S3_PARALLEL_PARTS,
      }).done();
      return result();
    },

    async getObject(key) {
      const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key })).catch((error: Error) => {
        throw error.name === "NoSuchKey" ? new ObjectNotFoundError(key) : error;
      });
      return (res.Body as Readable | undefined) ?? Readable.from([]);
    },

    async deleteObject(key) {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    },

    async listObjects(prefix) {
      const results: ObjectMeta[] = [];
      let token: string | undefined;
      do {
        const res = await client.send(
          new ListObjectsV2Command({ Bucket: config.bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const o of res.Contents ?? []) results.push({ key: o.Key ?? "", size: o.Size, etag: o.ETag });
        token = res.IsTruncated ? res.NextContinuationToken : undefined;
      } while (token);
      return results;
    },

    async healthCheck() {
      try {
        await client.send(new HeadBucketCommand({ Bucket: config.bucket }));
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function createMemoryStorage(): ObjectStorage & { store: Map<string, Buffer> } {
  const store = new Map<string, Buffer>();
  return {
    store,
    async ensureBucket() {},
    async putObject(key, body) {
      const { chunks, result } = measured(body);
      const parts: Uint8Array[] = [];
      for await (const chunk of chunks) parts.push(chunk);
      store.set(key, Buffer.concat(parts));
      return result();
    },
    async getObject(key) {
      const value = store.get(key);
      if (!value) throw new ObjectNotFoundError(key);
      // In pieces, like real storage.
      const size = 64 * 1024;
      return Readable.from(
        (function* () {
          for (let at = 0; at < value.length; at += size) yield value.subarray(at, at + size);
        })(),
      );
    },
    async deleteObject(key) {
      store.delete(key);
    },
    async listObjects(prefix) {
      return [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([key, buf]) => ({ key, size: buf.length }));
    },
    async healthCheck() {
      return true;
    },
  };
}

export function createFilesystemStorage(rootDir = process.env.LOCAL_STORAGE_DIR ?? "./tmp/object-storage"): ObjectStorage {
  const root = resolvePath(rootDir);

  function resolve(key: string) {
    const full = resolvePath(root, key);
    if (!full.startsWith(root + sep)) throw new Error("Storage key escapes the storage directory");
    return full;
  }

  return {
    async ensureBucket() {
      await mkdir(rootDir, { recursive: true });
    },
    async putObject(key, body) {
      const full = resolve(key);
      await mkdir(dirname(full), { recursive: true });
      // Write then rename, so a crash cannot leave a truncated object under its final name.
      const temp = `${full}.${randomUUID()}.partial`;
      const { chunks, result } = measured(body);
      try {
        const file = await open(temp, "wx");
        try {
          for await (const chunk of chunks) await file.appendFile(chunk);
          await file.sync();
        } finally {
          await file.close();
        }
        await rename(temp, full);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
      return result();
    },
    async getObject(key) {
      const file = await open(resolve(key)).catch((error: NodeJS.ErrnoException) => {
        throw error.code === "ENOENT" ? new ObjectNotFoundError(key) : error;
      });
      return file.createReadStream({ highWaterMark: 256 * 1024 });
    },
    async deleteObject(key) {
      try {
        await unlink(resolve(key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
    async listObjects(prefix) {
      const results: ObjectMeta[] = [];
      async function walk(dir: string, rel = "") {
        let entries: string[] = [];
        try {
          entries = await readdir(dir);
        } catch {
          return;
        }
        for (const entry of entries) {
          const full = resolvePath(dir, entry);
          const key = rel ? `${rel}/${entry}` : entry;
          const info = await stat(full);
          if (info.isDirectory()) await walk(full, key);
          else if (key.startsWith(prefix)) results.push({ key, size: info.size });
        }
      }
      await walk(root);
      return results;
    },
    async healthCheck() {
      try {
        await mkdir(rootDir, { recursive: true });
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function storageFromEnv(): ObjectStorage {
  if (process.env.STORAGE_DRIVER === "fs" || process.env.STORAGE_DRIVER === "filesystem") {
    return createFilesystemStorage();
  }
  if (process.env.STORAGE_DRIVER === "memory") {
    return createMemoryStorage();
  }
  return createS3Storage({
    endpoint: process.env.S3_ENDPOINT || undefined,
    region: process.env.S3_REGION ?? "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "minioadmin",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "minioadmin",
    bucket: process.env.S3_BUCKET ?? "openlifeboat",
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
  });
}
