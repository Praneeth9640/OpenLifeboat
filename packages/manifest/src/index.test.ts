import { describe, expect, it } from "vitest";
import { buildManifest, validateManifest, verifyArtifactBuffer } from "./index.js";
import { sha256Hex } from "@openlifeboat/crypto";

describe("manifest", () => {
  it("builds and validates", () => {
    const doc = buildManifest({
      backupId: "b1",
      connectorId: "fixture",
      connectorVersion: "0.1.0",
      sourceIdentity: "fixture://demo",
      createdAt: new Date().toISOString(),
      resources: [{ type: "file", id: "1", name: "demo.txt", artifactPath: "demo.txt" }],
      artifacts: [
        {
          relativePath: "demo.txt",
          storageKey: "jobs/b1/demo.txt",
          sizeBytes: 4,
          checksum: sha256Hex("demo"),
          checksumAlgorithm: "sha256",
        },
      ],
      encryptionMetadata: {},
      completionStatus: "complete",
    });
    expect(validateManifest(doc).ok).toBe(true);
  });

  it("detects checksum mismatch", () => {
    const data = Buffer.from("hello");
    expect(verifyArtifactBuffer(data, sha256Hex(data))).toBe(true);
    expect(verifyArtifactBuffer(data, "deadbeef")).toBe(false);
  });
});
