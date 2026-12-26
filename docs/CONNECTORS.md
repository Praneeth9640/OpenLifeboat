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
| `github` | yes | no | Full git history as a bundle, metadata, README. Supports drills |
| `postgresql` | yes | yes | `pg_dump` / `psql`; restores into an empty database. Supports drills |

See per-connector READMEs under `connectors/*/README.md`.

## Building a connector

1. Depend on `@openlifeboat/connector-sdk`
2. Implement the `Connector` interface
3. Call `registerConnector(...)`
4. Add unit + contract tests
5. Document limitations honestly

`connectors/fixture` is a small working example.

## Rules for `backup`

- Return only captured resources in `resources`. Put the others in `failed` or `skipped` with a reason; any `failed` entry
  makes the backup partial.
- Throw `ConnectorError` with the right class. Only `transient` and `rate_limit` are retried; pass `retryAfterMs` when the
  provider gives one. `auth` marks the integration as needing a new credential.
- Pass a stream to `ctx.writeArtifact` for anything that can be large, and let the stream throw if the source fails. Then
  the artifact is not stored. Encryption and checksums are done for you.
- Pass `ctx.signal` to requests and child processes so that jobs can be cancelled, and call `ctx.reportProgress` often.
- Declare every config field in `configSchema`. Undeclared fields are rejected, and config is stored in plaintext, so
  anything secret belongs in the integration secret.

## Rules for `drill` (optional)

- Restore into a throwaway target, compare it with the backup, and remove the target. Never touch the source.
- Return one check per thing you compared. Do not report a check for something you did not compare.
- Throw a `fatal` `ConnectorError` if the backup does not restore. Use another class if the test could not run, so that the
  backup is not blamed.
- If drills need setup, return the reason from `drillBlocker`.

## Rules for `restore`

- List problems that must stop the restore in `blockers` of `previewRestore`.
- Read large artifacts with `ctx.openArtifact`. A damaged artifact makes the stream throw before its last chunk, so do not
  commit anything until the stream has ended without an error.
- Never overwrite silently: fail on a conflict unless `destination.overwrite` is set.
- Report `validationStatus: "passed"` only if the restored data was read back and compared; otherwise use `unknown`.
