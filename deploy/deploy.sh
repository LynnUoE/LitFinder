#!/usr/bin/env bash
# Build and (re)start LitFinder behind Caddy on the server (see docs/deploy-ec2.md).
#
#   deploy/deploy.sh                  # back up the database, then build and start, or apply an
#                                     # update after `git pull`
#   deploy/deploy.sh logs -f web      # any other docker compose command, with the same files
set -euo pipefail
cd "$(dirname "$0")/.."

[ -f backend/.env ] || { echo "Missing backend/.env: cp backend/.env.example backend/.env and fill it in" >&2; exit 1; }
[ -f deploy/.env ] || { echo "Missing deploy/.env: cp deploy/.env.example deploy/.env and fill it in" >&2; exit 1; }

token=$(sed -n 's/^MCP_TOKEN=//p' deploy/.env | tail -n 1)
if [ "${#token}" -lt 32 ]; then
    echo "MCP_TOKEN in deploy/.env must be at least 32 characters (openssl rand -hex 32)" >&2
    exit 1
fi

# Letters and digits only, because it goes into the app's DATABASE_URL
db_password=$(sed -n 's/^POSTGRES_PASSWORD=//p' deploy/.env | tail -n 1)
if ! [[ "$db_password" =~ ^[A-Za-z0-9]{24,}$ ]]; then
    echo "POSTGRES_PASSWORD in deploy/.env must be 24+ letters and digits (openssl rand -hex 24)" >&2
    exit 1
fi

compose() {
    docker compose --env-file deploy/.env -f docker-compose.yml -f deploy/docker-compose.prod.yml \
        --profile mcp "$@"
}

if [ "$#" -gt 0 ]; then
    compose "$@"
    exit
fi

# Back up the database before the new version starts, since it may migrate the schema.
# Keeps the newest 7 dumps; restore one as described in docs/deploy-ec2.md.
if compose ps --status running --services | grep -x db >/dev/null; then
    backups="$HOME/litfinder-backups"
    install -d -m 700 "$backups"
    rm -f "$backups"/*.dump.partial  # Left by a dump that was interrupted
    dump="$backups/litfinder-$(date -u +%Y%m%dT%H%M%SZ).dump"
    if ! compose exec -T db pg_dump -U litfinder -d litfinder -Fc > "$dump.partial"; then
        rm -f "$dump.partial"
        echo "Could not back up the database; nothing was changed" >&2
        exit 1
    fi
    mv "$dump.partial" "$dump"
    echo "Backed up the database to $dump"
    ls -1t "$backups"/*.dump | tail -n +8 | xargs -r rm --
else
    echo "The database isn't running, so no backup was taken (expected on the first deploy)" >&2
fi

compose up -d --build --remove-orphans
docker image prune -f >/dev/null  # Drop the images replaced by this build
compose ps
