# Architecture

## Modular monolith

Deployables:

- `apps/api` — HTTP control plane
- `services/worker` — backup/restore execution
- `services/scheduler` — cron policy dispatch
- `apps/web` — operator UI

Shared packages enforce boundaries: `core`, `connector-sdk`, `manifest`, `storage`, `crypto`, `db`, `observability`.

## Data flow

1. Operator configures an integration (secret encrypted with operator master key).
2. Manual or scheduled request creates a `backup_jobs` row and enqueues BullMQ work.
3. Worker runs connector backup, streams artifacts to object storage, writes manifest metadata.
4. Integrity service verifies checksums; job success requires finalized manifest + verification.
5. Restore requires verified recovery point, explicit permission, and confirmation token `RESTORE`.

## Tenancy

Single organization per installation for MVP. Schema retains `organization_id` for future multi-tenant support.

## Security defaults

- Argon2id password hashing
- HTTP-only session cookies
- Secret encryption via AES-256-GCM
- Structured logging with secret redaction
- Restore permission separated from read-only roles
