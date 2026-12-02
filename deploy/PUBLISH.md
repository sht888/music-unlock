# 让别人用公网网址打开（不依赖你电脑开机）

一句话原理：把代码推到 GitHub，再让一个**云端平台**去 `git clone` 你的仓库、跑 `node server/app.js`。
跑起来的是云端那台机器，所以**你的电脑开不开机、关不关浏览器，跟别人能不能用完全无关**。

本机现状（照抄即可，不用再装东西）：

| 项 | 值 |
| --- | --- |
| Node | v26.13.1（`package.json` 只要求 `>=18`） |
| git | 2.45（在 PATH） |
| GitHub CLI（`gh`） | 没装 —— 所以用 `deploy/publish.ps1` 走 REST API |
| PowerShell | 本机**只有系统自带的 `powershell`（5.1），没有 `pwsh`（7）**；脚本两种都兼容，下面命令按 5.1 写 |
| 仓库状态 | `main` 分支已提交，**没有远端** |
| 依赖 | 零 npm 依赖，纯 `node:` 内置模块 → 任何平台都不用 `npm install` |

---

## 0. 最短路径（路 A，约 10 分钟，0 元）

你要准备两样东西：**一个 GitHub PAT**（classic，勾 `repo`；或 fine-grained 勾 `Administration: Read and write` + `Contents: Read and write`）、**一个 Render 账号**（邮箱注册，免费，不绑卡）。

| # | 你要做什么 | 预计耗时 | 结果长什么样 |
| --- | --- | --- | --- |
| 1 | 跑一条命令：建仓库 + 推 `main` | 1 分钟 | 终端最后一行打印 `完成：https://github.com/<你>/music-unlock` |
| 2 | 点 Blueprint 链接 → `Apply` | 3~5 分钟 | Render 控制台服务变 **Live**，你拿到 `https://music-unlock.onrender.com` |
| 3 | 仓库 `Settings → Secrets and variables → Actions → Variables` 加 `API_BASE_URL` | 1 分钟 | 变量列表出现 `API_BASE_URL = https://music-unlock.onrender.com` |
| 4 | 仓库 `Settings → Pages → Source = GitHub Actions` | 1~2 分钟 | `https://<你>.github.io/music-unlock/` 打得开、点了能出声 |
| 5 | 跑三条验证命令 | 1 分钟 | `/healthz` 200、`/api/sources` 200、`/api/stream` **206** |

先干跑看一遍要做啥（不发网络请求、不动仓库）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -DryRun -RepoName music-unlock
```

真发布：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -Token ghp_你的token -RepoName music-unlock
```

> 装了 PowerShell 7 就把 `powershell -NoProfile -ExecutionPolicy Bypass -File` 换成 `pwsh -File`，参数一模一样。
> 脚本输出里 token 一律打成 `ghp_***`；推送用的是临时 URL，**推完立刻把 `origin` 改回不含 token 的地址**，`.git/config` 里不留凭据。

---

## 路 A：Render 免费（推荐，0 元，约 10 分钟）

**你需要做什么**

1. 上面那条命令建仓库 + 推送（脚本阶段 1、2）。
2. 浏览器打开脚本最后打印的 Blueprint 直连（会读仓库里的 `render.yaml`，不用手填任何配置）：
   `https://dashboard.render.com/blueprint/new?repo=https://github.com/<你>/music-unlock`
   → 点 **Apply** → 等首次构建（2~4 分钟）。
3. 复制 Render 给的域名 `https://<服务名>.onrender.com`，回到 GitHub 仓库加**仓库变量** `API_BASE_URL`（值就是这个域名，**结尾不要带 `/`**）。
4. 仓库 `Settings → Pages → Source = GitHub Actions`，然后手动跑一次 `Deploy Pages` 工作流（或随便推一次 `main`）。
5. 三条验证命令（把域名换成你的）：

```bash
curl -i https://music-unlock.onrender.com/healthz
curl -i "https://music-unlock.onrender.com/api/sources"
curl -s -o /dev/null -D - -H "Range: bytes=0-1023" "https://music-unlock.onrender.com/api/stream?source=netease&id=186001&level=standard"
```

期望：第 1、2 条 `HTTP/2 200`；第 3 条 `HTTP/2 206` 且响应头有 `content-range: bytes 0-1023/<总长>`、`accept-ranges: bytes`。

**结果长什么样**：Render 控制台里服务状态 Live，`https://music-unlock.onrender.com/` 直接能开网页、能搜索、能播放；`https://<你>.github.io/music-unlock/` 也能开（前端），接口打到 Render。

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**。公网 URL，任何人浏览器打开就能用（`render.yaml` 里已设 `HOST=0.0.0.0`，`server/app.js` 也会在云环境变量存在时自动监听 `0.0.0.0`） |
| 你电脑关机会不会影响 | **不会**。跑的是 Render 的机器 |
| 免费额度 / 计费 | 免费 web service，0 元；有月度小时数与出网额度上限（**平台口径，本机无法验证，以 Render 定价页为准**） |

**免费实例的两个真实代价（必须知道）**：

- 免费实例约 **15 分钟无请求就休眠**，下一次访问要等 **20~40 秒**冷启动（音频请求会卡在首字节）。
- 仓库里的 `.github/workflows/keepalive.yml` 每 10 分钟 ping 一次 `/healthz`，**只能降低休眠概率**：Actions 的定时任务本身会排队延迟、高峰时甚至跳过，所以它不是 SLA；而且每次 ping 都在消耗免费小时额度（本意就是让它别睡）。

---

## 路 B：Fly.io（要绑卡，真常驻不休眠）

**你需要做什么**

```bash
fly auth login
fly launch --copy-config --no-deploy     # 读仓库里的 fly.toml，问你要不要改 app 名/区域，回答 no 到 deploy
fly deploy                                # 用 Dockerfile 构建，2~4 分钟
fly secrets set HOST=0.0.0.0 PORT=8080 RESOLVE_TIMEOUT_MS=45000
fly scale count 1
fly status
```

`fly.toml` 里已经写好 `internal_port = 8080`、`/healthz` 健康检查、`min_machines_running = 1`、`auto_stop_machines = false`。拿到域名 `https://<app>.fly.dev` 后，把它填进 GitHub 仓库变量 `API_BASE_URL`。

> `--copy-config` 是「复用现有 `fly.toml` 而不是重新生成」的开关；如果你的 flyctl 版本不认这个参数，去掉它直接 `fly launch --no-deploy` 也一样（目录里已有 `fly.toml` 就会被读）。
> 参考：[fly launch 命令](https://docs.fly.io/flyctl/cmd/fly_launch)、[autostop/autostart 与 min_machines_running](https://fly.io/docs/launch/autostop-autostart/)。

**常驻的计费含义（关键，别理解错）**：

- `auto_stop_machines = false` → 机器**永远不会被停掉**，没有请求也在跑 → **按机器小时一直计费**，再叠加出网流量费。
- `min_machines_running = 1` 只在 `auto_stop_machines` 设为 `"stop"` 或 `"suspend"` 时才起作用（它是「缩容下限」）；本项目关了自动停机，所以它实际是**冗余保险**，作用是「哪天你把 `auto_stop_machines` 改开，也至少留 1 台」。
- 想靠缩容省钱：把 `auto_stop_machines` 改成 `"stop"`、`min_machines_running` 改成 `0` —— 代价就是冷启动，和路 A 的取舍一样。
- 台账口径：[autostop/autostart Machines](https://fly.io/docs/launch/autostop-autostart/) 里给了 idle app 的月度成本表。

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**，公网 `https://<app>.fly.dev` |
| 你电脑关机会不会影响 | **不会** |
| 免费额度 / 计费 | **要绑卡**；按机器小时 + 出网流量计费，小额试用额度，**常驻 1 台很容易把额度吃光**（平台口径，未在本机验证） |

---

## 路 C：VPS + Docker（最稳，月付）

**你需要做什么**（在一台有公网 IP 的 Linux VPS 上）

```bash
git clone https://github.com/<你>/music-unlock.git && cd music-unlock
docker build -t music-unlock .
docker run -d --name music-unlock --restart=always \
  -e HOST=0.0.0.0 -e PORT=8080 -e NODE_ENV=production -e RESOLVE_TIMEOUT_MS=45000 \
  -p 127.0.0.1:8080:8080 music-unlock
curl -i http://127.0.0.1:8080/healthz
```

> `-p 127.0.0.1:8080:8080` 是**故意只绑本机**：对外由反代（Caddy/Nginx）暴露 443，容器端口不进公网。
> `--restart=always` 保证重启/崩溃后自动拉起；`Dockerfile` 里自带 `HEALTHCHECK`，`docker ps` 能看到 `healthy`。

**反代 443 的要点**

Caddy（自动申请证书，最省事）：

```caddyfile
music.example.com {
    reverse_proxy 127.0.0.1:8080 {
        flush_interval -1
    }
}
```

Nginx：

```nginx
server {
    listen 443 ssl http2;
    server_name music.example.com;
    # ssl_certificate / ssl_certificate_key 用 certbot 申请
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;            # 音频流必须关：否则整首被缓冲住，进度条像卡死
        proxy_request_buffering off;
        proxy_read_timeout 300s;        # 大 FLAC + 慢客户端
    }
}
```

**DNS 记录类型**

| 用法 | 记录类型 | 主机记录 | 值 |
| --- | --- | --- | --- |
| 用根域名 `example.com` | `A`（IPv4）/ `AAAA`（有 IPv6 时） | `@` | VPS 的公网 IPv4 / IPv6 |
| 用 `music.example.com` | `A` | `music` | VPS 公网 IPv4 |
| `www` 指到主站 | `CNAME` | `www` | `music.example.com` |

拿到 `https://music.example.com` 后同样填进 GitHub 仓库变量 `API_BASE_URL`（或者干脆只用这个域名，不用 Pages）。

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**，只要 `HOST=0.0.0.0`、防火墙放行 443、DNS 解析对 |
| 你电脑关机会不会影响 | **不会** |
| 免费额度 / 计费 | 没有免费额度概念，**按月付 VPS 钱**（外加可选域名年费）；好处是独占 IP、不休眠、`RESOLVE_TIMEOUT_MS` 能放宽 |

---

## 三条路对照（只比关键项）

| | 路 A Render 免费 | 路 B Fly.io | 路 C VPS + Docker |
| --- | --- | --- | --- |
| 钱 | 0 元 | 要绑卡，按小时+流量 | 月付 VPS |
| 首次可用耗时 | ~10 分钟 | ~15 分钟 | 30~60 分钟（含 DNS/证书生效） |
| 要不要绑卡 | 不要 | 要 | 要（买 VPS） |
| 冷启动 | 有，20~40 秒（免费实例休眠） | 没有（`min_machines_running=1`） | 没有 |
| 别人能不能访问 | 能 | 能 | 能 |
| 你关机有影响吗 | 没有 | 没有 | 没有 |
| 出网 IP | 共享（镜像类 API 可能被限流，未验证） | 机房共享 | 独占最好 |

---

## 常见坑（踩过的）

| 现象 | 原因 | 改法 |
| --- | --- | --- |
| 页面能打开，点播放没声音，Network 里 `/api/*` 全 404 | 你在访问 GitHub Pages，而 `API_BASE_URL` 没配或配错 | Pages **只发前端**；把 `API_BASE_URL` 设成 Render/Fly 的域名（不带结尾 `/`） |
| HTTPS 页面报混合内容被拦 | `API_BASE_URL` 写成了 `http://` | 一律用 https 域名 |
| 首访转圈 20~40 秒 | Render 免费实例睡了 | 等它醒；或换路 B/C；`keepalive.yml` 只能降低概率 |
| 首字节超时、`via` 全是失败 | 云平台出网慢，撞到解析超时 | 环境变量 `RESOLVE_TIMEOUT_MS=45000`（`render.yaml` 已设） |
| 拖进度条卡住 | 反代开了缓冲 | Nginx `proxy_buffering off`（见路 C） |
| `git push` 报 403 | PAT 权限不够 | classic 勾 `repo`；fine-grained 勾 `Administration: Read and write` + `Contents: Read and write` |
| 仓库已存在，脚本说 422 | 同名仓库已存在 | 脚本会打印「已存在，继续」并接着推送；想换名字就加 `-RepoName 别的名字` |
| 已经推过了，只想看后续步骤 | —— | 加 `-SkipCreate -SkipPush` 只跑阶段 3 |

---

## 上线后第一件事

照 `deploy/public-checklist.md` 走一遍打勾表 —— 尤其是**容量**和**没有鉴权**这两节，它们决定你会不会被人白嫖到额度打满。
