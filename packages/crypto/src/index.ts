import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const ALGO = "aes-256-gcm";
const IV_LENGTH = 12;

export function getMasterKey(envKey = process.env.OPENLIFEBOAT_ENCRYPTION_KEY): Buffer {
  if (!envKey) {
    throw new Error("OPENLIFEBOAT_ENCRYPTION_KEY is required");
  }
  const key = Buffer.from(envKey, "base64");
  if (key.length < 32) {
    throw new Error("OPENLIFEBOAT_ENCRYPTION_KEY must decode to at least 32 bytes");
  }
  return key.subarray(0, 32);
}

export function encryptSecret(plaintext: string, masterKey = getMasterKey()): string {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGO, masterKey, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decryptSecret(payload: string, masterKey = getMasterKey()): string {
  const buf = Buffer.from(payload, "base64");
  const iv = buf.subarray(0, IV_LENGTH);
  const tag = buf.subarray(IV_LENGTH, IV_LENGTH + 16);
  const data = buf.subarray(IV_LENGTH + 16);
  const decipher = createDecipheriv(ALGO, masterKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hmacSha256Hex(data: string, secret: string): string {
  return createHmac("sha256", secret).update(data).digest("hex");
}

export function deriveSessionKey(secret: string, salt: string): Buffer {
  return scryptSync(secret, salt, 32);
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("hex");
}
