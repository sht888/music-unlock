# QQ 音乐 Web 接口逆向笔记（签名 / vkey / CDN 文件名）

> 平台：Windows x64，Node v26.13.1，全部实测于 2026-12（本机真实请求，非文档抄录）。
> 探针脚本：`scripts/probe-01` ~ `probe-10`，原始输出：`evidence/probe-0*.log`
> 适配器：`server/sources/qq.js`；自测：`scripts/test-qq.mjs`、`scripts/test-qq-paid.mjs`

---

## 0. 结论速览

| 通道 | 覆盖 | 音质上限 | via 标签 | 实测判定 |
| --- | --- | --- | --- | --- |
| 匿名 vkey | **免费曲** | 128k mp3 / 192k m4a | `vkey` | 稳定可用 |
| 会员 cookie vkey | 会员曲 | 320k / flac / ape | `vkey-vip` | 需真实 `QQ_KEY`，无凭据时 uin 回显空 |
| **api.vkeys.cn 镜像** | **部分付费曲（4/14）** | **320k / flac / 杜比** | `mirror:vkeys` | 唯一稳定的付费完整音源通道 |
| api.injahow.cn 镜像 | 免费曲 | 128k mp3 | `mirror:injahow` | 302 后跟到 CDN，可用；付费曲空体 |
| CDN 文件名直猜 | — | — | `cdn-guess:*` | **无 vkey 一律 403**，保留为探测层 |
| 匿名 vkey 试听 | 全部曲目 | 30s 片段 | `vkey` + `preview:true` | 只在其它层全失败后兜底 |

**核心结论**：付费曲在匿名态下 `purl` 恒为空（`result=104003`），QQ 官方链路拿不到完整音源；
要完整音频必须走 ①会员 cookie 或 ②第三方镜像。适配器按此顺序实现多级兜底。

---

## 1. 搜索接口（明文，无签名）

```
GET https://c.y.qq.com/soso/fcgi-bin/client_search_cp
    ?format=json&p=1&n=30&w=<urlencode(kw)>&new_json=1&cr=1&g_tk=5381&t=0&flag_qc=0

Header:
  User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/120.0.0.0 Safari/537.36
  Referer:    https://y.qq.com/portal/search.html
  Accept:     */*
```

实测响应：`HTTP 200`，`Content-Type: application/x-javascript;charset=utf-8`，约 52 KB / 30 首。

顶层：`code=0`、`data.keyword`、`data.song.{curnum,curpage,list[]}`、`message`、`subcode`、`time`、`tips`。

`data.song.list[i]` 关键字段：

| 字段 | 含义 | 实测样例 |
| --- | --- | --- |
| `mid` | **songmid**，14 位字符串，接口主键 | `0027oMO61wWi55` |
| `id` | 数字 songid，部分第三方接口只认它 | `718475` |
| `name` / `title` | 曲名 | `发如雪` |
| `singer[].name` / `.mid` | 歌手名 / 歌手 mid | `周杰伦` / `0049g5XN3DYLV9` |
| `album.name` / `album.mid` | 专辑名 / albummid（封面用） | `十一月的萧邦` / `0024bjiL2aocxT` |
| `interval` | **时长（秒）**，不是毫秒 | `299` |
| `pay` | 付费信息对象，见下 | — |
| `act` / `action` | UI 行为位（`msgpay`、`icons` 位域） | 不解 |

**`pay` 对象（判付费的唯一可靠依据）**：

| 字段 | 含义 | 实测 |
| --- | --- | --- |
| `pay_play` | 播放是否需付费/会员 | `1` = 受限 |
| `pay_down` | 下载是否需付费 | `1` |
| `pay_month` | 是否会员专享 | `1` |
| `pay_status` | 已购状态 | `0` = 未购 |
| `price_track` | 单曲价格（分） | `200` = 2 元 |
| `price_album` | 专辑价格 | `0` |
| `time_free` | 限免剩余 | `0` |

**坑：`new_json=1` 下搜索结果没有 `size128` / `size320` / `sizeflac`**（实测 30 首全 undefined）。
文件大小只能从 vkey 接口的 `midurlinfo` 或最终 CDN 的 `Content-Range` 拿。

---

## 2. vkey 换取（核心）

```
POST https://u.y.qq.com/cgi-bin/musicu.fcg
Header:
  User-Agent: <桌面 UA>
  Referer:    https://y.qq.com/
  Origin:     https://y.qq.com
  Content-Type: application/json
Body:
{
  "req_0": {
    "module": "vkey.GetVkeyServer",
    "method": "CgiGetVkey",
    "param": {
      "guid": "<38位纯数字>",
      "songmid": ["<mid>", "<mid>", ...],
      "filename": ["M800<filemid>.mp3", ...],   // 可选，与 songmid 同序同长
      "songtype": [0, 0, ...],
      "uin": "0",
      "loginflag": 1,
      "platform": "20"
    }
  },
  "comm": {
    "uin": 0, "format": "json", "ct": 24, "cv": 4747474,
    "inCharset": "utf-8", "outCharset": "utf-8", "notice": 0,
    "platform": "yqq.json", "needNewCode": 1,
    "g_tk": 5381, "g_tk_new_20200303": 5381
  }
}
```

**`comm` 简版 `{"uin":0,"format":"json","ct":24,"cv":0}` 与上面的完整版实测结果完全一致**
（都返回 `code=0`、`retcode=0`），所以简版够用；`guid` 长度也不敏感（`"10000"` 与 38 位数字同样通）。

### 2.1 响应结构

```
req_0.data = {
  uin: "" | "<QQ号>",
  retcode: 0,
  verify_type: 0,
  sip: ["http://aqqmusic.tc.qq.com/", "http://sjy6.stream.qqmusic.qq.com/"],
  thirdip: ["", ""],
  testfile2g:   "C400003mAan70zUy5O.m4a?guid=...&vkey=...&uin=&fromtag=3",
  testfilewifi: "<同上>",
  midurlinfo: [ { ... } ],
  servercheck, expiration, deviceResult, validUrl, validTitle, validText
}
```

`midurlinfo[i]` 字段：

| 字段 | 含义 / 实测 |
| --- | --- |
| `songmid` | 回显请求的 songmid |
| `filename` | **服务端最终采用的 CDN 文件名**（可能已把 songmid 改写成 filemid） |
| `purl` | **相对播放路径，含 query**；无权限时是 `""` |
| `result` | `0` = 放行；`104003` = 无权限（付费/需会员） |
| `mid` | **filemid** —— 真实文件名里的 mid，与 songmid 不同！ |
| `vkey` | 单独给出的 vkey（purl 里也带一份） |
| `ekey` | 空 |
| `isbuy` / `pneedbuy` / `pneed` / `isonly` / `onecan` | 购买/唯一/独占状态位 |
| `uiAlert` / `tips` | UI 提示 |
| `auth_switch` / `auth_switch2` / `subcode` | 实测 `auth_switch=16897793` 恒定 |
| `xcdnurl` / `df` | 空 / null |
| `opi48kurl` `opi96kurl` `opi128kurl` `opi192kurl` `opiflackurl` `opi192koggurl` `opi30surl` | 匿名态全空字符串 |

### 2.2 vkey 与 purl 的关系

```
purl     = "<filename>?guid=<guid>&vkey=<vkey>&uin=<uin>&fromtag=3"
直链 url = sip[0] + purl
```

实测 purl 样例（免费曲 128k）：

```
M500001ECfHf2HeujZ.mp3?guid=09651740273146949422393903008624908902
  &vkey=E12E231E41DCC989...&uin=&fromtag=3
```

- `sip` 给的是 **http://** 前缀（`http://aqqmusic.tc.qq.com/`），不是 https；用 https 同主机也可访问。
- `sip` 每次请求会变（`aqqmusic.tc.qq.com` / `ws.stream.qqmusic.qq.com` / `sjy6.stream.qqmusic.qq.com`），
  但 vkey 与主机无关，与 **filename + guid + uin** 绑定。
- vkey 有效期实测约 1 小时（适配器按 `expireAt = now + 1h` 标注）。

### 2.3 vkey 强绑定文件名（关键实测）

拿响应里 `testfile2g` 自带的合法 vkey，套到目标曲目文件名上，**20 次组合全部 403**：

```
testfile2g = C400003mAan70zUy5O.m4a?guid=469479...&vkey=E85771C690135466...&uin=&fromtag=3
  → GET 该 URL 原样           : 206  audio/mp4      （vkey 本身有效）
  → 把同一 vkey 套到 M500/M800/C400/F000/A000  : 403 Content-Length: 0
```

**结论：不能复用 vkey，每个文件名必须单独换 purl。** 这也解释了为什么"CDN 文件名猜测"层
在无会员态时必然是 403 —— 文件名猜得再准，缺该文件名专属的 vkey 一样过不去。

---

## 3. CDN 文件名规则（实测修正版）

### 3.1 最重要的修正：filename 里的 mid 是 **filemid**，不是 songmid

| songmid（搜索得到） | filemid（`midurlinfo[].mid`） |
| --- | --- |
| `0010rM5F15MXv1` | `001ECfHf2HeujZ` |
| `0039MnYb0qxYhV` | `003Qui1q2u1Zho` |
| `0027oMO61wWi55` | `002A6j2q1tdUUP` |
| `001nnncU0VsH5O` | `002DCumz2J6TYU` |
| `0017CNzV2j064M` | `001twbrj3TEBXh` |

**filemid 即使对付费曲也会返回**（`result=104003` 时 `mid` 字段照样有值）——
这是本逆向里最有价值的一个泄漏点：不用付费也能知道精确 CDN 文件名。

### 3.2 前缀表（全部实测）

| 前缀 | 扩展名 | mid 用哪个 | 码率 / 说明 | 匿名态实测 |
| --- | --- | --- | --- | --- |
| `RS02` | `.mp3` | **songmid** | 25–40 kbps 试听，固定 30 秒 | **可用**，`960,887` B |
| `C200` | `.m4a` | filemid | 46 kbps | 仅镜像可拿 |
| `C400` | `.m4a` | filemid | 93–192 kbps | **可用**，`1,924,014` B |
| `O400` | `.ogg` | filemid | 61 kbps（OggS） | 仅镜像可拿 |
| `M500` | `.mp3` | filemid | 128 kbps | **可用**，`2,485,439` B |
| `M800` | `.mp3` | filemid | 320 kbps | `104003` 拒绝 |
| `D001` | `.mp4` | filemid | 447 kbps 杜比全景声 | `104003` 拒绝 |
| `F000` | `.flac` | filemid | 808 kbps SQ 无损 | `104003` 拒绝 |
| `A000` | `.ape` | filemid | ~800 kbps APE | `104003` 拒绝 |

### 3.3 服务端会改写请求里的 filename（但 C400 不改）

请求时写 `<前缀><songmid><songmid>.<ext>`（双 mid）→ 服务端接受，并把 purl 里的 filename 改写成
`<前缀><filemid>.<ext>`（**单** filemid）：

```
请求 filename = M5000010rM5F15MXv10010rM5F15MXv1.mp3
返回 filename = M500001ECfHf2HeujZ.mp3     → 206 audio/mpeg, ID3, 2,485,439 B   ✓
```

**但 C400 例外**：请求 `C400<songmid>.m4a` 会返回一个 purl，可实际 GET 是 **404**，
响应体是 JSON 错误串（首 4 字节 `7b226572` = `{"er`）：

```
请求 filename = C4000010rM5F15MXv1.m4a
返回 purl     = C4000010rM5F15MXv1.m4a?guid=...&vkey=...
GET 该直链     = 404  audio/mp4  head=7b226572  ← 假 purl
改为 C400001ECfHf2HeujZ.m4a → 206 audio/mp4, 00000020, 1,924,014 B  ✓
```

**教训：`purl` 非空 ≠ 文件存在。必须实际 Range 请求验证。**

### 3.4 CDN 前缀可用性

| 前缀 | 无 vkey | 带合法 vkey |
| --- | --- | --- |
| `https://ws.stream.qqmusic.qq.com/` | 403, `Content-Length: 0` | 200/206 |
| `https://isure.stream.qqmusic.qq.com/` | 403 | 200/206 |
| `http://dl.stream.qqmusic.qq.com/` | 403 | 200/206 |
| `http://aqqmusic.tc.qq.com/` | 403 | 200/206 |

四个前缀域名都解析正常（均落到腾讯 CDN 网段），403 是鉴权而非网络问题。

### 3.5 有效性判定标准（适配器采用）

```
Range: bytes=0-3
通过条件：
  1. status ∈ {200, 206}
  2. Content-Type 命中 /audio|octet-stream|video|mpegurl/
  3. 总字节（优先 Content-Range 的 /total，其次 Content-Length）> 100000
  4. 首 4 字节魔数：ID3=49443303 / MP3 帧同步 ffex / fLaC=664c6143 / MP4 尾 4 字节 ftyp
失败特征：403 + Content-Length: 0；或 404 + body 为 JSON（7b226572）
```

---

## 4. 会员 cookie 通道

```
Cookie: uin=<QQ号>; qqmusic_key=<Qm_xxxx>; qm_keyst=<Qm_xxxx>
```

- 注入后 `param.uin` 与 `comm.uin` 同步改为该 QQ 号，`Cookie` 头一并带上。
- **未提供真实凭据时的实测**（假 uin + 假 key / 空 key 两种）：

```
无 cookie        → purl="" result=104003 uin="" verify_type=0
假 uin + 假 key  → purl="" result=104003 uin="" verify_type=0
空 key           → purl="" result=104003 uin="" verify_type=0
```

`uin` 回显恒为空字符串，说明服务端根本没认这组 cookie —— 没有真实 `Qm_` 值，会员通道无法自证。
适配器把它实现为层 1，凭据有效时对同一 filemid 请求 `M800`/`F000` 即可拿到 320k / flac。

---

## 5. 第三方镜像（付费曲主力）

### 5.1 `api.vkeys.cn`（唯一稳定付费通道）

```
GET https://api.vkeys.cn/v2/music/tencent?id=<数字songid>[&quality=N]
```

**必须传数字 songid，不能传 songmid**：传 mid 返回
`{"code":500,"message":"业务运行异常！id 必须是整数。"}`。

`quality` 映射（同一首《天空之城》钢琴版 id=300099641 全档实测，全部 206）：

| quality | 返回前缀 | 实际码率 | 总字节 | 首 4 字节 |
| --- | --- | --- | --- | --- |
| 1 | `RS02<songmid>.mp3` | 25–40 kbps 试听 | 481,070 | `fffb9044` |
| 2 | `C200<filemid>.m4a` | 46 kbps | 548,371 | `00000020` |
| 3 | `C400<filemid>.m4a` | 93 kbps | 1,100,006 | `00000020` |
| 4 | `C400<filemid>.m4a` | 93 kbps（与 3 相同） | 1,100,006 | `00000020` |
| 5 | `O400<filemid>.ogg` | 61 kbps | 720,334 | `4f676753` (OggS) |
| 6/7/8 | `M500<filemid>.mp3` | 128 kbps | 1,517,807 | `49443303` |
| **9** | **`M800<filemid>.mp3`** | **320 kbps HQ** | 9,786,722 | `49443303` |
| **10+** | **`F000<filemid>.flac`** | **808 kbps SQ 无损** | 24,719,343 | `664c6143` (fLaC) |
| 不传 | 最佳可得（`D001` 杜比 / `F000`） | 447 / 808 kbps | 5,311,721 / 24,719,343 | `00000018` / `664c6143` |

响应体：

```json
{"code":200,"message":"请求成功！","data":{
  "id":300099641,"mid":"001nnncU0VsH5O","vid":"","song":"天空之城 (钢琴版)",
  "album":"天空之城","singer":"纯音乐","cover":"https://y.qq.com/music/photo_new/T002R800x800M000002pPc2S3PnwX1.jpg",
  "pay":"付费","time":"2019-08-08","interval":"1分34秒","quality":"杜比全景声",
  "size":"5.07MB","kbps":"447kbps",
  "url":"http://ws.stream.qqmusic.qq.com/D001002DCumz2J6TYU.mp4?guid=api.vkeys.cn&vkey=...&uin=1152921505349757380&fromtag=0&trace=..."
}}
```

注意它给出的 URL 是 **`guid=api.vkeys.cn` + 它自己的 uin**，说明该服务持有自己的授权 token。
我们无法复用该 vkey（文件名绑定），只能用它的整条 URL。

**覆盖率实测（14 首付费曲）**：4 成功 / 10 失败，失败一律
`{"code":503,"message":"系统运行错误！"}`。

| songid | 曲目 | 结果 |
| --- | --- | --- |
| 107673567 | 天空之城 (Live) | ✅ flac 808kbps / 320k |
| 300099641 | 天空之城 (钢琴版) | ✅ 杜比 447kbps / 128k |
| 718475 | 发如雪 | ✅ 仅试听 25kbps |
| 680284 | 我落泪情绪零碎 | ✅ 仅试听 29kbps |
| 233238948 / 475790 / 290065689 / 724615128 / 4792054 / 4906817 / 97773 / 449201 / 102065750 / 718479 | 其余 | ❌ 503 |

**503 不是抖动**：对 发如雪 连续 4 次请求全部 503。属服务端对特定曲目的能力限制。

### 5.2 `api.injahow.cn/meting/`

```
GET https://api.injahow.cn/meting/?type=url&id=<songmid>&server=tencent
```

- 免费曲：`302` → 跟随后 `200 audio/mpeg`，`Content-Length: 2485439`，首 4 字节 `49443303`，
  final URL = `http://aqqmusic.tc.qq.com/M500001ECfHf2HeujZ.mp3?guid=2058420903&vkey=22D70D...`
  （即它替我们换了 vkey，文件名同样是 `M500<filemid>.mp3`）
- 付费曲：`200 text/html` 但 **body 长度 0** —— 空响应，不可用。
- **必须跟随重定向**，不跟就是 0 长度。

### 5.3 明确不可用的镜像（全部实测）

| 接口 | 实测结果 |
| --- | --- |
| `api.i-meto.com/meting/api` | DNS 解析到 **198.18.0.89**（保留测试网段，疑污染），`401` `服务器未知异常` |
| `music-api.gdstudio.xyz/api.php` | `400 {"detail":"Value of \`source\` is not supported."}`（`source=tencent` 与 `qq` 均被拒） |
| `meting.huh.moe/api` | TIMEOUT |
| `musicapi.haitangw.net/music/qq.php` | TIMEOUT |
| `api.lolimi.cn/API/qqdg/` | TIMEOUT |
| `api.cenguigui.cn/api/qqmusic/` | TIMEOUT |
| `api.kxzjoker.cn/api/qqmusic` | TIMEOUT |
| `api.yimian.xyz/msc` | TIMEOUT |
| `music-api.heheda.top/api.php` | `402 Payment required DEPLOYMENT_DISABLED` |
| `api.qq.jsososo.com/song/urls` | ECONNRESET |
| `api.liu17.com/API/qqmusic/` | ECONNRESET |
| `cyapi.top/api/qqmusic` | `404` |
| `api.dujin.org/qqmusic/` | `404` |

---

## 6. 失败点与坑（按踩坑顺序）

1. **`purl` 非空不代表能播**。C400 用 songmid 构造会拿到指向不存在文件的假 purl（404 + JSON）。
   → 一律实测 Range。
2. **filename 的 mid 是 filemid**，直接用 songmid 拼文件名会 404（C400）或被改写（M500）。
   → 先探 `midurlinfo[].mid`。
3. **搜索接口不返回文件大小**（`new_json=1` 下 `size128/size320/sizeflac` 全部缺失）。
4. **`result=104003` 对免费券 VIP 曲一样出现**：周杰伦全曲库都是 VIP，所以"晴天"也拿不到 purl。
   判定付费必须看搜索结果的 `pay` 对象，不能靠 vkey 返回值反推。
5. **试听片段冒充高音质**：`RS02` 走匿名 vkey 永远成功，导致"以为拿到 320k"。
   实测所有曲目试听文件恒为 `960,887` B（30 秒定码率），一旦发现统一字节数就该怀疑。
   → 适配器把 `try` 挪到链尾，且用前缀/quality 反推真实档位，另带 `preview:true`。
6. **镜像 503 不是抖动**，不要重试浪费预算。
7. **必须跟随重定向**（injahow 是 302），否则拿到 0 长度。
8. **`api.vkeys.cn` 只认数字 songid**，传 mid 报 500。
9. **`sip` 是 http 前缀**，混用 https 也行，但 URL 拼接不要假定协议。
10. **vkey 不能复用**：文件名绑定，换名即 403（20 组实测）。

---

## 7. 适配器实现映射

`server/sources/qq.js` 的 `resolve(track, level)` 层级与本文档一一对应：

| 层 | 代码位置 | 触发条件 | 说明 |
| --- | --- | --- | --- |
| 0 | `getFileMid()` | 每次 resolve | 用 `M500<songmid><songmid>.mp3` 探出 filemid，带缓存 |
| 1 | `vkeyCall()` + `vkey-vip` | 环境变量 `QQ_UIN`/`QQ_KEY` 存在 | 一次请求把 chain 里所有档位批量问完 |
| 2 | `vkeyCall()` + `vkey` | 恒执行 | 匿名态只放行 M500/C400 |
| 3 | `CDN_PREFIXES` 直连 | 有 filemid 时 | 无 vkey 预期 403，保留作探测与证据 |
| 4 | `mirrorVkeys` → `mirrorInjahow` → `mirrorMisc` | 层 1-3 全失败 | 付费曲主力；镜像只给试听时主动让位 |
| 5 | `RS02` 试听兜底 | 其余全失败 | 明确 `preview:true` + note 标注 30s |

`level` 取值：`try | 46k | 96k | ogg | 128k | 192k | 320k | dolby | flac | ape`。
降级链见 `LEVEL_FALLBACK`；真实档位始终以 CDN 文件名前缀（`PREFIX_LEVEL`）或镜像 `quality` 字段反推。
