# 在 AWS EC2 上部署 LitFinder

[English](deploy-ec2.md) | **简体中文**

本文用最低的成本把 LitFinder 部署到公网：一台小型 EC2 服务器运行现有的 Docker Compose 配置，前面加一个 [Caddy](https://caddyserver.com) 自动配置 HTTPS。所有操作都在 AWS 网页控制台完成，不需要安装 AWS CLI。

## 架构

```
浏览器 / MCP 客户端
      │  HTTPS (443)
      ▼
┌──────── EC2 t4g.small（Ubuntu 24.04，ARM，2 GB 内存 + 2 GB swap） ───────┐
│  Caddy：HTTPS 证书、安全响应头、压缩                                     │
│         （/api/agent-search/stream 除外，事件逐个送达）                  │
│   ├─ /mcp*   → 校验 Bearer token → mcp 容器 :8000                        │
│   └─ 其他路径 → web 容器 :5001（gunicorn + Flask + 重排模型）            │
│                 └─ db 容器（PostgreSQL 17，数据卷 pgdata）               │
│  backend/.env 和 deploy/.env：密钥和配置，只有你自己可读                 │
└──────────────────────────────────────────────────────────────────────────┘
安全组：80/443 对所有人开放；22 (SSH) 只对你的 IP 开放。
应用和 MCP server 都不对外暴露端口，只能经过 Caddy 访问。
数据库也不暴露端口，只有其他容器能访问它。
```

生产环境新增的内容（`deploy/` 目录）：

| 组成部分 | 作用 |
|---|---|
| 用量限制（`backend/usage_limits.py`） | 每个会产生费用的接口都有"每个访客每小时"和"全站每天"两级上限；超过任意一个，接口返回 HTTP 429，并带上 `Retry-After` |
| `deploy/Caddyfile` | HTTPS、HTTP 自动跳转 HTTPS、安全响应头；压缩除 Agent 事件流（`/api/agent-search/stream`）以外的所有响应，事件流必须逐个事件送到浏览器；`/mcp` 要求 `Authorization: Bearer <MCP_TOKEN>` |
| `deploy/docker-compose.prod.yml` | 加入 Caddy（固定到一个次版本）；取消应用和数据库对外暴露的端口；要求设置数据库密码；开启用量限制；信任 Caddy 传来的 `X-Forwarded-For`；禁止跨域调用 API；为登录把 `PUBLIC_URL` 设为 `https://SITE_ADDRESS`；日志轮转 |
| `deploy/setup-server.sh` | 服务器一次性初始化：swap、从 Docker 官方 apt 源安装 Docker、防火墙、自动安全更新 |
| `deploy/deploy.sh` | 先检查配置文件、备份数据库，再构建并启动所有服务；也可以带上正确的配置文件执行任意 `docker compose` 命令 |
| `deploy/ci-deploy.sh` | 由 CI/CD workflow 通过 SSH 调用：把服务器更新到 `main` 上的某个提交，再执行 `deploy.sh` |

## 费用

以下是 us-west-2 / us-east-1 的大致按需价格，以 AWS 官网为准。

| 项目 | 每月 |
|---|---|
| EC2 t4g.small（2 vCPU、2 GB），全天运行 | 约 12.3 美元 |
| 公网 IPv4 地址（2024 年起单独收费） | 约 3.6 美元 |
| 20 GB gp3 硬盘 | 约 1.6 美元 |
| **服务器合计** | **约 17.5 美元** |
| API 费用（默认每日上限下的最坏情况） | OpenAI 每天不超过约 0.35 美元，另加论文分析；OpenAlex 每天不超过约 0.9 美元，在每天 1 美元的免费额度内 |

PostgreSQL 在同一台服务器上以单独的容器运行，数据也存在同一块磁盘上，所以服务器合计不变。要查看每个容器占用多少内存，在服务器上运行 `docker stats --no-stream`。

省钱的办法：

- **新账号赠送额度。** AWS 会给新账号发放赠送额度，可以抵扣前几个月的费用；具体以注册页面为准。
- **不用时停机。** 实例停止后只收硬盘和 IP 地址的钱，每月约 5 美元。
- **Lightsail。** 它 2 GB 的 Linux 套餐是固定价，约 12 美元/月，已含 IP 地址。下面的步骤在 Lightsail 的 Ubuntu 实例上同样适用。

### 默认用量上限

在 `backend/.env` 里用 `LIMIT_<名称>=<每个访客每小时>,<每个 UTC 日>` 设置；`0` 表示不限。

| 接口 | 配置项 | 默认值 | 单次费用 |
|---|---|---|---|
| `/api/search` 及其他流水线检索 | `LIMIT_SEARCH` | 每小时 20 次，每天 300 次 | 约 0.0014 美元 |
| `/api/agent-search` 和 `/api/agent-search/stream` | `LIMIT_AGENT` | 每小时 10 次，每天 100 次 | 约 0.003–0.008 美元 |
| `/api/publication/<id>/analyze` | `LIMIT_ANALYZE` | 每小时 10 次，每天 50 次 | 一次 `LLM_MODEL` 调用 |
| `/api/publication/<id>` | `LIMIT_DETAILS` | 每小时 60 次，每天 1000 次 | 约 0.0001 美元 |

计数器保存在唯一的 gunicorn 进程的内存里，容器重启后清零。`GET /api/health_check` 会显示当天的用量。

## 1. 注册 AWS 账号（约 30 分钟）

1. 在 [aws.amazon.com](https://aws.amazon.com) 注册，需要一张银行卡和手机号。
2. **给 root 用户开启 MFA**（账号菜单 → Security credentials）。没有 MFA 的 root 密码一旦泄露，可能产生巨额账单。
3. **创建预算提醒：** Billing and Cost Management → Budgets → Create budget → Monthly cost budget，比如 20 美元，在 80% 和 100% 时发邮件提醒。
4. 选定一个区域并一直使用，比如 **us-west-2（俄勒冈）**。

## 2. 创建服务器（约 20 分钟）

EC2 → Launch instance：

| 设置 | 值 |
|---|---|
| 名称 | `litfinder` |
| 系统镜像 | Ubuntu Server 24.04 LTS，**64-bit (Arm)** |
| 实例类型 | `t4g.small` |
| 密钥对 | 新建一个（ED25519），把 `.pem` 文件下载到 `~/.ssh/` |
| 网络设置 | 新建安全组：SSH 来源选 **My IP**；HTTP 和 HTTPS 来源选任意位置 |
| 存储 | 20 GB gp3 |

然后给实例分配一个固定地址：EC2 → Elastic IPs → Allocate Elastic IP address → Actions → Associate，关联到 `litfinder` 实例。

在你自己的电脑上，把密钥文件改成只有你可读（否则 SSH 会拒绝使用）：

```bash
chmod 400 ~/.ssh/litfinder.pem
```

## 3. 选择访问地址

Caddy 需要一个主机名才能申请 HTTPS 证书。二选一：

- **免费、不用配置：** [sslip.io](https://sslip.io)。Elastic IP 是 `3.14.15.92` 的话，直接用 `3-14-15-92.sslip.io`，它已经解析到这个 IP。sslip.io 的域名和所有人共用 Let's Encrypt 的频率限制，偶尔会出现证书签发延迟。
- **自己的域名**（约 10 美元/年，比如在 Cloudflare Registrar 购买）：添加一条 A 记录，比如 `litfinder.example.com` 指向 Elastic IP。写在简历上更好看。

## 4. 配置服务器并启动 LitFinder（约 30 分钟）

登录服务器：

```bash
ssh -i ~/.ssh/litfinder.pem ubuntu@你的ElasticIP
```

拉取代码：

```bash
git clone https://github.com/LynnUoE/LitFinder.git litfinder && cd litfinder
```

运行一次性初始化（swap、Docker、防火墙、自动安全更新）：

```bash
sudo bash deploy/setup-server.sh
```

退出并重新登录，让当前用户不用 `sudo` 也能运行 `docker`，然后再次 `cd litfinder`。

创建应用配置。建议为服务器**单独建一个 OpenAI project 和 API key**，并在 OpenAI 账单设置里关闭自动充值，这样即使 key 泄露，最多也只能花掉账户余额：

```bash
cp backend/.env.example backend/.env && nano backend/.env && chmod 600 backend/.env
```

至少要填 `OPENAI_API_KEY`、`OPENALEX_API_KEY` 和 `RESEARCHER_EMAIL`。`DEBUG`、`HOST`、`PORT`、`STATIC_FOLDER`、`DATABASE_URL` 和 `PUBLIC_URL` 由 Docker Compose 设置，会覆盖 `backend/.env` 里的值；前端已经构建在镜像里，所以删掉 `backend/.env` 里的 `STATIC_FOLDER` 行（如果有）。

创建部署配置：访问地址、MCP token 和数据库密码。先生成 token 和密码：

```bash
openssl rand -hex 32   # MCP_TOKEN
openssl rand -hex 24   # POSTGRES_PASSWORD
```

```bash
cp deploy/.env.example deploy/.env && nano deploy/.env && chmod 600 deploy/.env
```

`POSTGRES_PASSWORD` 必须是 24 位以上的字母和数字。它在第一次创建数据库时生效，所以要在第一次启动前设置；之后再修改 `deploy/.env` 里的值，并不会改变数据库的密码。

构建并启动。第一次在服务器上构建 Python 镜像大约需要 10–15 分钟，另外还有一个构建前端的 Node 阶段。PostgreSQL 先启动，应用启动时会创建它的数据表：

```bash
deploy/deploy.sh
```

### 登录（可选）

不登录也能检索，所以这一步可以跳过，以后随时再加。要让用户用 GitHub 或 Google 登录（保存哪些数据见 README 的[账号](../README.zh-CN.md#账号)一节），为你的地址创建 OAuth 应用；配置一个服务商就够了：

- **GitHub：** 打开 [github.com/settings/developers](https://github.com/settings/developers) → OAuth Apps → New OAuth App，主页地址填 `https://你的地址`，回调地址（Authorization callback URL）填 `https://你的地址/api/auth/github/callback`。一个 OAuth App 只能登记一个回调地址，所以它要和本地开发用的应用分开。生成 client secret。
- **Google：** 在 Google Cloud 控制台配置 OAuth 同意屏幕（用户类型选“外部”，scope 选 `openid` 和 `profile`），再创建类型为“Web 应用”的 OAuth 客户端 ID，授权重定向 URI 填 `https://你的地址/api/auth/google/callback`。本地开发用的客户端也可以直接加上这个 URI。同意屏幕处于测试状态时，只有你添加的测试用户能登录。

然后在 `backend/.env` 中填写用于给会话 cookie 签名的 `SECRET_KEY`，以及每个服务商的 id 和 secret：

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

`PUBLIC_URL` 保持原样即可：生产环境的 compose 文件会用 `https://SITE_ADDRESS` 覆盖它，所以与上面的回调地址一致，会话 cookie 是 `__Host-litfinder_session`（Secure、HttpOnly、SameSite=Lax）。如果某个服务商的 id 和 secret 只填了一个，或者配置了服务商但 `SECRET_KEY` 不足 32 个字符，`deploy/deploy.sh` 会拒绝启动任何服务。填好后再执行一次 `deploy/deploy.sh`，让应用读取新的配置。

### 召回服务和学习排序模型（可选）

两者默认关闭，不开也能正常搜索。README 介绍了[召回服务](../README.zh-CN.md#召回服务go)，[eval/ranker.md](../eval/ranker.md) 是学习排序模型的评测结果。要启用，在 `backend/.env` 中加入下面的一行或两行，然后运行 `deploy/deploy.sh`：

```
RECALL_SERVICE_URL=http://recall:8090
RANKER=learned
```

- **召回服务。** 填了这个地址，`deploy/deploy.sh` 会同时构建并启动 `recall` 容器，以后更新时也会重新构建它。只有 web 容器能访问它。它不可用时，应用自己执行这些检索，并在日志中记录 `Recall service unavailable`。删掉这一行再运行脚本，就会停止并删除该容器。
- **学习排序模型。** 它需要 reranker，所以 `RERANKER` 为 `none` 或为空时，脚本会在改动任何东西之前停下。只用语义召回时，它的得分不高于默认排序，启用前请先看评测结果。
- **检查。** `deploy/deploy.sh ps` 中 `recall` 应显示为 healthy。应用只记录警告和错误，所以没有日志能确认排序模型：`deploy/deploy.sh exec -T web printenv RANKER` 会打印应用启动时使用的值。

## 5. 检查

健康检查应该返回 `"status": "healthy"`、`checks` 下的 `"llm": {"status": "ok"}` 和 `"db": {"status": "ok"}`，以及当天的用量。如果 LLM 服务商不接受 API key（填错或过期），或者数据库没有响应，它会返回 503 和 `"status": "unhealthy"`，`deploy/deploy.sh ps` 里 web 容器也会显示 unhealthy：

```bash
curl https://你的地址/api/health_check
```

- 用浏览器打开 `https://你的地址`，做一次检索。
- 如果配置了登录，`/api/me` 会显示 `"accounts_enabled": true` 和你配置的服务商：

```bash
curl https://你的地址/api/me
```

- 然后在浏览器中打开 `https://你的地址/api/auth/github/login`（或 `google`）登录一次。登录后会回到首页，再在这个浏览器里打开 `https://你的地址/api/me`，`user` 中就会显示你的账号（curl 不带会话 cookie，所以它总是显示 `"user": null`）。

- 可选：检查 Agent 的步骤能否经过 Caddy 逐步推送。这会真正运行一次 Agent 检索，所以会花费 API 额度，也计入 `LIMIT_AGENT`。`--compressed` 像浏览器一样请求压缩；响应头（`-i`）里的 content type 应为 `text/event-stream`，并且没有 `content-encoding`；事件应该陆续逐个出现，前后持续若干秒，而不是在最后一起出现：

```bash
curl -N -i --compressed -X POST https://你的地址/api/agent-search/stream -H 'Content-Type: application/json' \
  -d '{"query": "graph neural networks for drug discovery", "options": {"max_steps": 2}}'
```

- 不带 token 访问 `/mcp` 应该返回 401：

```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://你的地址/mcp
```

- 在你自己电脑上的 Claude Code 里注册远程 MCP server：

```bash
claude mcp add --transport http litfinder-cloud https://你的地址/mcp --header "Authorization: Bearer 你的MCP_TOKEN"
```

## 6. 日常维护

| 事情 | 做法 |
|---|---|
| 更新到最新代码 | `git pull && deploy/deploy.sh`，或者每次合并后自动部署（[第 7 节](#7-自动部署cicd)） |
| 看日志 | `deploy/deploy.sh logs -f --tail 100 web`（每个容器的日志最多保留 3 × 10 MB） |
| 查看状态 | `deploy/deploy.sh ps` |
| 重启后自动恢复 | 自动：Docker 开机自启，容器设置了 `restart: unless-stopped` |
| 调整上限 | 修改 `backend/.env` 里的 `LIMIT_*`，再运行 `deploy/deploy.sh` |
| 备份数据库 | 自动：`deploy/deploy.sh` 每次更新前都会把 `pg_dump` 备份存到 `~/litfinder-backups`，保留最新的 7 份。备份和数据在同一块磁盘上，所以还应定期做 EBS 快照（EC2 → Lifecycle Manager） |
| 恢复备份 | 先停止应用，避免恢复期间有写入；在一个事务里恢复，出错时全部撤销；最后重新启动应用：`deploy/deploy.sh stop web`，然后 `deploy/deploy.sh exec -T db pg_restore -U litfinder -d litfinder --clean --if-exists --single-transaction < ~/litfinder-backups/文件名.dump`，最后 `deploy/deploy.sh start web`。`--clean` 只替换备份里有的内容，所以如果备份早于一次新增了数据表的更新，应改为（在 `stop web` 之后）先清空数据库，`deploy/deploy.sh exec -T db psql -U litfinder -d litfinder -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public'`，再去掉 `--clean --if-exists` 进行恢复。账号及其保存的内容会回到备份时的状态。备份时已有的账号，会话照常有效；备份之后创建的账号，会话随之结束；再次登录时，如果备份里有这个人的账号，就回到该账号备份时的状态，否则得到一个新的空账号 |
| 查询数据库 | `deploy/deploy.sh exec db psql -U litfinder litfinder`（在容器内运行）；数据库日志：`deploy/deploy.sh logs db` |
| 回退到旧的提交 | `git checkout 提交 && deploy/deploy.sh`。如果新版本加了迁移，旧版本无法在新的表结构上启动：先用新版本的代码撤销迁移，`deploy/deploy.sh exec web alembic -c backend/alembic.ini downgrade 版本号`（会删除该迁移新增的内容），或者恢复更新前的备份 |
| 暂停省钱 | EC2 → Instances → Stop；需要时再 Start（Elastic IP 不变） |
| 费用监控 | AWS Budgets 邮件、OpenAI 用量页面、`/api/health_check` 里的 `usage` |

**安全注意事项**

- SSH 只接受密钥登录（EC2 上 Ubuntu 的默认设置）。如果你的 IP 变了，要更新安全组里的 SSH 规则。
- `backend/.env` 和 `deploy/.env` 已被 git 忽略，永远不要提交。怀疑泄露时立即更换 API key。
- 防火墙（ufw）只放行 SSH、HTTP、HTTPS。Docker 对外发布的端口会绕过 ufw，所以生产配置只发布 Caddy 的端口。数据库完全不发布端口。
- 登录是可选的。开启后，登录使用带 PKCE 的 OAuth，会话 cookie 带 `__Host-` 前缀并设置 Secure、HttpOnly 和 SameSite=Lax，登录用户的写操作需要 CSRF token 且必须来自本站的 `Origin`，邮箱和服务商的 token 都不会保存。用量上限对所有人生效，无论是否登录：它封顶了任何人能花掉的钱，但在上限之内，任何人都可以使用这个演示。
- 会话自登录起 14 天有效，并且只会登录创建它的那个账号，恢复备份之后也是如此。退出登录只结束当前浏览器里的会话；要让所有人退出登录，修改 `backend/.env` 里的 `SECRET_KEY`，再运行 `deploy/deploy.sh`。
- `~/litfinder-backups` 里的备份包含登录用户收藏的论文和检索记录，要像 `backend/.env` 一样妥善保管。

## 7. 自动部署（CI/CD）

`.github/workflows/ci.yml` 在每个 pull request 和每次推送到 `main` 时运行：

| Job | 作用 |
|---|---|
| `test` | 检查数据库迁移与模型是否一致，然后在 PostgreSQL 上运行离线的后端测试 |
| `frontend` | 对 `web/` 中的 React 应用做类型检查、lint、测试和构建 |
| `recall` | 检查 `recall/` 中 Go 召回服务的代码格式，运行 vet 和带竞态检测的测试，并构建它的镜像 |
| `docker` | 构建生产镜像并对它运行 `deploy/smoke-test.sh`，其中的 LLM 是一个桩服务，不会访问付费 API：检查应用能提供前端页面和 API；Agent 事件流经过 `deploy/Caddyfile` 时不被压缩、逐个事件到达，而前端脚本会被压缩；客户端断开后 Agent 不再开始新的 LLM 调用；应用启动时会迁移 PostgreSQL 数据库；使用占位的 GitHub 应用时能带着 `state` 和 PKCE 发起登录，且不会连接 GitHub |
| `deploy` | 只在 `main` 上、前四个 job 通过后运行：通过 SSH 连接服务器，服务器快进到这个提交并执行 `deploy/deploy.sh`；然后检查线上站点的 `/api/health_check` |

也就是说，合并一个 pull request 就会更新线上站点，而测试不通过或镜像构建失败的提交不会被部署。`deploy` 默认跳过，按下面的步骤开启：

**1. 创建一把只能用来部署的密钥。** 在服务器上执行：

```bash
ssh-keygen -t ed25519 -N "" -C github-actions -f ~/.ssh/github_actions
echo "command=\"$HOME/litfinder/deploy/ci-deploy.sh\",restrict $(cat ~/.ssh/github_actions.pub)" >> ~/.ssh/authorized_keys
```

有了 `command=` 选项，无论客户端要求执行什么，sshd 都只会运行 `deploy/ci-deploy.sh`；`restrict` 则禁用端口转发和终端。这个脚本只接受一个输入，即提交的 SHA，并且只在该提交位于 `origin/main` 上时才部署。所以拿到这把密钥的人只能重新部署 `main` 上已有的内容，做不了别的事。

**2. 允许 GitHub 的 runner 访问 SSH。** runner 没有固定 IP，所以要在实例的安全组里把 SSH 规则的来源从 *My IP* 改成 *Anywhere-IPv4*。SSH 只接受密钥登录，猜密码没有用；在服务器上执行 `sudo ufw limit OpenSSH` 还可以限制反复尝试的频率。如果你不想把 22 端口对公网开放，就不要开启 `deploy`，继续手动更新。

**3. 把密钥交给 workflow。** 在你自己的电脑上、仓库目录里执行（需要 [GitHub CLI](https://cli.github.com)）：

```bash
ssh -i ~/.ssh/litfinder.pem ubuntu@YOUR_ADDRESS 'cat ~/.ssh/github_actions' | gh secret set DEPLOY_SSH_KEY
ssh-keyscan -t ed25519 YOUR_ADDRESS | gh secret set DEPLOY_KNOWN_HOSTS
gh variable set DEPLOY_HOST --body YOUR_ADDRESS
gh variable set DEPLOY_ENABLED --body true
ssh -i ~/.ssh/litfinder.pem ubuntu@YOUR_ADDRESS 'rm ~/.ssh/github_actions'   # 现在只有 GitHub 保存着这把私钥
```

`DEPLOY_KNOWN_HOSTS` 固定了服务器的主机密钥，workflow 不会连接到其他机器。如果服务器的用户名不是 `ubuntu`，再设置变量 `DEPLOY_USER`。

暂停自动部署：`gh variable set DEPLOY_ENABLED --body false`。不提交新代码而重新部署：在 GitHub 上重新运行 workflow 的 `deploy` job（Actions → 对应的运行 → Re-run jobs）。

## 常见问题

| 现象 | 可能的原因 |
|---|---|
| 浏览器连不上 | 安全组没有放行 80/443，或者域名还没解析到 Elastic IP |
| 刚启动时证书报错 | Caddy 还在申请证书，查看 `deploy/deploy.sh logs caddy` |
| 构建被中断或服务器卡死 | 内存不足：用 `swapon --show` 确认 swap 已开启 |
| `web` 不停重启 | 查看 `deploy/deploy.sh logs web`，通常是 `backend/.env` 缺少 `OPENAI_API_KEY`，或者启动时数据库出错（`deploy/deploy.sh logs db`） |
| `deploy/deploy.sh` 提示 `POSTGRES_PASSWORD in deploy/.env must be 24+ letters and digits` | 在第一次创建数据库之前补上：`echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" >> deploy/.env` |
| `deploy/deploy.sh` 提示 `SITE_ADDRESS in deploy/.env must be a single address such as litfinder.example.com when sign-in is enabled` | 开启登录后，应用的 `PUBLIC_URL` 就是 `https://SITE_ADDRESS`，所以要把 `SITE_ADDRESS` 设成单纯的地址，例如 `litfinder.example.com` 或 `3-14-15-92.sslip.io`，不要带 `https://`、路径或第二个域名 |
| `deploy/deploy.sh` 提示 `SECRET_KEY in backend/.env must be at least 32 characters when sign-in is enabled` | `backend/.env` 里配置了 OAuth 应用：用 `echo "SECRET_KEY=$(openssl rand -hex 32)" >> backend/.env` 加上，或删掉 OAuth 相关的行 |
| 登录后提示 "The provider didn't confirm your sign-in"（`?auth_error=provider`） | GitHub 或 Google 拒绝了授权码，通常是 client secret 不对；`deploy/deploy.sh logs web` 里有服务商返回的错误码 |
| GitHub 或 Google 没有显示登录页面，而是显示关于重定向 URI 的错误；或者你并没有取消的登录停在了另一个地址上，或提示 "Sign-in was cancelled" | OAuth 应用登记的回调地址不完全等于 `https://你的地址/api/auth/github/callback`（或 `google`）。GitHub 可能不显示错误，而是把浏览器送到它登记的回调地址 |
| Agent 的步骤在答案到达时才一起出现 | 有东西在缓冲或压缩事件流：站点前面的代理或 CDN，或者 `deploy/Caddyfile` 缺少 `@compressible` matcher。用[第 5 步](#5-检查)里的 `curl -N` 可以检查事件是否逐个到达 |
| 健康检查返回 503 且 `"db": {"status": "error"}` | 数据库容器没在运行，或拒绝了应用的密码：`deploy/deploy.sh ps` 和 `deploy/deploy.sh logs db` |
| 提示 "The public demo has used today's ..." | 达到了每日上限，UTC 零点重置，或调高 `LIMIT_*` |
