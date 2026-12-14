# PostgreSQL connector

## Scope (MVP)

- Logical backup via `pg_dump --format=plain`
- Restore via `psql` against an explicit destination URL

## Requirements

- `pg_dump` and `psql` available on the worker PATH
- Connection URL with privileges sufficient for dump/restore of the target database

## Limitations

- Roles, tablespaces, and some extension objects may be incomplete
- Large objects and cross-major-version restores require operator validation
- Destructive overwrite restores require explicit confirmation in the control plane
