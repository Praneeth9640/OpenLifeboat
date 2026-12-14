import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, safeEqual, sha256Hex } from "./index.js";

describe("crypto", () => {
  const key = Buffer.from("0123456789abcdef0123456789abcdef");

  it("encrypts and decrypts secrets", () => {
    const cipher = encryptSecret("super-secret-token", key);
    expect(cipher).not.toContain("super-secret-token");
    expect(decryptSecret(cipher, key)).toBe("super-secret-token");
  });

  it("hashes consistently", () => {
    expect(sha256Hex("abc")).toBe(sha256Hex("abc"));
    expect(sha256Hex("abc")).not.toBe(sha256Hex("abd"));
  });

  it("compares safely", () => {
    expect(safeEqual("same", "same")).toBe(true);
    expect(safeEqual("same", "diff")).toBe(false);
  });
});
