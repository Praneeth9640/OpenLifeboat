# Operating OpenLifeboat

## Install

`./scripts/start.sh` does the steps below and generates the key and password. By hand:

```bash
cp .env.example .env
# Generate a key and set OPENLIFEBOAT_ENCRYPTION_KEY. Also set BOOTSTRAP_EMAIL and BOOTSTRAP_PASSWORD.
openssl rand -base64 32
docker compose -f deploy/docker/docker-compose.yml up -d --build
```

The web UI is at http://localhost:8080. Migrations run before the API starts.

Compose publishes every port on `127.0.0.1` only and uses a fixed PostgreSQL password. Before opening it to a
network, put a TLS proxy in front of `web`, set `NODE_ENV=production` (session cookies then require HTTPS), and
change the database password. With `NODE_ENV=production`, the first start fails while `BOOTSTRAP_PASSWORD` still
has its example value.

Compose reads settings for the containers from `.env`. `STORAGE_DRIVER`, `S3_ENDPOINT` and the published ports are
different: set them in the shell or in `deploy/docker/.env`.

## Services

| Service | Role | Copies |
| --- | --- | --- |
| `api` | HTTP API | One. Rate limits are counted per process |
| `worker` | Backups, restores, crash recovery, retention | One or more |
| `scheduler` | Creates jobs for due schedules | One is enough; more are safe |
| `web` | Web UI and proxy to the API | Any |
| `drill-postgres` | Throwaway server for recovery drills | One |

With `STORAGE_DRIVER=fs`, the API and all workers must see the same folder.

## Encryption key

`OPENLIFEBOAT_ENCRYPTION_KEY` encrypts integration secrets and restore destinations. **If it is lost, those secrets
cannot be recovered** and must be entered again. Keep a copy apart from the database backups. Rotation is not
supported yet.

The key does not encrypt backup artifacts. Use encryption provided by the storage, and restrict access to it.

## Back up OpenLifeboat itself

Backing up connected services does not protect OpenLifeboat's own database. Keep three things:

1. The metadata database:

   ```bash
   docker compose -f deploy/docker/docker-compose.yml exec -T postgres \
     pg_dump -U openlifeboat --format=custom openlifeboat > openlifeboat-metadata.dump
   ```

2. `.env`, or its contents in a secret manager. It holds the encryption key.
3. The object storage with the artifacts.

To recover:

```bash
C="docker compose -f deploy/docker/docker-compose.yml"
$C stop api worker scheduler
$C exec -T postgres psql -U openlifeboat -d postgres \
  -c "drop database openlifeboat with (force)" -c "create database openlifeboat"
$C exec -T postgres pg_restore -U openlifeboat -d openlifeboat --exit-on-error < openlifeboat-metadata.dump
$C up -d
```

These commands are for bash. Then check `GET /api/v1/ready` and run **Verify again** on a recovery point. Redis needs
no backup: job state lives in PostgreSQL, and queued jobs are announced again.

## Job behaviour

- A job is tried up to three times, and only for transient errors: provider outages, rate limits, unavailable storage.
- If the provider rejects a credential, the integration changes to `needs_reauthorization`. Backups then fail at once,
  without contacting the provider, until you replace the secret or validate the connection.
- A worker that is silent for 90 seconds is treated as stopped. Its job is queued again, or becomes `interrupted`
  after the third attempt.
- A restore is never retried automatically, because it may already have changed the destination.
- A schedule does not start while its previous run is active. Runs missed during downtime become a single run.

## Recovery drills

A drill restores a recovery point into a throwaway target and compares the result. Start one with **Test restore**, or turn
it on for a policy so that it follows every fully successful backup.

| Result | Meaning |
| --- | --- |
| `passed` | It restored, and every check matched |
| `failed` | It did not restore, or the result differs. Treat this backup as unusable |
| `error` | The test could not run, for example because the drill server was down. It says nothing about the backup |

`failed` and `error` send a notification. PostgreSQL drills need `OPENLIFEBOAT_DRILL_DATABASE_URL`. **Never point it at a
server with real data:** a drill runs the SQL of the backup there as that user. The Compose server is on an internal
network that only the worker can reach. It needs disk space for one restored copy, and time similar to a real restore. If
the worker is killed during a drill, an `olb_drill_...` database can remain; recreate the container to remove it.

## Retention

Workers apply retention hourly. A recovery point expires when it is older than its policy's `retentionDays`. These are
always kept:

- protected recovery points;
- recovery points that a queued or running restore or drill uses;
- the newest verified recovery point of each policy;
- manual backups started without a policy. They have no expiry and must be managed by hand.

Expiry deletes the artifacts and keeps the database record. Deleting an integration erases its secret and stops its
schedules, but keeps its recovery points; policies continue to expire them.

## Monitoring

- `GET /api/v1/ready` returns 503 if PostgreSQL, Redis or storage is unavailable.
- `GET /api/v1/metrics` returns Prometheus text when `METRICS_TOKEN` is set. Alert on `openlifeboat_workers 0`.
- Logs are JSON lines. The `x-correlation-id` response header matches `correlationId` in the API logs.

## Reset a password

```bash
docker compose -f deploy/docker/docker-compose.yml exec -T api node apps/api/dist/reset-password.js you@example.com < new-password.txt
```

From a source checkout, run `pnpm --filter @openlifeboat/api reset-password you@example.com`. This ends all sessions of
that account.
