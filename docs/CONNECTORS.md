# Connectors

## Contract

Every connector must implement:

- identity + version
- configuration schema
- connection validation
- capability discovery (backup/export/verify/restore per resource type)
- resource enumeration
- backup extraction
- rate-limit / error classification
- optional restore/export

Restore support is **never** inferred from backup support.

## Bundled connectors

| ID | Backup | Restore | Notes |
| --- | --- | --- | --- |
| `fixture` | yes | yes | Deterministic CI/demo connector |
| `github` | yes | no | Repo metadata + README snapshot |
| `postgresql` | yes | yes | `pg_dump` / `psql` logical backup |

See per-connector READMEs under `connectors/*/README.md`.

## Building a connector

1. Depend on `@openlifeboat/connector-sdk`
2. Implement the `Connector` interface
3. Call `registerConnector(...)`
4. Add unit + contract tests
5. Document limitations honestly
