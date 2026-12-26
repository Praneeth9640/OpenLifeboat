# One image for the API, worker, scheduler and migrations. Compose chooses the command.
FROM node:22-bookworm-slim AS build
RUN corepack enable && corepack prepare pnpm@11.1.3 --activate
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @openlifeboat/api... --filter @openlifeboat/worker... --filter @openlifeboat/scheduler... build

FROM node:22-bookworm-slim
ENV NODE_ENV=production
# The API validates PostgreSQL connections and the worker dumps them, so both need the client.
# pg_dump refuses servers newer than itself, and Debian's own package is too old for current servers.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git postgresql-common \
  && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
  && apt-get install -y --no-install-recommends postgresql-client-17 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app /app
RUN mkdir -p /data/object-storage /data/restores && chown node:node /data/object-storage /data/restores
USER node
EXPOSE 3001
CMD ["node", "apps/api/dist/index.js"]
