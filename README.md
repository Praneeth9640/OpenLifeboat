# OpenLifeboat

**Backups that prove they restore.**

[![CI](https://github.com/Praneeth9640/OpenLifeboat/actions/workflows/ci.yml/badge.svg)](https://github.com/Praneeth9640/OpenLifeboat/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-2ec4b6.svg)](LICENSE)

OpenLifeboat is a self-hosted backup tool for PostgreSQL and GitHub. After each backup it can restore the data into a
throwaway database, count the rows of every table, and tell you whether it worked. You find out about a broken backup the
same night, not during an outage.

![Demo: two PostgreSQL backups pass their integrity check. The test restore of the first passes with every row. The second fails with the error: relation "regions" does not exist](docs/images/demo.gif)

Both backups in this recording pass their integrity check. The second still cannot be restored: a table has a check that
calls a function, and that function cannot find its table while the backup is being loaded.

## Start

You need Docker with Compose.

```bash
git clone https://github.com/Praneeth9640/OpenLifeboat.git
cd OpenLifeboat
./scripts/start.sh
```

The script creates a random key and password, starts everything, and prints your sign-in. **Copy the `.env` file it creates
to a safe place:** it holds the key that encrypts your backups, and no backup can be read without it. Then:

1. **Integrations:** add your database URL or GitHub token. To look around first, choose *Fixture Demo*, which needs neither.
2. **Backup policies:** choose a schedule and leave *Test-restore every backup* on.
3. **Alerts:** add Slack, a webhook or email, so that you hear about a problem.
4. **Recovery:** see which backups are intact and which have been restored successfully.

Inside Docker, `localhost` in a database URL means the container. For a database on your own machine, use
`host.docker.internal` with Docker Desktop.

## Why a checksum is not enough

A checksum shows that a file has not changed. It does not show that the file can be restored. While building this project,
we found that a dump made by `pg_dump` 17 passed every integrity check and still could not be restored to PostgreSQL 16.
OpenLifeboat therefore reports three separate facts:

| | Question | How it is answered |
| --- | --- | --- |
| **Succeeded** | Was everything captured? | Missing resources make a backup *partial*, never *succeeded* |
| **Intact** | Are the stored files unchanged? | SHA-256 of every file and of the manifest |
| **Restore tested** | Does it really restore? | A recovery drill restores it and compares the result |

![A PostgreSQL backup whose recovery drill restored and compared every table](docs/images/recovery.png)

## What it backs up

| Source | Backup | Recovery drill | Restore |
| --- | --- | --- | --- |
| **PostgreSQL** | Whole database with `pg_dump` | Restores into an isolated server, compares row counts per table | Into an empty database |
| **GitHub** | Every branch and tag with full history, metadata, README | Unpacks the code, checks every object, compares all branches and tags | Download the bundle and `git clone` it |

Every backup is encrypted with AES-256-GCM before it reaches the storage, and streamed, so its size does not matter to
memory: a 1.2 GB dump was backed up and test-restored by a worker limited to 512 MB.

Also included: schedules, retention, retries, cancellation, crash recovery, users with roles, alerts, an audit log, a REST
API, Prometheus metrics, and local or S3-compatible storage. Your data and credentials stay on your servers, and there is
no telemetry.

## Limits

This is version 0.4.0, before 1.0. Know these before you rely on it, and keep a second kind of backup for important data:

- **If you lose the encryption key, your backups are lost.** The key cannot be rotated yet.
- PostgreSQL backups are full `pg_dump` exports, without roles and grants. Time and storage grow with the database.
- GitHub issues, pull requests, wikis and LFS files are not included.
- S3 storage is tested against two S3-compatible servers (Versity S3 Gateway and SeaweedFS), not against AWS itself.

**Use something else** if you need point-in-time recovery or have a very large PostgreSQL database
([pgBackRest](https://pgbackrest.org) is built for that), or if you want to back up files
([restic](https://restic.net)).

[docs/REQUIREMENTS.md](docs/REQUIREMENTS.md) shows the status of every requirement.

## Roadmap

1. Encryption key rotation
2. Compression, and several storage destinations
3. GitHub issues and pull requests
4. More sources. [Request one](https://github.com/Praneeth9640/OpenLifeboat/issues/new?template=connector.yml), or
   [build one](docs/CONNECTORS.md): the [example connector](connectors/fixture/src/index.ts) is one short file

## Documentation

[Operations](docs/OPERATIONS.md) · [API](docs/API.md) · [Connectors](docs/CONNECTORS.md) ·
[Architecture](docs/ARCHITECTURE.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md)

## Develop

Needs Node.js 22+, pnpm, git, and the PostgreSQL client tools.

```bash
cp .env.example .env
docker compose -f deploy/docker/docker-compose.yml up -d postgres redis
pnpm install
pnpm build
pnpm db:migrate
pnpm dev
```

- Web: http://localhost:5173
- API: http://localhost:3001/api/v1/health
- API routes: http://localhost:3001/docs

Sign in with `BOOTSTRAP_EMAIL` and `BOOTSTRAP_PASSWORD` from `.env`.

## Test

```bash
TEST_DATABASE_URL=postgresql://openlifeboat:openlifeboat@localhost:5432/openlifeboat pnpm test
```

The integration tests create and drop their own databases on that server, so use one without real data. Without the variable
they are skipped. Set `TEST_S3_ENDPOINT` as well to test S3 storage; `docker compose --profile s3` starts a server for it.

## License

MIT. See [LICENSE](./LICENSE).
