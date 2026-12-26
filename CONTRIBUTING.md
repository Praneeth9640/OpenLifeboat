# Contributing to OpenLifeboat

Thanks for helping build transparent backup, verification, and recovery tooling.

## Development setup

1. Install Node.js 22+ and [pnpm](https://pnpm.io).
2. Copy `.env.example` to `.env` and adjust secrets.
3. Start infrastructure: `docker compose -f deploy/docker/docker-compose.yml up -d postgres redis`
4. Install deps: `pnpm install`
5. Build once, then run migrations: `pnpm build && pnpm db:migrate`
6. Start API, web, worker and scheduler: `pnpm dev`
7. Run all tests: see "Test" in the [README](./README.md)

## Project principles

- Protect data. Verify recovery. Preserve control.
- Declare connector capabilities explicitly — never infer restore from backup support.
- Do not store secrets in source, logs, or API responses after creation.
- Prefer streaming/chunking over loading large payloads into memory.

## Good first contributions

- A connector for another source: see [docs/CONNECTORS.md](docs/CONNECTORS.md). A `drill` makes it far more useful.
- Tests against more S3-compatible providers.
- Fixes to documentation that confused you.

## Pull requests

- Link requirements / acceptance criteria when applicable.
- Include tests for domain logic and connector contract changes.
- Update docs for behavior, limitations, and configuration changes.
- Keep PRs focused; prefer release-aligned slices (R0 foundation, R1 backup core, etc.).

## Code of conduct

See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md).
