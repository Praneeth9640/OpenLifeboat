# Upgrade and recovery of OpenLifeboat itself

## Before upgrading

1. Back up the PostgreSQL metadata database
2. Back up `.env` / secrets manager material, especially `OPENLIFEBOAT_ENCRYPTION_KEY`
3. Ensure object storage durability for existing artifacts

## Metadata restore

Restore the Postgres dump, restore configuration/env, restart API/worker, and confirm `/api/v1/health`.

Backing up connected services does **not** protect OpenLifeboat’s own control-plane database.
