# Upgrading

1. [Back up OpenLifeboat itself](./OPERATIONS.md#back-up-openlifeboat-itself).
2. Stop the API, workers and scheduler. Old and new versions must not run together.
3. Install the new version and run `pnpm db:migrate`. Compose does this on start.
4. Start the services and check `GET /api/v1/ready`.

Migrations only go forward. To go back, restore the metadata backup and start the old version.

Versions 0.2.0 and 0.3.0 were never released on their own. To go from 0.1.0 to 0.4.0, read all sections below.

## 0.3.0 to 0.4.0

- **Check your encryption key first.** `OPENLIFEBOAT_ENCRYPTION_KEY` now encrypts every new backup. Keep a copy somewhere
  else. If you still use the value from `.env.example`, it is public. To replace it, set your own key before the upgrade,
  then enter all integration secrets again.
- Existing backups stay as they are, unencrypted, and can still be verified, restored and downloaded.
- **The `minio` service in Compose is gone**, because its image can no longer be downloaded. The new optional `s3` service
  starts empty. If you kept backups in `minio`, copy the bucket to other S3 storage before you upgrade. The old volume
  `miniodata` is not deleted.
- The sign-in form no longer fills in the example account.
- Connectors of your own: read large artifacts with `ctx.openArtifact`, and pass a stream to `ctx.writeArtifact`.
  `readArtifact` still works.

## 0.2.0 to 0.3.0

- GitHub backups now include all code and history, so they need more storage, and `git` on the worker.
- Existing policies do not run drills until you turn on **Test restores**.

## 0.1.0 to 0.2.0

- **Restore destinations are cleaned.** 0.1.0 stored destination URLs, including passwords, in plaintext and returned
  them from the API. The migration deletes them. Change any database password that was used as a restore destination,
  because older metadata backups and logs may still contain it.
- **Unfinished restores** become `interrupted`. Start them again.
- **Overdue schedules start.** Schedules never ran in 0.1.0. The first due run of each active policy starts after the
  upgrade, and jobs left in `queued` run as well. Pause or cancel what you do not want before starting the worker.
- **Retention is now applied.** It never ran in 0.1.0. Review `retentionDays` of each policy and protect recovery points
  you want to keep before starting the worker.
- **PostgreSQL connector:** the `databaseUrl` config field is gone; the secret is the only connection URL.
- **Fixture connector:** `destination.path` is relative to `OPENLIFEBOAT_RESTORE_DIR`.
- **Local file storage:** a relative `LOCAL_STORAGE_DIR` is now resolved from the folder of `.env`. In 0.1.0 it depended
  on each service, so files were usually under `services/worker/tmp/object-storage`. Move them to the new folder.
- `SESSION_SECRET` was never used and can be removed.
- `GET /api/v1/backup-jobs` returns 50 jobs by default. Use `limit` and `offset`.
- New manifests use schema 1.1.0. Backups from 0.1.0 can still be verified and restored, but have no manifest file to
  download.
