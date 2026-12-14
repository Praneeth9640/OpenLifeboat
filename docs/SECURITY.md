# Security notes

See root [SECURITY.md](../SECURITY.md) for disclosure process.

## Threat themes (pre-1.0)

- Credential theft from logs or API responses
- Unauthorized restore
- Storage tampering / checksum bypass
- Malicious connector code
- Key loss for `OPENLIFEBOAT_ENCRYPTION_KEY`

## Controls in this release

- Encrypted integration secrets
- RBAC with separate restore permission
- Manifest checksum verification before restore
- Destructive restore confirmation (`RESTORE` + optional overwrite flag)
- Dependency and secret scanning expected in CI for stable releases
