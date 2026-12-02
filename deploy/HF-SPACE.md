# Hugging Face Spaces 部署（免费、公网、48 小时才休眠）

HF Spaces 的 **Docker SDK** 就是「给你一台免费的 Linux 容器，仓库里有 Dockerfile 它就 build 起来跑」。本项目零 npm 依赖、自带 `Dockerfile`，所以**一行命令就能上线**。

| 项 | 值（平台口径，以 HF 页面为准） |
| --- | --- |
| 费用 | **0 元**，邮箱注册，**不绑卡** |
| 硬件 | CPU basic：约 2 vCPU / 16 GB 内存 |
| 公网地址 | `https://<用户名>-<space名>.hf.space` |
| 休眠 | 空闲 **48 小时** 才休眠（不是 Render 的 15 分钟）→ 日常几乎不会遇到冷启动 |
| 端口 | 容器必须监听 **7860**（`README.md` 的 front matter 里 `app_port: 7860`，`server/app.js` 检测到 `SPACE_ID` 就自动切 7860 + `0.0.0.0`） |
| 构建 | 首次 build 约 2~4 分钟，排队时更久；build 完成前访问是 404/503 |
| 可见性 | 默认**公开**：任何人能看源码、也能访问实例；私有 Space 需付费计划 |

---

## 0. 前置：确认仓库里有这三样（本项目已有）

| 文件 | 作用 | 本项目状态 |
| --- | --- | --- |
| `Dockerfile` | HF 靠它识别 Docker SDK | ✅ 已有，`EXPOSE 8080` + `EXPOSE 7860` |
| `README.md` 的 front matter | 声明 `sdk: docker` + `app_port: 7860` | ✅ 已加在最前面 |
| 监听 7860 | 容器里必须绑这个端口 | ✅ `SPACE_ID` 分支自动切（`server/app.js`） |

front matter 长这样（**已经在 `README.md` 第 1~9 行**）：

```yaml
---
title: 音乐解锁网页
emoji: 🎵
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---
```

校验它没被改坏：

```bash
python -c "import yaml;d=yaml.safe_load(open('README.md',encoding='utf-8').read().split('---')[1]);print(d);assert d['sdk']=='docker' and d['app_port']==7860;print('OK')"
```

---

## 1. 注册 + 建 token（约 3 分钟）

1. 打开 https://huggingface.co/join ，邮箱注册（**不用绑卡**）。
2. 打开 https://huggingface.co/settings/tokens → **New token** → 类型选 **Write** → 复制 `hf_...`（只显示一次）。
3. 记下你的用户名，在 https://huggingface.co/settings/profile 能看到（后面 `-HfRepo` 要用）。

## 2. 建 Space 并推送（约 2 分钟）

### 方式 A：用仓库里的脚本（推荐，自动建 Space + 推 + 清 token）

先干跑看一眼要做什么（不发请求、不动仓库、token 打码成 `hf_***`）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -DryRun -Target hf -HfRepo 你的用户名/music-unlock -HfToken hf_占位
```

真发布（只走 HF）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -Target hf -HfRepo 你的用户名/music-unlock -HfToken hf_真实token
```

顺手也把 GitHub 仓库建好（两条通道一起）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File deploy\publish.ps1 -Target both -RepoName music-unlock -Token ghp_真实token -HfRepo 你的用户名/music-unlock -HfToken hf_真实token
```

脚本干的事（顺序固定）：

1. `GET https://huggingface.co/api/whoami-v2` → 认 token 属于谁（`-HfRepo` 的 owner 不是本人时按组织建）；
2. `POST https://huggingface.co/api/repos/create`，body `{"type":"space","name":"music-unlock","private":false,"sdk":"docker"}`；已存在（409/`already`）→ 识别为「已存在，继续」；
3. `git remote add hf https://<用户>:<token>@huggingface.co/spaces/<用户>/<space>`（已有 `hf` 则 `set-url`）；
4. `git -c credential.helper= push hf main:main`（**HF 用的分支是 `main`**；禁用凭据助手，token 不进 Windows 凭据管理器）；
5. **立刻** `git remote set-url hf https://huggingface.co/spaces/<用户>/<space>`，并读回校验 + 扫 `.git/config` 确认没有 `hf_` token 残留。

### 方式 B：纯手工（不想跑脚本）

```bash
# 1) 网页建 Space：https://huggingface.co/new-space → SDK 选 Docker → 名字 music-unlock → Create
# 2) 加 remote 并推送（把 USER 换成你的用户名，TOKEN 换成 hf_...）
git remote add hf https://USER:TOKEN@huggingface.co/spaces/USER/music-unlock
git -c credential.helper= push hf main:main
# 3) 推完立刻把 token 从 .git/config 摘掉
git remote set-url hf https://huggingface.co/spaces/USER/music-unlock
git config --get remote.hf.url     # 应该是不含 token 的地址
```

## 3. 等 build，然后访问

- 首次推送后 HF 自动开始 build：约 **2~4 分钟**（排队更久）。
- 进度看 Space 页面 → **Settings → Build logs**。
- 构建完成前打开 `https://<用户名>-<space名>.hf.space` 会看到 404 / 503，**别急着判定失败**。
- 构建完成后首访约 **30 秒**内出页面（不是 Render 那种 20~40 秒冷启动，而是「容器刚起来」那一下）。

三条验证命令（把域名换成你自己的）：

```bash
curl -i https://USER-music-unlock.hf.space/healthz
curl -i "https://USER-music-unlock.hf.space/api/sources"
curl -s -o /dev/null -D - -H "Range: bytes=0-1023" "https://USER-music-unlock.hf.space/api/stream?source=netease&id=186001&level=standard"
```

期望：

| 命令 | 期望 |
| --- | --- |
| `/healthz` | `200`，JSON 里 `"cloud"` 含 **`SPACE_ID`**、`"port": 7860`、`"host": "0.0.0.0"` |
| `/api/sources` | `200`，两个音源 `available: true` |
| `/api/stream` + `Range` | `206` + `content-range: bytes 0-1023/<总长>` + `accept-ranges: bytes` |

## 4. 环境变量：HF 这条**不需要** `API_BASE_URL`

| 场景 | 要不要设 `API_BASE_URL` | 说明 |
| --- | --- | --- |
| 直接用 `https://<用户名>-<space名>.hf.space` | **不要** | 前端和服务**同域**，页面里的 `/api/*` 是相对路径，天然打得通 |
| 用 GitHub Pages 版前端（`*.github.io`） | **要** | 回 GitHub 仓库 → Settings → Secrets and variables → Actions → Variables → `API_BASE_URL = https://<用户名>-<space名>.hf.space`（不带结尾 `/`），再跑一次 Pages 工作流 |

其它可选变量（HF 的 Space 页面 → **Settings → Variables and secrets** 里加）：

| 变量 | 作用 |
| --- | --- |
| `NETEASE_COOKIE` / `MUSIC_U` | 注入网易云登录态，才拿得到部分曲目/直链接口 |
| `QQ_UIN` + `QQ_KEY` | 注入 QQ 音乐会员 cookie，才拿得到 320k / FLAC（**成对设**） |
| `RESOLVE_TIMEOUT_MS` | 解析总超时，云端出网慢就设 `45000` |
| `HOST` / `PORT` | **不用设**：`SPACE_ID` 会自动把 `HOST` 变 `0.0.0.0`、`PORT` 变 `7860`；显式设了 `PORT` 就以你的为准 |

> ⚠️ 公开 Space + 会员 cookie = **所有访问者都在用你的账号取流**。公开出去就别塞 cookie。

## 5. HF 免费额度的边界（先看再发网址）

| 边界 | 具体含义 | 对本站的影响 |
| --- | --- | --- |
| CPU basic 免费 | 约 2 vCPU / 16 GB，**共享型** | 单人听无损够用；多人同时播 35MB FLAC 会明显变慢（代理转发吃 CPU 主要在处理流，不做转码） |
| 空闲 **48 小时** 休眠 | 48 小时没有任何入站请求才停；下次访问要等容器拉起 | 日常几乎碰不到；真碰到了就等 20~40 秒。比 Render 的 15 分钟好得多 |
| 公开 Space 任何人可见 | 源码、build log、实例都公开 | 想藏就 `-HfPrivate`（私有 Space 需要付费计划，免费额度下只能公开） |
| 构建排队 | 免费构建会排队，高峰期十几分钟 | build 慢不代表代码错；看 Build logs 里是否还在 `Building` |
| 出网流量 | 免费，但**没有 SLA**；被大量使用可能被限速 | 一首 35MB FLAC 播一遍 = 35MB 出网，走的是 HF 的带宽而不是你的 |
| 磁盘 | 免费 Space 磁盘非持久（重启可能清空） | 本服务不写磁盘，只做内存缓存（TTL 10 分钟），**不受影响** |
| 上游风控 | HF 机房 IP 段被网易云/QQ 限流的概率 | **未验证**（本机测的是家宽 IP）；症状是某些 `via` 全失败，看 `/api/debug` 的 `tried[]` |

## 6. 更新代码后怎么重新上线

```bash
git add -A && git commit -m "update"
git push hf main:main
```

HF 检测到新提交会自动重新 build。**不需要**动任何平台设置。

## 7. 排障

| 现象 | 原因 | 改法 |
| --- | --- | --- |
| Space 停在 `Building` 很久 | 免费构建排队 | 等；看 Build logs 有没有 `Building` 进度 |
| Build 失败：`Port 7860 is not exposed` | Dockerfile 没 `EXPOSE 7860` 或进程没监听 7860 | 本项目已 `EXPOSE 8080` + `EXPOSE 7860`；确认没把 `PORT` 写死成 8080 |
| Build 成功但访问 503 | 进程监听的端口和 `app_port` 不一致 | 确认 `README.md` front matter `app_port: 7860`，且没在 Space 变量里设 `PORT=8080` |
| `git push hf` 报 403 | token 没写权限 | 重新建一个 **Write** 类型的 token |
| 页面能开但点了不出声 | 用的是 Pages 前端且 `API_BASE_URL` 没填 | 填成 `https://<用户名>-<space名>.hf.space` |
| 拖进度条不动 | 反代/平台缓冲 | HF 直接暴露容器，不会缓冲；本地 `docker run` 场景见 `PUBLISH.md` 路 D 的 `proxy_buffering off` |

## 8. 一句话

**注册 HF → 建一个 Write token → `publish.ps1 -Target hf -HfRepo 用户名/music-unlock -HfToken hf_xxx` → 等 3 分钟 build → 打开 `https://用户名-music-unlock.hf.space`**，0 元、不绑卡、闲置 48 小时才休眠，别人访问和你的电脑开不开机完全无关。
