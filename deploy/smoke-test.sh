#!/usr/bin/env bash
# Start a LitFinder image and check that it serves the app, that the agent's event stream
# passes through the production Caddyfile event by event, that the agent stops when the
# client disconnects, that the app migrates a PostgreSQL database when it starts, that sign-in
# with GitHub starts with state and PKCE, and that saved papers need a signed-in user (CI's docker
# job runs this).
#
#   deploy/smoke-test.sh                  # test litfinder:ci
#   deploy/smoke-test.sh litfinder        # or another image
#
# SMOKE_PORT (default 5099) and SMOKE_CADDY_PORT (default 5098) are the host ports the app and
# Caddy are published on, on 127.0.0.1 only. The app gets a placeholder API key, and its LLM is
# a stub on the smoke network (app_env's default is a closed port), so no step contacts a paid
# API. Sign-in uses a placeholder GitHub OAuth app: the checks read the redirect to GitHub and
# never follow it, so nothing contacts GitHub either.
set -euo pipefail
cd "$(dirname "$0")/.."

image=${1:-litfinder:ci}
port=${SMOKE_PORT:-5099}
caddy_port=${SMOKE_CADDY_PORT:-5098}
network=litfinder-smoke
containers=(litfinder-smoke litfinder-smoke-caddy litfinder-smoke-llm litfinder-smoke-db)

# The Caddy image production runs: deploy/docker-compose.prod.yml is the one place it is pinned
caddy_image=$(sed -n 's/^ *image: *\(caddy:[^ ]*\).*/\1/p' deploy/docker-compose.prod.yml | head -n 1)
if [ -z "$caddy_image" ]; then
    echo "FAIL: no caddy image in deploy/docker-compose.prod.yml" >&2
    exit 1
fi
# The PostgreSQL image docker-compose.yml runs
db_image=$(sed -n 's/^ *image: *\(postgres:[^ ]*\).*/\1/p' docker-compose.yml | head -n 1)
if [ -z "$db_image" ]; then
    echo "FAIL: no postgres image in docker-compose.yml" >&2
    exit 1
fi

# Every app container gets this env, so the health check never asks the provider about the key.
# Its LLM endpoint is a safe default: nothing listens on port 9, so an LLM call fails offline
# after the SDK's retries. Run 1 overrides it with the stub LLM below.
app_env=(-e OPENAI_API_KEY=ci-placeholder -e LLM_HEALTH_CHECK=false -e LLM_BASE_URL=http://127.0.0.1:9/v1
         -e HOST=0.0.0.0 -e DEBUG=false)

# A stand-in LLM provider for run 1, started from the image under test: each chat completion
# takes 2 s and asks for a tool that doesn't exist (so no tool goes online) until the request
# sets tool_choice none, when it answers with no papers. It prints one line per call.
IFS= read -r -d '' stub_llm <<'PY' || true  # read stops at the end of the text with status 1
import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class StubLLM(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)))
        query = next(m["content"] for m in body["messages"] if m["role"] == "user")
        print(f"LLM call: tool_choice={body.get('tool_choice')} query={query}", flush=True)
        time.sleep(2)
        if body.get("tool_choice") == "none":
            message = {"role": "assistant", "content": json.dumps({"summary": "stub", "papers": [], "authors": []})}
        else:
            message = {"role": "assistant", "content": None, "tool_calls": [{
                "id": f"call_{time.time_ns()}", "type": "function",
                "function": {"name": "no_such_tool", "arguments": "{}"}}]}
        data = json.dumps({
            "id": "stub", "object": "chat.completion", "created": 0, "model": "stub",
            "choices": [{"index": 0, "message": message,
                         "finish_reason": "stop" if message["content"] else "tool_calls"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


ThreadingHTTPServer(("0.0.0.0", 8000), StubLLM).serve_forever()
PY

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
docker run -d --name litfinder-smoke-llm --network "$network" --network-alias llm \
    "$image" python3 -I -c "$stub_llm" >/dev/null
# The later -e wins: this run's LLM is the stub
docker run -d --name litfinder-smoke --network "$network" --network-alias web \
    -p "127.0.0.1:$port:5001" "${app_env[@]}" -e LLM_BASE_URL=http://llm:8000/v1 "$image" >/dev/null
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
check(health["checks"].get("db") == {"status": "not_configured"},
      f"the health check reports no database (got {health['checks'].get('db')!r})")

status, headers, body = get("/")
check(status == 200 and b'id="root"' in body and headers.get("Content-Security-Policy"),
      f"/ is the app's HTML shell with a Content-Security-Policy (got {status})")

status, headers, body = get(asset)
check(status == 200 and "immutable" in headers.get("Cache-Control", ""),
      f"{asset} is 200 and immutable (got {status}, {headers.get('Cache-Control')!r})")

status, headers, body = get("/theme.js")
check(status == 200 and "javascript" in headers.get_content_type() and b"data-theme" in body,
      f"/theme.js, which the shell loads to set the light or dark theme, is 200 JavaScript "
      f"(got {status}, {headers.get_content_type()})")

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
# what the client accepts, so every request here asks like a browser. The agent's LLM is the
# stub, so a run of 2 steps ends with a success result (and no papers) after about 4 s.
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
conn.request("POST", "/api/agent-search/stream",
             body=json.dumps({"query": "graph neural networks", "options": {"max_steps": 2}}),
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
            name, now = line[len("event: "):], time.monotonic() - start
            arrived.setdefault(name, now)
            print(f"  {now:5.1f} s  event: {name}")
        elif line.startswith(":"):
            print(f"  {time.monotonic() - start:5.1f} s  {line}")
        elif line.startswith("data: ") and name in ("result", "error"):
            result = json.loads(line[len("data: "):])
except socket.timeout:
    sys.exit("FAIL: the stream sent nothing for 150 s")
conn.close()

check("run_started" in arrived and arrived["run_started"] <= 5,
      f"run_started arrived within 5 s (got {arrived.get('run_started')})")
check(name == "result" and result is not None and result.get("status") == "success"
      and arrived["result"] <= 120,
      f"a result event with status success arrived within 120 s (got {name!r}, {result and result.get('status')!r})")
check(arrived["result"] - arrived["run_started"] >= 1,
      f"result arrived {arrived['result'] - arrived['run_started']:.1f} s after run_started (at least 1 s)")

conn = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
conn.request("GET", asset, headers=BROWSER)
response = conn.getresponse()
response.read()
check(response.status == 200 and response.getheader("Content-Encoding") in ("zstd", "gzip"),
      f"{asset} is compressed (got {response.status}, Content-Encoding {response.getheader('Content-Encoding')!r})")
PY

# A client that disconnects while an LLM call runs: that call finishes, and no other starts.
# This needs Caddy to close its connection to gunicorn, and the app to notice that before the
# agent's next LLM call; a failed write alone would notice too late.
python3 - "$caddy_port" <<'PY'
import http.client
import json
import subprocess
import sys
import time

port = int(sys.argv[1])
QUERY = "smoke test: disconnect"


def check(ok, what):
    if not ok:
        sys.exit(f"FAIL: {what}")
    print(f"ok: {what}")


def llm_calls():
    logs = subprocess.run(["docker", "logs", "litfinder-smoke-llm"], capture_output=True, text=True,
                          check=True).stdout
    return sum(line.endswith(f"query={QUERY}") for line in logs.splitlines())


conn = http.client.HTTPConnection("127.0.0.1", port, timeout=60)
conn.request("POST", "/api/agent-search/stream", body=json.dumps({"query": QUERY, "options": {"max_steps": 10}}),
             headers={"Content-Type": "application/json"})
response = conn.getresponse()
steps = 0
while steps < 2:
    line = response.readline()
    if not line:
        sys.exit("FAIL: the stream ended before the agent's second LLM call")
    steps += line.startswith(b"event: step_started")
time.sleep(0.5)  # Into the second LLM call, which takes 2 s
response.close()
conn.close()
time.sleep(5)  # The call in flight ends, and a third would have started by now
calls = llm_calls()
check(calls == 2, f"no LLM call started after the client disconnected during the second one (got {calls} calls)")
PY
docker rm -f litfinder-smoke litfinder-smoke-caddy litfinder-smoke-llm >/dev/null

echo "Run 2: $image with $db_image, on http://127.0.0.1:$port"
docker run -d --name litfinder-smoke-db --network "$network" \
    -e POSTGRES_USER=litfinder -e POSTGRES_PASSWORD=litfinder -e POSTGRES_DB=litfinder "$db_image" >/dev/null
# -h 127.0.0.1: while the image creates the database, its server listens on the socket only
for attempt in $(seq 1 30); do
    if docker exec litfinder-smoke-db pg_isready -h 127.0.0.1 -U litfinder -d litfinder >/dev/null 2>&1; then
        break
    fi
    if [ "$attempt" -eq 30 ]; then
        echo "FAIL: PostgreSQL wasn't ready after 30 s" >&2
        exit 1
    fi
    sleep 1
done
# With a database, a placeholder GitHub OAuth app and a secret key, sign-in is on
docker run -d --name litfinder-smoke --network "$network" --network-alias web \
    -p "127.0.0.1:$port:5001" "${app_env[@]}" \
    -e DATABASE_URL=postgresql+psycopg://litfinder:litfinder@litfinder-smoke-db:5432/litfinder \
    -e SECRET_KEY=ci-placeholder-secret-key-0123456789abcdef \
    -e GITHUB_OAUTH_CLIENT_ID=ci-placeholder -e GITHUB_OAUTH_CLIENT_SECRET=ci-placeholder \
    -e PUBLIC_URL="http://localhost:$port" "$image" >/dev/null

# check_db_health WHAT: the app answers its health check with the database ok
check_db_health() {
    wait_for "http://127.0.0.1:$port/api/health_check" litfinder-smoke
    python3 - "http://127.0.0.1:$port/api/health_check" "$1" <<'PY'
import json
import sys
import urllib.error
import urllib.request

url, what = sys.argv[1], sys.argv[2]
try:
    with urllib.request.urlopen(url, timeout=30) as response:
        status, health = response.status, json.loads(response.read())
except urllib.error.HTTPError as error:
    status, health = error.code, json.loads(error.read())
db = health.get("checks", {}).get("db")
if not (status == 200 and health.get("status") == "healthy" and db and db.get("status") == "ok"):
    sys.exit(f"FAIL: {what}: /api/health_check is 200 with the database ok (got {status}, {db!r})")
print(f"ok: {what}: /api/health_check is 200 with the database ok")
PY
}

# The app migrated the database before it answered (wsgi exits if the migrations fail)
check_db_health "first start"
current=$(docker exec litfinder-smoke alembic -c backend/alembic.ini current 2>&1) || true
if ! grep -q "(head)" <<<"$current"; then
    echo "FAIL: the database isn't at the newest migration: $current" >&2
    exit 1
fi
echo "ok: the database is at the newest migration ($(grep "(head)" <<<"$current"))"

# Sign-in: the login redirect is read, never followed, so GitHub is never contacted
python3 - "http://127.0.0.1:$port" "http://localhost:$port" <<'PY'
import json
import sys
import urllib.error
import urllib.request
from urllib.parse import parse_qs, quote, urlsplit

base, public_url = sys.argv[1], sys.argv[2]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None  # Report the redirect itself


opener = urllib.request.build_opener(NoRedirect)


def get(path, cookie=None):
    request = urllib.request.Request(base + path, headers={"Cookie": cookie} if cookie else {})
    try:
        with opener.open(request, timeout=30) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.headers, error.read()


def check(ok, what):
    if not ok:
        sys.exit(f"FAIL: {what}")
    print(f"ok: {what}")


status, headers, body = get("/api/me")
me = json.loads(body)
check(status == 200 and me.get("accounts_enabled") is True and me.get("providers") == ["github"]
      and me.get("user") is None and me.get("csrf_token") is None,
      f"/api/me has sign-in on with GitHub, nobody signed in (got {status}, {me!r})")
check(headers.get("Set-Cookie") is None and headers.get("Cache-Control") == "no-store",
      f"/api/me sets no cookie for a visitor and is never cached (got {headers.get('Cache-Control')!r})")

status, headers, body = get("/api/saved")
try:
    error = json.loads(body)
except ValueError:
    error = None
check(status == 401 and isinstance(error, dict) and error.get("code") == "unauthenticated"
      and headers.get("Set-Cookie") is None,
      f"/api/saved is a 401 unauthenticated for a visitor (got {status}, {error!r})")

status, headers, body = get("/api/auth/github/login?next=/saved")
location = headers.get("Location") or ""
params = parse_qs(urlsplit(location).query)
redirect_uri = quote(f"{public_url}/api/auth/github/callback", safe="")
check(status == 302 and location.startswith("https://github.com/login/oauth/authorize?")
      and "code_challenge_method=S256" in location and f"redirect_uri={redirect_uri}" in location
      and params.get("client_id") == ["ci-placeholder"] and len(params.get("state", [""])[0]) >= 43
      and len(params.get("code_challenge", [""])[0]) == 43 and "scope" not in params,
      f"the GitHub login is a 302 to GitHub with state, PKCE and the callback on PUBLIC_URL (got {status})")
cookie = headers.get("Set-Cookie") or ""
attributes = {part.strip().split("=", 1)[0].lower() for part in cookie.split(";")[1:]}
check(cookie.startswith("litfinder_session=") and "httponly" in attributes and "SameSite=Lax" in cookie
      and "secure" not in attributes,
      "the login sets litfinder_session (http PUBLIC_URL: no __Host- prefix, no Secure) with HttpOnly and SameSite=Lax")

status, headers, body = get("/api/auth/github/callback?code=x&state=forged")
check(status == 302 and headers.get("Location") == f"{public_url}/?auth_error=expired",
      f"a callback without a login is a 302 to /?auth_error=expired (got {status}, {headers.get('Location')!r})")

session_cookie = cookie.split(";", 1)[0]
status, headers, body = get("/api/auth/github/callback?code=x&state=forged", session_cookie)
check(status == 302 and headers.get("Location") == f"{public_url}/?auth_error=state",
      f"a callback with the wrong state is a 302 to /?auth_error=state (got {status}, {headers.get('Location')!r})")
PY
# A restart finds the schema up to date, as every deploy after the first does
docker restart litfinder-smoke >/dev/null
check_db_health "after a restart"
docker rm -f litfinder-smoke litfinder-smoke-db >/dev/null

echo "Smoke test passed"
