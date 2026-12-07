# Deploying LitFinder on AWS EC2

**English** | [简体中文](deploy-ec2.zh-CN.md)

This guide puts LitFinder on the public internet at the lowest cost: one small EC2 instance running the existing Docker Compose setup, with [Caddy](https://caddyserver.com) in front for automatic HTTPS. Everything is done in the AWS web console; the AWS CLI isn't needed.

## Architecture

```
Browser / MCP client
      │  HTTPS (443)
      ▼
┌──────── EC2 t4g.small (Ubuntu 24.04, Arm, 2 GB RAM + 2 GB swap) ─────────┐
│  Caddy: HTTPS certificates, security headers, compression                │
│         (except /api/agent-search/stream, which passes event by event)   │
│   ├─ /mcp*        → Bearer token check → mcp container :8000             │
│   └─ everything else → web container :5001 (gunicorn + Flask + reranker) │
│                        └─ db container (PostgreSQL 17, volume pgdata)    │
│  backend/.env and deploy/.env: keys and settings, readable only by you   │
└──────────────────────────────────────────────────────────────────────────┘
Security group: 80/443 open to all, 22 (SSH) open to your IP only.
The app and the MCP server publish no ports; they are reachable only through Caddy.
The database publishes no port either; only the other containers reach it.
```

What the production setup adds (`deploy/`):

| Piece | Purpose |
|---|---|
| Usage limits (`backend/usage_limits.py`) | Each costly endpoint has a per-client hourly limit and a site-wide daily limit; over either, the API answers HTTP 429 with `Retry-After` |
| `deploy/Caddyfile` | HTTPS, HTTP→HTTPS redirect, security headers, compression for everything except the agent's event stream (`/api/agent-search/stream`), which must reach the browser event by event; `/mcp` requires `Authorization: Bearer <MCP_TOKEN>` |
| `deploy/docker-compose.prod.yml` | Adds Caddy (pinned to a minor version), removes the app's and the database's published ports, requires a database password, turns on the limits, trusts Caddy's `X-Forwarded-For`, disables cross-origin API calls, sets `PUBLIC_URL` to `https://SITE_ADDRESS` for sign-in, rotates logs |
| `deploy/setup-server.sh` | One-time server setup: swap, Docker from Docker's apt repository, firewall, automatic security updates |
| `deploy/deploy.sh` | Checks the config files, backs up the database, then builds and starts everything; also runs any other `docker compose` command with the right files |
| `deploy/ci-deploy.sh` | Run by the CI/CD workflow over SSH: updates the server to a commit of `main` and runs `deploy.sh` |

## Cost

Approximate on-demand prices in us-west-2 / us-east-1; check the AWS pricing pages for current numbers.

| Item | Per month |
|---|---|
| EC2 t4g.small (2 vCPU, 2 GB), running all the time | ~US$12.3 |
| Public IPv4 address (charged separately since 2024) | ~US$3.6 |
| 20 GB gp3 disk | ~US$1.6 |
| **Server total** | **~US$17.5** |
| API usage, worst case with the default daily limits | OpenAI ≤ ~US$0.35/day plus paper analyses; OpenAlex ≤ ~US$0.9/day, inside its free US$1/day |

PostgreSQL runs in its own container on the same instance and keeps its data on the same disk, so it adds nothing to the server total. To see how much memory each container uses, run `docker stats --no-stream` on the server.

Ways to pay less:

- **New-account credits.** New AWS accounts get promotional credits that can cover the first months; see the sign-up page for the current offer.
- **Stop the instance when you don't need it.** A stopped instance costs only the disk and the IP address, about US$5 a month.
- **Lightsail.** Its 2 GB Linux plan is a flat ~US$12 a month including the IP address. The steps below work the same on a Lightsail Ubuntu instance.

### Default usage limits

Set in `backend/.env` as `LIMIT_<NAME>=<per client per hour>,<per UTC day>`; `0` means unlimited.

| Endpoints | Setting | Default | Cost of one request |
|---|---|---|---|
| `/api/search` and the other pipeline searches | `LIMIT_SEARCH` | 20 / hour, 300 / day | ~US$0.0014 |
| `/api/agent-search` and `/api/agent-search/stream` | `LIMIT_AGENT` | 10 / hour, 100 / day | ~US$0.003-0.008 |
| `/api/publication/<id>/analyze` | `LIMIT_ANALYZE` | 10 / hour, 50 / day | one `LLM_MODEL` call |
| `/api/publication/<id>` | `LIMIT_DETAILS` | 60 / hour, 1000 / day | ~US$0.0001 |

Counters are kept in memory by the single gunicorn process, so they reset when the container restarts. `GET /api/health_check` reports today's counts.

## 1. Create the AWS account (about 30 minutes)

1. Sign up at [aws.amazon.com](https://aws.amazon.com). You'll need a card and a phone number.
2. **Turn on MFA for the root user** (account menu → Security credentials). A leaked root password without MFA can run up a huge bill.
3. **Create a budget alert:** Billing and Cost Management → Budgets → Create budget → Monthly cost budget, e.g. US$20, with email alerts at 80% and 100%.
4. Pick one region and stay in it, e.g. **us-west-2 (Oregon)**.

## 2. Launch the instance (about 20 minutes)

EC2 → Launch instance:

| Setting | Value |
|---|---|
| Name | `litfinder` |
| AMI | Ubuntu Server 24.04 LTS, **64-bit (Arm)** |
| Instance type | `t4g.small` |
| Key pair | Create one (ED25519), download the `.pem` file to `~/.ssh/` |
| Network settings | Create a security group: SSH from **My IP**; HTTP and HTTPS from anywhere |
| Storage | 20 GB gp3 |

Then give the instance a fixed address: EC2 → Elastic IPs → Allocate Elastic IP address → Actions → Associate with the `litfinder` instance.

On your computer, make the key readable only by you (SSH refuses keys others can read):

```bash
chmod 400 ~/.ssh/litfinder.pem
```

## 3. Choose the address

Caddy needs a host name to get an HTTPS certificate. Either:

- **Free, no setup:** [sslip.io](https://sslip.io). For Elastic IP `3.14.15.92`, use `3-14-15-92.sslip.io`, which already resolves to it. Certificates for sslip.io names share Let's Encrypt's rate limits with everyone else, so issuance can occasionally be delayed.
- **Your own domain** (about US$10 a year, e.g. from Cloudflare Registrar): add an A record such as `litfinder.example.com` pointing to the Elastic IP. It looks better on a resume.

## 4. Set up the server and start LitFinder (about 30 minutes)

Log in:

```bash
ssh -i ~/.ssh/litfinder.pem ubuntu@YOUR_ELASTIC_IP
```

Get the code:

```bash
git clone https://github.com/LynnUoE/LitFinder.git litfinder && cd litfinder
```

Run the one-time setup (swap, Docker, firewall, automatic security updates):

```bash
sudo bash deploy/setup-server.sh
```

Log out and back in so your user can run `docker` without `sudo`, then `cd litfinder` again.

Create the app configuration. Use a **separate OpenAI project and API key** for the server, and turn off auto-recharge in OpenAI billing, so a leaked key can spend at most the remaining balance:

```bash
cp backend/.env.example backend/.env && nano backend/.env && chmod 600 backend/.env
```

At minimum set `OPENAI_API_KEY`, `OPENALEX_API_KEY` and `RESEARCHER_EMAIL`. Docker Compose sets `DEBUG`, `HOST`, `PORT`, `STATIC_FOLDER`, `DATABASE_URL` and `PUBLIC_URL` itself, overriding `backend/.env`; delete any `STATIC_FOLDER` line there, since the frontend is built into the image.

Create the deployment configuration: the site address, the MCP token and the database password. Generate the token and the password:

```bash
openssl rand -hex 32   # MCP_TOKEN
openssl rand -hex 24   # POSTGRES_PASSWORD
```

```bash
cp deploy/.env.example deploy/.env && nano deploy/.env && chmod 600 deploy/.env
```

`POSTGRES_PASSWORD` must be 24 or more letters and digits. It takes effect when the database is first created, so set it before the first start; changing it later in `deploy/.env` doesn't change the database's password.

Build and start. The first build on the instance takes about 10-15 minutes for the Python image, plus a Node stage that builds the frontend. PostgreSQL starts first, and the app creates its tables when it starts:

```bash
deploy/deploy.sh
```

### Sign-in (optional)

Searching works without accounts, so you can skip this and add it at any time. To let people sign in with GitHub or Google (the README's [Accounts](../README.md#accounts) section says what is stored), create OAuth apps for your address; one provider is enough:

- **GitHub:** at [github.com/settings/developers](https://github.com/settings/developers) → OAuth Apps → New OAuth App, with homepage URL `https://YOUR_ADDRESS` and authorization callback URL `https://YOUR_ADDRESS/api/auth/github/callback`. An OAuth App has a single callback URL, so keep this one separate from the app you use for local development. Generate a client secret.
- **Google:** in the Google Cloud console, set up the OAuth consent screen (user type External, scopes `openid` and `profile`), then create an OAuth client ID of type "Web application" with the authorized redirect URI `https://YOUR_ADDRESS/api/auth/google/callback`. The client you use for local development can simply list this URI too. While the consent screen is in testing, only the test users you list can sign in.

Then fill in, in `backend/.env`, a `SECRET_KEY`, which signs the session cookie, and the id and secret of each provider you set up:

```bash
openssl rand -hex 32   # SECRET_KEY
```

```
SECRET_KEY=...
GITHUB_OAUTH_CLIENT_ID=...
GITHUB_OAUTH_CLIENT_SECRET=...
GOOGLE_OAUTH_CLIENT_ID=...
GOOGLE_OAUTH_CLIENT_SECRET=...
```

Leave `PUBLIC_URL` as it is: the production compose file overrides it with `https://SITE_ADDRESS`, so the callbacks above match, and the session cookie is `__Host-litfinder_session` (Secure, HttpOnly, SameSite=Lax). `deploy/deploy.sh` refuses to start anything if only one half of a provider's id and secret is set, or if `SECRET_KEY` is shorter than 32 characters while a provider is set. After filling them in, run `deploy/deploy.sh` again so the app picks them up.

### Recall service and learned ranker (optional)

Both are off by default, and search works without them. The README describes the [recall service](../README.md#recall-service-go), and [eval/ranker.md](../eval/ranker.md) has the learned ranker's results. To turn them on, add either or both lines to `backend/.env`, then run `deploy/deploy.sh`:

```
RECALL_SERVICE_URL=http://recall:8090
RANKER=learned
```

- **Recall service.** With that address, `deploy/deploy.sh` also builds and starts the `recall` container, and rebuilds it on later updates. Only the web container can reach it. If it is down, the app runs the searches itself and logs `Recall service unavailable`. Remove the line and run the script again to stop and remove the container.
- **Learned ranker.** It needs a reranker, so the script stops before changing anything if `RERANKER` is `none` or empty. On semantic recall alone it scored no higher than the default order, so read the results before turning it on.
- **Checking.** `deploy/deploy.sh ps` shows `recall` as healthy. The app logs warnings and errors only, so no log line confirms the ranker: `deploy/deploy.sh exec -T web printenv RANKER` prints what the app was started with.

## 5. Check it

The health check should report `"status": "healthy"`, `"llm": {"status": "ok"}` and `"db": {"status": "ok"}` under `checks`, and today's usage. If the LLM provider rejects the API key (wrong or expired) or the database doesn't answer, it answers 503 with `"status": "unhealthy"`, and `deploy/deploy.sh ps` shows the web container as unhealthy:

```bash
curl https://YOUR_ADDRESS/api/health_check
```

- Open `https://YOUR_ADDRESS` in a browser and run a search.
- If you set up sign-in, `/api/me` shows `"accounts_enabled": true` and your providers:

```bash
curl https://YOUR_ADDRESS/api/me
```

- Then open `https://YOUR_ADDRESS/api/auth/github/login` (or `google`) in a browser to sign in once. It returns to the home page, and opening `https://YOUR_ADDRESS/api/me` in that browser then shows you as `user` (curl sends no session cookie, so it always shows `"user": null`).

- Optionally, check that the agent's steps stream through Caddy. This runs one real agent search, so it spends API credit and counts toward `LIMIT_AGENT`. `--compressed` asks for compression the way a browser does; the response headers (`-i`) should show a `text/event-stream` content type and no `content-encoding`, and the events should appear one by one over several seconds, not all at the end:

```bash
curl -N -i --compressed -X POST https://YOUR_ADDRESS/api/agent-search/stream -H 'Content-Type: application/json' \
  -d '{"query": "graph neural networks for drug discovery", "options": {"max_steps": 2}}'
```

- Without the token, `/mcp` answers 401:

```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://YOUR_ADDRESS/mcp
```

- Add the remote MCP server to Claude Code on your computer:

```bash
claude mcp add --transport http litfinder-cloud https://YOUR_ADDRESS/mcp --header "Authorization: Bearer YOUR_MCP_TOKEN"
```

## 6. Running it

| Task | How |
|---|---|
| Update to the latest code | `git pull && deploy/deploy.sh`, or automatically on every merge ([section 7](#7-automatic-deployment-cicd)) |
| Logs | `deploy/deploy.sh logs -f --tail 100 web` (logs are rotated at 3 × 10 MB per container) |
| Status | `deploy/deploy.sh ps` |
| Restart after a reboot | Automatic: Docker starts at boot and the containers use `restart: unless-stopped` |
| Change the limits | Edit `LIMIT_*` in `backend/.env`, then `deploy/deploy.sh` |
| Back up the database | Automatic: `deploy/deploy.sh` saves a `pg_dump` to `~/litfinder-backups` before every update and keeps the newest 7. They are on the instance's own disk, so also schedule EBS snapshots (EC2 → Lifecycle Manager) |
| Restore a backup | Stop the app, so nothing writes to the database during the restore; restore in one transaction, so an error undoes all of it; then start the app again: `deploy/deploy.sh stop web`, then `deploy/deploy.sh exec -T db pg_restore -U litfinder -d litfinder --clean --if-exists --single-transaction < ~/litfinder-backups/FILE.dump`, then `deploy/deploy.sh start web`. `--clean` replaces only what the backup holds, so for a backup taken before an update that added tables, empty the database instead (after `stop web`), `deploy/deploy.sh exec -T db psql -U litfinder -d litfinder -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public'`, and restore without `--clean --if-exists`. The accounts and everything saved in them return to how they were at the backup. Sessions of accounts that existed at the backup keep working. Sessions of accounts created after it are signed out; signing in again brings back the person's account as it was at the backup, or starts a new, empty one if the backup has none |
| Query the database | `deploy/deploy.sh exec db psql -U litfinder litfinder` (runs inside the container); its logs: `deploy/deploy.sh logs db` |
| Roll back to an older commit | `git checkout COMMIT && deploy/deploy.sh`. If the newer version added a migration, the older one won't start on its schema: first undo it with the newer code, `deploy/deploy.sh exec web alembic -c backend/alembic.ini downgrade REVISION` (this deletes what the migration added), or restore the backup taken before the update |
| Pause to save money | EC2 → Instances → Stop; Start it again later (the Elastic IP stays) |
| Watch spending | AWS Budgets emails, the OpenAI usage page, and `usage` in `/api/health_check` |

**Security notes**

- SSH accepts keys only (Ubuntu's default on EC2). If your IP changes, update the security group's SSH rule.
- `backend/.env` and `deploy/.env` are ignored by git; never commit them. Rotate the API keys if you think they leaked.
- The firewall (ufw) allows only SSH, HTTP and HTTPS. Docker-published ports bypass ufw, which is why the production compose file publishes only Caddy's. The database publishes no port at all.
- Sign-in is optional. With it, sign-in uses OAuth with PKCE, the session cookie is `__Host-` prefixed, Secure, HttpOnly and SameSite=Lax, signed-in writes need a CSRF token and this site's `Origin`, and neither email addresses nor provider tokens are stored. The usage limits apply to everyone, signed in or not: they cap what anyone can spend, but anyone can use the demo up to them.
- A session lasts 14 days from sign-in and only ever signs in the account it was made for, even after a restore. Signing out ends it in that browser only; to sign everyone out, change `SECRET_KEY` in `backend/.env` and run `deploy/deploy.sh`.
- The backups in `~/litfinder-backups` hold the signed-in users' saved papers and searches, so keep them as private as `backend/.env`.

## 7. Automatic deployment (CI/CD)

`.github/workflows/ci.yml` runs on every pull request and every push to `main`:

| Job | What it does |
|---|---|
| `test` | Checks the database migrations against the models, then runs the offline backend tests on PostgreSQL |
| `frontend` | Typechecks, lints, tests and builds the React app in `web/` |
| `recall` | Checks the formatting of the Go recall service in `recall/`, vets it, runs its tests with the race detector and builds its image |
| `docker` | Builds the production image and runs `deploy/smoke-test.sh` on it, with a stub LLM so nothing reaches a paid API: the app serves the frontend and the API; the agent's event stream passes through `deploy/Caddyfile` uncompressed and one event at a time, while the frontend's script comes back compressed; the agent starts no LLM call after the client disconnects; the app migrates a PostgreSQL database when it starts; and sign-in with a placeholder GitHub app starts with `state` and PKCE, without contacting GitHub |
| `deploy` | On `main` only, after the other four pass: connects to the server over SSH, which fast-forwards to the commit and runs `deploy/deploy.sh`; then checks `/api/health_check` on the live site |

So merging a pull request updates the site, and a commit that fails the tests or doesn't build is never deployed. The `deploy` job is skipped until you turn it on:

**1. Create a key that can only deploy.** On the server:

```bash
ssh-keygen -t ed25519 -N "" -C github-actions -f ~/.ssh/github_actions
echo "command=\"$HOME/litfinder/deploy/ci-deploy.sh\",restrict $(cat ~/.ssh/github_actions.pub)" >> ~/.ssh/authorized_keys
```

The `command=` option makes sshd run `deploy/ci-deploy.sh` whatever the client asks for, and `restrict` turns off port forwarding and terminals. The script accepts one thing, a commit SHA, and deploys it only if it is on `origin/main`. So whoever holds this key can redeploy what is already on `main` and nothing else.

**2. Let GitHub's runners reach SSH.** They have no fixed IP addresses, so in the instance's security group change the SSH rule's source from *My IP* to *Anywhere-IPv4*. SSH accepts keys only, so password guessing gets nowhere; `sudo ufw limit OpenSSH` on the server also slows repeated attempts down. If you would rather keep port 22 closed to the internet, leave the `deploy` job off and keep updating by hand.

**3. Give the workflow the key.** On your computer, in the repository directory (needs the [GitHub CLI](https://cli.github.com)):

```bash
ssh -i ~/.ssh/litfinder.pem ubuntu@YOUR_ADDRESS 'cat ~/.ssh/github_actions' | gh secret set DEPLOY_SSH_KEY
ssh-keyscan -t ed25519 YOUR_ADDRESS | gh secret set DEPLOY_KNOWN_HOSTS
gh variable set DEPLOY_HOST --body YOUR_ADDRESS
gh variable set DEPLOY_ENABLED --body true
ssh -i ~/.ssh/litfinder.pem ubuntu@YOUR_ADDRESS 'rm ~/.ssh/github_actions'   # GitHub has the only copy now
```

`DEPLOY_KNOWN_HOSTS` pins the server's host key, so the workflow refuses to connect to anything else. Set the variable `DEPLOY_USER` if the server's user isn't `ubuntu`.

To pause automatic deployment, run `gh variable set DEPLOY_ENABLED --body false`. To deploy again without a new commit, re-run the workflow's `deploy` job on GitHub (Actions → the run → Re-run jobs).

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| The browser can't connect | The security group doesn't allow 80/443, or the address doesn't resolve to the Elastic IP yet |
| Certificate errors right after the first start | Caddy is still getting the certificate; check `deploy/deploy.sh logs caddy` |
| The build is killed or the instance freezes | Out of memory: check that swap is on with `swapon --show` |
| `web` keeps restarting | Check `deploy/deploy.sh logs web`, usually a missing `OPENAI_API_KEY` in `backend/.env`, or a database error at startup (`deploy/deploy.sh logs db`) |
| `deploy/deploy.sh` says `POSTGRES_PASSWORD in deploy/.env must be 24+ letters and digits` | Add one before the database is first created: `echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" >> deploy/.env` |
| `deploy/deploy.sh` says `SITE_ADDRESS in deploy/.env must be a single address such as litfinder.example.com when sign-in is enabled` | With sign-in on, the app's `PUBLIC_URL` is `https://SITE_ADDRESS`, so set `SITE_ADDRESS` to the bare address, e.g. `litfinder.example.com` or `3-14-15-92.sslip.io`, without `https://`, a path or a second name |
| `deploy/deploy.sh` says `SECRET_KEY in backend/.env must be at least 32 characters when sign-in is enabled` | An OAuth app is set in `backend/.env`: add one with `echo "SECRET_KEY=$(openssl rand -hex 32)" >> backend/.env`, or remove the OAuth lines |
| Sign-in ends with "The provider didn't confirm your sign-in" (`?auth_error=provider`) | GitHub or Google refused the code, usually because the client secret is wrong; `deploy/deploy.sh logs web` has the provider's error code |
| GitHub or Google shows an error about the redirect URI instead of its sign-in page, or a sign-in you didn't cancel ends at another address or with "Sign-in was cancelled" | The OAuth app's callback URL isn't exactly `https://YOUR_ADDRESS/api/auth/github/callback` (or `google`). GitHub may send the browser to the callback URL it has on file instead of showing an error |
| Agent steps appear all at once, when the answer arrives | Something buffers or compresses the event stream: a proxy or CDN in front of the site, or a `deploy/Caddyfile` without its `@compressible` matcher. The `curl -N` check in [step 5](#5-check-it) shows whether events arrive one by one |
| The health check answers 503 with `"db": {"status": "error"}` | The database container is down or rejects the app's password: `deploy/deploy.sh ps` and `deploy/deploy.sh logs db` |
| "The public demo has used today's ..." | The daily limit was reached; it resets at 00:00 UTC, or raise `LIMIT_*` |
