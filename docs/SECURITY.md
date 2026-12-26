# Security notes

See root [SECURITY.md](../SECURITY.md) for disclosure process.

## Threat themes (pre-1.0)

- Credential theft from logs or API responses
- Unauthorized restore
- Storage tampering / checksum bypass
- Malicious connector code
- Key loss for `OPENLIFEBOAT_ENCRYPTION_KEY`

- Uploads of oversized data that exhaust worker memory
- Tenant boundary failures

## Not covered yet

- Artifacts are not encrypted by OpenLifeboat, so anyone who can read the storage can read the backups.
- The encryption key cannot be rotated.
- Connectors run inside the worker without a sandbox and can read its environment. Install only connectors you trust.
- Someone who can write to both the database and the storage can forge a verified backup: checksums are not signed.

## Controls in this release

- Encrypted integration secrets
- RBAC with separate restore permission
- Manifest checksum verification, and a second check of each artifact when it is restored or exported
- Restore destinations encrypted, and erased when the restore ends
- Origin check on writes, and rate limits on sign-in
- Database passwords passed to `pg_dump` and `psql` through the environment, not the command line
- Credentials redacted from errors, logs and notifications
- Destructive restore confirmation (`RESTORE` + optional overwrite flag)
- Dependency audit in CI; secret scanning is still to be added
