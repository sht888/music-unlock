# 云托管能力对照（music-unlock）

写这份表的规矩：**能在这台机器上真跑出来的事实才当事实写，其余一律标「未验证」**。
平台额度/休眠策略随时会改，部署前请以平台当时的定价页为准；下表里的「免费额度」只作为量级参考。

## 0. 本机已实测的事实（可复现）

| 事实 | 值 / 结论 | 怎么验证的 |
| --- | --- | --- |
| 运行时 | Node v26.13.1（`package.json` 只要求 `>=18`），纯 `node:` 内置模块，**零 npm 依赖** | `node -v`；`package.json` 无 `dependencies` |
| 运行时代码体量 | `server/` + `public/` + `package.json` 合计约 **201 KB**，8 个运行时文件 | 遍历统计 |
| 常驻内存 | 双音源模块加载后 RSS **约 66 MB**（Windows x64） | `Get-Process` 读 `WorkingSet64` |
| 监听行为 | `HOST=0.0.0.0` → `0.0.0.0:8091` LISTENING；设 `RENDER=true` 不设 `HOST` → `0.0.0.0:8092` | `netstat -ano` |
| 健康检查 | `GET /healthz` → 200，JSON 含 `ok` / `uptime` / `sources[].available` / `version` | `curl -i` |
| CORS | `/api/*`、`/healthz` 回显 `Origin`；`OPTIONS` 预检 204；暴露 `Content-Range` 等头 | `curl -i -H 'Origin: …'` |
| Range 代理 | 带 `Range: bytes=0-99999` 拿 **206** + `content-range: bytes 0-99999/35845646` | 对 `netease id=186001` 实测 |
| 直链 302 | `?direct=1` 且 `via=mirror:joox` → **302** `Location: https://hk.stream.music.joox.com/…` | 同上曲目 |
| 代理兜底 | `via=vkey`（QQ）带 `direct=1` 仍是 **206** 走代理，不 302 | `qq id=0027oMO61wWi55` |
| 本机出网 | 能访问网易云/QQ/各镜像 API，解析与取流都通 | 上述实测 |

## 1. 平台能力对照表

| 平台 | 能不能跑这个 Node 服务 | 免费额度 | 休眠 / 冷启动 | 出网被音乐平台风控的可能 | 已知限制 |
| --- | --- | --- | --- | --- | --- |
| **Render**（`render.yaml`） | 能：官方 `runtime: node`，`startCommand: node server/app.js`，`/healthz` 当探针 | 免费 web service 有月度小时数上限；具体数字**未验证**（以 Render 定价页为准） | 免费实例约 15 分钟无请求休眠，再访问需 20~40 秒冷启动——**未验证**（本机无法模拟 Render 的休眠器） | 中：出网是共享 IP 段，镜像类 API 可能限流或返回验证页；本次**未验证**（本机走的是家宽 IP） | 免费实例 CPU 共享，35MB FLAC 的镜像校验/转发会明显变慢；磁盘不可写持久化（本服务不依赖磁盘） |
| **Railway**（`railway.json` / `Procfile`） | 能：Nixpacks 直接跑 `node server/app.js`，`healthcheckPath` 生效 | 试用额度 / 免费计划条款**未验证** | 无请求会自动缩容；具体阈值**未验证** | 中高：出网 IP 池被大量用户共用，镜像 API 更容易限流；**未验证** | 需要绑卡才能开通的时段较多；`numReplicas>1` 时内存缓存不共享（本服务靠内存缓存 resolve 结果，多副本会各算各的） |
| **Fly.io**（`fly.toml`） | 能：自带 `Dockerfile`，`internal_port=8080`，`/healthz` 健康检查 | 按机器小时计费，小额试用额度；**未验证** | `min_machines_running=1` + `auto_stop_machines=false` → 不缩 0、无冷启动；代价是一直计费 | 中：可选区域多（`hkg`/`nrt` 离国内近），但仍是机房 IP；**未验证** | 免费额度很容易被「常驻 1 台」吃掉；出网流量单独计费 |
| **任意 VPS + Docker**（`Dockerfile`） | 能：`docker build` + `docker run`，镜像内置 `HEALTHCHECK` | 无免费额度概念（按 VPS 计费） | 不休眠（`--restart=always`） | 低~中：独占 IP，若被音乐平台拉黑只能换 IP；**未验证** | 需要自己配 HTTPS/反代；nginx 要 `proxy_buffering off`，否则音频流会被缓冲住 |
| **GitHub Pages** | **不能**：纯静态，没有 Node 运行时，`/api/*` 一律 404 | 公开仓库免费 | 无休眠（CDN） | 不适用（Pages 不代理音频） | **只能放前端**：`API_BASE_URL` 必须指向上面某个 Node 域名，否则页面能开但不出声；Pages 域名是 `*.github.io`，跨域靠后端 CORS（已配） |
| **GitHub Actions（keepalive）** | 不是托管，只负责定时 ping | 免费额度按仓库/套餐给分钟数 | 定时任务本身会排队延迟甚至跳过 | 不适用 | **只是降低休眠概率，不是 SLA**；每次 ping 计入 Actions 分钟数 |

> 「未验证」= 本机没有该平台账号/环境，无法给出实测结论。不要把这些数字当成承诺。

## 2. 带宽风险（这条最容易被忽略）

音频是**服务端代理**：`/api/stream` 把上游字节转发给浏览器。

- 一首 35MB 的 FLAC 完整听一遍 = **35MB 出网**；实测 `netease id=186001` 的完整文件是 **35,845,646 字节（约 34.2 MB）**。
- 拖进度条会重新发请求（Range），但每次仍要真传所请求的那一段；一首歌反复拖动听十几遍，出网量按份数叠加。
- 免费额度（无论哪家）都很容易被「随便听几首无损」打满，之后要么 402 要么被限速。

**省带宽的开关**：`/api/stream?...&direct=1`

| 通路（`via`） | `direct=1` 行为 | 是否占本机带宽 |
| --- | --- | --- |
| `mirror:joox`（`hk.stream.music.joox.com`） | 302 到上游直链 | 否 |
| `mirror:*` 落在 `*.music.126.net` | 302 到上游直链 | 否 |
| `eapi` / `weapi` / `outer` / `download`（网易云） | 继续走代理 | 是 |
| `vkey` / `vkey-vip` / `mirror:*`（QQ，`ws.stream.qqmusic.qq.com` 等） | 继续走代理 | 是 |

判定只看两件事：`via` 以 `mirror:` 开头**且**上游 host 落在 `*.music.126.net` / `*.music.joox.com`。上游一旦给这类直链加上 Referer 校验，302 出去就会被 403——那时不带 `direct=1` 即可退回代理。

## 3. 其它已知限制

| 限制 | 影响 | 规避 |
| --- | --- | --- |
| resolve 结果只在**进程内存**里缓存（TTL 10 分钟） | 重启/扩缩容后缓存清空，首访要重新解析（慢 5~30s） | 单副本部署；或前置换缓存层 |
| 多副本（Railway `numReplicas>1`、Fly 多机） | 每个副本各算一份缓存，命中率下降 | 保持 1 副本 |
| 上游接口随时变（vkey/签名/风控） | 某天起某个 `via` 全部失败 | 看 `/api/debug` 的 `tried[]` 定位；`server/sources/*.js` 是热加载的，改完不用重启 |
| 云平台出网被限速 | 大 FLAC 首字节时间变长，可能顶到 `RESOLVE_TIMEOUT_MS` | 调大 `RESOLVE_TIMEOUT_MS`（如 45000）；或用 `direct=1` 少走本机 |
| Render/Fly 免费层出网 IP 共享 | 镜像 API 可能返回验证页/空响应 | 换区域、换平台，或自建 VPS |
| 无 HTTPS 时浏览器限制 | 混合内容（HTTPS 页面调 HTTP 接口）会被拦 | 后端一律用平台给的 HTTPS 域名，不要回填 `http://` |
| `API_BASE_URL` 带结尾斜杠 | 拼出 `https://x//api/...` | `pages-build.mjs` 与前端都会去掉结尾 `/`；手填时别带 |

## 4. 一句话结论

- **只想先跑起来**：Render 免费 + `render.yaml`，接受 20~40 秒冷启动。
- **不能接受冷启动**：Fly.io（`min_machines_running=1`）或自己的 VPS（Docker）。
- **前端想用 Pages**：Pages 只能是门面，真正的 Node 域名写进仓库变量 `API_BASE_URL`。
- **怕额度被打满**：优先保证「能 302 的通路就 302」，别无脑全量代理无损。
