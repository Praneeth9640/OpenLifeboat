# ADR 0002: Auth, tenancy, and encryption keys

## Decisions

1. **Auth:** local email/password for R0; OIDC deferred.
2. **Tenancy:** single organization per install; keep `organization_id` for later multi-tenant.
3. **Keys:** operator-supplied `OPENLIFEBOAT_ENCRYPTION_KEY` (base64, ≥32 bytes). Key loss makes stored secrets and, since 0.4.0, backups unrecoverable; document custody clearly.
4. **Storage:** S3-compatible abstraction; a local S3 server in Compose (MinIO until 0.3.0).
