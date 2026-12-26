# Changelog

## Unreleased

- Alerts could be sent a few seconds late when the database clock was slightly ahead. This also made a test fail at random.

## 0.4.0 (2026-12-27)

The first release since 0.1.0. It also contains 0.2.0 and 0.3.0 below, which were not released on their own. Read
[docs/UPGRADE.md](docs/UPGRADE.md) before upgrading.

- **Encrypted backups:** every file is encrypted with AES-256-GCM before it reaches the storage. Losing
  `OPENLIFEBOAT_ENCRYPTION_KEY` now means losing the backups. A command decrypts files without the database.
- **Large backups:** backups, checks, drills, restores and downloads are streamed and need little memory. The 1 GiB limit for
  GitHub repositories is gone.
- **Alerts** by Slack, webhook and email, with retries.
- **Users:** add people, choose roles, disable accounts, reset passwords, change your own password.
- S3 storage is tested against real S3 servers. The `minio` service in Compose, whose image is no longer available, is
  replaced by Versity S3 Gateway.
- Checking a backup that takes longer than 90 seconds no longer starts a second check.

## 0.3.0 (not released separately)

- **Recovery drills:** restore a backup into a throwaway target, compare it, and report whether it really restores. By hand
  or after every backup. PostgreSQL, GitHub and fixture connectors.
- **GitHub backups include the code:** every branch and tag with full history, as a git bundle.
- `scripts/start.sh` starts everything with one command and generates the secrets.

## 0.2.0 (not released separately)

Read [docs/UPGRADE.md](docs/UPGRADE.md) before upgrading: schedules and retention, which never ran in 0.1.0, now do.

### Security

- Restore destinations, including database passwords, were stored in plaintext and returned by the API. They are now
  encrypted, redacted in responses, and erased when the restore ends.
- Starting a backup, creating a policy and verifying a manifest did not check that the ID belonged to the caller's
  organization.
- The fixture connector could write a restored file anywhere the worker had access.
- PostgreSQL passwords were visible in the process list during backups and restores.
- Added an origin check for writes, rate limits, and redaction of credentials in error messages.
- Updated dependencies with known high-severity vulnerabilities.

### Fixed

- Scheduled backups always failed and left a queued job behind at every check.
- Cancelled jobs could end as succeeded, and jobs of a crashed worker stayed in `running` forever.
- Validate, cancel and sign out failed in the web UI.
- With local file storage, the API and the worker used different folders.
- A failed integrity check left the job in `verification_pending`, and an empty backup counted as verified.
- PostgreSQL backups made with `pg_dump` 17 could not be restored to version 16 or older. Existing backups are fixed too,
  because the correction happens during restore.
- Malformed IDs and JSON returned status 500.
- GitHub backups stopped at 50 repositories and treated missing permissions as rate limits.

### Added

- Policies: web page, pause and resume, editing. Retention, with protection for single recovery points.
- Automatic and manual retry, history filters, export, secret replacement, integration deletion.
- Restore reports and a preview with blockers in the web UI.
- Readiness and metrics endpoints, and an operator command to reset a password.
- Compose now runs migrations, the scheduler and the web UI.
- Integration tests against a real PostgreSQL server.
