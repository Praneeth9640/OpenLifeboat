import { and, eq, inArray, ne } from "drizzle-orm";
import { backupJobs, backupPolicies, integrations, type Database, type DbExecutor } from "@openlifeboat/db";
import { decryptSecret, encryptSecret } from "@openlifeboat/crypto";
import { getConnector, validateConfig } from "@openlifeboat/connector-sdk";
import { redactText } from "@openlifeboat/observability";
import { badRequest, conflict, notFound } from "./errors.js";
import { recordAudit } from "./audit.js";

type Actor = { organizationId: string; actorId: string };

/** Everything about an integration that is safe to return. Never includes the secret. */
const publicColumns = {
  id: integrations.id,
  connectorId: integrations.connectorId,
  displayName: integrations.displayName,
  status: integrations.status,
  config: integrations.config,
  createdAt: integrations.createdAt,
};

export async function findIntegration(db: DbExecutor, organizationId: string, id: string) {
  const [row] = await db
    .select()
    .from(integrations)
    .where(
      and(eq(integrations.id, id), eq(integrations.organizationId, organizationId), ne(integrations.status, "deleted")),
    )
    .limit(1);
  if (!row) throw notFound("INTEGRATION_NOT_FOUND", "Integration was not found");
  return row;
}

/** A deleted integration keeps no secret, but its recovery points can still be restored. */
export function integrationSecret(integration: { status: string; encryptedSecret: string }): string {
  return integration.status === "deleted" ? "" : decryptSecret(integration.encryptedSecret);
}

export async function listIntegrations(db: Database, organizationId: string) {
  return db
    .select(publicColumns)
    .from(integrations)
    .where(and(eq(integrations.organizationId, organizationId), ne(integrations.status, "deleted")));
}

export async function createIntegration(
  db: Database,
  input: Actor & { connectorId: string; displayName: string; secret: string; config: Record<string, unknown> },
) {
  const connector = getConnector(input.connectorId);
  if (!connector) throw notFound("CONNECTOR_NOT_FOUND", "Connector is not installed");
  const errors = validateConfig(connector, input.config);
  if (errors.length) throw badRequest("CONFIG_INVALID", errors.join("; "));

  return db.transaction(async (tx) => {
    const [row] = await tx
      .insert(integrations)
      .values({
        organizationId: input.organizationId,
        connectorId: input.connectorId,
        displayName: input.displayName,
        encryptedSecret: encryptSecret(input.secret),
        config: input.config,
      })
      .returning(publicColumns);
    await recordAudit(tx, {
      ...input,
      action: "integration.created",
      target: row.id,
      outcome: "success",
      metadata: { connectorId: input.connectorId },
    });
    return row;
  });
}

export async function validateIntegration(db: Database, input: Actor & { id: string }) {
  const integration = await findIntegration(db, input.organizationId, input.id);
  const connector = getConnector(integration.connectorId);
  if (!connector) throw notFound("CONNECTOR_NOT_FOUND", "Connector is not installed");

  let result: { ok: true } | { ok: false; message: string };
  try {
    result = await connector.validateConnection(integration.config, decryptSecret(integration.encryptedSecret));
  } catch (error) {
    result = { ok: false, message: error instanceof Error ? error.message : "Validation failed" };
  }
  if (!result.ok) result = { ok: false, message: redactText(result.message) };
  if (result.ok) await db.update(integrations).set({ status: "active" }).where(eq(integrations.id, integration.id));
  await recordAudit(db, {
    ...input,
    action: "integration.validated",
    target: integration.id,
    outcome: result.ok ? "success" : "failure",
  });
  return result;
}

export async function rotateIntegrationSecret(db: Database, input: Actor & { id: string; secret: string }) {
  const integration = await findIntegration(db, input.organizationId, input.id);
  return db.transaction(async (tx) => {
    const [row] = await tx
      .update(integrations)
      .set({ encryptedSecret: encryptSecret(input.secret), status: "active" })
      .where(and(eq(integrations.id, integration.id), ne(integrations.status, "deleted")))
      .returning(publicColumns);
    if (!row) throw notFound("INTEGRATION_NOT_FOUND", "Integration was not found");
    await recordAudit(tx, { ...input, action: "integration.secret_rotated", target: row.id, outcome: "success" });
    return row;
  });
}

/**
 * Removes the credential and stops the schedules. The row and its recovery points stay, so
 * deleting an integration never deletes backups; retention and explicit deletion do that.
 */
export async function deleteIntegration(db: Database, input: Actor & { id: string }): Promise<void> {
  await db.transaction(async (tx) => {
    // Locks the row against a backup being enqueued at the same time.
    const [locked] = await tx
      .select({ id: integrations.id })
      .from(integrations)
      .where(
        and(
          eq(integrations.id, input.id),
          eq(integrations.organizationId, input.organizationId),
          ne(integrations.status, "deleted"),
        ),
      )
      .for("update");
    if (!locked) throw notFound("INTEGRATION_NOT_FOUND", "Integration was not found");
    const [active] = await tx
      .select({ id: backupJobs.id })
      .from(backupJobs)
      .where(
        and(
          eq(backupJobs.integrationId, input.id),
          inArray(backupJobs.status, ["queued", "running", "verification_pending"]),
        ),
      )
      .limit(1);
    if (active) throw conflict("INTEGRATION_BUSY", "Cancel or wait for this integration's active backups first");
    await tx.update(integrations).set({ status: "deleted", encryptedSecret: "" }).where(eq(integrations.id, input.id));
    await tx.update(backupPolicies).set({ paused: true }).where(eq(backupPolicies.integrationId, input.id));
    await recordAudit(tx, { ...input, action: "integration.deleted", target: input.id, outcome: "success" });
  });
}
