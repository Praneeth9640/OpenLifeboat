import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { artifactKeyId, decryptStream, encryptStream } from "./index.js";

const KEY = Buffer.alloc(32, 1);
const MIB = 1024 * 1024;

async function* pieces(data: Buffer, size: number) {
  for (let at = 0; at < data.length; at += size) yield data.subarray(at, at + size);
}
async function collect(source: AsyncIterable<Uint8Array>) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
}
const encrypt = (data: Buffer, size = 70_000) => collect(encryptStream(pieces(data, size), KEY));
const decrypt = (data: Buffer, key = KEY, size = 33_333) => collect(decryptStream(pieces(data, size), key));

describe("artifact encryption", () => {
  it("round-trips every size around the frame boundary", async () => {
    for (const size of [0, 1, MIB - 1, MIB, MIB + 1, 2 * MIB, 3 * MIB + 17]) {
      const data = randomBytes(size);
      expect((await decrypt(await encrypt(data))).equals(data), String(size)).toBe(true);
    }
  });

  it("does not depend on how the stream is cut", async () => {
    const data = randomBytes(5_000);
    expect((await decrypt(await encrypt(data, 1), KEY, 1)).equals(data)).toBe(true);
  });

  it("hides the content, and never encrypts the same content in the same way", async () => {
    const data = Buffer.from("customer secrets ".repeat(100));
    const [a, b] = [await encrypt(data), await encrypt(data)];
    expect(a.includes("customer")).toBe(false);
    expect(a.subarray(76).equals(b.subarray(76))).toBe(false);
  });

  it("detects changed, cut off, extended and reordered content", async () => {
    const encrypted = await encrypt(randomBytes(3 * MIB));
    const frame = MIB + 16;
    const flip = (at: number) => {
      const copy = Buffer.from(encrypted);
      copy[at] = copy[at]! ^ 1;
      return copy;
    };
    const first = encrypted.subarray(76, 76 + frame);
    const second = encrypted.subarray(76 + frame, 76 + 2 * frame);
    const damaged = {
      "wrapped key": flip(50),
      content: flip(76 + 500),
      "last byte": flip(encrypted.length - 1),
      "cut inside a frame": encrypted.subarray(0, -1),
      "cut at a frame boundary": encrypted.subarray(0, 76 + 2 * frame),
      "header only": encrypted.subarray(0, 76),
      "not encrypted": randomBytes(500),
      empty: Buffer.alloc(0),
      extended: Buffer.concat([encrypted, Buffer.from("x")]),
      reordered: Buffer.concat([encrypted.subarray(0, 76), second, first, encrypted.subarray(76 + 2 * frame)]),
    };
    for (const [name, data] of Object.entries(damaged)) {
      await expect(decrypt(data), name).rejects.toMatchObject({ reason: "data" });
    }
  });

  it("names a wrong key as the problem", async () => {
    const other = Buffer.alloc(32, 2);
    expect(artifactKeyId(KEY)).not.toBe(artifactKeyId(other));
    await expect(decrypt(await encrypt(Buffer.from("x")), other)).rejects.toMatchObject({ reason: "key" });
  });

  it("passes on an error of the source, and closes a source that is no longer read", async () => {
    let closed = false;
    async function* source() {
      try {
        yield randomBytes(MIB * 2);
        throw new Error("source broke");
      } finally {
        closed = true;
      }
    }
    await expect(collect(encryptStream(source(), KEY))).rejects.toThrow("source broke");
    closed = false;
    for await (const _ of encryptStream(source(), KEY)) break;
    // The header comes first, before the source was opened.
    expect(closed).toBe(false);
    let count = 0;
    for await (const _ of encryptStream(source(), KEY)) if (++count === 2) break;
    expect(closed).toBe(true);
  });
});
