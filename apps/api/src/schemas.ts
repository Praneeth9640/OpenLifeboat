import { z } from "zod";
import { ApiError } from "@openlifeboat/core";

const id = z.string().uuid();
const jsonObject = z.record(z.string(), z.unknown());
const blankAsUndefined = (value: unknown) => (value === "" ? undefined : value);
const optionalQuery = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blankAsUndefined, schema.optional());

export const idParams = z.object({ id });
export const artifactParams = z.object({ id, artifactId: id });
export const page = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});

export const signInBody = z.object({ email: z.string().min(1).max(320), password: z.string().min(1).max(1024) });
export const changePasswordBody = z.object({ currentPassword: z.string().min(1).max(1024), newPassword: z.string().min(1).max(1024) });

const role = z.enum(["owner", "backup_admin", "operator", "viewer"]);
const email = z.string().trim().max(320).email();
export const createMemberBody = z.object({
  email,
  displayName: z.string().trim().min(1).max(200),
  role,
  canRestore: z.boolean().default(false),
});
export const updateMemberBody = z
  .object({ role, canRestore: z.boolean(), status: z.enum(["active", "disabled"]) })
  .partial()
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), "Nothing to change");

const alertFields = { name: z.string().trim().min(1).max(200), events: z.enum(["problems", "all"]) };
const alertUrl = z.string().trim().min(1).max(2_000);
export const createAlertChannelBody = z.object({
  name: alertFields.name,
  events: alertFields.events.default("problems"),
  channel: z.discriminatedUnion("type", [
    z.object({ type: z.literal("webhook"), url: alertUrl, secret: z.preprocess(blankAsUndefined, z.string().max(1_000).optional()) }),
    z.object({ type: z.literal("slack"), url: alertUrl }),
    z.object({ type: z.literal("email"), address: email }),
  ]),
});
export const updateAlertChannelBody = z
  .object({ ...alertFields, enabled: z.boolean() })
  .partial()
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), "Nothing to change");

export const createIntegrationBody = z.object({
  connectorId: z.string().min(1).max(100),
  displayName: z.string().trim().min(1).max(200),
  secret: z.string().min(1).max(20_000),
  config: jsonObject.default({}),
});
export const rotateSecretBody = z.object({ secret: z.string().min(1).max(20_000) });

const policyFields = {
  name: z.string().trim().min(1).max(200),
  resourceScope: jsonObject,
  scheduleCron: z.preprocess((v) => (v === "" ? null : v), z.string().max(100).nullable()),
  retentionDays: z.number().int().min(1).max(36_500),
};
export const createPolicyBody = z.object({
  integrationId: id,
  name: policyFields.name,
  resourceScope: policyFields.resourceScope.default({}),
  scheduleCron: policyFields.scheduleCron.optional(),
  retentionDays: policyFields.retentionDays.default(30),
  drillAfterBackup: z.boolean().default(false),
});
export const updatePolicyBody = z
  .object({ ...policyFields, paused: z.boolean(), drillAfterBackup: z.boolean() })
  .partial()
  .strict()
  .refine((body) => Object.values(body).some((v) => v !== undefined), "Nothing to change");

export const createBackupBody = z.object({ integrationId: id, policyId: id.nullish() });
export const jobsQuery = page.extend({
  status: optionalQuery(
    z.enum(["queued", "running", "succeeded", "partially_succeeded", "failed", "cancelled", "verification_pending", "interrupted"]),
  ),
  connectorId: optionalQuery(z.string().max(100)),
  integrationId: optionalQuery(id),
  policyId: optionalQuery(id),
  resource: optionalQuery(z.string().max(300)),
  from: optionalQuery(z.coerce.date()),
  to: optionalQuery(z.coerce.date()),
});

export const protectionBody = z.object({ protected: z.boolean() });
const scope = z
  .object({ resources: z.array(z.object({ type: z.string(), id: z.string() })).min(1).max(10_000).optional() })
  .strict();
export const previewRestoreBody = z.object({ manifestId: id, scope: scope.default({}), destination: jsonObject.default({}) });
export const createRestoreBody = previewRestoreBody.extend({ confirmation: z.string() });

export function parse<T extends z.ZodTypeAny>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value ?? {});
  if (result.success) return result.data;
  // Names the fields only: received values can contain secrets.
  const message = result.error.issues.map((i) => `${i.path.join(".") || "request"}: ${i.message}`).join("; ");
  throw new ApiError("VALIDATION_ERROR", message, 400);
}
