export type CapabilityKind = "backup" | "export" | "verify" | "restore";

export type ResourceCapability = {
  resourceType: string;
  backup: boolean;
  export: boolean;
  verify: boolean;
  restore: boolean;
  limitations?: string[];
};

export type ConnectorErrorClass =
  | "transient"
  | "rate_limit"
  | "auth"
  | "permission"
  | "unsupported"
  | "validation"
  | "fatal";

export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly errorClass: ConnectorErrorClass,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "ConnectorError";
  }
}

export type ConnectorConfigSchema = {
  fields: Array<{
    name: string;
    type: "string" | "secret" | "number" | "boolean" | "json";
    required: boolean;
    description?: string;
  }>;
};

export type ResourceRef = {
  type: string;
  id: string;
  name?: string;
  metadata?: Record<string, unknown>;
};

export type BackupArtifactWrite = {
  relativePath: string;
  /** Pass a stream for anything that can be large. If it throws, the artifact is not stored. */
  data: Buffer | AsyncIterable<Uint8Array>;
  contentType?: string;
};

export type BackupContext = {
  jobId: string;
  resourceScope: Record<string, unknown>;
  writeArtifact: (artifact: BackupArtifactWrite) => Promise<{ storageKey: string; sizeBytes: number; checksum: string }>;
  reportProgress: (stage: string, detail?: Record<string, unknown>) => Promise<void>;
  /** Aborted when the job is cancelled or this worker loses ownership of it. */
  signal?: AbortSignal;
};

export type ResourceIssue = ResourceRef & { reason: string };

export type BackupResult = {
  /** Only resources that were actually captured. */
  resources: Array<ResourceRef & { artifactPath?: string }>;
  completionStatus: "complete" | "partial";
  /** Resources that were requested but not captured. Required reading for a partial backup. */
  failed?: ResourceIssue[];
  skipped?: ResourceIssue[];
};

export type ArtifactReader = {
  /** Reads a small artifact into memory. */
  readArtifact: (relativePath: string) => Promise<Buffer>;
  /**
   * Streams an artifact of any size. A damaged artifact makes the stream throw before its last
   * chunk, so do not act on the data for good, such as by committing, until the stream has ended.
   */
  openArtifact: (relativePath: string) => AsyncIterable<Uint8Array>;
};

export type RestoreContext = {
  jobId: string;
  scope: Record<string, unknown>;
  destination: Record<string, unknown>;
} & ArtifactReader;

export type RestorePreview = {
  supported: ResourceRef[];
  unsupported: Array<ResourceRef & { reason: string }>;
  warnings: string[];
  /** Problems that must be fixed before this restore may start, such as a missing destination. */
  blockers?: string[];
  destructive: boolean;
};

export type RestoreResult = {
  succeeded: ResourceRef[];
  failed: Array<ResourceRef & { error: string }>;
  skipped: Array<ResourceRef & { reason: string }>;
  validationStatus: "passed" | "failed" | "unknown";
};

export type DrillContext = {
  drillId: string;
  resources: Array<ResourceRef & { artifactPath?: string }>;
} & ArtifactReader;

export type DrillCheck = { name: string; ok: boolean; detail: string };

export interface Connector {
  id: string;
  version: string;
  displayName: string;
  configSchema: ConnectorConfigSchema;
  getCapabilities(): ResourceCapability[];
  validateConnection(config: Record<string, unknown>, secret: string): Promise<{ ok: true } | { ok: false; message: string }>;
  enumerateResources(config: Record<string, unknown>, secret: string, scope: Record<string, unknown>): Promise<ResourceRef[]>;
  backup(config: Record<string, unknown>, secret: string, ctx: BackupContext): Promise<BackupResult>;
  previewRestore?(
    config: Record<string, unknown>,
    secret: string,
    resources: ResourceRef[],
    destination: Record<string, unknown>,
  ): Promise<RestorePreview>;
  restore?(config: Record<string, unknown>, secret: string, ctx: RestoreContext, resources: ResourceRef[]): Promise<RestoreResult>;
  /**
   * Restores a backup into a throwaway target, compares the result with the backup, and removes the
   * target. It must never touch the source. Throw a `fatal` ConnectorError if the backup does not
   * restore, and any other class if the test itself could not be carried out.
   */
  drill?(ctx: DrillContext): Promise<DrillCheck[]>;
  /** Why drills cannot run in this installation, or null if they can. */
  drillBlocker?(): string | null;
}

/**
 * Rejects config that a connector did not declare. Config is stored and returned in plaintext,
 * so fields declared as `secret` are refused here and must be sent as the integration secret.
 */
export function validateConfig(connector: Connector, config: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const fields = new Map(connector.configSchema.fields.map((f) => [f.name, f]));
  for (const [key, value] of Object.entries(config)) {
    const field = fields.get(key);
    if (!field) errors.push(`Unknown config field: ${key}`);
    else if (field.type === "secret") errors.push(`${key} must be sent as the integration secret, not as config`);
    else if (field.type !== "json" && typeof value !== field.type) errors.push(`${key} must be a ${field.type}`);
  }
  for (const field of fields.values()) {
    if (field.required && field.type !== "secret" && config[field.name] === undefined) errors.push(`${field.name} is required`);
  }
  return errors;
}

const registry = new Map<string, Connector>();

export function registerConnector(connector: Connector): void {
  registry.set(connector.id, connector);
}

export function getConnector(id: string): Connector | undefined {
  return registry.get(id);
}

export function listConnectors(): Connector[] {
  return [...registry.values()];
}

export function assertRestoreSupported(connector: Connector, resourceType: string): void {
  const cap = connector.getCapabilities().find((c) => c.resourceType === resourceType);
  if (!cap?.restore) {
    throw new ConnectorError(`Restore is not supported for resource type ${resourceType}`, "unsupported");
  }
}
