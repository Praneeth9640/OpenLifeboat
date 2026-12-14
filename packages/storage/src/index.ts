import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { sha256Hex } from "@openlifeboat/crypto";

export type ObjectMeta = {
  key: string;
  size?: number;
  etag?: string;
};

export interface ObjectStorage {
  ensureBucket(): Promise<void>;
  putObject(key: string, body: Buffer | Readable, contentType?: string): Promise<{ sizeBytes: number; checksum: string }>;
  getObject(key: string): Promise<Buffer>;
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
      const buffer = Buffer.isBuffer(body) ? body : Buffer.concat(await collectStream(body));
      const checksum = sha256Hex(buffer);
      if (buffer.length > 5 * 1024 * 1024) {
        const upload = new Upload({
          client,
          params: {
            Bucket: config.bucket,
            Key: key,
            Body: buffer,
            ContentType: contentType,
            Metadata: { checksum },
          },
        });
        await upload.done();
      } else {
        await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: buffer,
            ContentType: contentType,
            Metadata: { checksum },
          }),
        );
      }
      return { sizeBytes: buffer.length, checksum };
    },

    async getObject(key) {
      const res = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      if (!res.Body) return Buffer.alloc(0);
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    },

    async deleteObject(key) {
      await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key }));
    },

    async listObjects(prefix) {
      const res = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix,
        }),
      );
      return (res.Contents ?? []).map((o) => ({
        key: o.Key ?? "",
        size: o.Size,
        etag: o.ETag,
      }));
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
      const buffer = Buffer.isBuffer(body) ? body : Buffer.concat(await collectStream(body));
      store.set(key, buffer);
      return { sizeBytes: buffer.length, checksum: sha256Hex(buffer) };
    },
    async getObject(key) {
      const value = store.get(key);
      if (!value) throw new Error(`Object not found: ${key}`);
      return value;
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

async function collectStream(stream: Readable): Promise<Buffer[]> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return chunks;
}

export function createFilesystemStorage(rootDir = process.env.LOCAL_STORAGE_DIR ?? "./tmp/object-storage"): ObjectStorage {
  async function resolve(key: string) {
    const full = join(rootDir, key);
    await mkdir(dirname(full), { recursive: true });
    return full;
  }

  return {
    async ensureBucket() {
      await mkdir(rootDir, { recursive: true });
    },
    async putObject(key, body) {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.concat(await collectStream(body));
      const full = await resolve(key);
      await writeFile(full, buffer);
      return { sizeBytes: buffer.length, checksum: sha256Hex(buffer) };
    },
    async getObject(key) {
      return readFile(await resolve(key));
    },
    async deleteObject(key) {
      try {
        await unlink(await resolve(key));
      } catch {
        // ignore missing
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
          const full = join(dir, entry);
          const key = rel ? `${rel}/${entry}` : entry;
          const info = await stat(full);
          if (info.isDirectory()) await walk(full, key);
          else if (key.startsWith(prefix)) results.push({ key, size: info.size });
        }
      }
      await walk(rootDir);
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
    endpoint: process.env.S3_ENDPOINT,
    region: process.env.S3_REGION ?? "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? "minioadmin",
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? "minioadmin",
    bucket: process.env.S3_BUCKET ?? "openlifeboat",
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
  });
}
