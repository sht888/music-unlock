---
title: 音乐解锁网页
emoji: 🎵
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# 音乐解锁 · 多音源聚合网页

本地跑的一个单页音乐播放器：Node 内置 `node:http` 起服务，前端零外链、内联 CSS/JS，完全离线渲染。
音源（网易云 / QQ音乐）由 `server/sources/*.js` 两个适配模块提供，网页只认模块契约，模块没到位也能正常打开。

- **零 npm 依赖**：不装任何包，只用 Node 内置模块 + 全局 `fetch`
- **音频走服务端代理**：`Range` 透传，进度条可拖动；同一首歌 10 分钟内不重复取地址
- **失败可读**：音源缺失 / 上游 403 / 取地址失败都会在页面红色条里写清原因

---

## 启动

### 方式一：双击
```
启动音乐网页.cmd
```

### 方式二：命令行
```bat
cd /d C:\Users\32088\Desktop\破解付费音乐
node server/app.js
```

也可以 `npm start`（`package.json` 里的 `scripts.start` 就是 `node server/app.js`）。

启动后打开：**http://127.0.0.1:8080/**

- 端口：默认 `8080`，改法 `set PORT=9000 && node server/app.js`
- 监听地址：默认 `127.0.0.1`（只本机可访问），改法 `set HOST=0.0.0.0`
- 请求日志：`set LOG_REQUESTS=1 && node server/app.js`
- 音源目录改到别处（自测/多份模块并存时有用）：`set SOURCE_DIR=D:\sources && node server/app.js`
- 停止：窗口里 `Ctrl+C`，或直接关窗口

---

## 目录结构

```
破解付费音乐/
├─ package.json              # name: music-unlock-web，无 dependencies
├─ 启动音乐网页.cmd           # 双击启动
├─ README.md
├─ public/
│  └─ index.html             # 单文件前端（内联 style + script，无外链）
└─ server/
   ├─ app.js                 # HTTP 服务：路由 + 音源聚合 + 音频流代理
   └─ sources/               # 音源适配模块（外部提供，缺失只降级不崩）
      ├─ netease.js          # 网易云
      └─ qq.js               # QQ音乐
```

---

## 音源模块契约

`server/sources/netease.js`、`server/sources/qq.js` 均为 CommonJS：

```js
module.exports = {
  code: 'netease',              // 或 'qq'
  label: '网易云音乐',           // 或 'QQ音乐'
  async search(keyword, opts) { /* -> Track[] */ },
  async resolve(track, level) { /* -> Resolved */ },
};
```

`Track`：
```js
{ source, id, name, artists: [String], album, duration /* ms */,
  cover, fee, vip: Boolean, quality: [{ level, label, br }] }
```

`Resolved`：
```js
{ url, level, br, size, type, via, expireAt, note }
```
> 可选扩展字段 `headers`（对象）：需要特定 `Referer` / `Cookie` 才能拉流时，`resolve` 里带上，服务端代理会自动合并进上游请求。

`level` 取值统一为：`standard / higher / exhigh / lossless / hires`
（QQ 侧分别对应 `128k / 192k / 320k / flac / hires`，映射在模块内部完成。服务端也接受 `128k`、`320k`、`flac`、`hi-res` 这类别名，会先归一化再传给模块。）

**模块热生效**：`server/app.js` 每次请求都会 `statSync` 模块文件，按 `mtime+size` 判断是否需要重新 `require`。
所以模块**后放进 `server/sources/` 也能直接生效，不用重启服务、不用改前端任何代码**。

---

## 路由说明

| 路由 | 说明 |
| --- | --- |
| `GET /` | 返回 `public/index.html`（`text/html; charset=utf-8`） |
| `GET /api/sources` | `[{ code, label, available, reason }]`，探测模块是否存在，缺失给 `reason` |
| `GET /api/search?kw=&sources=all\|netease,qq&limit=` | 并行查所有可用源；单个源抛错只影响该源，错误进 `errors`，**HTTP 仍 200** |
| `GET /api/url?source=&id=&level=` | 调 `resolve`，返回 `{ ok:true, data }` 或 `{ ok:false, error }`（`source=auto` 时走跨源兜底，需 `from=`） |
| `GET /api/smart-url?source=&id=&name=&artists=&duration=&level=` | **跨源兜底**：本源拿不到完整音源时，自动到另一源按「歌名+歌手」匹配后 resolve。`source=auto&from=netease\|qq` 等价写法（`from` 指明 `id` 属于哪个源） |
| `GET /api/stream?source=&id=&level=` | 服务端代理音频流，`Range` 透传（**seek 关键**）；`source=auto&from=<本源>` 走跨源兜底 |
| `GET /api/download?source=&id=&level=&name=&fname=` | 同上代理，加 `Content-Disposition: attachment; filename*=UTF-8''…`。文件名候选顺序：`fname → name → 元数据回填的歌名 → 跨源匹配到的歌名 → <source>-<id>`，扩展名取 `data.type`（mp3/flac/m4a/ape…），无 type 时按 URL 后缀推；**`note`（路由诊断串）永不作为文件名** |
| `GET /api/debug?source=&id=&level=` | `resolve` 完整 JSON + 上游 `HEAD` 结果 + 缓存命中状态，排错用（`source=auto` 时多返回 `smart{}`） |

其余路径：先尝试 `public/` 静态文件，找不到返回 JSON 404 `{ ok:false, error }`；任何 handler 抛错都被 `try/catch` 兜住返回 500 JSON，**单个请求不会拖垮服务**。

### `/api/search` 返回结构

```json
{
  "ok": true,
  "keyword": "周杰伦",
  "sources": ["netease", "qq"],
  "counts": { "netease": 30, "qq": 30 },
  "total": 60,
  "took": 812,
  "results": [ { "source": "netease", "id": "186016", "name": "晴天", "artists": ["周杰伦"], "...": "..." } ],
  "errors": { "qq": "音源模块缺失：server/sources/qq.js（放入该文件后自动生效，无需重启服务）" }
}
```

音源全部缺失时同样是 `200`：`{ ok:true, results:[], errors:{ netease:"…", qq:"…" } }`。

### 音频流代理细节（为什么能拖动进度条）

1. 先 `resolve` 拿真实直链（命中 10 分钟内存缓存就直接复用，seek 不重复取地址）
2. 向直链发 `GET`，**把浏览器的 `Range` 原样透传**，并带 `accept-encoding: identity` 避免内容被压缩后长度错乱
3. 上游返回 `206`：`Content-Range` / `Content-Length` / `Accept-Ranges` 原样回给浏览器
4. 上游返回 `200`（忽略了 Range）但长度已知：本地按字节切片，自己回 `206 + Content-Range`，浏览器照样能跳
5. 上游 `403 / 404 / 5xx`，或 2xx 但 `content-type` 是 html/json、无 Range 时长度小于 1KB：一律 `502` + JSON，并在响应头 `X-Upstream-Error` 写上原因
6. 浏览器断开（暂停 / 换歌 / 关页面）→ 上游连接随之 `abort`，不泄漏

**缓存**：`(source, id, level)` → `resolve` 结果，TTL 10 分钟；同时尊重模块返回的 `expireAt`（提前 30 秒失效）。缓存 500 条上限，按时间淘汰。

---

## 音频源优先级说明

- **音源选择**：页面顶部「音源」两个 pill 复选，只查勾选的源；`/api/search` 内部对可用源**并行**请求，互不阻塞
- **音质选择**：`标准(128k) → 较高(192k) → 极高(320k) → 无损(FLAC) → Hi-Res`，页面右下下拉；选择写进 `localStorage` 的 `music-unlock.level`，刷新后保持
- **降级由模块负责**：网页只把用户选的 `level` 传下去。某个音质拿不到时，模块返回什么 `via` / `note` 页面就显示什么 —— 所以播放条上的 `via: xxx` 就是当前实际走的通道级别，用来判断是否被降级
- **多源结果**：按勾选顺序拼在一个列表里，每条带 `网易云 / QQ音乐` 徽标；同一首歌两个源都在时会出现两条，各取所需
- **音质徽标**：来自模块返回的 `quality[]`，标出该曲目支持的档位

### 跨源兜底（`/api/smart-url` 与 `source=auto`）

**起始音源**：`source=netease|qq` 直接指明；或用 `source=auto&from=netease|qq`（两者等价，`from` 必填，缺了统一 400）。

**只有 id、没有歌名/歌手时**：先反查元数据，再进匹配流程 —— 顺序是 ① 模块 `getTrack(id)`（若实现了）② 模块内部 `fetchMeta(id)`（网易云有）③ 用 id 做一次轻量 `search` 且必须 id 完全一致 ④ 直连歌曲详情接口（QQ `fcg_play_single_song.fcg`、网易云 `api/song/detail`）。全都拿不到就不发起跨源查询，`tried[]` 写明原因。反查成功时响应里 `meta.backfilled:true` 并带 `meta.name/artists/duration`。

单个源拿不到完整音源时，服务端会拿「歌名 + 主歌手 + 时长」去**另一个源**搜同一首歌，命中就切过去：

1. **本源先试**：`source` + `id` 直接 `resolve`
2. **判定失败**：抛错 / 没有 url / 判定为试听片（规则见下表）

   | 判定 | 条件 | 结果 |
   | --- | --- | --- |
   | **试用片（真失败）** | `est_kbps = size×8 ÷ (duration_ms/1000) ÷ 1000` **< 96** | `trial` 非空 → 触发跨源 |
   | **试听片（真失败）** | 以 `est_kbps` 就近落到编码档反推时长，覆盖不到曲目时长 **50%** | `trial` 非空 → 触发跨源 |
   | **全曲（接受）** | `est_kbps ≥ 96` 且覆盖率 ≥ 50% | 直接返回，不再跨源 |
   | **降档（接受）** | 全曲，但 `est_kbps < 请求档位 × 0.85` | 返回 `degradedQuality:true` + `actualLevel`，**不标试听** |

   > **判据只看实际拿到的东西，不看请求档位。** 早期版本按「请求 320k 应有 10.26MB，实得 4.29MB」判过试听片，结果把「镜像降档的完整 128k 全曲」误杀成试听片，用户反而只能听 30 秒。现在 4.29MB / 269s → `est=134kbps ≥ 96` → 判为**全曲 + 降档**（`degradedQuality:true`、`actualLevel:"standard"`），前端显示「降档：请求 320k → 实得 134k」而不是「⚠ 试听」。
   >
   > 为什么用 96kbps 而不是更高的门槛：30 秒试听片按全曲时长反推出来只有 20~30kbps（实测《发如雪》960887 字节 / 299s → 26kbps），与真 128k 全曲（134kbps）差一个数量级，96 这条线能把两者彻底分开；再往上加门槛就会开始误杀低码率全曲。
3. **跨源匹配**：在另一源按四级查询逐步放宽，命中即停
   | 顺序 | 查询 | limit | 说明 |
   | --- | --- | --- | --- |
   | 1 | `歌名 主歌手` | 10 | 最准 |
   | 2 | `歌名` | 10 | 歌手名写法不同（feat./别名）时兜底 |
   | 3 | `主歌手 歌名` | 30 | 搜索排序对词序敏感 |
   | 4 | `主歌手` | 100 | **网易云按歌名搜会过滤掉版权原曲，按歌手搜才搜得到**（如《发如雪》原曲只出现在 `kw=周杰伦` 的结果里），靠歌名相似度筛 |
4. **打分**：`score = 0.7×歌名相似度 + 0.3×歌手交集`，时长接近再加分、差得多（Live/翻唱/剪辑版）倒扣。相似度用字符二元组 Dice 系数，先去括号装饰（`(Live)`、`[原唱: xxx]`）与标点。阈值：歌名相似度 ≥ 0.60、歌手有交集、综合 ≥ 0.66
5. **多候选重试**：按分数从高到低最多试 3 个候选（总耗时 > 25s 提前收手）；`tried[]` 每条带该候选的 `est_kbps` 与 `size`，一眼看出为什么被淘汰
6. **都失败**：两源都只有试听片时，返回其中 **est_kbps 最高**的那条并标 `preview:true / degraded:true`（前端显示「⚠ 试听」+ 两源失败原因）；两源连试听片都没有才返回 `{ ok:false, error, tried:[{source,reason}] }`

返回结构：
```json
{
  "ok": true,
  "data": {
    "url": "https://…", "level": "exhigh", "br": 320001, "size": 12764517, "type": "mp3",
    "via": "eapi", "preview": false,
    "cross": true,                       // 是否跨源命中
    "matched": { "source": "netease", "id": "5257138", "name": "屋顶",
                 "artists": ["周杰伦","温岚","吴宗宪"], "duration": 319039,
                 "score": 1, "titleSim": 1, "artistSim": 1, "query": "歌名+歌手「屋顶 温岚」", "attempt": 1 },
    "tried": [{ "source": "qq", "reason": "QQ音乐：resolve 返回的播放地址无效：(空)" }],
    "resolvedFrom": "netease", "smartCached": false
  }
}
```

`/api/stream` 与 `/api/download` 传 `source=auto&from=<netease|qq>` 时先做同一套跨源兜底再代理，`from` 指明 `id` 属于哪个源（缺 `from` 会明确报错）。上游响应会带 `X-Cross-Source`、`X-Via`、`X-Preview` 头，便于确认实际走的通道。

**缓存**：`(source, id, level, 归一化歌名|歌手)` → 整条 smart 结果，10 分钟；底层 `(实际源, 实际id, level)` 的 resolve 结果另有 10 分钟缓存。所以 `/api/smart-url` 命中后，紧接着的 `/api/stream?source=auto`、`/api/download?source=auto` 都复用同一份 resolve，**seek 不会重复取地址**。

---

## 常见错误与对应原因

| 现象 | 页面上看到的提示 | 原因 / 处理 |
| --- | --- | --- |
| 顶部状态条显示「不可用」 | `音源模块缺失：server/sources/xx.js` | 别人负责的模块还没放进来。放进去后自动生效，不用重启 |
| 顶部状态条显示「加载抛错」 | `音源模块 … 加载抛错：<err>` | 模块内部 top-level 抛异常，按提示的报错修模块 |
| 搜索返回空列表但页面不报错 | `关键词「x」共 0 条结果（音源返回空）` | 关键词没命中，或音源接口风控要求登录 |
| 红色条：「部分音源拉取失败」 | `网易云：xxx 超时（20000ms）` | 该源接口慢/被限流。单源失败不影响另一个源的结果 |
| 播放报「音频源不可用」 | `MEDIA_ERR_SRC_NOT_SUPPORTED` | 上游 403 / 直链过期 / VIP 曲目拿不到全曲。打开 `/api/debug?source=&id=&level=` 看 `resolve` 与上游 `HEAD` |
| 播放报「网络错误」 | `MEDIA_ERR_NETWORK` | `/api/stream` 返回 502。响应头 `X-Upstream-Error` 有具体原因（上游状态码 / 内容类型 / 内容过短） |
| 进度条拖不动 | （无提示，音频只从头播） | 上游既忽略 Range 又不给 `Content-Length`，服务端无法切片。换音源或换音质再看 |
| 卡片/播放条出现「跨源 → QQ音乐」 | `跨源兜底 → QQ音乐《歌名》` | 本源拿不到完整音源，已自动切到另一源。`via` 显示实际通道，`matched` 里有匹配依据（分数/查询/第几个候选） |
| 出现「降档 → 134kbps」 | 播放条 `降档：请求 320k → 实得 134k` | 拿到的是**完整全曲**，只是镜像降了码率。不是错误，红条不弹；`actualLevel` 会按实测码率归类（<160→standard，<224→higher，<352→exhigh，<1000→lossless，否则 hires） |
| 响应里 `qualityUnknown:true` / 头 `X-Quality-Unknown: 1` | `元数据缺失，无法按码率校验，仅依据音源标记判为可用` | 请求没带 name/duration，且服务端四级反查（模块 getTrack → 内部 fetchMeta → 按 id 搜索 → 直连详情接口）都没拿到时长，码率/体积校验无法进行。这时**不会假装全曲**，响应显式标 `qualityUnknown`，是否可播仅取决于音源自己有没有标 `preview` |
| 下载文件名变成 `netease-185906.flac` 这种 | — | 说明 `fname`/`name`/元数据回填/跨源匹配 四路都没拿到歌名，落到了最后的 `<source>-<id>` 兜底。文件名里不会再出现 `code=`、`route=`、`;` 这类诊断串 |
| 出现「⚠ 试听」 | `只拿到试听片段（已尝试跨源兜底）` | 实测码率 < 96kbps 或反推时长不到曲目一半，两个源都只有试听片。红条里按 `tried[]` 逐条列出每个源的原因及该候选的 `est_kbps`/`size`（QQ 常见 `vkey` 只回试听、网易云该曲无匿名完整音源） |
| `/api/smart-url` 返回 502 | 红条列出两个源的原因 | 两源都没拿到任何可播放地址。看 `/api/debug?source=auto&from=qq&id=…&name=…` 的 `smart.tried[]` |
| `source=auto 需要 from=` | 400 JSON | `source=auto` 必须带 `from=netease` 或 `from=qq`，告诉服务端这个 `id` 属于哪个源。`/api/smart-url`、`/api/url`、`/api/stream`(含 `/api/download`) 三者**统一 400 + 同一句提示** |
| 请求里只有 `id`、没带 `name/artists` | 响应 `meta.backfilled:true` | 服务端会自己反查元数据（顺序：模块 `getTrack` → 模块内部 `fetchMeta` → 按 id 轻量搜索 → 直连歌曲详情接口），拿到歌名/歌手/时长后再走跨源匹配。全都拿不到时 `tried[]` 会写「未提供歌名/歌手，且无法从 X 反查到元数据，未发起跨源查询」 |
| 下载得到 0 字节 | 红色条「下载失败：取不到播放地址」 | 前端下载前先用 `/api/url` 探一次，探不通就不触发下载，避免空文件 |
| `EADDRINUSE :8080` | 控制台 `listen EADDRINUSE` | 8080 被占。`set PORT=8081 && node server/app.js`，或关掉旧进程：`netstat -ano \| findstr :8080` |
| 页面一直「加载中」 | 状态条不动 | 服务没起来或端口不对。确认控制台打印的 `http://127.0.0.1:8080/` |
| `node` 不是内部或外部命令 | （控制台） | Node 没进 PATH，或版本过低（需 ≥18，本机实测 v26） |

排错首选 `/api/debug`：
```
http://127.0.0.1:8080/api/debug?source=netease&id=186016&level=exhigh
```
它会同时给出 `resolve` 的完整返回、上游 `HEAD` 的状态码与全部响应头、缓存是否命中，一眼看出是「取地址失败」还是「地址拿到了但上游不给流」。

---

# 部署（推上 GitHub + 长期在云上跑）

本地跑通的东西想长期在云上跑，需要三块配置：**自动切 `0.0.0.0`**、**`/healthz` 健康检查**、**CORS**。`server/app.js` 已经内置这三块，仓库里也带齐了各平台的部署文件。

| 文件 | 作用 | 平台 |
| --- | --- | --- |
| `Dockerfile` / `.dockerignore` | `node:22-alpine` 镜像，零依赖（不跑 `npm install`），带 `HEALTHCHECK` | 任意支持 Docker 的地方 |
| `render.yaml` | Render Blueprint：web service、`/healthz`、free、autoDeploy | Render |
| `railway.json` + `Procfile` | 两条任选其一都能起服务 | Railway / Heroku 系 |
| `fly.toml` | `internal_port=8080`、`force_https`、health check、`min_machines_running=1` | Fly.io |
| `.github/workflows/ci.yml` | 语法检查 + 起服务打各端点（不跑外网付费曲，避免上游限流让 CI 飘） | GitHub Actions |
| `.github/workflows/pages.yml` | 只发前端静态页到 GitHub Pages，构建时注入 API 基址 | GitHub Pages |
| `.github/workflows/keepalive.yml` | 每 10 分钟 ping 一次 `/healthz`，降低免费实例休眠概率 | GitHub Actions |
| `deploy/cloud-notes.md` | 平台能力对照表（免费额度 / 休眠 / 出网风控 / 已知限制） | —— |

## 部署前先理解三件事

**1. 服务在云上必须监听 `0.0.0.0`。**
`HOST` 默认还是 `127.0.0.1`（本地习惯不变）。当平台注入了 `RENDER` / `FLY_APP_NAME` / `RAILWAY_ENVIRONMENT` / `DYNO` / `PORT` 任一变量、且你没显式设 `HOST` 时，服务自动改听 `0.0.0.0`。容器里另外用 `ENV HOST=0.0.0.0` 固定住。

```powershell
# 本机验证这一步（证据见文末 V4）
$env:RENDER="true"; $env:PORT="8092"; node server/app.js   # netstat 显示 0.0.0.0:8092
```

**2. 健康检查端点是 `/healthz`。**

```bash
curl -sS https://<你的域名>/healthz
# {"ok":true,"uptime":12.3,"sources":[{"code":"netease","available":true},{"code":"qq","available":true}],"version":"1.0.0",...}
```

Render / Fly / Docker 的探针都打它。`sources[].available=false` 说明 `server/sources/*.js` 没进容器，检查 `.dockerignore` 有没有误排 `server`。

**3. 前端和 API 可以是两个域名，靠 CORS 打通。**
`/api/*` 与 `/healthz` 已加 CORS：回显 `Origin`（无 Origin 时 `*`）、放行 `GET,HEAD,OPTIONS`、放开 `Range`/`Content-Type`、暴露 `Content-Range`/`Accept-Ranges`/`Content-Length` 与全部 `X-*` 质量标记；`OPTIONS` 预检直接 204。所以 GitHub Pages 的前端能直接播另一台机器上的 Node 服务。

前端 API 基址的优先级：**localStorage 手填** > `window.__API_BASE__` > `<meta name="api-base">` > 空（同源）。页面上那个可折叠的「服务地址」就是改这个值，保存后立即生效。

## 路径 A：Render（推荐，免 Docker）

1. 把仓库推上 GitHub（`main` 分支）。
2. Render Dashboard → **New → Blueprint** → 选这个仓库 → Render 自动读 `render.yaml` → **Apply**。
   不想用 Blueprint 就手动建 **New → Web Service**：Runtime 选 `Node`，Build Command 留空（零依赖），Start Command 填 `node server/app.js`，Health Check Path 填 `/healthz`。
3. 起来后拿到域名，例如 `https://music-unlock-xxxx.onrender.com`。
4. 进仓库 Settings → Secrets and variables → Actions → **Variables** → 新建 `API_BASE_URL`，值就是这个域名（**不带结尾斜杠**）。
   - Pages 前端靠它注入 API 基址；
   - keepalive 靠它 ping。
5. 验证：

```bash
curl -sS https://music-unlock-xxxx.onrender.com/healthz
curl -sS https://music-unlock-xxxx.onrender.com/api/sources
```

浏览器打开该域名 → 搜一首免费曲 → 点播放。

**免费实例的代价**：15 分钟没有入站请求就休眠，下一次访问要 **20~40 秒**冷启动（`/healthz` 会超时一次，再刷就好）。`.github/workflows/keepalive.yml` 每 10 分钟 ping 一次来降低休眠概率——但 **GitHub Actions 的 `schedule` 本身会排延迟甚至跳过，这只是降低概率，不是 SLA**。要稳态就升付费实例，或看路径 B/C 自建。

## 路径 B：Railway / Fly.io（能常驻，不睡）

**Railway**（认 `railway.json`，也认 `Procfile`，两条都在仓库里）：

```bash
railway login
railway init            # 关联本目录
railway up              # 按 railway.json 起：startCommand=node server/app.js，健康检查 /healthz
railway domain          # 拿公网域名
```

**Fly.io**（认 `fly.toml` + `Dockerfile`）：

```bash
fly auth login
fly launch --copy-config --no-deploy     # 用了仓库里的 fly.toml/app 名，只建 app 不立刻部署
fly deploy
fly secrets set RESOLVE_TIMEOUT_MS=45000 # 需要调参时才用；HOST/PORT 已在 fly.toml 的 [env] 里
fly status                               # 看 healthy / 机器数
```

`fly.toml` 里 `min_machines_running = 1` + `auto_stop_machines = false` → 不缩容到 0，也就没有冷启动；代价是一直计费（免费额度会先耗尽）。

验证（两个平台都一样）：

```bash
curl -sS https://<域名>/healthz
curl -sS https://<域名>/api/sources
curl -sS -o /dev/null -w '%{http_code}\n' -H 'Range: bytes=0-99' \
  'https://<域名>/api/stream?source=auto&from=netease&id=186001&level=exhigh'   # 期望 206
```

## 路径 C：任意 VPS + Docker

```bash
git clone <你的仓库地址> && cd <仓库目录>
docker build -t music-unlock .
docker run -d -p 8080:8080 --restart=always --name music music-unlock
docker ps                                   # STATUS 里应出现 (healthy)，那是 HEALTHCHECK 在打 /healthz
```

验证：

```bash
curl -sS http://127.0.0.1:8080/healthz
curl -sS http://127.0.0.1:8080/api/sources
# 浏览器打开 http://<VPS公网IP>:8080/
```

要 HTTPS/域名就在前面挂 nginx 或 Caddy（反代到 `127.0.0.1:8080`，`proxy_buffering off` 让音频流别被缓冲卡住）。容器里已有 `HOST=0.0.0.0 PORT=8080`，不用再传环境变量。

## GitHub Pages：只放前端，必须配一个 Node 域名

`pages.yml` 只发布 `public/index.html` 这一个静态文件，**它是纯静态的**：没有 Node 就没有 `/api/*`。

- 页面能打开、音源状态条显示「接口不可达」→ 就是没配 API 基址；
- **不配 `API_BASE_URL` 的话，页面可以打开但点了播放不出声。**

步骤：

1. 先按 A/B/C 把 Node 服务跑起来，拿到域名。
2. 仓库 Settings → Pages → Source 选 **GitHub Actions**。
3. 仓库 Settings → Secrets and variables → Actions → **Variables** → `API_BASE_URL` = Node 服务域名（例如 `https://music-unlock-xxxx.onrender.com`，不带斜杠）。
4. push 到 `main`（或手动跑 `Deploy Pages` workflow），构建日志里会打印 `[pages] API 基址 = https://...`。
5. 打开 `https://<用户名>.github.io/<仓库名>/` → 展开顶部「服务地址」，确认显示的是 Node 域名（同源会显示「同源」）。

`API_BASE_URL` 留空 → 页面按同源处理，适合「Pages 只做镜像、实际用 Node 域名访问」的场景。

## 省带宽（重要，尤其免费额度）

音频流是**服务端代理**：每次播放、每次拖进度条，都是这台机器把字节转发给浏览器。一首 35MB 的 FLAC 完整播一遍 = **35MB 出网**。反复听歌很容易把免费额度打满。

`/api/stream` 支持一个可选开关 `direct=1`：当这条通路本来就是「无 Referer 校验的公网直链」（`via` 以 `mirror:` 开头，且落在 `*.music.126.net` / `*.music.joox.com`）时，直接 **302** 到上游，让浏览器自己去上游取流，不占本机带宽。需要 Referer 的通路（`eapi` / `vkey` / `vkey-vip` 这类落在 `ws.stream.qqmusic.qq.com` 的链接）继续走代理。

前端没有加按钮，手动试：

```bash
# 应当 302 + Location: https://hk.stream.music.joox.com/...
curl -sS -o /dev/null -D - 'http://127.0.0.1:8080/api/stream?source=auto&from=netease&id=186001&level=exhigh&direct=1' | grep -i -E '^HTTP|^location'

# 需要 Referer 的通路不会 302，仍然 200/206 走代理
curl -sS -o /dev/null -D - 'http://127.0.0.1:8080/api/stream?source=qq&id=<songmid>&level=exhigh&direct=1' | grep -i '^HTTP'
```

浏览器跨域直连上游时，音频请求不再经过本服务——所以 `direct=1` 只适合自己能直连这些 CDN 的场景；上游换了校验策略就退回默认（不带 `direct`）。

## 环境变量一览

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1`（平台注入环境变量时自动 `0.0.0.0`） | 监听地址 |
| `PORT` | `8080` | 监听端口（云平台通常自动注入） |
| `RESOLVE_TIMEOUT_MS` | `30000` | 单音源 resolve 总时限；云上出网慢可放宽到 `45000` |
| `UPSTREAM_TIMEOUT_MS` | `20000`（设了 `RESOLVE_TIMEOUT_MS` 则取其一半，夹在 5~20s） | 上游响应头超时 |
| `SOURCE_DIR` | `server/sources` | 音源模块目录 |
| `APP_VERSION` | `package.json` 的 `version` | `/healthz` 里报的版本号 |
| `LOG_REQUESTS` | 未设 | 设任意值开启每请求日志 |

## 部署自测清单（本机已跑通，见下列证据）

| 检查 | 命令 | 期望 |
| --- | --- | --- |
| V1 监听与健康检查 | `HOST=0.0.0.0 PORT=8091 node server/app.js` + `curl /healthz` | 200，JSON 含 `ok`/`uptime`/`sources`，`netstat` 显示 `0.0.0.0:8091` |
| V2 CORS | `curl -i -H 'Origin: https://example.github.io' /api/sources` | 含 `access-control-allow-origin: https://example.github.io` |
| V2 预检 | `curl -i -X OPTIONS -H 'Origin: https://x' /api/search` | `204` + allow 头 |
| V3 Range + CORS | `curl -i -H 'Range: bytes=0-99999' -H 'Origin: ...' /api/stream?...` | `206` + `content-range` + expose 头含 `Content-Range` |
| V4 平台自动 0.0.0.0 | `RENDER=true PORT=8092 node server/app.js`（不设 HOST） | `netstat` 显示 `0.0.0.0:8092` |
| V5 前端基址 | `node scripts/pages-build.mjs` 后检查 meta 与拼址点 | 请求地址前缀变成注入的域名；留空则同源 |
| V6 CI 彩排 | 逐条跑 `.github/workflows/ci.yml` 里的命令 | 全绿 |
| V7/V8 git | `git log --oneline` / `git status --ignored --short` | 有提交；`evidence/`、`probe/`、`*.log` 在 ignored |

## 推送到 GitHub 还需要什么（纯技术前置）

| 项 | 说明 |
| --- | --- |
| 仓库地址 | 形如 `https://github.com/<owner>/<repo>.git`；本地还没有 remote，`git remote add origin <地址>` |
| 凭据 | 没有 `gh` CLI 时用 **Personal Access Token** 走 HTTPS：`git push https://<token>@github.com/<owner>/<repo>.git main`；或用 SSH key（`ssh-keygen -t ed25519`，公钥贴到 GitHub → SSH keys） |
| 分支名 | 建议 `main`（`pages.yml` 的触发分支写死 `main`，改名要同步改 workflow） |
| 身份 | 本仓库已本地配置 `user.name` / `user.email`（不动全局）；换机器提交前记得也配 |
| Pages 开关 | Settings → Pages → Source 选 **GitHub Actions**，否则 `pages.yml` 部署会失败 |
| 仓库变量 | `API_BASE_URL`（Pages 注入 + keepalive 都要用） |
| 免费/私有 | 私有仓库用 Pages 需要相应套餐；公开仓库无此问题 |
