import { createHash } from "node:crypto";
import { artifactKeyId, decryptStream, DecryptionError, ENCRYPTION_FORMAT, encryptStream } from "@openlifeboat/crypto";
import { ObjectNotFoundError, type ObjectBody, type ObjectStorage } from "@openlifeboat/storage";
import { ApiError, conflict } from "./errors.js";

/** Storage could not be written. Worth another attempt, unlike an error of the data source. */
export class StorageUnavailable extends Error {}

export type StoredArtifact = {
  storageKey: string;
  /** SHA-256 of the object as stored. */
  checksum: string;
  /** Empty for backups made before version 0.4.0, which are not encrypted. */
  encryption: Record<string, unknown>;
};

/** Encrypts and stores a body of any size in constant memory. Errors of the body are rethrown as they are. */
export async function storeEncrypted(storage: ObjectStorage, storageKey: string, body: ObjectBody, signal?: AbortSignal) {
  const hash = createHash("sha256");
  let sizeBytes = 0;
  let sourceError: { error: unknown } | undefined;
  async function* content(): AsyncGenerator<Uint8Array> {
    try {
      for await (const chunk of Buffer.isBuffer(body) ? [body] : body) {
        signal?.throwIfAborted();
        hash.update(chunk);
        sizeBytes += chunk.length;
        yield chunk;
      }
    } catch (error) {
      sourceError = { error };
      throw error;
    }
  }
  const encryption = { format: ENCRYPTION_FORMAT, keyId: artifactKeyId() };
  try {
    const stored = await storage.putObject(storageKey, encryptStream(content()));
    return {
      storageKey,
      sizeBytes,
      checksum: stored.checksum,
      encryption: { ...encryption, contentChecksum: hash.digest("hex"), storedBytes: stored.sizeBytes },
    };
  } catch (error) {
    if (sourceError) throw sourceError.error;
    throw new StorageUnavailable(error instanceof Error ? error.message : "Storage is unavailable");
  }
}

/** Passes data through, holding back the last chunk until the checksum of the whole is known to match. */
async function* checked(source: AsyncIterable<Uint8Array>, checksum: string): AsyncGenerator<Uint8Array> {
  const hash = createHash("sha256");
  let held: Uint8Array | undefined;
  for await (const chunk of source) {
    hash.update(chunk);
    if (held) yield held;
    held = chunk;
  }
  if (hash.digest("hex") !== checksum) throw corrupted();
  if (held) yield held;
}

const corrupted = () => conflict("ARTIFACT_CORRUPTED", "The artifact does not match its recorded checksum");

function readError(error: unknown, artifact: StoredArtifact): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ObjectNotFoundError) return conflict("ARTIFACT_MISSING", "The artifact is missing from storage");
  if (error instanceof DecryptionError) {
    // The key id in the file can itself be damaged, so the recorded one decides.
    return artifact.encryption.keyId === artifactKeyId()
      ? corrupted()
      : conflict("ENCRYPTION_KEY_MISMATCH", "This backup was encrypted with a different OPENLIFEBOAT_ENCRYPTION_KEY");
  }
  return new ApiError("STORAGE_UNAVAILABLE", "Backup storage could not be read. Try again later.", 503);
}

/** Streams the decrypted content of an artifact. If it is damaged, this throws before the last chunk. */
export async function* openArtifact(storage: ObjectStorage, artifact: StoredArtifact): AsyncGenerator<Uint8Array> {
  try {
    const stored = checked(await storage.getObject(artifact.storageKey), artifact.checksum);
    yield* artifact.encryption.format === ENCRYPTION_FORMAT ? decryptStream(stored) : stored;
  } catch (error) {
    throw readError(error, artifact);
  }
}

/** For small artifacts only: holds the content in memory. */
export async function readArtifact(storage: ObjectStorage, artifact: StoredArtifact): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of openArtifact(storage, artifact)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Compares a stored object with its checksum. Needs neither the encryption key nor much memory. */
export async function checkStored(storage: ObjectStorage, storageKey: string, expected: string) {
  try {
    const hash = createHash("sha256");
    for await (const chunk of await storage.getObject(storageKey)) hash.update(chunk);
    return hash.digest("hex") === expected ? ("matched" as const) : ("mismatched" as const);
  } catch (error) {
    // An outage says nothing about the artifact, so it must not be recorded as a failed check.
    if (error instanceof ObjectNotFoundError) return "missing" as const;
    throw new ApiError("STORAGE_UNAVAILABLE", "Backup storage could not be read. Try again later.", 503);
  }
}

/** Gives a connector access to the artifacts of one backup, by their path in it. */
export function artifactReader(
  storage: ObjectStorage,
  artifacts: Array<{ relativePath: string; storageKey: string; checksum: string; encryptionMetadata: Record<string, unknown> }>,
  missing: (relativePath: string) => Error,
) {
  const find = (relativePath: string): StoredArtifact => {
    const artifact = artifacts.find((a) => a.relativePath === relativePath);
    if (!artifact) throw missing(relativePath);
    return { ...artifact, encryption: artifact.encryptionMetadata };
  };
  return {
    readArtifact: async (relativePath: string) => readArtifact(storage, find(relativePath)),
    openArtifact: (relativePath: string) => openArtifact(storage, find(relativePath)),
  };
}
