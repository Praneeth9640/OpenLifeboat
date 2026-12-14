# OpenLifeboat Requirements (SRS extract)

Source: `OpenLifeboat_Complete_Project_Requirements_SRS.docx` (OL-SRS-001, 14 Dec 2026).

## Product summary

Self-hostable platform for backing up selected data from supported services, verifying artifacts, retaining recovery points, restoring supported resources, and exporting documented formats.

## MVP functional requirements (implemented baseline)

| ID | Area | Requirement |
| --- | --- | --- |
| FR-001 | Auth | Secure sign-in / sign-out |
| FR-003 | Organization | Resources scoped to organization |
| FR-004 | RBAC | Role-based authorization |
| FR-005 | Connectors | Catalogue with capabilities |
| FR-006 | Integrations | Configure and validate connections |
| FR-007 | Secrets | Encrypted at rest; never returned after create |
| FR-008 | Capabilities | backup/export/verify/restore declared separately |
| FR-009 | Manual backup | Start backup for an integration |
| FR-010 | Scheduled backup | Cron-based policies via scheduler |
| FR-012 | Job states | queued/running/succeeded/partial/failed/cancelled/verification_pending |
| FR-016 | Manifest | Versioned manifest with checksums |
| FR-017 | Verification | Detect checksum mismatches |
| FR-020–023 | Restore | Preview, authorization, execution, report |
| FR-025 | Audit | Append-oriented audit trail |
| FR-026 | Notifications | In-app notifications for job outcomes |
| FR-027 | API | Versioned `/api/v1` JSON API |
| FR-029 | Health | Health checks for dependencies |

## Acceptance criteria mapping

| AC | Coverage |
| --- | --- |
| AC-01 | Compose + `/api/v1/health` |
| AC-02 | Local auth + RBAC middleware |
| AC-03 | Integration create + validate |
| AC-04–06 | Fixture backup + manifest + verification |
| AC-07 | Jobs + recovery points UI/API |
| AC-08–09 | Restore preview/execute with capability gating |
| AC-11 | Encrypted secrets + redacted logs |
| AC-12 | Audit events |
| AC-13 | Retention helper + tests |
| AC-14 | Connector SDK + fixture/github/postgresql examples |
| AC-15 | README, SECURITY, CONTRIBUTING, docs |

## Out of scope (MVP)

Universal SaaS coverage, continuous replication, destructive restore without confirmation, compliance claims without independent assessment.
