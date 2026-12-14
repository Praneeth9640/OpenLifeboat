# OpenLifeboat

Open-source, self-hosted data protection and portability platform for automated backups, data integrity verification, recovery, and cross-platform integrations. Built for developers, businesses, and open-source communities.

**Protect data. Verify recovery. Preserve control.**

## Status

Pre-1.0 foundation. This repository implements the SRS baseline with a working R0–R4 modular monolith: local auth, RBAC, connector contract, fixture/GitHub/PostgreSQL connectors, backup jobs, manifests, integrity verification, restore flows, audit, and notifications.

Do not market OpenLifeboat as a universal backup solution until each connector’s coverage, limitations, and restore evidence are documented and tested.

## Stack

- TypeScript monorepo (pnpm + Turborepo)
- Fastify API (`apps/api`)
- React + Vite web UI (`apps/web`)
- BullMQ workers (`services/worker`) + scheduler (`services/scheduler`)
- PostgreSQL metadata, Redis queues, S3-compatible object storage (MinIO locally)

## Quick start

```bash
cp .env.example .env
docker compose -f deploy/docker/docker-compose.yml up -d postgres redis minio minio-init
pnpm install
pnpm db:migrate
pnpm --filter @openlifeboat/api dev
pnpm --filter @openlifeboat/worker dev
pnpm --filter @openlifeboat/web dev
```

- Web: http://localhost:5173
- API: http://localhost:3001/api/v1/health
- OpenAPI: http://localhost:3001/docs

Bootstrap credentials (from `.env.example`):

- Email: `admin@example.com`
- Password: `ChangeMeNow!`

## First verified path

1. Sign in
2. Create a **fixture** integration
3. Start a manual backup
4. Confirm verification status on the recovery point
5. Preview and confirm restore (writes `/tmp/openlifeboat-restore-demo.txt` for fixture)

## Repository layout

See `docs/ARCHITECTURE.md` and the SRS-derived `docs/REQUIREMENTS.md`.

## License

MIT — see [LICENSE](./LICENSE).
