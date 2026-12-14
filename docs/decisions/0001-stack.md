# ADR 0001: TypeScript modular monolith

## Decision

Use a pnpm/Turborepo TypeScript monorepo with Fastify API, React web, and Node workers.

## Rationale

Matches SRS appendix structure, keeps connector SDK and UI in one language, and minimizes early operational complexity versus a polyglot split.
