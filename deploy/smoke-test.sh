#!/usr/bin/env bash
# Start a LitFinder image and check that it serves the app, and that the agent's event stream
# passes through the production Caddyfile event by event (CI's docker job runs this).
#
#   deploy/smoke-test.sh                  # test litfinder:ci
#   deploy/smoke-test.sh litfinder        # or another image
#
# SMOKE_PORT (default 5099) and SMOKE_CADDY_PORT (default 5098) are the host ports the app and
# Caddy are published on, on 127.0.0.1 only. The containers get a placeholder API key and an
# unreachable LLM endpoint, so no step contacts a paid API.
set -euo pipefail
cd "$(dirname "$0")/.."

image=${1:-litfinder:ci}
port=${SMOKE_PORT:-5099}
caddy_port=${SMOKE_CADDY_PORT:-5098}
network=litfinder-smoke
containers=(litfinder-smoke litfinder-smoke-caddy)

# The Caddy image production runs: deploy/docker-compose.prod.yml is the one place it is pinned
caddy_image=$(sed -n 's/^ *image: *\(caddy:[^ ]*\).*/\1/p' deploy/docker-compose.prod.yml | head -n 1)
if [ -z "$caddy_image" ]; then
    echo "FAIL: no caddy image in deploy/docker-compose.prod.yml" >&2
    exit 1
fi

# Every app container gets this env. Nothing listens on port 9, so an LLM call fails offline
# after the SDK's retries, and the health check never asks the provider about the key.
app_env=(-e OPENAI_API_KEY=ci-placeholder -e LLM_HEALTH_CHECK=false -e LLM_BASE_URL=http://127.0.0.1:9/v1
         -e HOST=0.0.0.0 -e DEBUG=false)

remove_all() {
    for name in "${containers[@]}"; do
        docker rm -f "$name" >/dev/null 2>&1 || true
    done
    docker network rm "$network" >/dev/null 2>&1 || true
}

on_exit() {
    local status=$?
    if [ "$status" -ne 0 ]; then
        for name in "${containers[@]}"; do
            if docker container inspect "$name" >/dev/null 2>&1; then
                echo "--- docker logs $name" >&2
                docker logs "$name" >&2 || true
            fi
        done
        echo "Smoke test FAILED" >&2
    fi
    remove_all
    exit "$status"
}

# wait_for URL CONTAINER: poll until the server answers at all (any HTTP status), up to 60 s
wait_for() {
    for _ in $(seq 1 30); do
        if curl -sS -o /dev/null --max-time 5 "$1" 2>/dev/null; then
            return 0
        fi
        if [ "$(docker container inspect -f '{{.State.Running}}' "$2")" != "true" ]; then
            echo "$2 stopped before answering $1" >&2
            return 1
        fi
        sleep 2
    done
    echo "No answer from $1 after 60 s" >&2
    return 1
}

remove_all  # Leftovers from an interrupted run
trap on_exit EXIT
docker network create "$network" >/dev/null

echo "Run 1: $image without a database, on http://127.0.0.1:$port"
docker run -d --name litfinder-smoke --network "$network" --network-alias web \
    -p "127.0.0.1:$port:5001" "${app_env[@]}" "$image" >/dev/null
wait_for "http://127.0.0.1:$port/api/health_check" litfinder-smoke

# The frontend's script, as index.html names it (Vite puts a content hash in the name)
asset=$(curl -sS --max-time 30 "http://127.0.0.1:$port/" | sed -n 's|.*src="\(/assets/[^"]*\.js\)".*|\1|p' | head -n 1)
if [ -z "$asset" ]; then
    echo "FAIL: / names no /assets/*.js script" >&2
    exit 1
fi

python3 - "http://127.0.0.1:$port" "$asset" <<'PY'
import json
import sys
import urllib.error
import urllib.request

base, asset = sys.argv[1], sys.argv[2]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # Report the redirect itself


opener = urllib.request.build_opener(NoRedirect)


def get(path):
    try:
        with opener.open(base + path, timeout=30) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def check(ok, what):
    if not ok:
        sys.exit(f"FAIL: {what}")
    print(f"ok: {what}")


status, headers, body = get("/api/health_check")
health = json.loads(body)
check(status == 200 and health["status"] == "healthy",
      f"/api/health_check is 200 and healthy (got {status}, {health.get('status')!r})")

status, headers, body = get("/")
check(status == 200 and b'id="root"' in body and headers.get("Content-Security-Policy"),
      f"/ is the app's HTML shell with a Content-Security-Policy (got {status})")

status, headers, body = get(asset)
check(status == 200 and "immutable" in headers.get("Cache-Control", ""),
      f"{asset} is 200 and immutable (got {status}, {headers.get('Cache-Control')!r})")

status, headers, body = get("/results?q=x")
check(status == 200 and headers.get_content_type() == "text/html" and b'id="root"' in body,
      f"/results?q=x is the HTML shell (got {status}, {headers.get_content_type()})")

status, headers, body = get("/result.html?q=x")
check(status == 301 and headers.get("Location") == "/results?q=x",
      f"/result.html?q=x is a 301 to /results?q=x (got {status}, {headers.get('Location')!r})")

status, headers, body = get("/api/nope")
check(status == 404 and headers.get_content_type() == "application/json"
      and json.loads(body) == {"status": "error", "message": "Resource not found"},
      f"/api/nope is a JSON 404 (got {status}, {headers.get_content_type()})")
PY

echo "Run 1: the agent's event stream through deploy/Caddyfile ($caddy_image), on http://127.0.0.1:$caddy_port"
docker run -d --name litfinder-smoke-caddy --network "$network" -e SITE_ADDRESS=:8080 \
    -e MCP_TOKEN=ci-placeholder-token-0123456789abcdef0123 -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" \
    -p "127.0.0.1:$caddy_port:8080" "$caddy_image" >/dev/null
wait_for "http://127.0.0.1:$caddy_port/api/health_check" litfinder-smoke-caddy

# http.client sends Accept-Encoding: identity unless told otherwise, and Caddy compresses only
# what the client accepts, so every request here asks like a browser. The agent's LLM endpoint
# is unreachable, so the run ends with an error result after the SDK's retries (about 20 s).
python3 - "$caddy_port" "$asset" <<'PY'
import http.client
import json
import socket
import sys
import time

port, asset = int(sys.argv[1]), sys.argv[2]
BROWSER = {"Accept-Encoding": "gzip, zstd"}


def check(ok, what):
    if not ok:
        sys.exit(f"FAIL: {what}")
    print(f"ok: {what}")


conn = http.client.HTTPConnection("127.0.0.1", port, timeout=150)
start = time.monotonic()
conn.request("POST", "/api/agent-search/stream", body=json.dumps({"query": "graph neural networks"}),
             headers={**BROWSER, "Content-Type": "application/json"})
response = conn.getresponse()
content_type = response.getheader("Content-Type", "")
check(response.status == 200 and content_type.startswith("text/event-stream"),
      f"the stream is 200 text/event-stream (got {response.status}, {content_type!r})")
check(response.getheader("Content-Encoding") is None,
      f"the stream is not compressed (got Content-Encoding {response.getheader('Content-Encoding')!r})")

# When each event first arrived. If Caddy or gunicorn buffered the stream, every event would
# arrive at the end, together.
arrived, name, result = {}, None, None
try:
    while result is None:
        line = response.readline()
        if not line:
            break
        line = line.decode("utf-8").rstrip("\n")
        if line.startswith("event: "):
            name = line[len("event: "):]
            arrived.setdefault(name, time.monotonic() - start)
            print(f"  {arrived[name]:5.1f} s  event: {name}")
        elif line.startswith(":"):
            print(f"  {time.monotonic() - start:5.1f} s  {line}")
        elif line.startswith("data: ") and name in ("result", "error"):
            result = json.loads(line[len("data: "):])
except socket.timeout:
    sys.exit("FAIL: the stream sent nothing for 150 s")
conn.close()

check("run_started" in arrived and arrived["run_started"] <= 5,
      f"run_started arrived within 5 s (got {arrived.get('run_started')})")
check(name == "result" and result is not None and result.get("status") == "error"
      and arrived["result"] <= 120,
      f"a result event with status error arrived within 120 s (got {name!r}, {result and result.get('status')!r})")
check(arrived["result"] - arrived["run_started"] >= 1,
      f"result arrived {arrived['result'] - arrived['run_started']:.1f} s after run_started (at least 1 s)")

conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
conn.request("GET", asset, headers=BROWSER)
response = conn.getresponse()
response.read()
check(response.status == 200 and response.getheader("Content-Encoding") in ("zstd", "gzip"),
      f"{asset} is compressed (got {response.status}, Content-Encoding {response.getheader('Content-Encoding')!r})")
PY
docker rm -f litfinder-smoke litfinder-smoke-caddy >/dev/null

echo "Smoke test passed"
