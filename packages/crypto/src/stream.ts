import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { getMasterKey } from "./master-key.js";

/**
 * File format `OLBENC1`, for files of any size in constant memory:
 *
 *   magic (8) | key id (8) | iv (12) | tag (16) | wrapped file key (32) | frame | frame | ...
 *
 * Every file has its own random key, wrapped by a key derived from the master key. The content is
 * split into 1 MiB frames, each encrypted with AES-256-GCM and followed by its 16-byte tag. The nonce
 * of a frame holds its position and whether it is the last one, so frames cannot be changed,
 * reordered, dropped or cut off without decryption failing.
 */
export const ENCRYPTION_FORMAT = "OLBENC1";

const ALGORITHM = "aes-256-gcm";
const MAGIC = Buffer.from(`${ENCRYPTION_FORMAT}\n`);
const FRAME_BYTES = 1024 * 1024;
const TAG_BYTES = 16;
const HEADER_BYTES = 76;

export class DecryptionError extends Error {
  constructor(
    message: string,
    /** `key`: written with another key. `data`: not a complete, unchanged encrypted file. */
    readonly reason: "key" | "data",
  ) {
    super(message);
    this.name = "DecryptionError";
  }
}

function wrappingKey(masterKey: Buffer): Buffer {
  // Separate from the key that encrypts integration secrets.
  return Buffer.from(hkdfSync("sha256", masterKey, "", "openlifeboat/artifacts/v1", 32));
}

function keyIdOf(wrapping: Buffer): Buffer {
  return createHash("sha256").update("openlifeboat/key-id/v1").update(wrapping).digest().subarray(0, 8);
}

/** Identifies the key that a file needs, without revealing anything about the key. */
export function artifactKeyId(masterKey = getMasterKey()): string {
  return keyIdOf(wrappingKey(masterKey)).toString("hex");
}

function frameNonce(index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUIntBE(index, 5, 6);
  nonce[11] = last ? 1 : 0;
  return nonce;
}

/** Regroups a stream into frames of `size` bytes. The last one may be shorter, or empty. */
async function* frames(source: AsyncIterable<Uint8Array>, size: number): AsyncGenerator<{ data: Buffer; last: boolean }> {
  let parts: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of source) {
    let rest = chunk;
    while (length + rest.length > size) {
      parts.push(rest.subarray(0, size - length));
      rest = rest.subarray(size - length);
      yield { data: Buffer.concat(parts), last: false };
      parts = [];
      length = 0;
    }
    if (rest.length) {
      parts.push(rest);
      length += rest.length;
    }
  }
  yield { data: Buffer.concat(parts), last: true };
}

export async function* encryptStream(source: AsyncIterable<Uint8Array>, masterKey = getMasterKey()): AsyncGenerator<Buffer> {
  const wrapping = wrappingKey(masterKey);
  const fileKey = randomBytes(32);
  const iv = randomBytes(12);
  const prefix = Buffer.concat([MAGIC, keyIdOf(wrapping)]);
  const wrap = createCipheriv(ALGORITHM, wrapping, iv).setAAD(prefix);
  const wrapped = Buffer.concat([wrap.update(fileKey), wrap.final()]);
  yield Buffer.concat([prefix, iv, wrap.getAuthTag(), wrapped]);

  let index = 0;
  for await (const { data, last } of frames(source, FRAME_BYTES)) {
    const cipher = createCipheriv(ALGORITHM, fileKey, frameNonce(index, last));
    yield Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
    index += 1;
  }
}

function openHeader(header: Buffer, masterKey: Buffer): Buffer {
  if (header.length < HEADER_BYTES || !header.subarray(0, 8).equals(MAGIC)) {
    throw new DecryptionError("This is not a file encrypted by OpenLifeboat", "data");
  }
  const wrapping = wrappingKey(masterKey);
  if (!header.subarray(8, 16).equals(keyIdOf(wrapping))) {
    throw new DecryptionError("This file was encrypted with a different OPENLIFEBOAT_ENCRYPTION_KEY", "key");
  }
  try {
    const unwrap = createDecipheriv(ALGORITHM, wrapping, header.subarray(16, 28), { authTagLength: TAG_BYTES })
      .setAAD(header.subarray(0, 16))
      .setAuthTag(header.subarray(28, 44));
    return Buffer.concat([unwrap.update(header.subarray(44, HEADER_BYTES)), unwrap.final()]);
  } catch {
    throw new DecryptionError("The encrypted file is damaged", "data");
  }
}

/** Yields only authenticated content. The last frame comes out after `source` has ended without an error. */
export async function* decryptStream(source: AsyncIterable<Uint8Array>, masterKey = getMasterKey()): AsyncGenerator<Buffer> {
  const input = source[Symbol.asyncIterator]();
  try {
    let start = Buffer.alloc(0);
    while (start.length < HEADER_BYTES) {
      const next = await input.next();
      if (next.done) break;
      start = Buffer.concat([start, next.value]);
    }
    const fileKey = openHeader(start, masterKey);
    const body = async function* () {
      yield start.subarray(HEADER_BYTES);
      for (let next = await input.next(); !next.done; next = await input.next()) yield next.value;
    };
    let index = 0;
    for await (const { data, last } of frames(body(), FRAME_BYTES + TAG_BYTES)) {
      let content: Buffer;
      try {
        const decipher = createDecipheriv(ALGORITHM, fileKey, frameNonce(index, last), { authTagLength: TAG_BYTES });
        decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
        content = Buffer.concat([decipher.update(data.subarray(0, -TAG_BYTES)), decipher.final()]);
      } catch {
        throw new DecryptionError("The encrypted file is damaged or incomplete", "data");
      }
      index += 1;
      if (content.length) yield content;
    }
  } finally {
    await input.return?.();
  }
}
