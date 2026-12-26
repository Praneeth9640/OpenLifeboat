#!/usr/bin/env bash
# Starts OpenLifeboat with Docker. The first run creates .env with a random key and password.
set -euo pipefail
cd "$(dirname "$0")/.."

if docker compose version >/dev/null 2>&1; then compose=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then compose=(docker-compose)
else echo "Docker with Compose is required: https://docs.docker.com/get-docker/" >&2; exit 1; fi
docker info >/dev/null 2>&1 || { echo "Docker is installed but not running. Start it and try again." >&2; exit 1; }

created=false
if [ ! -f .env ]; then
  key=$(openssl rand -base64 32)
  password=$(openssl rand -hex 12)
  (umask 077; sed -e "s|^OPENLIFEBOAT_ENCRYPTION_KEY=.*|OPENLIFEBOAT_ENCRYPTION_KEY=$key|" \
    -e "s|^BOOTSTRAP_PASSWORD=.*|BOOTSTRAP_PASSWORD=$password|" .env.example > .env)
  created=true
fi

"${compose[@]}" -f deploy/docker/docker-compose.yml up -d --build

url="http://localhost:${WEB_PORT:-8080}"
printf 'Waiting for OpenLifeboat'
for _ in $(seq 1 60); do
  if curl -fs "$url/api/v1/ready" >/dev/null 2>&1; then
    printf '\n\nOpenLifeboat is ready: %s\n' "$url"
    if $created; then
      printf '  Email:    %s\n  Password: %s\n\n' "$(sed -n 's/^BOOTSTRAP_EMAIL=//p' .env)" "$password"
      echo "IMPORTANT: copy .env to a safe place outside this machine. It holds the key that encrypts"
      echo "your backups. Without it, no backup can be restored."
    else
      echo "Sign in with your existing account."
    fi
    exit 0
  fi
  printf '.'; sleep 2
done
printf '\nIt did not become ready in time. See the logs:\n  %s -f deploy/docker/docker-compose.yml logs\n' "${compose[*]}" >&2
exit 1
