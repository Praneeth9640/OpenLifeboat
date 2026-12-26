export const MANIFEST_SCHEMA_VERSION = "1.2.0";

export type ManifestResource = {
  type: string;
  id: string;
  name?: string;
  artifactPath?: string;
  checksum?: string;
  sizeBytes?: number;
};

export type BackupManifestDocument = {
  schemaVersion: string;
  backupId: string;
  connectorId: string;
  connectorVersion: string;
  sourceIdentity: string;
  createdAt: string;
  resources: ManifestResource[];
  artifacts: Array<{
    relativePath: string;
    storageKey: string;
    /** Size of the content, before encryption. */
    sizeBytes: number;
    /** Checksum of the object as stored, so integrity can be checked without the encryption key. */
    checksum: string;
    checksumAlgorithm: "sha256";
    /** Checksum of the content, before encryption. */
    contentChecksum?: string;
  }>;
  encryptionMetadata: Record<string, unknown>;
  completionStatus: "complete" | "partial";
  /** Requested resources that this backup does not contain. */
  failedResources?: ManifestIssue[];
  skippedResources?: ManifestIssue[];
};

export type ManifestIssue = { type: string; id: string; name?: string; reason: string };

/** Minor and patch versions are additive; a different major version is not readable. */
export function isSupportedSchemaVersion(version: string): boolean {
  return version.split(".")[0] === MANIFEST_SCHEMA_VERSION.split(".")[0];
}

export function buildManifest(input: Omit<BackupManifestDocument, "schemaVersion">): BackupManifestDocument {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    ...input,
  };
}

export function validateManifest(doc: BackupManifestDocument): { ok: true } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!doc.schemaVersion) errors.push("schemaVersion required");
  if (!doc.backupId) errors.push("backupId required");
  if (!doc.connectorId) errors.push("connectorId required");
  if (!doc.connectorVersion) errors.push("connectorVersion required");
  if (!Array.isArray(doc.artifacts)) errors.push("artifacts must be an array");
  for (const artifact of doc.artifacts ?? []) {
    if (!artifact.checksum || !artifact.storageKey) {
      errors.push(`artifact ${artifact.relativePath ?? "unknown"} missing checksum or storageKey`);
    }
  }
  if (JSON.stringify(doc).toLowerCase().includes("token") && /"(access|api|refresh)?token"\s*:/i.test(JSON.stringify(doc))) {
    errors.push("manifest must not contain credential-like fields");
  }
  return errors.length ? { ok: false, errors } : { ok: true };
}

export type VerificationFinding = {
  storageKey: string;
  expected: string;
  actual?: string;
  status: "matched" | "mismatched" | "missing";
};
