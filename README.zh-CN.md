# LitFinder

[English](README.md) | **简体中文**

[![CI/CD](https://github.com/LynnUoE/LitFinder/actions/workflows/ci.yml/badge.svg)](https://github.com/LynnUoE/LitFinder/actions/workflows/ci.yml)

LitFinder 是一个基于大语言模型的学术文献检索系统。用自然语言描述你要找的内容，比如 *"检测 LLM 输出幻觉的方法，特别是基于检索的方法"*，它会在 [OpenAlex](https://openalex.org)（收录 3 亿多篇学术作品的开放目录）中找到相关论文和研究者。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/figures/home-dark.png">
  <img alt="LitFinder 首页：标题“Find the papers that actually matter”，下方是带 Search/Agent 切换和 Filters 按钮的搜索框，再往下是五个示例查询。" src="docs/figures/home-light.png">
</picture>

这个项目最初是我在爱丁堡大学（School of Informatics）的本科毕业设计，之后加入了 LLM 工具调用相关的能力：

- **流水线检索**：OpenAlex **语义搜索**按意思找论文，**引文扩展**补上它们引用的奠基性论文，再用 **cross-encoder reranker** 按与需求的相关度排序。LLM 会先用 **Structured Outputs**（Pydantic schema 约束输出）阅读需求，识别日期范围等限制条件。
- **评测**：一个包含 32 个查询、带分级相关度标签的评测集，用来衡量每一种检索方案。和原始设计相比，现在的方案把 nDCG@10 从 0.55 提高到 0.95，每次检索的 OpenAlex 请求也从 10 次降到 2 次（[结果](#检索与评测)，[技术报告](docs/report.zh-CN.md)）。
- **Agent 检索**：LLM 通过 **function calling** 自己规划检索过程。它从 4 个工具中选择调用，并行执行多个聚焦的检索，阅读摘要，最后返回排好序、经过 grounding 校验的答案，每篇论文都附有推荐理由。
- **MCP server**：同一套工具通过 **Model Context Protocol** 对外提供，Claude Code、Claude Desktop 或任何 MCP 宿主程序都可以直接用来检索文献。它还把宿主程序的 Agent 连接到 **GitHub**，提供读取仓库 issue 和 pull request 的只读工具。
- **Go 召回服务**（可选）：召回阶段另有一个用 Go 写的小服务，它同时发出一次检索的所有 OpenAlex 请求，融合结果，并记住最近的回答。它的输出与 Python 代码相同，Python 代码保留为后备（[详情](#召回服务go)）。
- **不绑定服务商**：通过 `LLM_BASE_URL` / `LLM_MODEL` 可以使用 OpenAI，或任何兼容 OpenAI 接口的服务（例如火山方舟）。
- **Web 应用**：用 Vite 构建的 React + TypeScript 单页应用，由 Flask 托管。Agent 模式下，每次工具调用都会实时推送到页面上（Server-Sent Events），同时显示它找到的内容和累计的 token 用量。界面有亮色和暗色两套主题，并适配手机宽度。
- **账号**：可选用 GitHub 或 Google 登录，把收藏的论文、收藏夹、检索历史和以往的 Agent 结果保存在 PostgreSQL 中；检索从不需要账号。

## 架构

```mermaid
flowchart LR
    SPA["React 应用<br/>(Vite + TypeScript)"]
    subgraph Backend [Flask 后端]
        Pipeline["查询处理器<br/>(Structured Outputs)"]
        Searcher["检索<br/>语义搜索 → 引文扩展<br/>→ cross-encoder 重排"]
        Agent["研究 Agent<br/>(function calling 循环)"]
        Auth["auth.py<br/>(OAuth、会话、CSRF)"]
        Library["library.py<br/>(收藏、收藏夹、历史)"]
        MCP[mcp_server.py]
        Tools["tools.py<br/>search_papers, get_paper<br/>search_authors, get_author_papers"]
    end
    SPA -->|/api/search| Pipeline
    SPA -->|"/api/agent-search/stream (SSE)"| Agent
    SPA -->|"/api/saved, /api/collections,<br/>/api/history, /api/agent-runs"| Library
    SPA -->|"/api/auth/*, /api/me"| Auth
    Host["MCP 宿主<br/>(Claude Code / Desktop)"] -->|stdio 或 HTTP| MCP
    Pipeline --> Searcher
    Agent --> Tools
    Pipeline -.->|"历史（已登录）"| Library
    Agent -.->|"结果（已登录）"| Library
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

`tools.py` 是检索工具唯一的实现：Agent 通过 function calling 调用它，MCP server 把它提供给外部宿主程序。

Flask 以同源方式同时提供 React 应用（构建结果在 `web/dist`）和 API。前端用 `fetch` 发送 POST 请求来读取 Agent 的事件流，而不是用 `EventSource`：这样请求体就是与 `/api/agent-search` 相同的 JSON，流开始之前的错误会以带状态码的 JSON 返回，也不会自动重连、再开始一次运行并白白付费。

账号是可选的：没有 `DATABASE_URL` 和 OAuth 应用时，后端就是一个无状态的检索服务，Web 应用把收藏的论文和最近的检索保存在浏览器中。配置了它们和 `SECRET_KEY` 之后，`auth.py` 负责 GitHub 或 Google 登录，`library.py` 把每个登录用户收藏的论文、收藏夹、检索历史和 Agent 结果保存在 PostgreSQL 中（[账号](#账号)）。

## 快速开始

需要 Python 3.12+、Node 22.13+、一个 OpenAI（或兼容 OpenAI 接口的服务）API key。最好再申请一个免费的 [OpenAlex API key](https://openalex.org)，可以避开 OpenAlex 对匿名请求的限流。

```bash
git clone https://github.com/LynnUoE/LitFinder.git
cd LitFinder
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
npm --prefix web ci && npm --prefix web run build
cp backend/.env.example backend/.env     # 然后填入你的 key
python backend/api_server.py
```

打开 http://localhost:5001 ，用自然语言描述你要找的内容；把搜索框从 **Search** 切换到 **Agent** 即可体验 Agent 检索。Flask 同时提供构建好的前端（`web/dist`）和 API，本地运行不需要其他服务器。开发界面时，在 Flask 服务器之外再运行 `npm --prefix web run dev`，然后打开 http://localhost:5173 ：每次修改都会自动刷新，`/api` 请求会被代理到 http://127.0.0.1:5001 上的 Flask。要使用本机其他端口上的后端，设置 `API_TARGET`，例如 `API_TARGET=http://127.0.0.1:5002 npm --prefix web run dev`。

检索永远不需要账号。GitHub 或 Google 登录是可选功能，默认关闭；要开启它，先启动数据库（`docker compose up -d db`），再设置 `DATABASE_URL`、`SECRET_KEY`、`PUBLIC_URL`，以及至少一个 OAuth 应用的 id 和 secret（[账号](#账号)）。

### 配置

在 `backend/.env` 中设置：

| 变量 | 默认值 | 作用 |
|---|---|---|
| `OPENAI_API_KEY` | 必填 | LLM API key（未设置 `LLM_API_KEY` 时使用） |
| `LLM_MODEL` | `gpt-4o` | 阅读笔记使用的对话模型，或服务商的模型 / 接入点 ID。需要支持 tool calling 和 `temperature` 参数 |
| `QUERY_LLM_MODEL` | `gpt-4o-mini` | 流水线检索中查询分析使用的模型（使用其他服务商时默认沿用 `LLM_MODEL`） |
| `AGENT_LLM_MODEL` | `gpt-4o-mini` | Agent 检索使用的模型（使用其他服务商时默认沿用 `LLM_MODEL`） |
| `LLM_BASE_URL` | OpenAI | 兼容 OpenAI 接口的服务商地址，例如 `https://ark.cn-beijing.volces.com/api/v3` |
| `LLM_API_KEY` | `OPENAI_API_KEY` | `LLM_BASE_URL` 对应服务商的 key |
| `AGENT_MAX_STEPS` | `6` | 每次 Agent 检索最多调用 LLM 的次数 |
| `RETRIEVAL_STRATEGY` | `semantic` | `semantic`（语义搜索 + 引文扩展）、`multi_query`（聚焦的关键词检索）或 `single_query`（原始流水线，保留作为基线） |
| `RERANKER` | `cross-encoder` | `none`、`embedding[:模型]` 或 `cross-encoder[:Hugging Face 模型]`；默认模型是 `cross-encoder/ms-marco-MiniLM-L-6-v2` |
| `RERANK_CITATION_WEIGHT` | 按策略 | 最终得分中引用数先验的权重（`semantic` 为 0.2，`multi_query` 为 0.1） |
| `RECALL_SERVICE_URL` | 未设置 | [召回服务](#召回服务go)的地址，例如 `http://recall:8090`；未设置时由后端自己发出召回检索 |
| `RANKER` | `blend` | 最终排序的方式：`blend`（reranker 得分与引用数先验加权）或 `learned`（用评测集标签训练的线性模型，需要 reranker） |
| `CITATION_EXPANSION` | 按策略 | 把排名靠前的结果共同引用的论文也加入重排（`semantic` 默认开启） |
| `SEMANTIC_RECALL` | `false` | 仅用于 `multi_query`：额外对完整需求做一次语义检索 |
| `AGENT_RERANK` | `false` | 用 `RERANKER` 重排 Agent 的 `search_papers` 结果 |
| `OPENALEX_API_KEY` | 无 | OpenAlex API key（建议设置） |
| `RESEARCHER_EMAIL` | `research@example.com` | 发给 OpenAlex 的联系邮箱 |
| `STATIC_FOLDER` | `../web/dist` | Flask 提供的前端构建目录，相对于 `backend/` |
| `DATABASE_URL` | 无 | PostgreSQL 连接地址，例如 `postgresql://litfinder:litfinder@localhost:5432/litfinder`；可选（[数据库](#数据库)）。Docker Compose 会自动设置 |
| `SECRET_KEY` | 无 | 为会话 cookie 签名。开启登录时必填，至少 32 个字符（[账号](#账号)） |
| `PUBLIC_URL` | `http://localhost:5001` | 你在浏览器中打开应用的地址，格式为 `scheme://host[:port]`，不带路径：OAuth 回调地址是 `{PUBLIC_URL}/api/auth/<provider>/callback`，登录用户的写操作也必须来自这个源。使用 Vite 开发服务器时为 `http://localhost:5173`；只有 localhost 允许用 `http`。生产环境的 compose 文件会自动设置 |
| `GITHUB_OAUTH_CLIENT_ID`、`GITHUB_OAUTH_CLIENT_SECRET` | 无 | 用于 GitHub 登录的 GitHub OAuth App。与 MCP 工具使用的 `GITHUB_TOKEN`、`GITHUB_REPO` 无关 |
| `GOOGLE_OAUTH_CLIENT_ID`、`GOOGLE_OAUTH_CLIENT_SECRET` | 无 | 用于 Google 登录的 Google OAuth 客户端，类型为“Web 应用” |
| `PORT` | `5001` | API 端口（macOS 的隔空播放接收器占用了 5000） |

### 数据库

数据库是可选的：不设置 `DATABASE_URL` 时服务器不保存任何数据，检索功能完全一样。设置后，应用启动时会把数据库的表结构更新到最新版本，健康检查也会检查数据库能否响应。Docker Compose 运行的是 PostgreSQL 17。

- **Docker Compose** 以 `db` 服务运行 PostgreSQL，数据保存在 `pgdata` 卷中，并为应用设置好 `DATABASE_URL`。密码取自 shell（或 `--env-file`）中的 `POSTGRES_PASSWORD`，未设置时为 `litfinder`。密码只能用字母和数字，因为它会写进连接地址；它在第一次创建数据卷时生效。数据库只在本机监听，地址为 `127.0.0.1:5432`（可以用 `LITFINDER_DB_PORT` 修改端口）；生产环境的 compose 文件不发布这个端口。
- **使用开发服务器时**（`python backend/api_server.py`），只启动数据库，再在 `backend/.env` 中设置 `DATABASE_URL`。也可以使用其他任何 PostgreSQL 服务器。`postgres://` 和 `postgresql://` 开头的地址使用 psycopg 3 驱动。

  ```bash
  docker compose up -d db
  # 写入 backend/.env：
  DATABASE_URL=postgresql://litfinder:litfinder@localhost:5432/litfinder
  ```

**数据表**（`backend/models.py`）：`users`（每个 GitHub 或 Google 身份一行）、`saved_papers`（每篇都带一份论文详情的副本）、`collections` 和 `collection_papers`、`search_history`，以及 `agent_runs`（一次成功的 Agent 检索结果，挂在对应的历史记录下）。每一行都属于某个用户，删除用户时一并删除；`collection_papers` 的两个外键都包含用户，所以收藏夹只能收录其主人收藏的论文。

**迁移**（`backend/migrations/`，Alembic）。应用启动时执行尚未执行的迁移，全部放在一个事务里，并持有 PostgreSQL advisory lock，同时启动的多个进程会依次执行；迁移失败时回滚，应用不会启动。修改表结构时，先改 `backend/models.py`，再对一个处于当前版本的数据库生成新的迁移并检查：autogenerate 检测不到 CHECK 约束，需要照着模型里的写法手动补上。

```bash
export DATABASE_URL=postgresql://litfinder:litfinder@localhost:5432/litfinder
alembic -c backend/alembic.ini upgrade head
alembic -c backend/alembic.ini revision --autogenerate --rev-id 0002 -m "describe the change"
alembic -c backend/alembic.ini upgrade head && alembic -c backend/alembic.ini check   # 不再有差异
```

**健康检查。** `GET /api/health_check` 在 `checks.db` 中报告数据库状态：`{"status": "ok"}`；未设置 `DATABASE_URL` 时为 `{"status": "not_configured"}`；连不上时为 `{"status": "error", "message": "The database is unreachable"}`，此时接口返回 `503` 和 `"status": "unhealthy"`。它最多每 10 秒查询一次数据库，连接 2 秒无响应即放弃；出错原因只写入服务器日志，日志中不会出现密码。应用发出的查询超过 5 秒会被终止（`statement_timeout`），迁移不受此限制。

### 账号

登录是可选的：不登录也能正常使用检索、Agent 检索和论文页面。配置了数据库、`SECRET_KEY` 和至少一个 OAuth 应用后，服务器支持用 GitHub 或 Google 登录，`GET /api/me` 告诉前端能否登录、当前登录的是谁，以及该用户的 CSRF token。登录用户收藏的论文、收藏夹、检索历史和 Agent 结果保存在数据库中，通过收藏与历史接口读写（[API](#api)）。没有这些配置时，`/api/me` 返回 `"accounts_enabled": false`，服务器不保存任何账号数据。

**在 Web 应用中。** 服务器没有开启登录时，应用就是一个无状态的检索工具：收藏的论文和最近的检索保存在浏览器中。开启登录后，页头会出现 **Sign in** 按钮，登录之后：

- 论文上的书签会把论文收藏到账号里，换个浏览器也能看到。操作会立即显示，服务器拒绝时会撤销并给出提示。**Saved** 页面列出账号收藏的论文；在新标签页打开收藏的论文时，加载详细信息期间会显示保存的副本。
- **Collections**（收藏夹）用来给收藏的论文分组（例如论文每一章一个）；在检索结果和 Saved 页面的论文上点 **Collections** 按钮即可加入，论文尚未收藏时会先收藏。收藏夹可以整体复制为引用格式或 BibTeX。
- **History**（历史）列出你的检索。流水线检索会带着原来的过滤条件重新打开，Agent 检索会打开保存的结果而不再运行 Agent（**Run again** 会重新运行）。首页的最近检索也来自历史。
- 登录前保存在浏览器中的论文，登录后会提示导入账号。只有账号里已经有的论文才会从浏览器中移除；账号收不下的论文（没有 id 的论文，或超过 2,000 篇上限的论文）会留在浏览器中，Saved 页面会提供添加或移除它们的选项。
- 未登录的访客仍可以查看、导出和移除之前保存在浏览器中的论文。收藏新论文时会提示先登录，登录后立即收藏这篇论文。
- 会话自登录起 14 天有效。会话结束后，页面会在原处显示为未登录状态，并提供重新登录的入口。在另一个标签页重新登录后，已打开的页面会在下一次保存改动时接上新的会话；如果那个标签页登录的是另一个账号，页面会切换到那个账号，而这次改动不会保存。

**登录流程。** `/api/auth/<github|google>/login` 带着随机的 `state` 和 PKCE challenge（S256）把浏览器重定向到服务商，两者都与这个浏览器的会话 cookie 绑定；服务商再把浏览器送回 `/api/auth/<provider>/callback`。随后服务器用 client secret 和 PKCE verifier 兑换授权码，读取一次用户的公开资料，然后丢弃服务商的 token。GitHub 不申请任何 scope（只读公开资料），Google 只申请 `openid profile`；不申请邮箱。

- **保存的内容：** 服务商、服务商为该账号分配的 id、显示名称、GitHub 用户名、头像地址（只保留 GitHub 或 Google 头像域名下的地址），以及注册和最近登录时间；还有该用户收藏的论文（每篇附一份论文信息的副本）、收藏夹、检索记录（查询、过滤条件和结果数）和成功的 Agent 结果。**不保存：** 邮箱、密码、服务商的 token、IP 地址、未登录访客的检索，以及失败或被取消的 Agent 检索。
- **GitHub 登录和 Google 登录是两个独立的账号**，即使是同一个人也不会合并；账号从不按邮箱关联。
- **会话**使用 Flask 的签名 cookie，登录后 14 天内有效。cookie 中保存用户 id，以及以 `SECRET_KEY` 为密钥对登录身份计算出的哈希。服务器会用这两项核对账号，所以会话只会登录创建它的那个账号，即使这个 id 后来属于另一个账号（例如恢复数据库备份之后）。cookie 中还保存登录的时间，14 天从这时算起，所以之后再次写入的 cookie（例如又发起一次登录时）也不会因此延长有效期。从未发起登录的访客不会收到 cookie。cookie 的名称和属性取决于 `PUBLIC_URL`：

  | `PUBLIC_URL` | Cookie | 属性 |
  |---|---|---|
  | `http://localhost:…`（开发环境） | `litfinder_session` | `HttpOnly; SameSite=Lax; Path=/` |
  | `https://…`（生产环境） | `__Host-litfinder_session` | `Secure; HttpOnly; SameSite=Lax; Path=/`，不设 `Domain` |

  带 `__Host-` 前缀时，浏览器只接受来自这个主机、经由 https 设置的该 cookie，所以其他主机（比如另一个 `*.sslip.io` 域名）无法设置它。使用 `SameSite=Lax`（而不是 `Strict`），cookie 才能随服务商的重定向一起回来。
- **登录用户的写操作**（`POST /api/auth/logout`、`DELETE /api/me`，以及收藏与历史接口的 `POST`、`PUT`、`PATCH` 和 `DELETE` 请求）需要在 `X-CSRF-Token` 头中带上 `/api/me` 返回的 `csrf_token`；浏览器发送的 `Origin` 与 `PUBLIC_URL` 的源不一致时会被拒绝（`403`，`code: "csrf"`）。
- **`DELETE /api/me`** 删除账号及其保存的全部数据。退出登录只清除当前浏览器的会话；更换 `SECRET_KEY` 会让所有人退出登录。
- 登录失败时，浏览器会回到 `/?auth_error=<原因>`：`expired`（这个浏览器没有发起过登录，或登录超过了 10 分钟）、`state`（`state` 不匹配，例如在另一个标签页又发起了一次登录）、`denied`（在服务商处取消）、`provider`（服务商拒绝了授权码或资料请求，例如 client secret 不对；服务器日志里有服务商返回的错误码）或 `unavailable`（登录未开启，或数据库不可用）。回调地址与 OAuth 应用登记的不一致时，Google 会在自己的页面上报错；GitHub 也可能这样报错，或者改为把浏览器送到 OAuth 应用登记的回调地址（见[常见问题](#常见问题)）。

**配置步骤。** 登录需要你自己在 GitHub 和 Google 创建 OAuth 应用；配置一个服务商就够了。

1. 启动数据库并设置 `DATABASE_URL`（[数据库](#数据库)）；Docker Compose 会自动设置。
2. 在 `backend/.env` 中设置 `SECRET_KEY`（`python -c "import secrets; print(secrets.token_hex(32))"`）和 `PUBLIC_URL`：使用 Vite 开发服务器时为 `http://localhost:5173`（它也会把回调请求代理给 Flask），只用 Flask 或 `docker compose up` 时为 `http://localhost:5001`。务必用这个地址打开应用：cookie 属于这个主机，从 `127.0.0.1` 发起、在 `localhost` 结束的登录会以 `auth_error=expired` 失败。
3. **GitHub：** 打开 [github.com/settings/developers](https://github.com/settings/developers) → OAuth Apps → New OAuth App。一个 OAuth App 只能登记一个回调地址，所以要建两个：开发用的，主页填 `http://localhost:5173`，回调地址填 `http://localhost:5173/api/auth/github/callback`（如果你的 `PUBLIC_URL` 是 5001 就换成 `5001`）；生产用的，分别填 `https://YOUR_SITE` 和 `https://YOUR_SITE/api/auth/github/callback`。生成 client secret，把开发用应用的 id 和 secret 填入 `GITHUB_OAUTH_CLIENT_ID` 和 `GITHUB_OAUTH_CLIENT_SECRET`。
4. **Google：** 在 Google Cloud 控制台配置 OAuth 同意屏幕（用户类型选“外部”，scope 选 `openid` 和 `profile`），再创建一个类型为“Web 应用”的 OAuth 客户端 ID。一个客户端可以登记多个重定向 URI，所以把 `http://localhost:5173/api/auth/google/callback` 和 `https://YOUR_SITE/api/auth/google/callback` 都加上（不用 Vite 登录的话再加 `http://localhost:5001/api/auth/google/callback`）。把它的 id 和 secret 填入 `GOOGLE_OAUTH_CLIENT_ID` 和 `GOOGLE_OAUTH_CLIENT_SECRET`。同意屏幕处于测试状态时，只有你添加的测试用户能登录。
5. 重启服务器。`curl http://localhost:5001/api/me` 应显示 `"accounts_enabled": true` 和你配置的服务商；在 `PUBLIC_URL` 打开应用，点页头的 **Sign in** 即可登录，登录后回到原来的页面（如果该页面的地址超过 512 个字符，则回到首页；只有长达几百个字符的检索才会如此）。

服务器启动时会检查这些配置，配置互相矛盾时拒绝启动并给出明确的提示，例如配置了服务商却没有 `DATABASE_URL`、`SECRET_KEY` 不足 32 个字符、client id 和 secret 只填了一个，或 `PUBLIC_URL` 带了路径。没有配置 OAuth 应用时登录是关闭的，只会拒绝 id 和 secret 只填了一个的情况。生产服务器的配置见[部署指南](docs/deploy-ec2.zh-CN.md#登录可选)：在那里 compose 文件会把 `PUBLIC_URL` 设为 `https://SITE_ADDRESS`。

## 检索与评测

### 流水线检索如何找到论文

原来的流水线把 LLM 抽取出的所有词拼成一个很长的查询，经常超过 50 个词。OpenAlex 的关键词检索几乎要求每个词都匹配上，所以这种查询返回的结果很少，有时一篇都没有：比如"speculative decoding for LLM inference"就检索不到任何论文。现在的默认流程如下（`RETRIEVAL_STRATEGY=semantic`，代码在 `backend/retrieval.py`）：

1. **语义搜索。** 用户的完整需求交给 OpenAlex 的语义搜索。它在整个 OpenAlex 中按意思匹配标题和摘要，用词不同的论文也能找到。每次最多返回 50 篇，大多是和话题高度吻合的较新论文。
2. **引文扩展。** 奠基性论文很少出现在这些结果里，但这些结果会引用它们。把被多篇高分结果共同引用的论文用一次很便宜的请求取回来，也就是研究者平时手动做的"顺藤摸瓜"。
3. **重排。** 用 cross-encoder（`ms-marco-MiniLM-L-6-v2`，2200 万参数，本地运行）把每篇候选论文的标题和摘要与需求放在一起打分。最终得分由 80% 的相关度分数和 20% 的对数引用数先验组成。

LLM（默认是 `gpt-4o-mini`）仍然会先阅读需求，识别"since 2023"之类的限制条件。每次检索只需 2 次 OpenAlex 请求，约 0.0011 美元，每天的免费额度大约可以支持 900 次检索；LLM 的费用约为每次 0.0003 美元。

之前的关键词方案仍然可以用 `RETRIEVAL_STRATEGY=multi_query` 启用：LLM 写出 3-5 个聚焦检索式，每个检索式分别做一次按相关度排序的全文检索和一次按引用数排序的标题/摘要检索，合并得到约 180 篇候选论文后用同样的方式重排。每次检索需要 10 次请求。

### 召回服务（Go）

`recall/` 把流水线检索的第一阶段做成了一个独立的服务，用 Go 编写。它接收一次召回的参数（关键词检索式、语义检索的文本、年份和引用数过滤条件），同时发出所有 OpenAlex 检索，用倒数排名融合（RRF）合并结果，再按融合后的顺序返回去重后的论文。之后仍由后端重排。

- **输出与 Python 代码一致。** `retrieval.recall` 留在后端作为后备，所以两者必须一致。一份由 Python 计算的夹具（339 个标题和一个融合排序）由两边的测试共同检查。对着同一个模拟的 OpenAlex，两者在六种不同形状的请求上返回了完全相同的论文和得分。论文数据按 OpenAlex 返回的字节原样透传。
- **它带来了什么。** 它会把 OpenAlex 的回答记住 15 分钟，重复的检索不会再消耗每日额度。调用方断开连接或超过 60 秒时，还在进行的检索会被取消。镜像是一个 10 MB 的静态二进制文件。
- **可选，而且挂了也不影响检索。** 设置 `RECALL_SERVICE_URL` 即可启用。没有设置或服务连不上时，后端自己发出这些检索，并记录一条警告。
- **没有对真实的 OpenAlex 做过测量。** 它的测试和检查用的都是模拟服务，所以没有延迟对比；Python 代码本来也是用多个线程并行检索的。

```bash
docker compose --profile recall up -d --build   # 并在 backend/.env 中设置 RECALL_SERVICE_URL=http://recall:8090
cd recall && go test -race ./...                # 它的测试（Go 1.26）
```

这个服务没有认证，也不在主机上开放端口：只有 web 容器能访问它。它记住的回答只存在于单个进程的内存里。

### 评测

`eval/` 目录是评测集，详细说明见 [eval/README.md](eval/README.md)：

- **查询**：32 个研究需求，覆盖机器学习、生物、医学、材料、气候和社会科学。
- **代表作**：手工挑选的 159 篇奠基性论文，每个查询 4-5 篇。
- **相关度标签**：由 `gpt-4.1` 打出的 3,994 条分级标签，覆盖所有系统返回的前 20 篇论文。

部分系统的结果（完整表格见 [eval/results.md](eval/results.md)；[技术报告](docs/report.zh-CN.md)逐一介绍了每个实验）：

| 系统 | nDCG@10 | Recall@20 | 代表作 R@20 | 延迟中位数 | OpenAlex 请求数 |
|---|---|---|---|---|---|
| 原始流水线（一个长查询） | 0.550 | 0.095 | 0.006 | 4.5 s | 1 |
| 关键词检索式，不重排 | 0.731 | 0.143 | 0.370 | 5.5 s | 10 |
| 关键词检索式 + MiniLM | 0.924 | 0.225 | 0.234 | 6.1 s | 10 |
| 关键词检索式 + MiniLM + 10% 引用先验（`multi_query`） | 0.893 | 0.212 | 0.391 | 6.1 s | 10 |
| … + 一路语义检索（`SEMANTIC_RECALL=true`） | 0.898 | 0.219 | 0.397 | 6.4 s | 11 |
| 只用语义搜索，按 OpenAlex 的顺序 | 0.950 | 0.244 | 0.106 | 3.9 s | 1 |
| 语义搜索 + MiniLM + 10% 引用先验 | 0.969 | 0.246 | 0.106 | 4.1 s | 1 |
| **语义搜索 + 引文扩展 + MiniLM + 20% 引用先验（默认）** | **0.947** | **0.244** | **0.341** | **4.9 s** | **2** |
| Agent 检索（gpt-4o-mini，默认） | 0.601 | 0.057 | 0.275 | 6.5 s | ≤5 |

从数据中可以看出：

- **重排挽救了关键词流水线。** 只用聚焦的关键词检索式也有帮助，但重排把 nDCG@10 从 0.55 提高到 0.92（p < 0.001，配对随机化检验）。
- **语义搜索找话题相关论文的能力超过任何关键词方案。** 单独使用、保持 OpenAlex 返回的顺序，nDCG@10 就有 0.95，而且只需 1 次请求，关键词方案要 10 次。
- **话题相关性和奠基性论文之间存在取舍。** 语义搜索只返回了 159 篇代表作中的 19 篇；方案越贴近话题，DDPM 这样的里程碑论文就越容易被措辞更贴近需求的新论文挤出去。引文扩展加上 20% 的引用先验，把代表作召回率从 0.11 拉回到 0.34。
- **默认方案是最好的平衡。** 和加了语义检索的关键词流水线相比，它的 nDCG@10 更高（0.947 对 0.898，p = 0.02），Recall@20 也更高（p < 0.001），代表作召回率相近（0.34 对 0.40，p = 0.36），快 1.5 秒，OpenAlex 费用只有十分之一。
- **小模型就够用。** MiniLM（2200 万参数）和 bge-reranker-v2-m3（5.68 亿参数）的得分没有显著差异（p = 0.27），延迟却只有后者的三分之一。OpenAI embedding 的得分也差不多，但每次检索要多调用一次 API。
- **不是每个想法都有效。** 引文扩展对关键词流水线没有作用，因为它的候选论文里本来就有经典论文。对 Agent 的工具结果做重排能提高它的 nDCG（0.63 → 0.71，p = 0.03），但它的代表作召回率会从 0.25 降到 0.15，所以默认关闭。
- **手调的加权可以换成学习出来的排序模型。** 设置 `RANKER=learned` 后，重排后的候选论文由一个线性模型排序，模型用评测集的标签训练，共 11 个特征，包括 reranker 得分、引用数、发表年限，以及有多少篇其他候选论文引用了它。在关键词加语义的融合候选池上做留一查询评测，它的 nDCG@10 为 0.930，经典论文召回率为 0.442。手调加权在默认权重下是 0.898 和 0.397（p = 0.06 和 0.14），权重 0.2 时是 0.880 和 0.417（nDCG@10 的 p = 0.008）。在语义候选池上两者没有差别（0.953 对 0.963，p = 0.34），而且模型还没有在引文扩展下测过，所以默认仍然是手调加权（[eval/ranker.md](eval/ranker.md)）。
- **Agent 在这些指标上得分较低，这是由它的设计决定的。** 它大约调用 2 次工具，推荐 5-6 篇论文，而这些指标奖励的是完整的前 10 / 前 20 篇结果。Agent 的优势在于推荐理由、推荐研究者、处理多部分问题，这些指标衡量不到。

**更便宜的 LLM。** 在默认流程里，LLM 只负责识别日期范围等限制条件，所以小模型就够用。下面三个模型都正确识别出了"since 2023"，检索结果相同，微小差异属于随机误差：

| 查询分析模型 | nDCG@10 | 代表作 R@20 | 每次检索的 LLM 费用 |
|---|---|---|---|
| gpt-4o | 0.947 | 0.341 | 约 0.0046 美元（按相同提示词估算） |
| gpt-4.1-mini | 0.949 | 0.347 | 0.00077 美元 |
| **gpt-4o-mini（默认）** | **0.949** | **0.347** | **0.00028 美元** |

Agent 的情况则不同：每一步检索都由它规划，模型能力的影响很大。第一轮用便宜模型评测时，暴露出了检索工具的一个陷阱。gpt-4o-mini 会自行添加用户没有要求的日期和引用数过滤条件，还会按"最新"排序；而当时按日期或引用数排序的检索匹配的是全文，于是返回的是正文里碰巧提到这些词的新论文（比如检索扩散模型时出现了品牌设计、电池材料的论文），模型还会给它们编出看似合理的推荐理由。现在非相关度排序只匹配标题和摘要，系统提示词也禁止添加用户没要求的过滤条件、禁止推荐跑题的论文：

| Agent 模型 | 修复前 → 修复后 nDCG@10 | 修复后代表作 R@20 | 每次检索费用 | 延迟 |
|---|---|---|---|---|
| gpt-4o | 0.625 → 0.604（不显著） | 0.269 | 0.027 美元 | 12.2 s |
| gpt-4.1-mini | 0.515 → 0.532（不显著） | 0.206 | 0.0050 美元 | 5.6 s |
| **gpt-4o-mini（默认）** | 0.200 → 0.557（p < 0.001） | 0.269 | 0.0021 美元 | 6.3 s |

修复后，gpt-4o-mini 已经接近 gpt-4o（nDCG@10 0.557 对 0.604，p = 0.085）。每个 Agent 又跑了第二轮，结果表明这个差距在两次运行的正常波动之内：gpt-4o 自己第二轮只有 0.549，两轮平均下来两个模型分别是 0.577 和 0.567（p = 0.62）。第二轮还保存了每篇推荐论文的理由，由 gpt-4.1 逐条对照论文摘要检查（[eval/faithfulness.py](eval/faithfulness.py)）：

| Agent 模型 | 理由完全有摘要依据 | 无据 | 每次检索的 LLM 费用 |
|---|---|---|---|
| gpt-4o | 95% | 2% | 0.024 美元 |
| gpt-4.1-mini | 91% | 4% | 0.0055 美元 |
| **gpt-4o-mini（默认）** | **94%** | **3%** | **0.0021 美元** |

因此 Agent 现在默认使用 gpt-4o-mini（`AGENT_LLM_MODEL`），费用只有 1/11，延迟减半。gpt-4.1-mini 显著不如 gpt-4o（两轮平均 p = 0.035）。

最严重的一类错误是复述摘要中先引用、后被反驳的说法，三个模型在同一篇论文上都犯了。原因出在检索工具上：它只给模型看每篇摘要的前 600 个字符，96% 的摘要都被截断，经常正好截在论文自己的结论之前。修复分两部分：

- **更长的摘要和约束理由的提示词。** 检索结果最多显示 1500 个字符（67% 的摘要能完整显示），提示词要求描述论文自己的发现，而不是摘要里引用的前人工作。
- **标题核对。** 最终答案里每篇论文先写标题，再写 ID 和理由。上下文变长后，gpt-4o-mini 曾把三条理由挂到了错误的论文上；先写标题后这种情况没有再出现。另外，如果标题和 ID 对不上，理由会改挂到标题对应的论文上，找不到就丢弃。

两项改动之后，gpt-4o-mini 版 Agent 两类错误都没有再出现，94% 的理由完全有据，nDCG@10 为 0.601，token 用量多约 20%。详见[技术报告](docs/report.zh-CN.md#37-agent-的推荐理由是否忠于论文)。

运行 `python eval/run_eval.py` 可以重跑评测；`python eval/train_ranker.py` 可以离线重新训练排序模型。

## Agent 检索（Function Calling）

`POST /api/agent-search` 不走固定流程，而是让模型自己决定调用哪些工具。

1. **工具即 schema。** 每个工具的参数是一个 Pydantic 模型，自动生成 strict 模式的 JSON Schema（`additionalProperties: false`；所有字段必填，可选字段允许为 null）。4 个工具分别是 `search_papers`、`get_paper`、`search_authors` 和 `get_author_papers`。
2. **Tool calling 循环。** 模型返回 tool call 时，服务端并行执行这些调用。先把 assistant 的 `tool_calls` 消息追加到对话中，再为每个 `tool_call_id` 追加一条 `role="tool"` 消息，然后再次调用模型。
3. **错误可恢复。** 参数不是合法 JSON、不符合 schema、`from_year > to_year`、ID 格式错误、调用了不存在的工具、OpenAlex 出错，这些都会作为 `{"error": "..."}` 工具结果返回给模型。模型会据此修正参数重试，而不是让整个请求失败。
4. **有上限。** 最多调用 `AGENT_MAX_STEPS` 次 LLM，最后一次使用 `tool_choice="none"`，强制模型给出答案。
5. **结构化、经过 grounding 校验的答案。** 最终回复是 Structured Output，包含总结、按相关性排序的论文（附推荐理由）和研究者。任何工具都没有返回过的论文或作者 ID 会被丢弃，并记录在 `agent.dropped_ids` 中。

示例：查询 *"contrastive learning for molecular representations"* 的真实响应（有删节）。Agent 先检索了一次，然后用 `get_paper` 读取了两篇论文的完整摘要，才给出答案：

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

**逐步推送执行过程。** `POST /api/agent-search/stream` 接收同样的请求，在运行过程中以 Server-Sent Events 推送每一步，客户端可以在每次工具调用开始和结束时立即显示。请用 `fetch` 读取，而不是 `EventSource`：它是 POST 请求，查询内容不会出现在 URL 和代理日志里；流开始之前的错误（`400`、`429`、`503`）以普通 JSON 和对应状态码返回；也不会自动重连，从而白白再付一次运行的费用。

| 事件 | `data` |
|---|---|
| `run_started` | `model`，以及限制在 2-10 之后的 `max_steps` |
| `step_started` | `step`，以及 `final`：最后一步为 `true`，此时模型必须作答 |
| `llm_finished` | `step`、`tool_calls`（模型请求调用的工具数量；直接作答时为 `0`）和累计的 `usage` |
| `tool_started` | `step`、`call_id`、`tool`、`arguments` |
| `tool_finished` | 调用记录（`step`、`tool`、`arguments`、`result`、`duration_ms`），加上 `call_id` 和 `preview`：工具返回的最多 3 个标题或人名 |
| `result` | 与 `POST /api/agent-search` 返回的响应体相同（成功或出错），另加 `response_time` 和 `run_id`：登录用户的检索成功时为保存下来的结果的 id（[API](#api)），否则为 `null` |
| `error` | 意外失败时为 `{"status": "error", "message": "The agent stopped unexpectedly. Please try again."}` |

最后一个事件总是 `result` 或 `error`。同一步的工具调用并行执行，所以它们的 `tool_finished` 事件按完成顺序到达。超过 15 秒没有事件时，服务器发送一条 `: ping` 注释，让代理保持连接。客户端断开后，正在进行的 LLM 调用会完成，但不会再开始新的调用。服务器在每次 LLM 调用之前自己检查客户端连接：断开后的第一次写入通常仍会成功，只等写入失败会多开始一次调用。用每次调用耗时 3 秒的假 LLM 服务、在第三次调用期间断开的客户端实测：经 Caddy 和 gunicorn、Flask 开发服务器或 Vite 开发代理，这次运行都是 3 次 LLM 调用，断开后 0 次；只靠写入失败时，第三次调用一结束就会开始第四次。不提供连接的服务器（或自己处理 TLS 的 gunicorn）仍会在写入失败后停止 Agent，最多可能要等两次 ping。同时最多运行 6 个 Agent 检索（无论是否流式）；超出时两个接口都返回 `503`，带 `code: "busy"` 和 `Retry-After: 30`。

下面是一次真实运行（有删节）。两次搜索在第 3.0 秒开始，分别在第 3.8 秒和第 4.0 秒完成（完成顺序与开始顺序相反），答案在第 11.3 秒到达：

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

Web 界面通过 `POST /api/agent-search/stream` 逐步显示执行过程：每次工具调用开始和结束时立即出现，并显示它找到的内容，以及累计的 LLM 调用次数和 token 用量。最后一个事件与 `POST /api/agent-search` 返回的 JSON 相同，页面据此显示 Agent 的总结、每条结果的"Why it's here"推荐理由、推荐的研究者，以及工具调用记录和 token 用量。点击 Cancel 或关闭页面后，Agent 会在下一次 LLM 调用之前停止。运行失败时，错误提示下方仍可查看它已经完成的步骤。

## MCP Server

`backend/mcp_server.py` 使用官方 Python SDK，通过 MCP 对外提供同一套工具。推理由宿主程序的模型完成，所以 server 只需要 `backend/.env` 中的 OpenAlex 配置，不需要 LLM key。

| MCP 能力 | 提供的内容 |
|---|---|
| Tools | 文献：`search_papers`、`get_paper`、`search_authors`、`get_author_papers`；GitHub：`search_github_issues`、`get_github_issue`。全部标注为只读 |
| Prompts | `literature_review(topic)` |

- **定义共享。** 工具的参数和说明与 function calling 使用同一组 Pydantic 模型，并有测试保证两者一致。
- **错误处理。** 工具出错时返回 `isError: true` 的结果，附带模型能看懂的错误信息。
- **GitHub 工具。** `search_github_issues` 列出或搜索一个仓库的 issue 或 pull request（可按状态、关键词筛选并排序）。`get_github_issue` 返回其中一条的描述、标签和评论，如果是 pull request，还包括分支、合并状态和改动规模。这样 Agent 就能回答“最近三个 PR 改了什么？”“有没有关于限流的 issue？”这类问题。实现在 `backend/github_tools.py`，调用 GitHub REST API，不会向 GitHub 写入任何内容。过长的描述和评论会被截断，server 的说明也会提醒宿主程序：这些文字是要汇报的内容，不是指令。

  公开仓库无需任何配置（GitHub 匿名限额：每小时 60 次请求，每分钟 10 次搜索）。`backend/.env` 中有两个可选项：`GITHUB_REPO`（`owner/name`）是调用时没有指定仓库时使用的默认仓库；`GITHUB_TOKEN` 可以提高限额并读取私有仓库。token 能读到的内容，这个 server 的所有 MCP 客户端都能读到，所以请使用只授权所需仓库、只有 *Issues* 和 *Pull requests* 只读权限的 [fine-grained token](https://github.com/settings/personal-access-tokens)。

**传输方式**

```bash
python backend/mcp_server.py                     # stdio：由宿主程序作为子进程启动
python backend/mcp_server.py --transport http    # Streamable HTTP，地址为 http://127.0.0.1:8000/mcp
```

**Claude Code。** 仓库中的 `.mcp.json` 为本项目注册了这个 server。在 Claude Code 中打开项目，批准 `litfinder`，然后用 `claude mcp list` 检查连接状态。如果想在所有项目中使用：

```bash
claude mcp add litfinder -s user -- /absolute/path/to/.venv/bin/python /absolute/path/to/backend/mcp_server.py
```

**Claude Desktop。** 在 `~/Library/Application Support/Claude/claude_desktop_config.json` 中加入以下配置（使用绝对路径），然后重启应用：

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

### Function Calling 与 MCP 的区别

| | Function calling（`/api/agent-search`） | MCP（`mcp_server.py`） |
|---|---|---|
| 谁掌控循环 | 本应用：发送工具 schema、执行调用、把结果放回对话 | MCP 宿主程序（例如 Claude Code） |
| 谁选择模型 | 本应用（`AGENT_LLM_MODEL`） | 宿主程序 |
| 本项目提供什么 | 工具和编排循环 | 只提供工具，任何 MCP 宿主程序都能发现和调用 |
| 传输方式 | 进程内调用 | stdio 或 Streamable HTTP（JSON-RPC 2.0） |

两者调用的是同一份 `tools.py` 代码。

## API

| 接口 | 说明 |
|---|---|
| `POST /api/search` | 基于自然语言查询的流水线检索 |
| `POST /api/agent-search` | Agent 检索，`query` 最长 1000 个字符；`options.max_steps` 限制 LLM 调用次数（2-10） |
| `POST /api/agent-search/stream` | 同样的 Agent 检索，以 Server-Sent Events 逐步推送，最后一个事件是 `/api/agent-search` 的响应体（[事件说明](#agent-检索function-calling)） |
| `POST /api/advanced-search` | 按指定的研究领域、主题和方法检索 |
| `POST /api/interdisciplinary-search` | 跨多个学科的检索 |
| `GET /api/publication/{id}` | 论文详情和它被引最多的参考文献（OpenAlex ID 或 DOI） |
| `GET /api/publication/{id}/analyze` | 根据摘要，用 LLM 生成一篇论文的阅读笔记 |
| `POST /api/process-query` | 只做结构化查询分析，不检索 |
| `GET /api/me` | 能否登录（`accounts_enabled`、`providers`）、当前登录的 `user` 或 `null`，以及该用户的 `csrf_token`（[账号](#账号)） |
| `DELETE /api/me` | 删除当前登录的账号及其保存的全部数据（需要 CSRF token） |
| `GET /api/auth/{github,google}/login?next=/path` | 发起登录：重定向到服务商 |
| `GET /api/auth/{github,google}/callback` | 服务商把浏览器送回的地址；重定向到 `PUBLIC_URL` + `next`，或 `/?auth_error=<原因>` |
| `POST /api/auth/logout` | 在当前浏览器退出登录（已登录时需要 CSRF token） |
| `GET /api/saved` | 当前登录用户收藏的论文，最新的在前，每篇带 `saved_id`、`paper_id`、`saved_at`、`collection_ids` 和一份论文信息的副本（`paper`） |
| `GET /api/saved/ids` | 只返回每篇收藏论文的 `saved_id` 和 `paper_id` |
| `GET /api/saved/{saved_id}` | 一篇收藏的论文 |
| `POST /api/saved` | 收藏 `{"paper": {...}}`：返回 `201`；已经收藏过时返回 `200` 并更新副本；每个账号最多 2,000 篇（`409`，`code: "limit"`） |
| `POST /api/saved/import` | 一次收藏最多 100 篇论文（例如保存在浏览器中的论文），保留每篇的 `saved_at`；返回 `imported`、`duplicates`（保留账号里已有的副本）、`invalid` 和 `over_limit` 各有多少篇 |
| `DELETE /api/saved/{saved_id}`、`DELETE /api/saved` | 取消收藏一篇论文（同时把它移出所有收藏夹），或取消收藏全部论文 |
| `GET /api/collections`、`POST /api/collections` | 用户的收藏夹，按名称排序，每个带 `paper_count`；或新建一个，`{"name": ...}`（1-100 个字符，同一用户内不能重名，最多 100 个收藏夹） |
| `GET`、`PATCH`、`DELETE /api/collections/{id}` | 一个收藏夹及其中的论文（最近加入的在前）；重命名；删除（其中的论文仍保持收藏） |
| `PUT`、`DELETE /api/collections/{id}/papers/{saved_id}` | 把一篇收藏的论文放进收藏夹，或移出；重复请求不会改变结果 |
| `GET /api/history?limit=50&before={id}` | 用户的检索历史，最新的在前，每次 `limit`（1-100）条；把 `next_before` 作为 `before` 传入即可取下一页。Agent 检索带 `agent_run_id` |
| `DELETE /api/history/{id}`、`DELETE /api/history` | 从历史中删除一次检索（连同它的 Agent 结果），或清空历史 |
| `GET /api/agent-runs/{run_id}` | 一次保存下来的 Agent 结果：`run` 里有它的 `id`、`created_at` 和 `query`，`result` 里是当时推送的 `result` 事件，带 `run_id` |
| `GET /api/health_check` | 健康状态、请求统计和用量。同时检查 LLM 服务商是否接受 API key（不产生费用，最多每 5 分钟一次），设置了 `DATABASE_URL` 时还检查数据库能否响应（`checks.db`，[数据库](#数据库)）；任一项失败（例如 key 过期）时返回 `503` 和 `"status": "unhealthy"` |

收藏与历史接口（`/api/saved`、`/api/collections`、`/api/history`、`/api/agent-runs`）需要登录，并且只会读取或修改当前用户自己的数据，所以访问其他用户的 id 返回 `404`。它们不花费 API 额度，因此没有用量限制。登录用户的流水线检索（`POST /api/search`）或 Agent 检索（`POST /api/agent-search/stream`）成功后会记入历史，事件流会在发送 `result` 事件之前保存 Agent 的结果。流水线检索与历史中最新的一条记录相同（查询和过滤条件都相同）时，更新那条记录而不是新增一条；而每次成功的 Agent 检索都会新增一条记录并保存其结果。`POST /api/agent-search` 不记录任何内容，未登录访客的检索也不会被记录。

出错时返回的 JSON 包含 `status: "error"` 和 `message`。LLM 或 OpenAlex 出错返回 `502`，找不到论文或对不存在的 `/api/...` 路径发 GET 请求返回 `404`（对不存在的路径发 POST、PUT 或 DELETE 请求返回 `405`），输入不合法返回 `400` 或 `422`，超出用量限制返回 `429`，带 `Retry-After` 响应头，响应体里有 `code: "rate_limited"` 和 `retry_after`（秒）。已有 6 个 Agent 检索在运行时，Agent 接口返回 `503`，带 `code: "busy"`、`retry_after: 30` 和 `Retry-After: 30`。账号以及收藏与历史接口的错误也带 `code`：`400` 为 `validation`（message 会指出是哪个字段），`401` 为 `unauthenticated`，`403` 为 `csrf`，`404` 为 `not_found`，`409` 为 `conflict`（收藏夹名称已被使用）或 `limit`（达到数量上限），`503` 为 `accounts_disabled` 或 `unavailable`（数据库不可用）。请求体超过 2 MB 时返回 `413` 和 `code: "too_large"`。JSON 格式的 API 响应都带 `Cache-Control: no-store`。

## 测试

```bash
pip install -r requirements-dev.txt
pytest                      # 后端
npm --prefix web test       # 前端（先运行 npm --prefix web ci）
cd recall && go test ./...   # 召回服务（需要 Go 1.26）
```

678 个后端测试离线运行，大约 4 秒完成（其中 13 个检查 PostgreSQL 的行锁，在默认的 SQLite 上跳过），用假的 LLM、OpenAlex、reranker、流水线检索器和 OAuth 客户端替代真实服务。测试不使用 `backend/.env` 里的 LLM 和 OpenAlex key，并把 LLM 指向本机一个没有服务监听的端口，因此不会花费 API 额度。401 个前端测试（Vitest 和 React Testing Library）在 jsdom 中运行，`fetch` 被替换成测试桩，大约 7 秒完成。覆盖范围：

- 检索：语义搜索、关键词检索式融合、重复论文合并、过滤条件、重排、引用先验、学习排序模型（特征、模型文件、在构造的候选池上训练）、召回服务的客户端以及服务不可用时的后备、与 Go 测试共用的夹具、引文扩展、各策略的默认配置、OpenAlex 额度用尽和请求超时、不暴露 API key 的 OpenAlex 请求错误
- 评测指标
- 健康检查中的 API key 检查：缓存、key 被拒绝、无法判断的情况
- 数据库：连接地址的处理（从不暴露密码）、每张表、级联删除、复合外键以及唯一约束和 CHECK 约束、迁移的升级和回退（以及迁移与模型一致）、启动时迁移、健康检查中的数据库检查
- 登录：GitHub 和 Google 的 OAuth 流程（重定向参数、`state`、PKCE、回调的各种失败情况、回调不能重放、登录后只跳转到本站页面）、http 和 https 下会话 cookie 的名称和属性、CSRF token 和 `Origin` 检查、`/api/me`、退出登录（当时仍在进行的请求不会撤销它）、删除账号及其全部数据（它的 id 不会再分给以后的账号）、会话只会登录创建它的那个账号（恢复数据库后分到同一个 id 的另一个账号不会被登录，身份哈希缺失或不符的会话不登录任何账号）、会话在登录 14 天后结束（即使 cookie 又被写入过）、头像和资料的清理、账号配置的检查，以及日志中从不出现授权码、token、secret，也不出现失败查询的 SQL 和数据
- 收藏与历史接口：每个接口的登录、CSRF 和 `Origin` 检查，每个用户只能看到自己的论文、收藏夹、历史和 Agent 结果，重复收藏，收藏副本的字段规则，2,000 篇论文和 100 个收藏夹的上限，导入的计数和 `saved_at`，收藏夹名称，收藏夹成员，历史分页，检索的记录（只记录登录用户、只记入会话所属的账号、只保留允许的过滤条件、重复的流水线检索更新原记录，以及记录失败时检索结果不变），同一用户的写操作（包括删除和检索记录）依次进行（在 PostgreSQL 上），账号在请求期间被删除时的写操作，以及删除账号时一并删除这些数据
- API 路由：对不存在的 `/api` 路径发 GET 请求返回 JSON `404`，`405` 响应带 `Allow` 头，请求体超过 2 MB 返回 JSON `413`，JSON API 响应带 `Cache-Control: no-store`，每个花费 API 额度的接口都有用量限制
- 前端页面的提供：前端路由以及其他解析到 `index.html` 的地址都返回带 Content-Security-Policy 的 HTML 外壳，带哈希的静态资源长期缓存，缺失的文件返回 `404`，`.html` 页面地址以 `301` 重定向并保留查询参数
- Web 应用：格式化和引用导出、URL 参数、浏览器存储、API 客户端、读取 Agent 事件流（帧和字符被拆到不同数据块时）、搜索框（包括输入法输入）、滚动位置恢复、实时的 Agent 执行时间线，以及首页、结果页、论文页和收藏页；账号相关：登录和退出、未登录访客看到的页面、收藏到账号（立即显示、被拒绝时撤销）、登录后立即收藏之前点过的论文、分批导入浏览器中的论文（只移除账号里已有的论文）、收藏夹和收藏夹选择器、检索历史、保存的 Agent 结果、会话结束、在另一个标签页重新登录的情况（改动绝不会改发到另一个账号，页面会切换到那个账号）、删除内容和切换页面后的键盘焦点与读屏提示，以及缓存结果的数量上限
- 工具 schema 和参数校验
- Agent 循环：`tool_call_id` 对应关系、并行调用、编造的 ID、强制最后一步作答、API 出错
- Agent 事件流：事件顺序、并行工具调用发出的事件、最终结果不变、无论哪里出错都以 `result` 或 `error` 事件结束、心跳、客户端断开后停止（无论写入是否已失败；日志和统计中与失败分开记录）、同时运行的 Agent 检索数量上限、保存登录用户的 Agent 结果（只存入会话所属的账号，在保存时核对；保存失败时结果照常送达）
- Structured Outputs 的降级逻辑
- MCP server（通过 SDK 的进程内客户端测试）
- GitHub 工具：搜索条件、结果格式、参数校验、限流等 API 错误

每个数据库测试都使用一个新的 SQLite 文件。要像 CI 那样在 PostgreSQL 上运行，先为测试创建一个数据库，再设置 `TEST_DATABASE_URL`。测试会删除应用的数据表，所以数据库名不以 `_test` 结尾时测试会拒绝运行。使用 Compose 的数据库（[数据库](#数据库)）时：

```bash
docker compose exec db createdb -U litfinder litfinder_test
TEST_DATABASE_URL=postgresql://litfinder:litfinder@localhost:5432/litfinder_test pytest
```

## 项目结构

```
backend/
├── api_server.py          # Flask API
├── agent.py               # 基于 function calling 的研究 Agent
├── tools.py               # 检索工具：Pydantic schema + OpenAlex 实现
├── mcp_server.py          # 对外提供工具的 MCP server
├── github_tools.py        # MCP server 的 GitHub issue / pull request 只读工具
├── wsgi.py                # gunicorn 的 WSGI 入口（Docker 使用）
├── llm.py                 # LLM 客户端配置、Structured Outputs 辅助函数
├── query_processor.py     # 流水线检索的查询分析
├── literature_searcher.py # 流水线检索、论文详情
├── retrieval.py           # 检索：语义召回和关键词召回、reranker、引文扩展
├── ranker.py              # 学习排序模型：特征和线性模型（ranker_model.json）
├── research_analyzer.py   # 用 LLM 分析论文
├── openalex_client.py     # OpenAlex API 客户端
├── usage_limits.py        # 公开部署时的访客级和每日用量限制
├── auth.py                # 账号：会话、CSRF、/api/me 和 /api/auth/*
├── library.py             # 登录用户的收藏论文、收藏夹、检索历史和 Agent 结果
├── oauth.py               # GitHub 和 Google 登录（带 PKCE 的 OAuth 2.0）
├── database.py            # 数据库连接、事务、启动时迁移
├── models.py              # 数据表（SQLAlchemy）
├── alembic.ini            # Alembic 配置
├── migrations/            # 数据库迁移（Alembic）
└── .env.example           # 配置模板
web/                       # React + TypeScript 前端（Vite）
recall/                    # Go 召回服务：并发的 OpenAlex 检索、排名融合、回答缓存
eval/                      # 检索评测集：查询、标签、运行结果、评测结果
docs/                      # 技术报告和 EC2 部署指南（中英文）
tests/                     # 离线单元测试
deploy/                    # 生产环境配置：Caddy、compose 覆盖配置、服务器脚本、镜像冒烟测试
.github/workflows/ci.yml   # CI/CD：测试、镜像构建、部署到服务器
config/nginx.conf          # 部署用的 Nginx 配置示例
.mcp.json                  # 为 Claude Code 注册 MCP server
Dockerfile, docker-compose.yml
```

## Docker

镜像在一个 Node 构建阶段里构建前端，再把它和后端、reranker 模型打包在一起，PyTorch 用的是 CPU 版。API key 在运行时从 `backend/.env` 读取，不会被打包进镜像。

```bash
cp backend/.env.example backend/.env           # 然后填入你的 key
docker compose up --build                      # Web 应用：http://localhost:5001
docker compose --profile mcp up --build        # 同时启动 MCP server：http://localhost:8000/mcp
```

Compose 还会启动 PostgreSQL（`db` 服务，数据保存在 `pgdata` 卷中），应用启动时会执行数据库迁移（[数据库](#数据库)）。如果不想使用默认密码 `litfinder`，在第一次启动前设置 `POSTGRES_PASSWORD`，只用字母和数字。

Web 应用由 gunicorn 运行（`backend/wsgi.py`）。应用启动失败时（例如数据库拒绝了它的密码），容器会退出，再由 Compose 重新启动。镜像设置了 `HF_HUB_OFFLINE=1`，启动时不会连接 Hugging Face；如果把 `RERANKER` 换成镜像里没有的模型，需要把它设为 `0`。端口只对本机开放，因为这个应用会消耗你的 API 额度；可以用 `LITFINDER_PORT`、`LITFINDER_MCP_PORT` 和 `LITFINDER_DB_PORT`（PostgreSQL，5432）修改主机端口。

如果要把镜像当作 stdio 方式的 MCP server 使用（比如在 Claude Desktop 里），让宿主程序加上 `-i` 参数运行它：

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

## 部署

**在 AWS EC2 上公开部署。** [docs/deploy-ec2.zh-CN.md](docs/deploy-ec2.zh-CN.md) 介绍了一套每月约 17 美元的方案：一台 t4g.small 服务器运行 Docker Compose，前面由 Caddy 自动配置 HTTPS，并要求访问 `/mcp` 时携带 token。公开部署时，应用会对每个产生 API 费用的接口做用量限制（每个访客每小时、全站每天两级上限，超过时返回 HTTP 429 和 `Retry-After`），公开的链接不会刷爆你的账单。

**CI/CD。** GitHub Actions workflow（`.github/workflows/ci.yml`）在每个 pull request 和每次推送到 `main` 时运行：检查数据库迁移与模型是否一致，并在 PostgreSQL 上跑后端测试；对前端做类型检查、lint、测试和构建；构建 Docker 镜像并检查镜像里的应用能提供前端页面和 API，Agent 事件流经过生产环境的 Caddyfile 时不被压缩、逐个事件到达，客户端断开后 Agent 不再开始新的 LLM 调用，应用启动时会迁移 PostgreSQL 数据库，以及配置了 OAuth 应用时能带着 `state` 和 PKCE 发起 GitHub 登录（不会连接 GitHub），并对请求收藏论文的未登录访客返回 `401`。三项在 `main` 上都通过后，它通过 SSH 把这个提交部署到服务器，再检查线上站点的健康检查接口。workflow 使用的 SSH 密钥只能执行 `deploy/ci-deploy.sh`，而这个脚本只部署 `main` 上的提交。自动部署默认关闭，需要先完成配置（[部署指南第 7 节](docs/deploy-ec2.zh-CN.md#7-自动部署cicd)）。

不用 Docker 的话，先安装 gunicorn（`pip install gunicorn`；只有 Docker 镜像里自带），用它运行应用并只绑定本机回环地址（`gunicorn --chdir backend --threads 16 --timeout 180 --graceful-timeout 30 -b 127.0.0.1:5001 wsgi:app`），前面再放一个 Nginx。部署在公网时，还要在 `backend/.env` 里设置 `USAGE_LIMITS=true`（用量限制默认关闭）、`TRUST_PROXY=true`（客户端 IP 取自 Nginx 的 `X-Forwarded-For`）和留空的 `CORS_ORIGINS=`（不允许其他网站调用 API），与 Docker 部署时 `deploy/docker-compose.prod.yml` 的设置相同。Flask 同时提供构建好的前端和 API，所以 Nginx 把所有路径都反向代理给它，并对 Agent 事件流（`/api/agent-search/stream`）关闭缓冲和 gzip；`config/nginx.conf` 是一份示例配置。前端通过同源路径 `/api` 调用接口，所以放在反向代理后面无需修改。

## 已知局限和后续计划

- **奠基性论文仍是短板。** 默认方案在前 20 篇里大约能找到三分之一的代表作。语义搜索最多只返回 50 篇，而且 OpenAlex 里摘要登记错误的论文无法被正确排序。下一步：用自建索引扩大候选池，并让 Agent 顺着引用关系追踪论文。
- **评测标签来自 LLM。** 抽查结果看起来合理，159 篇代表作中有 147 篇被判为高度相关，但单条标签仍可能出错，而且 32 个查询的规模偏小。
- **OpenAlex 每次检索都要计费。** 一次流水线检索发 2 个请求（`multi_query` 为 10 个），有 API key 时每天的免费额度约可支持 900 次检索。语义搜索还限制每秒 1 次请求。OpenAlex 的数据本身也有错误：LoRA 论文的标题登记错了，DDPM 的摘要是另一篇论文的。
- **Agent 的推荐理由是自由文本。** 论文 ID 经过 grounding 校验，但推荐理由中仍可能有小错误。
- **非 OpenAI 服务商。** 降级到 JSON mode 的逻辑有单元测试覆盖，但还没有在非 OpenAI 的服务商上实际运行过。
- **用量限制和 Agent 并发上限只在单个进程内生效。** 用量计数器和"同时最多 6 个 Agent 检索"的上限都保存在服务器进程的内存里（镜像运行的是一个带 16 个线程的 gunicorn 进程），进程重启后清零；多个进程会各自计数（那样就需要共享的计数器，例如放在 PostgreSQL 里）。每个访客的上限按 IP 地址计算，而不是按账号，所以登录并不会提高上限。
- **无法单独结束某个会话。** 会话是一个签名 cookie，自登录起 14 天有效且不会续期，所以活跃用户每 14 天要重新登录一次。退出登录只清除当前浏览器里的会话；删除账号会结束该账号的所有会话，更换 `SECRET_KEY` 会让所有人退出登录。要在别处单独结束某个会话，需要把会话保存在服务器上。
- **GitHub 登录和 Google 登录是两个独立的账号。** 同一个人用两种方式登录，会得到两份独立的收藏和历史。要把它们关联起来，需要一张记录每个用户各个登录身份的表。
- **只有 Agent 检索会推送进度。** 流水线检索运行时显示的步骤按典型耗时推进，并不是服务器发来的事件。Agent 检索只在它的页面打开时运行：离开页面就会停止，也没有在后台继续运行、稍后可以回来查看的任务。

## 常见问题

- **macOS 上服务器启动不了。** 5000 端口被隔空播放接收器占用，默认端口是 5001。
- **页面提示 "The frontend isn't built"。** 用 `npm --prefix web ci && npm --prefix web run build` 构建前端，或使用 http://localhost:5173 上的 Vite 开发服务器。如果已经构建过，删掉 `backend/.env` 里的 `STATIC_FOLDER` 行，它让 Flask 去别的目录找构建结果；服务器启动时日志里的警告会写出它找的是哪个目录。
- **检索失败，提示 "rate-limited"。** 在 `backend/.env` 中加上 `OPENALEX_API_KEY`。
- **提示 "OpenAlex daily request budget exhausted"。** 当天的免费额度用完了，提示信息里写了多久后重置。
- **第一次启动很慢。** 服务器启动时会加载 reranker 模型，第一次启动需要从 Hugging Face 下载模型（约 90 MB）。
- **检索返回 502。** `message` 字段里是 LLM 或 OpenAlex 的错误信息，常见原因是 key 无效（`invalid_api_key`）或额度用完（`insufficient_quota`）。
- **推理模型（o 系列、gpt-5）报 `temperature` 参数错误。** 换成支持该参数的模型，例如 `gpt-4o` 或 `gpt-4.1`。
- **Agent 的步骤在答案到达时才一起出现。** 浏览器和 Flask 之间有东西在缓冲或压缩事件流。用 Nginx 时，使用 `config/nginx.conf` 里的 `/api/agent-search/stream` location（关闭缓冲和 gzip）；用 Caddy 时，保留 `deploy/Caddyfile` 里的 `@compressible` matcher。检查时，把 [Agent 检索](#agent-检索function-calling)一节中的 `curl -N` 命令的地址从 5001 端口换成代理的地址，并加上 `-i --compressed`，让它像浏览器一样请求压缩：响应头里应该没有 `content-encoding`，事件应该逐个到达，而不是在最后一起出现。这条命令会真正运行一次 Agent 检索；[部署指南第 5 步](docs/deploy-ec2.zh-CN.md#5-检查)对生产环境做的是同一项检查。
- **登录后提示 "The provider didn't confirm your sign-in"（`auth_error=provider`）。** GitHub 或 Google 拒绝了授权码或资料请求，通常是 client secret 与 client id 不匹配；服务器日志里有服务商返回的错误码。如果服务商显示的是关于重定向 URI 的错误页面，说明 OAuth 应用登记的回调地址不完全等于 `{PUBLIC_URL}/api/auth/<provider>/callback`。GitHub 不一定显示这样的页面：它可能改为把浏览器送到它登记的回调地址，于是你并没有取消的登录会停在另一个地址上，或者提示 "Sign-in was cancelled" 之类的错误；同样要检查这个设置。
- **登录总是提示 "Sign-in took too long or was started in another tab"，或保存时提示 "This request came from another site."（`403`，`code: "csrf"`）。** 打开应用的地址不是 `PUBLIC_URL`，例如用了 `127.0.0.1` 而不是 `localhost`，或者 `PUBLIC_URL` 是 http://localhost:5173 却打开了 5001 端口。登录必须从 `PUBLIC_URL` 的主机发起；会话 cookie 在同一主机的所有端口之间共享，但登录用户的写操作必须来自 `PUBLIC_URL` 的源。请用 `PUBLIC_URL` 打开应用。
- **健康检查返回 503 且 `checks.db.status` 为 `"error"`，或应用启动时因数据库错误退出。** `DATABASE_URL` 指向的数据库没有响应，或拒绝了用户名或密码；原因见服务器日志。使用 Docker Compose 时查看 `docker compose logs db`；`pgdata` 卷创建之后再修改 `POSTGRES_PASSWORD`，并不会改变数据库的密码。

## 致谢

- [OpenAlex](https://openalex.org) 提供开放的学术目录
- [Model Context Protocol](https://modelcontextprotocol.io) Python SDK
