# LitFinder

**English** | [简体中文](README.zh-CN.md)

[![CI/CD](https://github.com/LynnUoE/LitFinder/actions/workflows/ci.yml/badge.svg)](https://github.com/LynnUoE/LitFinder/actions/workflows/ci.yml)

LitFinder is an LLM-powered academic literature search system. Describe what you are looking for in plain language, for example *"methods for detecting hallucinations in LLM outputs, especially retrieval-based ones"*, and it finds relevant papers and researchers in [OpenAlex](https://openalex.org), a catalog of 300M+ scholarly works.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/home-dark.png">
  <img alt="LitFinder's home page: the headline &quot;Find the papers that actually matter&quot; above a search box with a Search/Agent switch and a Filters button, followed by five example queries." src="docs/figures/home-light.png">
</picture>

It started as my undergraduate dissertation at the University of Edinburgh (School of Informatics) and has since been extended with LLM tool use:

- **Pipeline search**: OpenAlex **semantic search** finds papers by meaning, **citation expansion** adds the foundational papers they cite, and a **cross-encoder reranker** orders everything by relevance to the request. An LLM reads the request first, with **Structured Outputs** (a Pydantic schema), to pick up constraints such as a date range.
- **Evaluation**: a 32-query benchmark with graded relevance labels measures every retrieval variant. The current design raises nDCG@10 from 0.55 to 0.95 over the original and needs 2 OpenAlex requests per search instead of 10 ([results](#retrieval-and-evaluation), [technical report](docs/report.md)).
- **Agent search**: the LLM plans the search itself through **function calling**. It picks from four tools, runs several focused searches in parallel, reads abstracts, and returns a ranked, grounded answer with a reason for each paper.
- **MCP server**: the same tools are published over the **Model Context Protocol**, so Claude Code, Claude Desktop or any MCP host can search the literature directly. It also connects the host's agent to **GitHub**, with read-only tools for a repository's issues and pull requests.
- **Recall service in Go** (optional): the recall stage also exists as a small Go service that runs a search's OpenAlex requests at once, fuses them, and remembers recent answers. It returns what the Python code returns, which stays as the fallback ([details](#recall-service-go)).
- **Provider-agnostic**: works with OpenAI or any OpenAI-compatible API (e.g. Volcano Engine Ark) through `LLM_BASE_URL` / `LLM_MODEL`.
- **Web app**: a React + TypeScript single-page app built with Vite and served by Flask. In agent mode each tool call streams into the page as it runs (Server-Sent Events), with what it found and the running token count. The interface has a light and a dark theme and works down to phone widths.
- **Accounts**: optional sign-in with GitHub or Google keeps saved papers, collections, search history and past agent answers in PostgreSQL; searching never needs an account.

## Architecture

```mermaid
flowchart LR
    SPA["React app<br/>(Vite + TypeScript)"]
    subgraph Backend [Flask backend]
        Pipeline["Query processor<br/>(Structured Outputs)"]
        Searcher["Retrieval<br/>semantic search → citation expansion<br/>→ cross-encoder rerank"]
        Agent["Research agent<br/>(function-calling loop)"]
        Auth["auth.py<br/>(OAuth, session, CSRF)"]
        Library["library.py<br/>(saved papers, collections, history)"]
        MCP[mcp_server.py]
        Tools["tools.py<br/>search_papers, get_paper<br/>search_authors, get_author_papers"]
    end
    SPA -->|/api/search| Pipeline
    SPA -->|"/api/agent-search/stream (SSE)"| Agent
    SPA -->|"/api/saved, /api/collections,<br/>/api/history, /api/agent-runs"| Library
    SPA -->|"/api/auth/*, /api/me"| Auth
    Host["MCP host<br/>(Claude Code / Desktop)"] -->|stdio or HTTP| MCP
    Pipeline --> Searcher
    Agent --> Tools
    Pipeline -.->|"history (signed in)"| Library
    Agent -.->|"answers (signed in)"| Library
    Auth <--> IdP[("GitHub / Google OAuth")]
    Auth --> PG[(PostgreSQL)]
    Library --> PG
    MCP --> GH[github_tools.py]
    GH --> GitHub[(GitHub API)]
    MCP --> Tools
    Pipeline <--> LLM[(LLM API)]
    Agent <--> LLM
    Searcher --> OA[(OpenAlex API)]
    Tools --> OA
```

`tools.py` is the single implementation of the search tools. The agent calls it through function calling, and the MCP server exposes it to external hosts.

Flask serves the React app (the build in `web/dist`) and the API from one origin. The app reads the agent's stream with a `fetch` POST rather than `EventSource`, so the request carries the same JSON body as `/api/agent-search`, errors before the stream starts come back as JSON with their status, and nothing reconnects on its own to start, and pay for, a second run.

Accounts are optional: without `DATABASE_URL` and an OAuth app, the backend is a stateless search service and the web app keeps saved papers and recent searches in the browser. With them and a `SECRET_KEY`, `auth.py` signs people in with GitHub or Google, and `library.py` keeps each signed-in user's saved papers, collections, search history and agent answers in PostgreSQL ([Accounts](#accounts)).

## Quick Start

Requires Python 3.12+, Node 22.13+, an OpenAI (or OpenAI-compatible) API key, and ideally a free [OpenAlex API key](https://openalex.org), which avoids OpenAlex's anonymous rate limit.

```bash
git clone https://github.com/LynnUoE/LitFinder.git
cd LitFinder
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
npm --prefix web ci && npm --prefix web run build
cp backend/.env.example backend/.env     # then fill in your keys
python backend/api_server.py
```

Open http://localhost:5001 and describe what you're looking for; switch the search box from **Search** to **Agent** to try agent search. Flask serves the built frontend (`web/dist`) as well as the API, so no other server is needed locally. For UI work, run `npm --prefix web run dev` next to the Flask server and open http://localhost:5173: it reloads on every change and proxies `/api` to Flask at http://127.0.0.1:5001. To use a backend on another local port, set `API_TARGET`, e.g. `API_TARGET=http://127.0.0.1:5002 npm --prefix web run dev`.

Searching never needs an account. Sign-in with GitHub or Google is optional and off by default; to turn it on, start a database (`docker compose up -d db`) and set `DATABASE_URL`, `SECRET_KEY`, `PUBLIC_URL` and the id and secret of at least one OAuth app ([Accounts](#accounts)).

### Configuration

Set these in `backend/.env`:

| Variable | Default | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | required | LLM API key (used unless `LLM_API_KEY` is set) |
| `LLM_MODEL` | `gpt-4o` | Chat model for reading notes, or a provider's model/endpoint ID. Must support tool calling and `temperature` |
| `QUERY_LLM_MODEL` | `gpt-4o-mini` | Model for pipeline query analysis (on other providers, defaults to `LLM_MODEL`) |
| `AGENT_LLM_MODEL` | `gpt-4o-mini` | Model for agent search (on other providers, defaults to `LLM_MODEL`) |
| `LLM_BASE_URL` | OpenAI | Base URL of an OpenAI-compatible provider, e.g. `https://ark.cn-beijing.volces.com/api/v3` |
| `LLM_API_KEY` | `OPENAI_API_KEY` | Key for the provider at `LLM_BASE_URL` |
| `AGENT_MAX_STEPS` | `6` | Max LLM calls per agent search |
| `RETRIEVAL_STRATEGY` | `semantic` | `semantic` (semantic search + citation expansion), `multi_query` (focused keyword searches) or `single_query` (the original pipeline, kept as a baseline) |
| `RERANKER` | `cross-encoder` | `none`, `embedding[:model]` or `cross-encoder[:Hugging Face model]`; the default model is `cross-encoder/ms-marco-MiniLM-L-6-v2` |
| `RERANK_CITATION_WEIGHT` | per strategy | Weight of a citation-count prior in the final score (`semantic` 0.2, `multi_query` 0.1) |
| `RECALL_SERVICE_URL` | unset | Address of the [recall service](#recall-service-go), e.g. `http://recall:8090`; unset, the backend runs the recall searches itself |
| `RANKER` | `blend` | How the final order is set: `blend` (the reranker's score with the citation prior) or `learned` (a linear model trained on the benchmark's labels; needs a reranker) |
| `CITATION_EXPANSION` | per strategy | Also rerank papers co-cited by the top results (on for `semantic`) |
| `SEMANTIC_RECALL` | `false` | `multi_query` only: also run a semantic search on the whole request |
| `AGENT_RERANK` | `false` | Rerank the agent's `search_papers` results with `RERANKER` |
| `OPENALEX_API_KEY` | none | OpenAlex API key (recommended) |
| `RESEARCHER_EMAIL` | `research@example.com` | Contact email sent to OpenAlex |
| `STATIC_FOLDER` | `../web/dist` | The frontend build that Flask serves, relative to `backend/` |
| `DATABASE_URL` | none | PostgreSQL URL, e.g. `postgresql://litfinder:litfinder@localhost:5432/litfinder`; optional ([Database](#database)). Docker Compose sets it |
| `SECRET_KEY` | none | Signs the session cookie. Required for sign-in, at least 32 characters ([Accounts](#accounts)) |
| `PUBLIC_URL` | `http://localhost:5001` | The address you open the app at, as `scheme://host[:port]` with no path: OAuth callbacks go to `{PUBLIC_URL}/api/auth/<provider>/callback`, and signed-in writes must come from this origin. `http://localhost:5173` with the Vite dev server; `http` is allowed for localhost only. The production compose file sets it |
| `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` | none | A GitHub OAuth App, for sign-in with GitHub. Not the MCP tools' `GITHUB_TOKEN` and `GITHUB_REPO` |
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | none | A Google OAuth client of type "Web application", for sign-in with Google |
| `PORT` | `5001` | API port (macOS AirPlay Receiver occupies 5000) |

### Database

The database is optional: without `DATABASE_URL` the server stores nothing, and search works the same. With it, the app brings the database's schema up to date when it starts, and the health check checks that the database answers. Docker Compose runs PostgreSQL 17.

- **Docker Compose** runs PostgreSQL as the `db` service, keeps its data in the `pgdata` volume and sets the app's `DATABASE_URL`. The password is `POSTGRES_PASSWORD` from the shell (or `--env-file`), `litfinder` if unset. Use letters and digits only, because it goes into the URL; it takes effect when the volume is first created. The database listens on localhost only, at `127.0.0.1:5432` (`LITFINDER_DB_PORT` changes the port); the production compose file doesn't publish it.
- **With the dev server** (`python backend/api_server.py`), start only the database and set `DATABASE_URL` in `backend/.env`. Any other PostgreSQL server works too. `postgres://` and `postgresql://` URLs use the psycopg 3 driver.

  ```bash
  docker compose up -d db
  # in backend/.env:
  DATABASE_URL=postgresql://litfinder:litfinder@localhost:5432/litfinder
  ```

**Tables** (`backend/models.py`): `users` (one row per GitHub or Google identity), `saved_papers` (each with a copy of the paper's details), `collections` and `collection_papers`, `search_history`, and `agent_runs` (a successful agent answer, attached to its history entry). Every row belongs to a user and is deleted with them, and both foreign keys of `collection_papers` include the user, so a collection can only hold its owner's saved papers.

**Migrations** (`backend/migrations/`, Alembic). The app applies new migrations when it starts, in one transaction under a PostgreSQL advisory lock, so processes that start together take turns; a migration that fails rolls back and stops the app from starting. To change the schema, edit `backend/models.py`, generate a revision against a database at the current revision, and review it: autogenerate doesn't detect CHECK constraints, so write those by hand, exactly as in the model.

```bash
export DATABASE_URL=postgresql://litfinder:litfinder@localhost:5432/litfinder
alembic -c backend/alembic.ini upgrade head
alembic -c backend/alembic.ini revision --autogenerate --rev-id 0002 -m "describe the change"
alembic -c backend/alembic.ini upgrade head && alembic -c backend/alembic.ini check   # no differences left
```

**Health.** `GET /api/health_check` reports the database under `checks.db`: `{"status": "ok"}`, `{"status": "not_configured"}` without `DATABASE_URL`, or `{"status": "error", "message": "The database is unreachable"}`, which makes the endpoint answer `503` with `"status": "unhealthy"`. It asks the database at most every 10 seconds and gives up connecting after 2 seconds; the reason for an error goes to the server log only, and log lines never show the password. Queries from the app stop after 5 seconds (`statement_timeout`); migrations have no limit.

### Accounts

Sign-in is optional: searching, agent search and the paper pages work the same without an account. With a database, a `SECRET_KEY` and at least one OAuth app configured, the server lets people sign in with GitHub or Google, and `GET /api/me` tells the frontend whether sign-in is available, who is signed in and their CSRF token. A signed-in user's saved papers, collections, search history and agent answers are kept in the database, behind the library endpoints ([API](#api)). Without these settings, `/api/me` answers `"accounts_enabled": false` and the server keeps no account data.

**In the web app.** Without sign-in on the server, the app works as a stateless search tool: saved papers and recent searches stay in the browser. With sign-in on, the header has a **Sign in** button, and once signed in:

- The bookmark on a paper saves it to the account, so saved papers follow you to any browser. A change shows at once and is undone, with a message, if the server refuses it. The **Saved** page lists the account's papers; a saved paper opened in a new tab shows its saved copy while its details load.
- **Collections** group saved papers (for example one per thesis chapter); add a paper from the **Collections** button on each paper in search results and on the Saved page, which saves it first if needed. A collection can be copied as citations or BibTeX.
- **History** lists your searches. A pipeline search opens again with its filters, and an agent search opens its saved answer without running the agent again (**Run again** runs it anew). The home page's recent searches come from the history.
- Papers saved in this browser before signing in are offered for import into the account. Only the papers the account then has leave the browser; any it can't take (a paper without an id, or one over the 2,000-paper limit) stay, and the Saved page offers to add or remove them.
- A visitor who isn't signed in can still see, export and remove papers saved in the browser earlier. Bookmarking a new paper asks them to sign in, and the paper is saved as soon as they have.
- The session lasts 14 days from sign-in. When it has ended, the page shows you signed out where you are and offers sign-in again. After you sign in again in another tab, an open page picks up the new session the next time it saves a change; if that tab signed in to another account, the page switches to that account instead and doesn't make the change.

**How sign-in works.** `/api/auth/<github|google>/login` sends the browser to the provider with a random `state` and a PKCE challenge (S256), both tied to this browser's session cookie, and the provider sends it back to `/api/auth/<provider>/callback`. The server then exchanges the code (with the client secret and the PKCE verifier), reads the user's public profile once and drops the provider's token. GitHub is asked for no scope (the public profile only) and Google for `openid profile`; no email address is requested.

- **Stored:** the provider, the provider's id for the account, the display name, the GitHub username, an avatar URL (only from GitHub's or Google's avatar hosts) and the sign-up and last sign-in times; and the user's saved papers (each with a copy of the paper's details), collections, searches (the query, its filters and the number of results) and successful agent answers. **Not stored:** email addresses, passwords, provider tokens, IP addresses, the searches of visitors who aren't signed in, and agent searches that failed or were cancelled.
- **GitHub and Google sign-ins are separate accounts**, even for the same person; accounts are never linked by email.
- **The session** is Flask's signed cookie, valid for 14 days after signing in. It holds the user's id and a hash of the identity they signed in with, keyed with `SECRET_KEY`, and the server checks both against the account, so a session signs in only the account it was made for, even if that id later belongs to another account (as after restoring a database backup). It also holds the time of the sign-in, and the 14 days count from then, so a cookie that is written again later (starting another sign-in does that) doesn't last any longer. Visitors who never start a sign-in get no cookie. Its name and flags depend on `PUBLIC_URL`:

  | `PUBLIC_URL` | Cookie | Flags |
  |---|---|---|
  | `http://localhost:…` (development) | `litfinder_session` | `HttpOnly; SameSite=Lax; Path=/` |
  | `https://…` (production) | `__Host-litfinder_session` | `Secure; HttpOnly; SameSite=Lax; Path=/`, no `Domain` |

  With the `__Host-` prefix, browsers accept the cookie only from that exact host over https, so another host, such as another `*.sslip.io` name, can't set it. `SameSite=Lax` (not `Strict`) lets the cookie come back with the provider's redirect.
- **Writes by a signed-in user** (`POST /api/auth/logout`, `DELETE /api/me` and the library's `POST`, `PUT`, `PATCH` and `DELETE` requests) need the `X-CSRF-Token` header with the `csrf_token` from `/api/me`, and are refused (`403`, `code: "csrf"`) when the browser's `Origin` isn't `PUBLIC_URL`'s.
- **`DELETE /api/me`** deletes the account and everything stored for it. Signing out clears the session in that browser only; changing `SECRET_KEY` signs everyone out.
- When sign-in fails, the browser returns to `/?auth_error=<reason>`: `expired` (no sign-in started from this browser, or it took over 10 minutes), `state` (the `state` didn't match, e.g. after starting a second sign-in in another tab), `denied` (cancelled at the provider), `provider` (the provider refused the code or the profile request, e.g. because the client secret is wrong; the server log has the provider's error code) or `unavailable` (sign-in is off, or the database is down). When the callback URL doesn't match the OAuth app's, Google shows an error page of its own; GitHub may show one too, or send the browser to the callback URL the app has on file instead ([Troubleshooting](#troubleshooting)).

**Setting it up.** Sign-in needs the OAuth apps you create yourself at GitHub and Google; one provider is enough.

1. Start a database and set `DATABASE_URL` ([Database](#database)); Docker Compose sets it itself.
2. In `backend/.env`, set `SECRET_KEY` (`python -c "import secrets; print(secrets.token_hex(32))"`) and `PUBLIC_URL`: `http://localhost:5173` when you use the Vite dev server, which also proxies the callback to Flask, or `http://localhost:5001` for Flask alone or `docker compose up`. Open the app at exactly that address: the cookie belongs to its host, so a sign-in started at `127.0.0.1` and finished at `localhost` fails with `auth_error=expired`.
3. **GitHub:** at [github.com/settings/developers](https://github.com/settings/developers) → OAuth Apps → New OAuth App. An OAuth App has a single callback URL, so create two: one for development, with homepage `http://localhost:5173` and callback URL `http://localhost:5173/api/auth/github/callback` (`5001` instead if that is your `PUBLIC_URL`), and one for production, with `https://YOUR_SITE` and `https://YOUR_SITE/api/auth/github/callback`. Generate a client secret, and put the development app's id and secret in `GITHUB_OAUTH_CLIENT_ID` and `GITHUB_OAUTH_CLIENT_SECRET`.
4. **Google:** in the Google Cloud console, set up the OAuth consent screen (user type External, scopes `openid` and `profile`), then create an OAuth client ID of type "Web application". One client can list every redirect URI, so add `http://localhost:5173/api/auth/google/callback` and `https://YOUR_SITE/api/auth/google/callback` (and `http://localhost:5001/api/auth/google/callback` to sign in without Vite). Put its id and secret in `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET`. While the consent screen is in testing, only the test users you list can sign in.
5. Restart the server. `curl http://localhost:5001/api/me` should show `"accounts_enabled": true` and your providers, and **Sign in** in the app's header (opened at `PUBLIC_URL`) signs you in and brings you back to the page you were on (to the home page instead when that page's address is over 512 characters, which only a search several hundred characters long reaches).

The server checks these settings when it starts and refuses to start with a clear message if they don't fit together, e.g. a provider without `DATABASE_URL` or with a `SECRET_KEY` shorter than 32 characters, half of a client id and secret pair, or a `PUBLIC_URL` with a path. Without an OAuth app sign-in is off and only a half-set id and secret pair is refused. For the production server, see [the deployment guide](docs/deploy-ec2.md#sign-in-optional): there the compose file sets `PUBLIC_URL` to `https://SITE_ADDRESS`.

## Retrieval and Evaluation

### How pipeline search finds papers

The original pipeline joined every term the LLM extracted into one long query (often 50+ words). OpenAlex keyword search matches nearly every term, so such queries returned few results, sometimes none: "speculative decoding for LLM inference" found nothing. Pipeline search now works like this by default (`RETRIEVAL_STRATEGY=semantic`, `backend/retrieval.py`):

1. **Semantic search.** The user's whole request goes to OpenAlex's semantic search, which matches the meaning of titles and abstracts across all of OpenAlex, so papers that use different words are found too. It returns up to 50 papers, mostly recent ones that closely match the topic.
2. **Citation expansion.** Foundational papers are rarely among those matches, but the matches cite them. Papers that several of the best matches cite are fetched in one cheap request (the snowballing a researcher would do by hand).
3. **Rerank.** A cross-encoder (`ms-marco-MiniLM-L-6-v2`, 22M parameters, runs locally) reads each candidate's title and abstract together with the request. The final score is 80% this relevance score and 20% a log-scaled citation prior.

The LLM (`gpt-4o-mini` by default) still reads the request first, to pick up constraints such as "since 2023". A search costs 2 OpenAlex requests, about US$0.0011, so the free daily budget covers about 900 searches, plus about US$0.0003 of LLM usage.

The earlier keyword design is still available as `RETRIEVAL_STRATEGY=multi_query`: the LLM writes 3-5 focused queries, each runs as a full-text search by relevance and a title/abstract search by citations, and the ~180 merged candidates are reranked the same way. It costs 10 requests per search.

### Recall service (Go)

`recall/` holds the first stage of pipeline search as a separate service, written in Go. It takes the arguments of one recall (the keyword queries, the semantic query, the year and citation filters), runs every OpenAlex search at once, merges the results with reciprocal rank fusion, and returns the unique works in fused order. The backend then reranks them as before.

- **Same output as the Python code.** `retrieval.recall` stays in the backend as the fallback, so the two must agree. A fixture of 339 titles and a fused ranking, computed by Python, is checked by both test suites. Against a stand-in OpenAlex, the two returned identical works, scores included, for six requests of different shapes. Works pass through as the bytes OpenAlex sent.
- **What it adds.** It remembers OpenAlex answers for 15 minutes, so a repeated search doesn't spend the daily budget again. When the caller disconnects, or after 60 seconds, the searches still running are cancelled. The image is a 10 MB static binary.
- **Optional, and safe to lose.** Set `RECALL_SERVICE_URL` to use it. Without it, or when the service can't be reached, the backend runs the searches itself and logs a warning.
- **Not measured against the real OpenAlex.** Its tests and checks use stand-in servers, so there is no latency comparison, and the Python code already runs its searches on parallel threads.

```bash
docker compose --profile recall up -d --build   # and RECALL_SERVICE_URL=http://recall:8090 in backend/.env
cd recall && go test -race ./...                # its tests (Go 1.26)
```

The service has no authentication and no port on the host: only the web container reaches it. Its memory of answers belongs to one process.

### Evaluation

`eval/` contains the benchmark, described in [eval/README.md](eval/README.md):

- **Queries:** 32 research requests across ML, biology, medicine, materials, climate and social science.
- **Canonical papers:** 159 foundational papers picked by hand, 4-5 per query.
- **Relevance labels:** 3,994 graded labels from a `gpt-4.1` judge, covering every paper any system returned in its top 20.

Selected systems (full table in [eval/results.md](eval/results.md); the [technical report](docs/report.md) walks through every experiment):

| System | nDCG@10 | Recall@20 | Canonical R@20 | Median latency | OpenAlex requests |
|---|---|---|---|---|---|
| Original pipeline (one long query) | 0.550 | 0.095 | 0.006 | 4.5 s | 1 |
| Keyword queries, no reranker | 0.731 | 0.143 | 0.370 | 5.5 s | 10 |
| Keyword queries + MiniLM | 0.924 | 0.225 | 0.234 | 6.1 s | 10 |
| Keyword queries + MiniLM + 10% citation prior (`multi_query`) | 0.893 | 0.212 | 0.391 | 6.1 s | 10 |
| … + a semantic search channel (`SEMANTIC_RECALL=true`) | 0.898 | 0.219 | 0.397 | 6.4 s | 11 |
| Semantic search alone, OpenAlex's order | 0.950 | 0.244 | 0.106 | 3.9 s | 1 |
| Semantic search + MiniLM + 10% citation prior | 0.969 | 0.246 | 0.106 | 4.1 s | 1 |
| **Semantic search + citation expansion + MiniLM + 20% prior (default)** | **0.947** | **0.244** | **0.341** | **4.9 s** | **2** |
| Agent search (gpt-4o-mini, default) | 0.601 | 0.057 | 0.275 | 6.5 s | ≤5 |

What the numbers show:

- **Reranking fixed the keyword pipeline.** Focused keyword queries alone help, but reranking lifts nDCG@10 from 0.55 to 0.92 (p < 0.001, paired randomization test).
- **Semantic search finds topically relevant papers better than any keyword design.** On its own, in OpenAlex's order, it scores nDCG@10 0.95 with 1 request instead of 10.
- **Topical relevance and foundational papers pull in different directions.** Semantic search returns only 19 of the 159 canonical papers; the closer a variant matches the topic, the more landmark papers such as DDPM are crowded out by newer papers whose wording matches the request more closely. Citation expansion plus a 20% citation prior brings canonical recall back from 0.11 to 0.34.
- **The default is the best balance.** Against the keyword pipeline (with a semantic channel added), it has higher nDCG@10 (0.947 vs 0.898, p = 0.02) and Recall@20 (p < 0.001), similar canonical recall (0.34 vs 0.40, p = 0.36), is 1.5 s faster, and costs a tenth of the OpenAlex budget.
- **A small cross-encoder is enough.** MiniLM (22M) scores the same as bge-reranker-v2-m3 (568M, p = 0.27) at a third of the latency. OpenAI embeddings score about the same but cost an API call per search.
- **Not every idea helped.** Citation expansion does nothing for the keyword pipeline, whose candidates already include the classics. Reranking the agent's tool results raised its nDCG (0.63 → 0.71, p = 0.03) but cut its canonical recall from 0.25 to 0.15, so it's off by default.
- **A learned ranker can replace the hand-set blend.** `RANKER=learned` orders the reranked candidates with a linear model trained on the benchmark's labels. Its 11 features include the reranker's score, citations, age and how many other candidates cite the paper. Evaluated leave-one-query-out on the fused keyword + semantic pool, it reaches nDCG@10 0.930 with canonical recall 0.442. The blend reaches 0.898 and 0.397 at its default weight (p = 0.06 and 0.14) and 0.880 and 0.417 at weight 0.2 (p = 0.008 for nDCG@10). On the semantic pool there is no difference (0.953 vs 0.963, p = 0.34), and the model has not been measured with citation expansion, so the blend stays the default ([eval/ranker.md](eval/ranker.md)).
- **The agent scores lower on these metrics by design.** It recommends about 5-6 papers after about 2 tool calls, while the metrics reward a full top 10/20. Its strengths are explanations, researchers and multi-part questions, which these metrics don't measure.

**Cheaper LLMs.** In the default pipeline the LLM only extracts constraints such as a date range, so a small model is enough. All three models below read "since 2023" correctly and produce the same retrieval, so the small differences are noise:

| Query analysis model | nDCG@10 | Canonical R@20 | LLM cost per search |
|---|---|---|---|
| gpt-4o | 0.947 | 0.341 | ~US$0.0046 (estimated from the same prompt) |
| gpt-4.1-mini | 0.949 | 0.347 | US$0.00077 |
| **gpt-4o-mini (default)** | **0.949** | **0.347** | **US$0.00028** |

The agent is a different story: it plans every search, so model quality matters. The first runs with cheaper models exposed a trap in the search tool. gpt-4o-mini added date and citation filters nobody asked for and sorted by "recent"; at the time, a search sorted by date or citations matched full text, so it returned recent papers that merely mention the terms (brand design, battery materials for a diffusion-models query), and the model then wrote plausible reasons for them. Non-relevance sorts now match titles and abstracts only, and the prompt forbids unrequested filters and off-topic picks:

| Agent model | nDCG@10 before → after the fix | Canonical R@20 after | Cost per search | Latency |
|---|---|---|---|---|
| gpt-4o | 0.625 → 0.604 (n.s.) | 0.269 | US$0.027 | 12.2 s |
| gpt-4.1-mini | 0.515 → 0.532 (n.s.) | 0.206 | US$0.0050 | 5.6 s |
| **gpt-4o-mini (default)** | 0.200 → 0.557 (p < 0.001) | 0.269 | US$0.0021 | 6.3 s |

After the fix, gpt-4o-mini is close to gpt-4o (nDCG@10 0.557 vs 0.604, p = 0.085). A second run of each agent showed that this gap is within run-to-run noise: gpt-4o itself scored 0.549 the second time, and over both runs the two models average 0.577 and 0.567 (p = 0.62). The second run also saved each recommendation's reason, and gpt-4.1 checked every reason against the paper's abstract ([eval/faithfulness.py](eval/faithfulness.py)):

| Agent model | Reasons fully supported by the abstract | Unsupported | LLM cost per search |
|---|---|---|---|
| gpt-4o | 95% | 2% | US$0.024 |
| gpt-4.1-mini | 91% | 4% | US$0.0055 |
| **gpt-4o-mini (default)** | **94%** | **3%** | **US$0.0021** |

So the agent now uses gpt-4o-mini by default (`AGENT_LLM_MODEL`), at 1/11 of the cost and half the latency. gpt-4.1-mini is significantly worse than gpt-4o (p = 0.035 over both runs).

The most serious error, which all three models made on the same paper, was repeating a claim that the abstract quotes and then refutes. The cause was the search tool: it showed only the first 600 characters of each abstract, which cut 96% of them, often before the paper's own finding. Two changes fixed it:

- **Longer abstracts and a grounding prompt.** Search results show up to 1500 characters (67% of abstracts in full), and the prompt says to describe the paper's own findings, not the earlier work its abstract cites.
- **Title check.** The final answer names each paper's title before its ID and reason. With longer contexts gpt-4o-mini had attached three reasons to the wrong paper; writing the title first stopped that, and a reason whose title doesn't match its ID is now moved to the paper it names, or dropped.

With both, the gpt-4o-mini agent made neither error, 94% of its reasons were fully supported, and nDCG@10 was 0.601, at about 20% more tokens. See the [report](docs/report.md#37-are-the-agents-reasons-faithful) for details.

Run it with `python eval/run_eval.py`; `python eval/train_ranker.py` retrains the learned ranker offline.

## Agent Search (Function Calling)

`POST /api/agent-search` lets the model decide which tools to call, instead of following a fixed pipeline.

1. **Tools as schemas.** Each tool's parameters are a Pydantic model that generates a strict JSON Schema (`additionalProperties: false`; every field required; optional ones nullable). The four tools are `search_papers`, `get_paper`, `search_authors` and `get_author_papers`.
2. **Tool-calling loop.** When the model returns tool calls, the server runs them in parallel. It appends the assistant's `tool_calls` message, then one `role="tool"` message per `tool_call_id`, and calls the model again.
3. **Recoverable errors.** Invalid JSON, schema violations, `from_year > to_year`, malformed IDs, unknown tools and OpenAlex failures are returned to the model as `{"error": "..."}` tool results. The model then corrects its arguments instead of the request failing.
4. **Bounded.** At most `AGENT_MAX_STEPS` LLM calls. The last one is made with `tool_choice="none"`, which forces an answer.
5. **Structured, grounded answer.** The final reply is Structured Output: a summary, ranked papers with reasons, and researchers. Paper or author IDs that no tool returned are dropped and listed in `agent.dropped_ids`.

Example: a real response to *"contrastive learning for molecular representations"* (abridged). The agent searched once, then read two full abstracts with `get_paper` before answering:

```json
{
  "status": "success",
  "summary": "The search ... yielded relevant papers ... Notably, a paper on Molecular Contrastive Learning using graph neural networks and another on SMICLR, a framework for multimodal molecular data ...",
  "results": [
    {
      "title": "Molecular contrastive learning of representations via graph neural networks",
      "journal": "Nature Machine Intelligence",
      "publication_date": "2022-03-03",
      "citations": 885,
      "agent_reason": "... discusses using graph neural networks for molecular representation learning, a direct application of contrastive learning principles in the molecular context.",
      "...": "..."
    }
  ],
  "authors": [],
  "agent": {
    "model": "gpt-4o",
    "steps": 3,
    "trace": [
      {"step": 1, "tool": "search_papers", "result": "10 papers", "duration_ms": 622,
       "arguments": {"query": "contrastive learning molecular representations", "from_year": 2018,
                     "to_year": null, "min_citations": 10, "sort": "relevance", "limit": 10}},
      {"step": 2, "tool": "get_paper", "arguments": {"paper_id": "W4214868967"},
       "result": "Molecular contrastive learning of representations via graph neural networks", "duration_ms": 216},
      {"step": 2, "tool": "get_paper", "arguments": {"paper_id": "W4293821372"},
       "result": "SMICLR: Contrastive Learning on Multiple Molecular Representations for ...", "duration_ms": 191}
    ],
    "usage": {"prompt_tokens": 7544, "completion_tokens": 295, "llm_calls": 3},
    "dropped_ids": []
  }
}
```

**Streaming the steps.** `POST /api/agent-search/stream` takes the same request and sends the run as Server-Sent Events while it happens, so a client can show each tool call as it starts and finishes. Read it with `fetch` rather than `EventSource`: it is a POST, so the query stays out of URLs and proxy logs; errors before the stream starts (`400`, `429`, `503`) come back as plain JSON with their status; and nothing reconnects on its own and pays for a second run.

| Event | `data` |
|---|---|
| `run_started` | `model`, and `max_steps` after clamping to 2-10 |
| `step_started` | `step`, and `final`: `true` on the last step, where the model has to answer |
| `llm_finished` | `step`, `tool_calls` (how many tools the model asked for; `0` when it answered) and the running `usage` totals |
| `tool_started` | `step`, `call_id`, `tool`, `arguments` |
| `tool_finished` | The trace entry (`step`, `tool`, `arguments`, `result`, `duration_ms`) plus `call_id` and `preview`: up to 3 titles or names the tool returned |
| `result` | The body `POST /api/agent-search` returns, success or error, with `response_time` and `run_id`: the id of the saved answer when the search of a signed-in user succeeds ([API](#api)), else `null` |
| `error` | `{"status": "error", "message": "The agent stopped unexpectedly. Please try again."}` after an unexpected failure |

`result` or `error` is always the last event. A step's tool calls run in parallel, so their `tool_finished` events arrive in the order the calls finish. After 15 s without an event the server sends a `: ping` comment, so proxies keep the connection open. When the client disconnects, the LLM call in flight finishes and no other starts. Before each LLM call the server checks the client's connection itself: the first write after a disconnect usually still succeeds, so waiting for a write to fail would let one more call start. Measured with a stub LLM that takes 3 s per call and a client that disconnects during the third call: through Caddy and gunicorn, the Flask dev server, and the Vite dev proxy, the run makes 3 LLM calls and none after the disconnect; with only the failed write to go on, a fourth call starts as soon as the third finishes. A server that doesn't expose the connection (or gunicorn serving TLS itself) still stops the agent after the failed write, which can take up to two pings. At most 6 agent searches run at once, streamed or not; beyond that both endpoints answer `503` with `code: "busy"` and `Retry-After: 30`.

A real run, abridged. The two searches started 3.0 s in and finished at 3.8 s and 4.0 s, in the opposite order, and the answer arrived at 11.3 s:

```bash
curl -N -X POST http://localhost:5001/api/agent-search/stream -H 'Content-Type: application/json' \
  -d '{"query": "graph neural networks for drug discovery", "options": {"max_steps": 2}}'
```

```text
: stream opened

event: run_started
data: {"model": "gpt-4o-mini", "max_steps": 2}

event: step_started
data: {"step": 1, "final": false}

event: llm_finished
data: {"step": 1, "tool_calls": 2, "usage": {"prompt_tokens": 1282, "completion_tokens": 104, "llm_calls": 1}}

event: tool_started
data: {"step": 1, "call_id": "call_9VEK...", "tool": "search_papers", "arguments": {"query": "graph neural networks drug discovery", ...}}

event: tool_started
data: {"step": 1, "call_id": "call_tFlx...", "tool": "search_papers", "arguments": {"query": "GNNs drug discovery", ...}}

event: tool_finished
data: {"step": 1, "tool": "search_papers", ..., "result": "10 papers", "duration_ms": 798, "call_id": "call_tFlx...", "preview": ["Recent Developments in GNNs for Drug Discovery", "Acceleration Of Drug Discovery Using GNN", ...]}

event: tool_finished
data: {"step": 1, "tool": "search_papers", ..., "result": "10 papers", "duration_ms": 963, "call_id": "call_9VEK...", "preview": ["Molecular generative Graph Neural Networks for Drug Discovery", ...]}

event: step_started
data: {"step": 2, "final": true}

event: llm_finished
data: {"step": 2, "tool_calls": 0, "usage": {"prompt_tokens": 9067, "completion_tokens": 443, "llm_calls": 2}}

event: result
data: {"status": "success", "original_query": "graph neural networks for drug discovery", "summary": "I found several relevant papers ...", "results": [...], "run_id": null, ...}
```

The web UI streams each step from `POST /api/agent-search/stream`: tool calls appear as they start and finish, with what each one found and running LLM-call and token counts. The final event is the same JSON `POST /api/agent-search` returns, from which the page shows the summary, a "Why it's here" note on each result, the recommended researchers, and the tool-call trace with token usage. Cancel, or closing the page, stops the agent before its next LLM call. When a run fails, the steps it took stay available under the error.

## MCP Server

`backend/mcp_server.py` publishes the same tools over MCP, using the official Python SDK. The host's model does the reasoning, so the server needs only the OpenAlex settings from `backend/.env` and no LLM key.

| MCP primitive | Provided |
|---|---|
| Tools | Literature: `search_papers`, `get_paper`, `search_authors`, `get_author_papers`. GitHub: `search_github_issues`, `get_github_issue`. All annotated read-only |
| Prompts | `literature_review(topic)` |

- **Shared definitions.** Tool parameters and descriptions come from the same Pydantic models as the function-calling tools, and a test keeps the two in sync.
- **Errors.** Tool failures return `isError: true` results that the model can read.
- **GitHub tools.** `search_github_issues` lists or searches a repository's issues or pull requests (by state, keywords and sort order). `get_github_issue` returns one with its description, labels and comments, and for a pull request its branches, merge status and diff size. So an agent can answer "what changed in the last three PRs?" or "is there already an issue about rate limits?". They are implemented in `backend/github_tools.py` against the GitHub REST API and never write to GitHub. Long descriptions and comments are truncated, and the server instructions tell the host to treat their text as content, not as instructions.

  Public repositories need no setup (anonymous GitHub limits: 60 requests an hour, 10 searches a minute). Two optional settings in `backend/.env`: `GITHUB_REPO` (`owner/name`) is the repository used when a call names none, and `GITHUB_TOKEN` raises the limits and gives access to private repositories. Every MCP client of the server can read whatever the token can, so use a [fine-grained token](https://github.com/settings/personal-access-tokens) limited to the repositories you need, with read-only *Issues* and *Pull requests* permissions.

**Transports**

```bash
python backend/mcp_server.py                     # stdio: the host launches it as a subprocess
python backend/mcp_server.py --transport http    # Streamable HTTP at http://127.0.0.1:8000/mcp
```

**Claude Code.** The repo's `.mcp.json` registers the server for this project. Open the project in Claude Code, approve `litfinder`, and check it with `claude mcp list`. To make it available in every project:

```bash
claude mcp add litfinder -s user -- /absolute/path/to/.venv/bin/python /absolute/path/to/backend/mcp_server.py
```

**Claude Desktop.** Add the following to `~/Library/Application Support/Claude/claude_desktop_config.json`, using absolute paths, then restart the app:

```json
{
  "mcpServers": {
    "litfinder": {
      "command": "/absolute/path/to/.venv/bin/python",
      "args": ["/absolute/path/to/backend/mcp_server.py"]
    }
  }
}
```

### Function Calling vs MCP

| | Function calling (`/api/agent-search`) | MCP (`mcp_server.py`) |
|---|---|---|
| Who runs the loop | This app: it sends tool schemas, executes calls, feeds results back | The MCP host (e.g. Claude Code) |
| Who chooses the model | This app (`AGENT_LLM_MODEL`) | The host |
| What this project provides | Tools and the orchestration loop | Tools only, discoverable by any MCP host |
| Transport | In-process | stdio or Streamable HTTP (JSON-RPC 2.0) |

Both call the same `tools.py` code.

## API

| Endpoint | Description |
|---|---|
| `POST /api/search` | Pipeline search from a natural-language query |
| `POST /api/agent-search` | Agent search on a `query` of up to 1000 characters; `options.max_steps` caps LLM calls (2-10) |
| `POST /api/agent-search/stream` | The same agent search, streamed as Server-Sent Events and ending with the `/api/agent-search` body ([events](#agent-search-function-calling)) |
| `POST /api/advanced-search` | Search with explicit research areas, topics and methodologies |
| `POST /api/interdisciplinary-search` | Search across several disciplines |
| `GET /api/publication/{id}` | Publication details and its most-cited references (OpenAlex ID or DOI) |
| `GET /api/publication/{id}/analyze` | LLM reading notes for a publication, from its abstract |
| `POST /api/process-query` | Structured query analysis without searching |
| `GET /api/me` | Whether sign-in is available (`accounts_enabled`, `providers`), the signed-in `user` or `null`, and their `csrf_token` ([Accounts](#accounts)) |
| `DELETE /api/me` | Delete the signed-in account and everything stored for it (CSRF token required) |
| `GET /api/auth/{github,google}/login?next=/path` | Start signing in: a redirect to the provider |
| `GET /api/auth/{github,google}/callback` | Where the provider sends the browser back; redirects to `PUBLIC_URL` + `next`, or to `/?auth_error=<reason>` |
| `POST /api/auth/logout` | Sign out in this browser (CSRF token required when signed in) |
| `GET /api/saved` | The signed-in user's saved papers, newest first, each with `saved_id`, `paper_id`, `saved_at`, `collection_ids` and a copy of the paper's details (`paper`) |
| `GET /api/saved/ids` | Just the `saved_id` and `paper_id` of each saved paper |
| `GET /api/saved/{saved_id}` | One saved paper |
| `POST /api/saved` | Save `{"paper": {...}}`: `201`, or `200` with the copy refreshed when it was saved already; at most 2,000 per account (`409`, `code: "limit"`) |
| `POST /api/saved/import` | Save up to 100 papers at once (e.g. those saved in the browser), keeping each one's `saved_at`; answers how many were `imported`, `duplicates` (the account's copy stays), `invalid` and `over_limit` |
| `DELETE /api/saved/{saved_id}`, `DELETE /api/saved` | Unsave a paper (which also takes it out of its collections), or every paper |
| `GET /api/collections`, `POST /api/collections` | The user's collections by name, each with its `paper_count`; or create one, `{"name": ...}` (1-100 characters, unique per user, at most 100 collections) |
| `GET`, `PATCH`, `DELETE /api/collections/{id}` | A collection and its papers, the most recently added first; rename it; delete it (its papers stay saved) |
| `PUT`, `DELETE /api/collections/{id}/papers/{saved_id}` | Put a saved paper in a collection, or take it out; repeating either changes nothing |
| `GET /api/history?limit=50&before={id}` | The user's searches, newest first, `limit` (1-100) at a time; pass `next_before` as `before` for the next page. Agent searches carry their `agent_run_id` |
| `DELETE /api/history/{id}`, `DELETE /api/history` | Delete a search from the history (with its agent answer), or the whole history |
| `GET /api/agent-runs/{run_id}` | A saved agent answer: `run` holds its `id`, `created_at` and `query`, and under `result` the stream's `result` event as it was sent, with its `run_id` |
| `GET /api/health_check` | Health, request stats and usage. Also checks that the LLM provider accepts the API key (free, at most every 5 minutes) and, with `DATABASE_URL` set, that the database answers (`checks.db`, [Database](#database)); answers `503` with `"status": "unhealthy"` if either fails, e.g. when the key has expired |

The library endpoints (`/api/saved`, `/api/collections`, `/api/history`, `/api/agent-runs`) need a signed-in user and only ever show or change that user's data, so another user's id is a `404`. They have no usage limit, since they spend no API credit. When a signed-in user's pipeline search (`POST /api/search`) or agent search (`POST /api/agent-search/stream`) succeeds, it goes into their history, and the stream saves the agent's answer before its `result` event. A pipeline search that repeats the newest entry in the history (same query and filters) updates that entry instead of adding one, while every successful agent search adds its own entry and saved answer. `POST /api/agent-search` records nothing, and nothing is recorded for visitors who aren't signed in.

Errors return a JSON body with `status: "error"` and a `message`. LLM or OpenAlex failures return `502`, unknown publications and GET requests to unknown `/api/...` paths `404` (a POST, PUT or DELETE to an unknown path gets `405`), invalid input `400` or `422`, and a usage limit `429` with a `Retry-After` header, plus `retry_after` (seconds) and `code: "rate_limited"` in the body. When 6 agent searches are already running, the agent endpoints answer `503` with `code: "busy"`, `retry_after: 30` and `Retry-After: 30`. The account and library endpoints' errors also carry a `code`: `400` `validation` (the message names the field), `401` `unauthenticated`, `403` `csrf`, `404` `not_found`, `409` `conflict` (a collection name that is taken) or `limit` (a cap is reached), and `503` `accounts_disabled` or `unavailable` (the database is down). A request body over 2 MB gets `413` with `code: "too_large"`. JSON API responses are sent with `Cache-Control: no-store`.

## Testing

```bash
pip install -r requirements-dev.txt
pytest                      # backend
npm --prefix web test       # frontend (after npm --prefix web ci)
cd recall && go test ./...   # recall service (needs Go 1.26)
```

The 678 backend tests run offline in about 4 seconds; 13 of them check PostgreSQL's row locks and are skipped on SQLite, the default. Fake LLM, OpenAlex, reranker, pipeline searcher and OAuth clients stand in for the real services. The tests don't use the LLM or OpenAlex keys in `backend/.env`, and they point the LLM at a closed local port, so they never spend API credit. The 401 frontend tests (Vitest and React Testing Library) run in jsdom against a stubbed `fetch`, in about 7 seconds. The tests cover:

- retrieval: semantic search, keyword query fusion, duplicate merging, filters, reranking, the citation prior, the learned ranker (its features, the model file, training on made-up pools), the recall service's client and the fallback when the service is down, the fixture shared with the Go tests, citation expansion, strategy defaults, OpenAlex budget errors and timeouts, OpenAlex request errors that never show the API key
- the evaluation metrics
- the health check's API key check: caching, rejected keys, inconclusive failures
- the database: URL handling (never quoting the password), every table, cascading deletes, the composite foreign keys and the unique and CHECK constraints, migrating up and down (and that the migrations match the models), migrating at startup, and the health check's database check
- sign-in: the OAuth flow for GitHub and Google (the redirect's parameters, `state`, PKCE, the callback's failure cases, a callback that can't be replayed, safe redirects after sign-in), the session cookie's name and flags on http and https, the CSRF token and `Origin` checks, `/api/me`, signing out (a request still running at the time can't undo it), deleting an account with everything in it (its id is never given to a later account), a session signing in only the account it was made for (never another account given its id, as by a database restore, and no account at all when its identity hash is missing or wrong), a session ending 14 days after sign-in even when the cookie is written again, avatar and profile cleanup, the account settings checks, and logs that never show codes, tokens, secrets or a failed query's SQL and data
- the library API: sign-in, CSRF and `Origin` checks on every endpoint, each user seeing only their own papers, collections, history and agent answers, saving twice, the saved-paper snapshot's field rules, the 2,000-paper and 100-collection caps, import counts and `saved_at`, collection names, membership, history pages, recording searches (only for signed-in users and only into the account the session was made for, with allowlisted filters, repeated pipeline searches updating their entry, and an unchanged answer when recording fails), one user's writes, deletes and recorded searches included, waiting for each other (on PostgreSQL), a write for an account deleted meanwhile, and deleting an account with its library
- the API routes: JSON `404` for GET requests to unknown `/api` paths, the `Allow` header on `405`, JSON `413` for bodies over 2 MB, `Cache-Control: no-store` on JSON API responses, a usage limit on every endpoint that spends API credit
- serving the frontend: the HTML shell with its Content-Security-Policy for client-side routes and any other URL that resolves to `index.html`, long-lived caching of hashed assets, `404` for missing files, `301` redirects from the `.html` page URLs that keep the query string
- the web app: formatting and citation export, URL parameters, browser storage, the API client, reading the agent's event stream (frames and characters split across chunks), the search form (including IME input), scroll restoration, the live agent timeline, and the home, results, paper and saved pages; with accounts: signing in and out, the pages a signed-out visitor sees, saving to the account (shown at once and undone when refused), a paper saved right after sign-in, importing papers saved in the browser in batches (only those the account then has leave the browser), collections and the collection picker, the search history, saved agent answers, an ended session, signing in again in another tab (a change is never sent again into another account, and the pages switch to it), keyboard focus and announcements after removals and page changes, and the limit on cached results
- tool schemas and argument validation
- the agent loop: `tool_call_id` pairing, parallel calls, invented IDs, forced final step, API errors
- the agent's event stream: event order, events from parallel tool calls, an unchanged final result, a closing `result` or `error` event even when something fails, heartbeats, stopping when the client disconnects (whether or not a write has failed, and logged and counted apart from failures), the cap on agent searches running at once, saving a signed-in user's answer (only into the account the session was made for, checked when the answer is saved, and still delivering it when saving fails)
- the Structured Outputs fallback
- the MCP server, through the SDK's in-process client
- the GitHub tools: search queries, result formatting, input validation, rate-limit and other API errors

The database tests use a new SQLite file each. To run them on PostgreSQL, as CI does, create a database for them and set `TEST_DATABASE_URL`. The tests drop the app's tables, so they refuse a database whose name doesn't end with `_test`. With the Compose database ([Database](#database)):

```bash
docker compose exec db createdb -U litfinder litfinder_test
TEST_DATABASE_URL=postgresql://litfinder:litfinder@localhost:5432/litfinder_test pytest
```

## Project Structure

```
backend/
├── api_server.py          # Flask API
├── agent.py               # Function-calling research agent
├── tools.py               # Search tools: Pydantic schemas + OpenAlex implementations
├── mcp_server.py          # MCP server exposing the tools
├── github_tools.py        # Read-only GitHub issue / pull request tools for the MCP server
├── wsgi.py                # WSGI entry point for gunicorn (used by Docker)
├── llm.py                 # LLM client config, Structured Outputs helpers
├── query_processor.py     # Query analysis for pipeline search
├── literature_searcher.py # Pipeline search and publication details
├── retrieval.py           # Retrieval: semantic and keyword recall, rerankers, citation expansion
├── ranker.py              # Learned ranker: features and the linear model (ranker_model.json)
├── research_analyzer.py   # LLM analysis of publications
├── openalex_client.py     # OpenAlex API client
├── usage_limits.py        # Per-client and daily limits for public deployments
├── auth.py                # Accounts: session, CSRF, /api/me and /api/auth/*
├── library.py             # Saved papers, collections, search history and agent answers of signed-in users
├── oauth.py               # Sign-in with GitHub and Google (OAuth 2.0 with PKCE)
├── database.py            # Database connection, transactions, migrations at startup
├── models.py              # Database tables (SQLAlchemy)
├── alembic.ini            # Alembic configuration
├── migrations/            # Database migrations (Alembic)
└── .env.example           # Configuration template
web/                       # React + TypeScript frontend (Vite)
recall/                    # Recall service in Go: concurrent OpenAlex searches, rank fusion, answer memory
eval/                      # Retrieval benchmark: queries, labels, runs, results
docs/                      # Technical report and EC2 deployment guide (EN/ZH)
deploy/                    # Production setup: Caddy, compose overrides, server scripts, image smoke test
.github/workflows/ci.yml   # CI/CD: tests, image build, deployment to the server
tests/                     # Offline unit tests
config/nginx.conf          # Example Nginx config for deployment
.mcp.json                  # Registers the MCP server for Claude Code
Dockerfile, docker-compose.yml
```

## Docker

The image builds the frontend in a Node stage and bundles it with the backend and the reranker model, with CPU-only PyTorch. Keys are read from `backend/.env` at runtime and are never copied into the image.

```bash
cp backend/.env.example backend/.env           # then fill in your keys
docker compose up --build                      # web app at http://localhost:5001
docker compose --profile mcp up --build        # also the MCP server at http://localhost:8000/mcp
```

Compose also starts PostgreSQL (the `db` service, with its data in the `pgdata` volume), and the app applies its database migrations when it starts ([Database](#database)). To use a password other than `litfinder`, set `POSTGRES_PASSWORD` before the first start, using letters and digits only.

The web app runs under gunicorn (`backend/wsgi.py`). If the app fails to start, for example because the database refuses its password, the container exits and Compose restarts it. The image sets `HF_HUB_OFFLINE=1`, so it starts without contacting Hugging Face; set it to `0` if you change `RERANKER` to a model that isn't in the image. Ports are published on localhost only, because the app spends your API credits; `LITFINDER_PORT`, `LITFINDER_MCP_PORT` and `LITFINDER_DB_PORT` (PostgreSQL, 5432) change the host ports.

To use the image as an MCP server over stdio, e.g. in Claude Desktop, have the host run it with `-i`:

```json
{
  "mcpServers": {
    "litfinder": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "--env-file", "/absolute/path/to/backend/.env",
               "litfinder", "python", "backend/mcp_server.py"]
    }
  }
}
```

## Deployment

**Public server on AWS EC2.** [docs/deploy-ec2.md](docs/deploy-ec2.md) walks through a ~US$17/month setup: one t4g.small instance running the Docker Compose stack behind Caddy, which gets HTTPS certificates automatically and requires a token for `/mcp`. For a public deployment the app enforces usage limits on every endpoint that spends API credit (per client per hour and per day site-wide, HTTP 429 with `Retry-After` when exceeded), so a public link can't run up your bill.

**CI/CD.** A GitHub Actions workflow (`.github/workflows/ci.yml`) runs on every pull request and push to `main`. It checks the database migrations against the models and runs the backend tests on PostgreSQL; typechecks, lints, tests and builds the frontend; and builds the Docker image and checks that the app in it serves the frontend and the API, that the agent's event stream passes through the production Caddyfile uncompressed, one event at a time, that the agent starts no further LLM call after the client disconnects, that the app migrates a PostgreSQL database when it starts, and that with an OAuth app configured it starts a GitHub sign-in with `state` and PKCE (without contacting GitHub) and answers `401` to a visitor who asks for saved papers. After all three pass on `main`, it deploys that commit to the server over SSH and checks the live site's health endpoint. The workflow's SSH key can only run `deploy/ci-deploy.sh`, which deploys nothing but commits of `main`. Deployment is off until you set it up ([guide, section 7](docs/deploy-ec2.md#7-automatic-deployment-cicd)).

Without Docker, install gunicorn (`pip install gunicorn`; only the Docker image includes it), run the app under it bound to the loopback interface (`gunicorn --chdir backend --threads 16 --timeout 180 --graceful-timeout 30 -b 127.0.0.1:5001 wsgi:app`) and put Nginx in front of it. On a public host, also set `USAGE_LIMITS=true` (the usage limits are off by default), `TRUST_PROXY=true` (client IPs come from Nginx's `X-Forwarded-For`) and an empty `CORS_ORIGINS=` (no other site may call the API) in `backend/.env`, as `deploy/docker-compose.prod.yml` does for Docker. Flask serves the built frontend as well as the API, so Nginx proxies every path to it, with buffering and gzip turned off for the agent's event stream (`/api/agent-search/stream`); `config/nginx.conf` is an example. The frontend calls the same-origin path `/api`, so it works unchanged behind the proxy.

## Known Limitations and Roadmap

- **Foundational papers are still the weak spot.** The default finds about a third of the hand-picked canonical papers in its top 20. Semantic search returns at most 50 papers, and a paper whose OpenAlex abstract is wrong can't be ranked correctly. Next steps: a larger candidate pool from a self-hosted index, and letting an agent follow citation trails.
- **The benchmark labels come from an LLM.** Spot checks look reasonable and 147 of 159 canonical papers were judged highly relevant, but individual labels can be wrong, and 32 queries is a small set.
- **OpenAlex bills every search.** A pipeline search makes 2 requests (10 with `multi_query`); the free daily budget with an API key covers about 900 searches. Semantic search is also limited to 1 request per second. OpenAlex data has errors too: the LoRA paper is stored under the wrong title, and DDPM has another paper's abstract.
- **Agent reasons are free text.** Paper IDs are grounded, but a reason can still contain small inaccuracies.
- **Non-OpenAI providers.** The JSON-mode fallback is unit-tested but has not yet been run against a non-OpenAI provider.
- **Usage limits and the agent cap belong to one process.** The usage counters and the cap of 6 agent searches at a time live in the memory of the server process (the image runs one gunicorn process with 16 threads), so they reset when it restarts, and several processes would each count on their own (they would need shared counters, e.g. in PostgreSQL). The per-client limits go by IP address, not by account, so signing in doesn't raise them.
- **Sessions can't be ended one by one.** The session is a signed cookie that lasts 14 days from sign-in and isn't renewed, so active users sign in again every 14 days. Signing out clears it in that browser only; deleting the account ends every session of that account, and changing `SECRET_KEY` signs everyone out. Ending a single session elsewhere would need sessions stored on the server.
- **GitHub and Google sign-ins are separate accounts.** The same person signing in with both gets two libraries. Linking them would need a table of sign-in identities per user.
- **Only agent search streams its progress.** The steps a pipeline search shows while it runs advance on typical timings, not on events from the server. An agent search runs only while its page is open: leaving the page stops it, and there is no background run to come back to.

## Troubleshooting

- **Server won't start on macOS.** Port 5000 is taken by AirPlay Receiver; the default is 5001.
- **The page says "The frontend isn't built".** Build it with `npm --prefix web ci && npm --prefix web run build`, or use the Vite dev server at http://localhost:5173. If it is built, remove any `STATIC_FOLDER` line from `backend/.env`, which points Flask at another folder; the warning in the server log at startup names the folder it looked in.
- **Searches fail with "rate-limited".** Add `OPENALEX_API_KEY` to `backend/.env`.
- **"OpenAlex daily request budget exhausted".** The free daily budget is used up; the message says when it resets.
- **The first start is slow.** The server loads the reranker at startup, and the first time it downloads the model (about 90 MB) from Hugging Face.
- **Search returns 502.** The `message` field contains the LLM or OpenAlex error. Common causes are an invalid key (`invalid_api_key`) and exhausted credits (`insufficient_quota`).
- **A reasoning model (o-series, gpt-5) errors on `temperature`.** Use a model that accepts it, e.g. `gpt-4o` or `gpt-4.1`.
- **Agent steps appear all at once, when the answer arrives.** Something between the browser and Flask is buffering or compressing the event stream. Behind Nginx, use the `/api/agent-search/stream` location in `config/nginx.conf` (no buffering, no gzip); behind Caddy, keep the `@compressible` matcher in `deploy/Caddyfile`. To check, run the `curl -N` command under [Agent Search](#agent-search-function-calling) against the proxy's address instead of port 5001, with `-i --compressed` added so that it asks for compression as a browser does: the headers should show no `content-encoding`, and the events should arrive one by one, not all at the end. It runs one real agent search; [step 5 of the deployment guide](docs/deploy-ec2.md#5-check-it) has the same check for the production setup.
- **Sign-in ends with "The provider didn't confirm your sign-in" (`auth_error=provider`).** GitHub or Google refused the code or the profile request, usually because the client secret doesn't belong to the client id; the server log has the provider's error code. If the provider shows an error page about the redirect URI instead, the OAuth app's callback URL isn't exactly `{PUBLIC_URL}/api/auth/<provider>/callback`. GitHub may not show one: it can send the browser to the callback URL it has on file instead, so a sign-in you didn't cancel ends at another address or with an error such as "Sign-in was cancelled"; check the same setting.
- **Sign-in always ends with "Sign-in took too long or was started in another tab", or saving fails with "This request came from another site." (`403`, `code: "csrf"`).** The app is open at another address than `PUBLIC_URL`, e.g. `127.0.0.1` instead of `localhost`, or port 5001 while `PUBLIC_URL` is http://localhost:5173. A sign-in has to start on `PUBLIC_URL`'s host, and the session cookie is shared by every port of a host while signed-in writes must come from `PUBLIC_URL`'s origin. Open the app at `PUBLIC_URL`.
- **The health check answers 503 with `checks.db.status: "error"`, or the app exits at startup with a database error.** The database at `DATABASE_URL` doesn't answer, or refuses the user or password; the server log has the reason. With Docker Compose, check `docker compose logs db`; a `POSTGRES_PASSWORD` changed after the `pgdata` volume was created doesn't change the database's password.

## Acknowledgments

- [OpenAlex](https://openalex.org) for the open scholarly catalog
- The [Model Context Protocol](https://modelcontextprotocol.io) Python SDK
