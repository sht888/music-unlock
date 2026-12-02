# 公开上线自检表（打勾式）

用法：每项都给出**怎么验 + 期望值**，验不过就别对外发网址。
把 `<BASE>` 换成你的公网域名（例：`https://music-unlock.onrender.com`），**结尾不带 `/`**。

```bash
BASE=https://music-unlock.onrender.com
```

---

## 1. 监听与健康检查（地基，不通过后面全白搭）

- [ ] **`HOST=0.0.0.0`**：容器/实例内进程绑到 `0.0.0.0`，否则平台反代打不到进程（`render.yaml` / `fly.toml` / `Dockerfile` 都已设；`server/app.js` 在检测到云平台变量时也会自动切 `0.0.0.0`）
  - 验：`docker logs` 或平台日志里有 `监听来源：HOST=0.0.0.0（显式指定）` 或 `平台变量 … → 自动 0.0.0.0`
- [ ] **`/healthz` 公网可达且 200**
  - 验：`curl -i $BASE/healthz`
  - 期望：`HTTP/2 200`，JSON 里有 `"ok"`、`"uptime"`、`"sources"`、`"version"`
- [ ] **首页 200 且带播放器**
  - 验：`curl -s $BASE/ | grep -c '<audio'` → 期望 ≥ 1
- [ ] **`/api/sources` 200 且是对象**
  - 验：`curl -s $BASE/api/sources` → 期望能看到 `"code"` 或 `"sources"` 列表
- [ ] **不存在的静态资源返回 404**（不是 200 空页）
  - 验：`curl -o /dev/null -w '%{http_code}\n' $BASE/nope.js` → 期望 `404`

## 2. CORS（只在「Pages 前端 + 另一个域名的 API」时才真的需要，但必须不误伤同源）

- [ ] **跨域放行 `/api/*` 与 `/healthz`**
  - 验：`curl -i -H 'Origin: https://someone.github.io' $BASE/api/sources | grep -i 'access-control-allow-origin'`
  - 期望：回显 `https://someone.github.io`（代码是回显 Origin，无 Origin 时退化成 `*`）
- [ ] **预检 `OPTIONS` 返回 204**
  - 验：`curl -o /dev/null -w '%{http_code}\n' -X OPTIONS -H 'Origin: https://someone.github.io' -H 'Access-Control-Request-Method: GET' $BASE/api/search` → 期望 `204`
- [ ] **暴露 `Range`/`Content-Range`/`Accept-Ranges` 给前端**（否则前端读不到总长度，进度条只能靠猜）
  - 验：`curl -i -X OPTIONS -H 'Origin: https://x.github.io' $BASE/api/stream | grep -i 'access-control-expose-headers'` → 期望含 `Content-Range`、`Accept-Ranges`、`Content-Length`
- [ ] **同源访问不被 CORS 拦**（`*` 与回显都不会拦同源；确认没手改成白名单里漏了自己的域名）
  - 验：浏览器直接开 `$BASE/` → 打开 DevTools Network，`/api/search?kw=…` 请求没有 CORS 报错红字

## 3. Range / 206（决定进度条能不能拖）

- [ ] **`/api/stream` 带 `Range` 返回 206 且有 `content-range`**
  - 验：`curl -s -o /dev/null -D - -H 'Range: bytes=0-1023' "$BASE/api/stream?source=netease&id=186001&level=standard"`
  - 期望：`206`、`accept-ranges: bytes`、`content-range: bytes 0-1023/<总长>`
- [ ] **`/api/stream` 不带 `Range` 返回 200 且 `accept-ranges: bytes`**（上游不给 Range 时后端会本地切片兜底，仍要声明支持）
  - 验：`curl -s -o /dev/null -D - "$BASE/api/stream?source=netease&id=186001&level=standard" | grep -i 'accept-ranges'` → 期望 `bytes`
- [ ] **浏览器里真的能拖**：打开网页 → 搜一首 → 播放 → 拖到中段 → 声音继续、Network 里出现新的 `206` 请求

## 4. 容量现实（最容易翻车的一节，先算账再发网址）

- [ ] **知道一笔账：一首 35MB 的无损 FLAC 完整听一遍 = 35MB 出网**
  - 本机实测过：`netease id=186001` 的完整文件是 **35,845,646 字节（约 34.2 MB）**
  - 也就是说：**100 首无损 ≈ 3.4 GB 出网**；10 个人各听 10 首 ≈ 3.4 GB。拖进度条会重复发 Range 请求，每段都真传
- [ ] **算过免费额度打满会怎样**
  - Render 免费：月度实例小时数与出网额度都用完后，服务会**被挂起/拒绝**（具体阈值以 Render 定价页为准，**本机未验证**）—— 表现通常是 `502`/平台错误页/服务变 Suspended，不是音乐接口报错
  - Fly.io：额度用完直接**扣卡/停机**（**未验证**）
  - 结论：免费额度只够自己和几个朋友轻度用，不能当公共入口
- [ ] **考虑过省流量开关**：`/api/stream?...&direct=1`
  - `via` 以 `mirror:` 开头且上游 host 落在 `*.music.126.net` / `*.music.joox.com` 时，会 **302 到上游直链**，字节不经过你的实例（省掉绝大部分出网）
  - 其它通路（`eapi`/`weapi`/`outer`/`download`/`vkey`）即使带 `direct=1` 也仍然**走你的代理**
- [ ] **（未验证项，必须在真实公网实例上才知道）多人同时用会不会触发上游 503**
  - 风险点：云平台出网是共享 IP 段，网易云/QQ/镜像 API 可能对同一 IP 段限流或返 503/验证页
  - 怎么测：找 2~3 个人同时播放**不同**的付费曲目，看 `/api/debug` 返回里的 `tried[]` 是否有大面积失败、以及响应里的上游状态码
  - 现在写的是「**未验证**」：本机测试走的是家宽 IP，不能代表机房 IP
- [ ] **超时与冷启动已经按平台调过**：`RESOLVE_TIMEOUT_MS=45000`（云端出网慢，默认 30s 容易顶到上限）

## 5. 没有鉴权这件事（公开 = 谁拿到网址谁就能用你的出口）

- [ ] **明确知道：公开实例没有任何登录/白名单**，任何人拿到 URL 就能搜、能播、能拖、能拿走 `/api/stream` 的直链
- [ ] **明确知道它消耗的是"你这条出口"**：
  - 别人的播放**算在你的**出网额度、带宽、CPU 上
  - 上游限流是按你的**出口 IP**记的账：用的人越多，你（和同 IP 段的其他用户）越容易被网易云/QQ 反爬限流 → 表现为 503 / 空响应 / 验证页
- [ ] **接受或者限流，二选一（都能做）**：
  - 接受：只把网址发给熟人，别贴到公开群/搜索引擎
  - 限流：平台侧限并发（Render 免费只有单实例，天然受限）、或在反代上按 IP 限速（Nginx `limit_req` / `limit_conn`）、或加一层简单口令（自己改 `server/app.js` 加 header 校验）
- [ ] **不把带登录态的 cookie 放到公开实例上**：一旦设了 `NETEASE_COOKIE` / `QQ_UIN`+`QQ_KEY`，**所有访问者都在用你的会员身份取流**，风险和被封都记在你账号上

## 6. 需要主动设置的环境变量清单

| 变量 | 必填 | 作用 | 不设会怎样 |
| --- | --- | --- | --- |
| `HOST` | 云上**必填** `0.0.0.0` | 监听地址；`127.0.0.1` 时平台反代打不到 | 平台健康检查失败、公网 502（`render.yaml`/`fly.toml`/`Dockerfile` 已预置） |
| `PORT` | 平台注入，通常不用手设 | 监听端口；Render/Fly 会把平台的端口注入进来 | 默认 `8080`；和平台期望不一致就 502 |
| `API_BASE_URL` | 用 Pages 时**必填** | **只给前端用**（`scripts/pages-build.mjs` 注入静态页）；告诉 Pages 上的前端 API 在哪个域名 | Pages 页面能开，`/api/*` 打到自己域名 → 404，点了不出声 |
| `RESOLVE_TIMEOUT_MS` | 建议 `45000` | 解析音源的总超时（默认 30s）；云端出网慢就调大 | 大 FLAC/冷启动时容易超时失败 |
| `NETEASE_COOKIE` | 可选 | 整段网易云 cookie（原样使用），注入登录态后才会给 `download/url/v1` 直链等 | 匿名 `os=pc`，部分曲目/接口拿不到（`code=-110`） |
| `MUSIC_U` | 可选 | 只给 `MUSIC_U` 字段，代码自动补 `os=pc; appver=…` | 同上；优先级低于 `NETEASE_COOKIE` |
| `QQ_UIN` + `QQ_KEY` | 可选（**要成对**） | QQ 音乐会员 cookie → 匿名拿不到的 320k / FLAC | QQ 侧只有匿名能拿到的码率 |
| `LOG_REQUESTS` | 可选 | 打开逐请求日志（排障用） | 无访问日志 |
| `UPSTREAM_TIMEOUT_MS` | 可选 | 单次上游请求超时（默认按 `RESOLVE_TIMEOUT_MS` 推算，上限 20s） | 用默认值即可 |
| `APP_VERSION` | 可选 | 覆盖 `/healthz` 里的 `version` | 用 `package.json` 的版本号 |

> 这些 cookie/uin/key 都是**账号凭据**：只放在平台的环境变量里，别写进仓库、别贴进 issue。

## 7. 上线后 10 分钟巡检（打勾走完再发网址）

- [ ] `curl -i $BASE/healthz` → 200，`sources[].available` 都是 true
- [ ] 网页打开 → 搜一首免费歌 → 能播 → 拖进度条能拖（见第 3 节）
- [ ] 搜一首**付费/无损**曲目 → 能解析出 `via`（不是全失败）
- [ ] `$BASE/api/debug?...`（带同一组参数）看 `tried[]`，确认失败项不是全红
- [ ] 冷启动实测：等 20 分钟不访问，再打开一次 —— 记下首字节时间（Render 免费预期 20~40 秒）
- [ ] 手机 4G（非同一网络）打开同一个网址 → 能播（证明真的是公网可达，不是本机缓存）
- [ ] 想清楚「这个网址我要发给谁」→ 决定了要不要限流 / 要不要加口令
