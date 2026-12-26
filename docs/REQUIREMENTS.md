# Requirements status

Source: `OpenLifeboat_Complete_Project_Requirements_SRS.docx` (OL-SRS-001, version 1.0, 14 December 2026).

**Done** means implemented and covered by an automated test or a recorded manual check.
**Partial** means some of the requirement is missing; the note says what.

## Functional requirements

| ID | Requirement | Status | Notes |
| --- | --- | --- | --- |
| FR-001 | Secure sign-in and sign-out | Done | Argon2id, hashed session tokens, sign-in rate limit |
| FR-002 | Account recovery (SHOULD) | Partial | Operator command only; no self-service flow |
| FR-003 | Organization scope | Done | Cross-organization access is tested on every ID-based endpoint |
| FR-004 | Role-based authorization | Partial | Enforced on the API. There is no way yet to add users or change roles |
| FR-005 | Connector catalogue | Done | |
| FR-006 | Configure and validate a connection | Done | |
| FR-007 | Secret protection | Done | AES-256-GCM; write-only; can be replaced |
| FR-008 | Capability discovery | Done | |
| FR-009 | Manual backup | Done | |
| FR-010 | Scheduled backup, pause, resume | Done | Cron in UTC |
| FR-011 | Backup policy | Partial | Resources, schedule and retention. One storage destination per installation |
| FR-012 | Job states | Done | |
| FR-013 | Progress (SHOULD) | Done | Stages only, no source data |
| FR-014 | Safe retry | Done | Three attempts for transient errors; manual retry creates a new job |
| FR-015 | Cancellation (SHOULD) | Done | Takes effect at a safe boundary; partial artifacts are removed |
| FR-016 | Manifest | Done | Stored next to the artifacts; schema 1.1.0 |
| FR-017 | Hash verification | Done | Artifacts and the manifest itself |
| FR-018 | Search and filter history | Done | Integration, connector, resource, status, date |
| FR-019 | Retention | Done | See [OPERATIONS.md](./OPERATIONS.md#retention) |
| FR-020 | Restore preview | Done | |
| FR-021 | Restore authorization | Done | Typed confirmation, plus a second one for overwrites |
| FR-022 | Only declared restores run | Done | Checked on request and again in the worker |
| FR-023 | Restore report | Done | |
| FR-024 | Export (SHOULD) | Done | Manifest and single artifacts; no archive of a whole backup |
| FR-025 | Audit trail | Partial | Recorded by the application; database administrators can still edit it |
| FR-026 | Notifications (SHOULD) | Partial | In-app only |
| FR-027 | Documented, versioned API | Partial | See [API.md](./API.md). The OpenAPI page lists routes without schemas |
| FR-028 | Connector SDK (post-MVP) | Partial | Contract and example connector; no published package |
| FR-029 | Health and readiness | Done | |
| FR-030 | Backup of own metadata | Done | See [OPERATIONS.md](./OPERATIONS.md#back-up-openlifeboat-itself) |
| FR-031 | Recovery drills (post-MVP) | Done | Manual, or after each backup of a policy |
| FR-032 to FR-034 | Migration, marketplace, templates (future) | Not started | |

## Non-functional requirements

| ID | Status | Notes |
| --- | --- | --- |
| NFR-001 Reliability | Done | Abandoned jobs are detected by heartbeat and retried or marked interrupted |
| NFR-002 Consistency | Done | Success is set only after the manifest is final and verification passed |
| NFR-003 Integrity | Done | |
| NFR-004 Performance | **Not met** | Each artifact is held in memory, including a whole `pg_dump` |
| NFR-005 Scalability | Done | Workers are separate and can run in parallel |
| NFR-006 Availability | Done | |
| NFR-007 Maintainability | Partial | The `lint` scripts are placeholders |
| NFR-008 Portability | Done | Docker Compose |
| NFR-009 Accessibility | Partial | Labels, focus and live status messages; no formal audit |
| NFR-010 Observability | Partial | JSON logs, API correlation IDs, metrics. Correlation IDs do not reach the worker |
| NFR-011 Compatibility | Partial | Manifest versions are checked; there is no published matrix |
| NFR-012 Recoverability | Done | |

## Security requirements still open

- **Artifact encryption (10.1).** Artifacts are stored as written. Encryption at rest depends on the storage provider.
- **Encryption key rotation (10.2).** There is no command to re-encrypt secrets under a new key.
- **Threat model (10.5).** Only the short list in [SECURITY.md](./SECURITY.md) exists.
- **Static analysis and secret scanning (10.1).** CI runs a dependency audit only.

## Acceptance criteria

AC-02 to AC-13 are covered by the unit tests and `tests/integration`. AC-01 is a manual check of the Compose
stack. AC-14 and AC-15 are the documents in this folder.
