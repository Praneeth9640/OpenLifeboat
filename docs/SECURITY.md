# Security notes

See root [SECURITY.md](../SECURITY.md) for disclosure process.

## Threat themes (pre-1.0)

- Credential theft from logs or API responses
- Unauthorized restore
- Storage tampering / checksum bypass
- Malicious connector code
- Key loss for `OPENLIFEBOAT_ENCRYPTION_KEY`

- Tenant boundary failures

## Not covered yet

- Backups made before 0.4.0 are not encrypted.
- Someone who can read the storage can still see the size, time and path of each backup file.
- The encryption key cannot be rotated.
- Connectors run inside the worker without a sandbox and can read its environment. Install only connectors you trust.
- Someone who can write to both the database and the storage can replace a backup with an older one, or with an unencrypted
  one.
- Owners and backup admins can make the server send requests to any address, through integrations and alert channels. Only
  the status of the answer is shown.

## Controls in this release

- Backups encrypted before they reach the storage: AES-256-GCM, a random key per file, and protection against changed,
  reordered or cut-off files
- Encrypted integration secrets and alert channels
- A generated password must be replaced before anything else is allowed, and disabling a user ends their sessions
- A damaged backup is detected before a restore is committed
- RBAC with separate restore permission
- Manifest checksum verification, and a second check of each artifact when it is restored or exported
- Restore destinations encrypted, and erased when the restore ends
- Origin check on writes, and rate limits on sign-in
- Database passwords passed to `pg_dump` and `psql` through the environment, not the command line
- Credentials redacted from errors, logs and notifications
- Destructive restore confirmation (`RESTORE` + optional overwrite flag)
- Dependency audit in CI; secret scanning is still to be added
