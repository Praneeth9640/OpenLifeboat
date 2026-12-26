# HTTP API

Base path: `/api/v1`. Requests and responses are JSON. The `/docs` page lists the routes.

## Conventions

- **Authentication:** `POST /auth/sign-in` sets an HTTP-only session cookie, valid for 7 days.
- **Cross-site requests:** writes with an `Origin` other than `WEB_ORIGIN` or the API's own address get 403.
- **Errors:** `{ "code": "...", "message": "...", "status": 400 }`. Use `code` in programs; messages can change.
- **Not found:** an ID from another organization returns 404, the same as an unknown ID.
- **Generated passwords:** until the user has replaced it, other requests return 403 with `PASSWORD_CHANGE_REQUIRED`.
- **Downloads:** decrypted, with a `content-length`. If a large file turns out to be damaged, the connection ends early.
- **Pages:** `limit` (1 to 200, default 50) and `offset`. Only `/backup-jobs` also returns `total`.
- **Rate limits:** 600 requests per minute per address, and 10 for sign-in. Exceeding them returns 429.
- **Idempotency:** creating a job or a restore is not idempotent; a repeated request creates another one.

## Endpoints

| Method and path | Permission | Purpose |
| --- | --- | --- |
| `GET /health`, `GET /ready` | none | Status; `/ready` returns 503 when degraded |
| `GET /metrics` | metrics token | Prometheus metrics |
| `POST /auth/sign-in`, `POST /auth/sign-out`, `GET /auth/me` | none | Session |
| `POST /auth/password` | signed in | Change the own password: `currentPassword`, `newPassword` |
| `GET /members` | `org:admin` | Users of the organization |
| `POST /members` | `org:admin` | Add: `email`, `displayName`, `role`, `canRestore`. Returns `temporaryPassword` once |
| `PATCH /members/{id}` | `org:admin` | Change `role`, `canRestore`, or `status` (`active`, `disabled`) |
| `POST /members/{id}/reset-password` | `org:admin` | Returns a new `temporaryPassword` once |
| `GET /alert-channels` | `alert:write` | List, without the URLs |
| `POST /alert-channels` | `alert:write` | Create: `name`, `events` (`problems`, `all`), `channel` (`type` and `url`, `secret` or `address`) |
| `PATCH /alert-channels/{id}`, `DELETE /alert-channels/{id}` | `alert:write` | Change `name`, `events`, `enabled`; delete |
| `POST /alert-channels/{id}/test` | `alert:write` | Send a test alert and return the result |
| `GET /setup` | signed in | First-run checklist |
| `GET /connectors` | signed in | Connectors and capabilities |
| `GET /integrations` | `integration:read` | List |
| `POST /integrations` | `integration:write` | Create: `connectorId`, `displayName`, `secret`, `config` |
| `POST /integrations/{id}/validate` | `integration:write` | Test the connection |
| `PUT /integrations/{id}/secret` | `integration:write` | Replace the secret |
| `DELETE /integrations/{id}` | `integration:write` | Delete; recovery points are kept |
| `GET /backup-policies` | `backup:read` | List |
| `POST /backup-policies` | `backup:write` | Create: `integrationId`, `name`, `scheduleCron`, `retentionDays`, `resourceScope`, `drillAfterBackup` |
| `PATCH /backup-policies/{id}` | `backup:write` | Change any of these, or `paused`. `retentionDays` also needs `retention:write` |
| `GET /backup-jobs` | `backup:read` | Filter by `status`, `connectorId`, `integrationId`, `policyId`, `resource`, `from`, `to` |
| `POST /backup-jobs` | `backup:write` | Start: `integrationId`, optional `policyId` |
| `GET /backup-jobs/{id}` | `backup:read` | Status and progress |
| `POST /backup-jobs/{id}/cancel` | `backup:cancel` | Cancel. A running job stops at its next safe point |
| `POST /backup-jobs/{id}/retry` | `backup:write` | Start a new job with the same settings |
| `GET /recovery-points`, `GET /recovery-points/{id}` | `backup:read` | List; details with artifacts |
| `PATCH /recovery-points/{id}` | `retention:write` | Set `protected` |
| `GET /recovery-points/{id}/manifest` | `backup:export` | Download the manifest |
| `GET /recovery-points/{id}/artifacts/{artifactId}` | `backup:export` | Download an artifact |
| `POST /manifests/{id}/verify` | `backup:write` | Check integrity now |
| `GET /recovery-points/{id}/drills` | `backup:read` | Recovery drills and their checks |
| `POST /recovery-points/{id}/drills` | `backup:write` | Start a recovery drill |
| `POST /restores/preview` | `restore:preview` | Preview: `manifestId`, `scope`, `destination` |
| `POST /restores` | `restore:execute` | Same body plus `confirmation: "RESTORE"` |
| `GET /restores`, `GET /restores/{id}` | `restore:preview` | Restore reports |
| `GET /audit-events` | `audit:read` | Audit trail |
| `GET /notifications` | `notification:read` | Own notifications |

`owner` has every permission above. `backup_admin` has all except `org:admin`. `operator` can read, cancel jobs and preview restores. `viewer`
can only read.

## Restores

`scope.resources` limits a restore to `{ "type", "id" }` pairs from the recovery point. `destination` depends on the
connector: `path` for `fixture`, `connectionUrl` for `postgresql`. If the preview lists `blockers`, the restore is
refused. If it says `destructive`, `destination.overwriteConfirmed` must also be `true`.
