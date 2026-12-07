#!/usr/bin/env bash
# Build and (re)start LitFinder behind Caddy on the server (see docs/deploy-ec2.md).
#
#   deploy/deploy.sh                  # back up the database, then build and start, or apply an
#                                     # update after `git pull`
#   deploy/deploy.sh logs -f web      # any other docker compose command, with the same files
#
# The optional recall service (recall/) is built and started too when backend/.env has
# RECALL_SERVICE_URL=http://recall:8090, and removed again when that line goes.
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

# env_value FILE NAME: the value of the last NAME= line in FILE, without surrounding quotes
env_value() {
    sed -n "s/^$2=//p" "$1" | tail -n 1 | sed -e 's/\r$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

# Sign-in is optional, but once an OAuth app is configured the app refuses to start without a
# SECRET_KEY to sign its session cookie, so check before replacing the running version
sign_in=false
for provider in GITHUB GOOGLE; do
    client_id=$(env_value backend/.env "${provider}_OAUTH_CLIENT_ID")
    client_secret=$(env_value backend/.env "${provider}_OAUTH_CLIENT_SECRET")
    if [ -n "$client_id" ] && [ -n "$client_secret" ]; then
        sign_in=true
    elif [ -n "$client_id$client_secret" ]; then
        echo "Set both ${provider}_OAUTH_CLIENT_ID and ${provider}_OAUTH_CLIENT_SECRET in backend/.env, or neither" >&2
        exit 1
    fi
done
secret_key=$(env_value backend/.env SECRET_KEY)
if [ "$sign_in" = true ] && [ "${#secret_key}" -lt 32 ]; then
    echo "SECRET_KEY in backend/.env must be at least 32 characters when sign-in is enabled" \
         "(python3 -c 'import secrets; print(secrets.token_hex(32))')" >&2
    exit 1
fi

# With sign-in on, the app's PUBLIC_URL is https://SITE_ADDRESS and the app refuses to start if
# that isn't a single address, so check it before replacing the running version. Without sign-in
# the app doesn't use PUBLIC_URL, and SITE_ADDRESS may be anything Caddy accepts.
site_address=$(env_value deploy/.env SITE_ADDRESS)
if [ "$sign_in" = true ] && ! [[ "$site_address" =~ ^[A-Za-z0-9.-]+(:[0-9]{1,5})?$ ]]; then
    echo "SITE_ADDRESS in deploy/.env must be a single address such as litfinder.example.com" \
         "when sign-in is enabled, without https://, a path or spaces" >&2
    exit 1
fi

# The learned ranker works from the reranker's scores, and the app refuses to start without a
# reranker, so check before replacing the running version. No RERANKER line means the default one.
ranker=$(env_value backend/.env RANKER | tr -d '[:space:]')
if [ "$ranker" = learned ] && grep -q '^RERANKER=' backend/.env; then
    reranker=$(env_value backend/.env RERANKER | tr -d '[:space:]')
    if [ -z "$reranker" ] || [ "${reranker%%:*}" = none ]; then
        echo "RANKER=learned in backend/.env needs a reranker: set RERANKER (e.g. cross-encoder)," \
             "or RANKER=blend" >&2
        exit 1
    fi
fi

# The recall service runs when the app is pointed at it by its compose name. Any other address
# is a service run somewhere else, which this script leaves alone.
profiles=(--profile mcp)
recall=false
if [[ "$(env_value backend/.env RECALL_SERVICE_URL | tr -d '[:space:]')" =~ ^http://recall(:[0-9]+)?/?$ ]]; then
    recall=true
    profiles+=(--profile recall)
fi

compose() {
    docker compose --env-file deploy/.env -f docker-compose.yml -f deploy/docker-compose.prod.yml \
        "${profiles[@]}" "$@"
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
if [ "$recall" = false ]; then
    # Turned off since the last deploy: its container is not an orphan to compose (the service
    # is still in the file), so remove it here. Does nothing when there is none.
    compose --profile recall rm --stop --force recall >/dev/null
fi
docker image prune -f >/dev/null  # Drop the images replaced by this build
compose ps
