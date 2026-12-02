# 让别人用公网网址打开（不依赖你电脑开机）

一句话原理：把代码推到**云端平台的仓库**，平台去 `git clone` 你的仓库、跑 `node server/app.js`（或 build 你的 `Dockerfile`）。
跑起来的是云端那台机器，所以**你的电脑开不开机、关不关浏览器，跟别人能不能用完全无关**。

本机现状（照抄即可，不用再装东西）：

| 项 | 值 |
| --- | --- |
| Node | v26.13.1（`package.json` 只要求 `>=18`） |
| git | 2.45（在 PATH） |
| GitHub CLI（`gh`） | 没装 —— 所以用 `deploy/publish.ps1` 走 REST API |
| PowerShell | 本机**只有系统自带的 `powershell`（5.1），没有 `pwsh`（7）**；脚本两种都兼容 |
| 仓库状态 | `main` 分支已提交，**没有远端** |
| 依赖 | 零 npm 依赖，纯 `node:` 内置模块 → 任何平台都不用 `npm install` |
| HF 就绪度 | `README.md` 已带 front matter（`sdk: docker` / `app_port: 7860`），`Dockerfile` 已 `EXPOSE 7860`，`SPACE_ID` 时自动监听 `0.0.0.0:7860` |

---

## 四条路怎么选（先看这张表）

| | 路 A：HF Spaces | 路 B：Render 免费 | 路 C：Fly.io | 路 D：VPS + Docker |
| --- | --- | --- | --- | --- |
| **是否免费** | **免费（0 元，不绑卡）** | 免费（有额度上限） | 不免费（要绑卡） | 不免费（月付） |
| 冷启动 | **空闲 48 小时才休眠** | 15 分钟无请求就睡，首访 20~40 秒 | 无（常驻） | 无（常驻） |
| 首次可用耗时 | ~6 分钟（含 build） | ~10 分钟 | ~15 分钟 | 30~60 分钟 |
| 别人能访问吗 | 能 | 能 | 能 | 能 |
| 你关机有影响吗 | 没有 | 没有 | 没有 | 没有 |
| 适合谁 | **想免费又要“随时能打开”** | 只想先看效果 | 不能接受冷启动、有卡 | 要独占 IP / 长期稳定 |

> 结论：**要免费又要日常能打开 → 路 A（HF Spaces）**。Render 免费那条 15 分钟休眠，别人点开要等 20~40 秒。

---

## 最短路径（路 A，约 6 分钟，0 元）

你要准备两样：**HF 账号**（邮箱注册，不绑卡）、**HF 的 Write token**（`hf_...`）。想同时把 GitHub 仓库也建好，再准备一个 GitHub PAT。

| # | 你要做什么 | 预计耗时 | 结果长什么样 |
| --- | --- | --- | --- |
| 1 | https://huggingface.co/join 注册 → https://huggingface.co/settings/tokens 建 **Write** token | 3 分钟 | 拿到 `hf_xxxxx`（只显示一次，抄下来） |
| 2 | 跑一条命令（见下） | 1 分钟 | 终端打印 `访问地址：https://<你>-music-unlock.hf.space` |
| 3 | 等 build | 2~4 分钟 | Space 页面 Settings → Build logs 从 `Building` 变成 `Running` |
| 4 | 打开网址 + 三条 curl | 1 分钟 | `/healthz` 200（`cloud` 含 `SPACE_ID`）、`/api/sources` 200、`/api/stream` **206** |

先干跑（不发请求、不动仓库、token 打码 `hf_***`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -DryRun -Target hf -HfRepo 你的用户名/music-unlock -HfToken hf_占位
```

真发布：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -Target hf -HfRepo 你的用户名/music-unlock -HfToken hf_真实token
```

GitHub + HF 一起建（两条通道）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -Target both -RepoName music-unlock -Token ghp_真实token -HfRepo 你的用户名/music-unlock -HfToken hf_真实token
```

> 装了 PowerShell 7 就把 `powershell -NoProfile -ExecutionPolicy Bypass -File` 换成 `pwsh -File`，参数一模一样。
> 脚本输出里 token 一律打成 `ghp_***` / `hf_***`；推送用临时 URL，**推完立刻把 remote 改回不含 token 的地址**，`.git/config` 里不留凭据。

---

## 路 A：Hugging Face Spaces（免费，推荐，空闲 48 小时才休眠）

完整版见 **[HF-SPACE.md](HF-SPACE.md)**。

**你需要做什么**

1. 注册 HF（邮箱，不绑卡）→ Settings → Access Tokens → **New token**，类型选 **Write**。
2. `powershell -File deploy\publish.ps1 -Target hf -HfRepo 你的用户名/music-unlock -HfToken hf_xxx`
3. 等 build（2~4 分钟，看 Space 页面 → **Settings → Build logs**）。
4. 打开 `https://<用户名>-music-unlock.hf.space`。
5. 三条验证命令：

```bash
curl -i https://USER-music-unlock.hf.space/healthz
curl -i "https://USER-music-unlock.hf.space/api/sources"
curl -s -o /dev/null -D - -H "Range: bytes=0-1023" "https://USER-music-unlock.hf.space/api/stream?source=netease&id=186001&level=standard"
```

**结果长什么样**：Space 页面从 `Building` 变 `Running`，`https://<用户名>-music-unlock.hf.space/` 直接能搜能播；`/healthz` 的 JSON 里 `"cloud"` 含 `SPACE_ID`、`"port": 7860`。

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**。公网 `https://<用户名>-<space名>.hf.space`（`SPACE_ID` 会自动把 `HOST` 变 `0.0.0.0`、`PORT` 变 `7860`） |
| 你电脑关机会不会影响 | **不会** |
| 免费额度 / 计费 | **0 元、不绑卡**。CPU basic 约 2 vCPU / 16 GB（平台口径）；空闲 **48 小时**才休眠；公开 Space 任何人可见（私有要付费计划） |

> 环境变量：HF 这条**不需要** `API_BASE_URL`（前端与服务同域）。只有你用 GitHub Pages 版前端时，才要把 `API_BASE_URL` 填成 `https://<用户名>-music-unlock.hf.space`。

---

## 路 B：Render 免费（15 分钟休眠，首访要等）

**你需要做什么**

1. 建 GitHub 仓库并推送：`powershell -File deploy\publish.ps1 -Token ghp_xxx -RepoName music-unlock`（或 `-Target both` 一次搞定两个平台）。
2. 打开 Blueprint 直连（会读仓库里的 `render.yaml`，不用手填配置）：
   `https://dashboard.render.com/blueprint/new?repo=https://github.com/<你>/music-unlock` → **Apply**。
3. 复制 `https://<服务名>.onrender.com`，回 GitHub 仓库加**仓库变量** `API_BASE_URL`（用 Pages 前端时才需要，结尾不要带 `/`）。
4. Pages：仓库 `Settings → Pages → Source = GitHub Actions`，手动跑一次 `Deploy Pages`。
5. 三条验证命令：

```bash
curl -i https://<服务名>.onrender.com/healthz
curl -i "https://<服务名>.onrender.com/api/sources"
curl -s -o /dev/null -D - -H "Range: bytes=0-1023" "https://<服务名>.onrender.com/api/stream?source=netease&id=186001&level=standard"
```

**结果长什么样**：Render 控制台服务变 **Live**；`https://<服务名>.onrender.com/` 能开能播；Pages 页面也能开（前端），接口打到 Render。

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**（`render.yaml` 已设 `HOST=0.0.0.0`，`server/app.js` 也会自动切） |
| 你电脑关机会不会影响 | **不会** |
| 免费额度 / 计费 | 免费 web service，0 元；有月度小时数与出网额度上限（**平台口径，本机无法验证**） |

**免费实例的真实代价**：约 **15 分钟无请求就休眠**，下一次访问要等 **20~40 秒**冷启动（音频请求会卡在首字节）。`.github/workflows/keepalive.yml` 每 10 分钟 ping 一次 `/healthz`，**只能降低休眠概率**：Actions 的定时任务会排队延迟、高峰时甚至跳过，不是 SLA，而且每次 ping 都在消耗免费小时额度。

---

## 路 C：Fly.io（要绑卡，真常驻不休眠）

**你需要做什么**

```bash
fly auth login
fly launch --copy-config --no-deploy     # 读仓库里的 fly.toml，问 app 名/区域
fly deploy                                # 用 Dockerfile 构建，2~4 分钟
fly secrets set HOST=0.0.0.0 PORT=8080 RESOLVE_TIMEOUT_MS=45000
fly scale count 1
fly status
```

`fly.toml` 里已写好 `internal_port = 8080`、`/healthz` 健康检查、`min_machines_running = 1`、`auto_stop_machines = false`。拿到 `https://<app>.fly.dev` 后可填进仓库变量 `API_BASE_URL`。

> `--copy-config` 是「复用现有 `fly.toml`」的开关；版本不认这个参数就去掉它，直接 `fly launch --no-deploy`（目录里已有 `fly.toml` 就会被读）。
> 参考：[fly launch](https://docs.fly.io/flyctl/cmd/fly_launch)、[autostop/autostart 与 min_machines_running](https://fly.io/docs/launch/autostop-autostart/)。

**常驻的计费含义**：`auto_stop_machines = false` → 机器**永远不会停**，没有请求也在跑 → **按机器小时一直计费**，再叠加出网流量费。`min_machines_running = 1` 只在 `auto_stop_machines` 设为 `"stop"`/`"suspend"` 时才生效（它是缩容下限），本项目关了自动停机，所以它只是「哪天你改开自动停机，也至少留 1 台」的保险。想省钱就改 `auto_stop_machines = "stop"` + `min_machines_running = 0`，代价是冷启动。

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**，`https://<app>.fly.dev` |
| 你电脑关机会不会影响 | **不会** |
| 免费额度 / 计费 | **不免费**：要绑卡，按机器小时 + 出网流量计费，小额试用额度；常驻 1 台很容易吃光额度（平台口径，本机未验证） |

---

## 路 D：VPS + Docker（最稳，月付）

**你需要做什么**（在一台有公网 IP 的 Linux VPS 上）

```bash
git clone https://github.com/<你>/music-unlock.git && cd music-unlock
docker build -t music-unlock .
docker run -d --name music-unlock --restart=always \
  -e HOST=0.0.0.0 -e PORT=8080 -e NODE_ENV=production -e RESOLVE_TIMEOUT_MS=45000 \
  -p 127.0.0.1:8080:8080 music-unlock
curl -i http://127.0.0.1:8080/healthz
```

> `-p 127.0.0.1:8080:8080` 是**故意只绑本机**：对外由反代暴露 443，容器端口不进公网。
> `--restart=always` 保证重启/崩溃后自动拉起；`Dockerfile` 自带 `HEALTHCHECK`，`docker ps` 能看到 `healthy`。
> **端口默认值**：容器里不再写死 `PORT`，本地/云平台无 `SPACE_ID` 时默认 8080；HF 注入 `SPACE_ID` 时自动 7860。

**反代 443 的要点**

Caddy（自动证书，最省事）：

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
| 用根域名 `example.com` | `A`（IPv4）/ `AAAA`（有 IPv6） | `@` | VPS 公网 IPv4 / IPv6 |
| 用 `music.example.com` | `A` | `music` | VPS 公网 IPv4 |
| `www` 指到主站 | `CNAME` | `www` | `music.example.com` |

| 问题 | 答案 |
| --- | --- |
| 别人能不能访问 | **能**，前提是 `HOST=0.0.0.0`、防火墙放行 443、DNS 解析对 |
| 你电脑关机会不会影响 | **不会** |
| 免费额度 / 计费 | **不免费**：月付 VPS（外加可选域名年费）；好处是独占 IP、不休眠、超时可放宽 |

---

## 常见坑（踩过的）

| 现象 | 原因 | 改法 |
| --- | --- | --- |
| Pages 页面能开，点播放没声音，`/api/*` 全 404 | 访问的是 GitHub Pages，`API_BASE_URL` 没配或配错 | Pages **只发前端**；把 `API_BASE_URL` 设成 Render/Fly/HF 的域名（不带结尾 `/`） |
| HF Space build 成功但访问 503 | 进程端口与 `app_port` 不一致 | 确认 `README.md` front matter `app_port: 7860`，且**没在 Space 变量里设 `PORT=8080`** |
| HF Space 一直 `Building` | 免费构建排队 | 等；看 Build logs 是否还在 `Building` |
| HF build 失败：`Port 7860 is not exposed` | Dockerfile 缺 `EXPOSE 7860` 或进程没监听 7860 | 本项目已 `EXPOSE 8080` + `EXPOSE 7860`，靠 `SPACE_ID` 分支切 7860 |
| 首访转圈 20~40 秒 | Render 免费实例睡了 | 等；或换路 A（HF，48 小时才睡）/路 C/路 D |
| HTTPS 页面报混合内容被拦 | `API_BASE_URL` 写成了 `http://` | 一律用 https 域名 |
| 首字节超时、`via` 全失败 | 云平台出网慢，撞到解析超时 | `RESOLVE_TIMEOUT_MS=45000`（`render.yaml` 已设；其他平台手动加） |
| 拖进度条卡住 | 反代开了缓冲 | Nginx `proxy_buffering off`（见路 D） |
| `git push` 报 403 | PAT/Token 权限不够 | GitHub：classic 勾 `repo`；HF：token 类型要选 **Write** |
| 仓库已存在，脚本说 422 / 409 | 同名仓库/Space 已存在 | 脚本会打印「已存在，继续」并接着推送；想换名字就改 `-RepoName` / `-HfRepo` |
| 已经推过了，只想看后续步骤 | —— | 加 `-SkipCreate -SkipPush` 只打印后续步骤 |

---

## 上线后第一件事

照 `deploy/public-checklist.md` 走一遍打勾表 —— 尤其是**容量**和**没有鉴权**这两节，它们决定你会不会被人白嫖到额度打满。
