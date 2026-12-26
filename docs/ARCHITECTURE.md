# Architecture

## Modular monolith

Deployables:

- `apps/api` — HTTP control plane
- `services/worker` — backup/restore execution, crash recovery, retention
- `services/scheduler` — cron policy dispatch
- `apps/web` — operator UI

Shared packages enforce boundaries: `core`, `connector-sdk`, `manifest`, `storage`, `crypto`, `db`, `queue`, `observability`.

## Data flow

1. Operator configures an integration (secret encrypted with operator master key).
2. Manual or scheduled request creates a `backup_jobs` row and sends a queue message.
3. A worker claims the job, runs the connector, and writes artifacts and `manifest.json` to object storage.
4. Integrity service verifies checksums; job success requires finalized manifest + verification.
5. Restore requires verified recovery point, explicit permission, and confirmation token `RESTORE`. Each artifact is checked again when it is read.

PostgreSQL owns job state; queue messages are hints. See [ADR 0003](./decisions/0003-job-state-and-recovery.md).

## Job states

```
queued -> running -> verification_pending -> succeeded | partially_succeeded | failed
  ^          |
  |          +-> cancelled | failed | interrupted
  +----------+   transient error or stopped worker, up to 3 attempts
```

## Tenancy

Single organization per installation for MVP. Schema retains `organization_id` for future multi-tenant support.

## Security defaults

- Argon2id password hashing
- HTTP-only session cookies
- Secret encryption via AES-256-GCM
- Structured logging with secret redaction
- Restore permission separated from read-only roles
