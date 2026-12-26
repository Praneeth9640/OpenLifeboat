# PostgreSQL connector

## Scope (MVP)

- Logical backup via `pg_dump --format=plain`
- Restore via `psql` against an explicit destination URL

## Requirements

- `pg_dump` and `psql` on the PATH of the worker, and `psql` for the API. `pg_dump` must not be older than the server
- Connection URL with privileges sufficient for dump/restore of the target database

## Limitations

- Roles, tablespaces, and some extension objects may be incomplete
- Large objects and cross-major-version restores require operator validation
- The dump is held in worker memory, so very large databases are not suitable yet
- Restore needs an empty database. It runs in one transaction, so a conflict changes nothing. Overwriting is not supported
- A successful restore means every statement ran. The restored data is not compared with the source

## Recovery drill

Restores the dump into a new database on the server in `OPENLIFEBOAT_DRILL_DATABASE_URL`, compares the row count of each
table with the dump, and drops the database. Row contents are not compared. Extensions used by your database must be
installed on the drill server, and it must not be older than the source.
