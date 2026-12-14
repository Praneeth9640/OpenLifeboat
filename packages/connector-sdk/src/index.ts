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
  data: Buffer | AsyncIterable<Buffer>;
  contentType?: string;
};

export type BackupContext = {
  jobId: string;
  resourceScope: Record<string, unknown>;
  writeArtifact: (artifact: BackupArtifactWrite) => Promise<{ storageKey: string; sizeBytes: number; checksum: string }>;
  reportProgress: (stage: string, detail?: Record<string, unknown>) => Promise<void>;
};

export type RestoreContext = {
  jobId: string;
  scope: Record<string, unknown>;
  destination: Record<string, unknown>;
  readArtifact: (relativePath: string) => Promise<Buffer>;
};

export type RestorePreview = {
  supported: ResourceRef[];
  unsupported: Array<ResourceRef & { reason: string }>;
  warnings: string[];
  destructive: boolean;
};

export type RestoreResult = {
  succeeded: ResourceRef[];
  failed: Array<ResourceRef & { error: string }>;
  skipped: Array<ResourceRef & { reason: string }>;
  validationStatus: "passed" | "failed" | "unknown";
};

export interface Connector {
  id: string;
  version: string;
  displayName: string;
  configSchema: ConnectorConfigSchema;
  getCapabilities(): ResourceCapability[];
  validateConnection(config: Record<string, unknown>, secret: string): Promise<{ ok: true } | { ok: false; message: string }>;
  enumerateResources(config: Record<string, unknown>, secret: string, scope: Record<string, unknown>): Promise<ResourceRef[]>;
  backup(config: Record<string, unknown>, secret: string, ctx: BackupContext): Promise<{ resources: ResourceRef[]; completionStatus: "complete" | "partial" }>;
  previewRestore?(
    config: Record<string, unknown>,
    secret: string,
    resources: ResourceRef[],
    destination: Record<string, unknown>,
  ): Promise<RestorePreview>;
  restore?(config: Record<string, unknown>, secret: string, ctx: RestoreContext, resources: ResourceRef[]): Promise<RestoreResult>;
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
