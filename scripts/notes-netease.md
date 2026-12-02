# 网易云音乐（netease）接口逆向笔记

- 目标：绕过付费 / VIP 限制，拿到可直接播放的音频直链，封装成 `server/sources/netease.js`
- 环境：Windows x64 / node v26.13.1 / 纯 `node:` 内置（`node:crypto` + 全局 `fetch`），零第三方包
- 抓包方式：无 mitmproxy（本机缺失），改用**协议复现**——按已知算法在 node 里重算请求，用真实 HTTP 响应验证每一步。等价于「离线抓包 + 已知明文比对」。
- 真实样本原始记录：`probe/samples.txt`（由 `probe/p9-samples.mjs` 采集）
- 自测：`node scripts/test-netease.mjs`（本次 14 断言全通，0 失败）

---

## 0. 结论速览

| 用途 | 通道 | 需要登录 | 付费曲可用 | 音质 |
| --- | --- | --- | --- | --- |
| 搜索 | `GET /api/cloudsearch/pc`（**明文**） | 否 | — | — |
| 直链（免费 / `fee=8` 曲） | `eapi /api/song/enhance/player/url/v1` | 否 | `fee=0`、`fee=8` ✅ | 128k / 320k mp3 |
| 直链（免费曲备用） | `weapi /weapi/song/enhance/player/url` | 否 | 仅 `fee=0` | ≤320k |
| 直链（免费曲兜底） | `GET /song/media/outer/url` 302 | 否 | 仅 `fee=0`/`fee=8` | 320k |
| **直链（VIP 曲，主用）** | `music-api.gdstudio.xyz` 镜像 | 否 | ✅ 全曲 | **FLAC 无损 / 320k mp3** |
| **直链（VIP 曲，备用）** | `api.qijieya.cn` meting 镜像 | 否 | ✅ 全曲 | 320k mp3 |
| **直链（VIP 曲，关键字兜底）** | 酷我 `search.kuwo.cn` + `antiserver.kuwo.cn`（按名匹配） | 否 | 免费条目 ✅ / 付费原版只给 181521B 试听 ❌ | ~128–143k mp3 |
| **直链（id 通道全挂 / 搜索为空）** | gdstudio `types=search`（按名匹配） | 否 | ✅ 全曲 | **FLAC / 320k mp3** |
| **直链（网易已撤权 code=404）** | gdstudio `source=joox` 跨源（按名匹配，繁简互通） | 否 | ✅ 全曲 | **FLAC 27~55MB** |
| 直链（登录态注入） | `NETEASE_COOKIE` / `MUSIC_U` → eapi / weapi / download | 是（需自行提供票据） | 会员通道 | 按票据权益 |
| 直链（只给 songId） | `resolve({id})` 自动 `song/detail` 自取元数据（10 分钟缓存） | 否 | ✅ 与带 name 完全一致 | 同上，按选路结果 |
| 直链（失败） | `api.i-meto.com` / `api.vkeys.cn` / `api.xingzhige.com` / `api.lolimi.cn` | — | ❌ | — |
| 直链（只能拿试听） | `api.injahow.cn`、`eapi` 对 VIP 曲 | 否 | ❌ 30s 试听 | 481115B |

**核心结论：VIP 曲的绕过不在网易自己的接口上，而在「第三方镜像站用自有凭据代为签名」这一层。**
网易 eapi/weapi 在匿名态下对 `fee=1/4` 曲只发 30 秒试听片段（`freeTrialInfo` + 固定 481115 字节），
但镜像站（gdstudio / qijieya）替我们换到了**完整 CDN 直链**（且直链本身在 `*.music.126.net` 上，无需鉴权头即可 Range 取全曲）。

**两条工程主线**：
1. **按名匹配层**（§6.5）：镜像都吃「歌名+歌手」，而搜索首条经常是翻唱/同名不同曲 → 打分函数（阈值 65）+ 中英艺名对照表 + 打印命中曲名/歌手供人工核对；同时兜住「网易 songId 全挂」「搜索返回空」两种场景。
2. **镜像缓存 + 失效重试**（§6.6）：进程内 30 分钟 TTL，命中仍验活；验活失败即作废缓存、本轮跳过该 host、由下一个镜像供链（同一 host 一次为限，不做重试风暴）。另加 per-host 429/503 冷却 20 秒（§6.7）。

---

## 1. 搜索（明文，无加密）

```
GET https://music.163.com/api/cloudsearch/pc?s=<urlencode(kw)>&type=1&limit=30&offset=0
Referer: https://music.163.com/
User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) ... Chrome/120.0.0.0 Safari/537.36
Cookie: os=pc
```

真实响应（截断，`probe/samples.txt` 第 1 节）：

```json
{"code":200,"result":{"songCount":180,"songs":[{"id":1409311773,"name":"夜に駆ける","fee":1,"dt":261013,
 "ar":[{"id":1208901,"name":"YOASOBI"}],"al":{"id":82657322,"name":"夜に駆ける","picUrl":"..."},
 "privilege":{"pl":0,"plLevel":"none","maxbr":999000,"maxBrLevel":"lossless","dlLevel":"none","fee":1,
   "flag":4,"st":-1,
   "chargeInfoList":[{"rate":128000,"chargeType":1},{"rate":192000,"chargeType":1},{"rate":320000,"chargeType":1},{"rate":999000,"chargeType":1}],
   "freeTrialPrivilege":{"userConsumable":false,"resConsumable":true}}}]}}
```

字段含义（本模块实际用到的）：

| 字段 | 含义 | 模块里的处理 |
| --- | --- | --- |
| `id` | 曲目 id（即 eapi `ids`，也是镜像的 `id`） | `track.id` |
| `name` / `ar[].name` / `al.name` | 曲名 / 歌手 / 专辑 | `name` / `artists[]` / `album` |
| `dt` | 时长，**毫秒** | `duration`；同时是判定试听片的分母 |
| `al.picUrl` | 封面 | `cover` |
| `fee` | `0` 免费 / `1` VIP / `4` 付费专辑 / `8` 低音质免费 | `fee`，`vip = fee∈{1,3,4} 或 privilege.pl===0` |
| `privilege.pl` | 无登录时实际可播码率，`0` = 匿名不可播 | 参与 `vip` 判定 |
| `privilege.maxbr` | 该曲最高码率（`999000` = 无损档） | 推导 `quality[]` |
| `privilege.maxBrLevel` | 最高档名（`standard/higher/exhigh/lossless/hires`） | 推导 `quality[]` |
| `privilege.flag` | 版权标志位（`4` = 需付费/无版权常见值） | 仅记录 |
| `privilege.freeTrialPrivilege.resConsumable` | 是否允许试听片段 | 解释「为什么拿到 30s」 |

`quality[]` 推导规则（`netease.js:qualityOf`）：按 `maxbr` 阈值给 `standard(128k)/higher(192k)/exhigh(320k)/lossless(999k)/hires`。

> 备用：`cloudsearch` 若被网络层拦截，退回 `weapi /weapi/cloudsearch/get/web`（同一套 weapi 加密，见第 3 节）。

---

## 2. eapi —— 主直链通道（AES-128-ECB + md5 digest）

### 2.1 算法（三步，全部在 `netease.js:eapiEncrypt`）

| 步骤 | 内容 |
| --- | --- |
| ① 明文拼装 | `text = JSON.stringify(payload)`；`url` 段 = `/api/song/enhance/player/url/v1` |
| ② digest | `md5("nobody" + url + "use" + text + "md5forencrypt")` |
| ③ 拼接+加密 | `payload = url + "-36cd479b6b5-" + text + "-36cd479b6b5-" + digest`，AES-128-ECB，key = `e82ckenh8dichen8`（16 字节 utf8），PKCS7，输出**大写 HEX** |

自证：NIST AES-128-ECB 向量 `key=2b7e...3c / pt=6bc1bee22e409f96e93d7e117393172a → ct=3ad77bb40d7a3660a89ecaf32466ef97` 通过；`eapiDecrypt(eapiEncrypt(x)) === x` 通过（`scripts/test-netease.mjs` 第 0 节输出）。

### 2.2 真实请求

```
POST https://interface.music.163.com/eapi/song/enhance/player/url/v1
Content-Type: application/x-www-form-urlencoded
Cookie: os=android; appver=8.9.70; osver=11; channel=netease
User-Agent: NeteaseMusic/8.9.70.240401130602(8009070);Dalvik/2.1.0 (Linux; U; Android 11; MI 8 MIUI/V12.5.1)
Referer: https://music.163.com/

params=<大写HEX>
```

明文（`text`，真实抓样）：

```json
{"ids":"[1409311773]","level":"lossless","encodeType":"flac","header":"{\"osver\":\"\",\"deviceId\":\"\",\"appver\":\"8.9.70\",\"versioncode\":\"140\",\"mobilename\":\"\",\"buildver\":\"1796171916\",\"resolution\":\"1920x1080\",\"__csrf\":\"\",\"os\":\"android\",\"channel\":\"netease\",\"requestId\":\"1796171916740_1234\"}"}
```

加密后的真实 `params`（832 hex 字符，前 160 位）：

```
FA90B329E9614F79E79598F37DC2EDB487F00D1BC4C9B24CD57E6C318B907356
9338432CD7D98D1A3626E997A2C53121AF8DC11F37C9C0C5FA56E15C5969434E
E293FBF59E070B8E925A81F604B6DEE7...
```

解密回捞（自检证明 payload 结构正确）：

```
/api/song/enhance/player/url/v1-36cd479b6b5-{"ids":"[1409311773]","level":"lossless",...}-36cd479b6b5-<md5>
```

### 2.3 三个坑（都实测踩过）

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `{"msg":"参数错误","code":400}` **且响应体被重复两遍** | 短时间高频打同一 host（首轮 40+ 请求/10 秒）触发网关反爬；payload 本身没错 | 模块里每个 host 只打一次、失败即换 host（`interface.music.163.com` → `interface3.music.163.com` → `music.163.com`），链内不做重试风暴。间隔 ≥1s 后同 payload 立刻恢复正常 |
| 换成 `interface3` / `music.163.com` 也回 400 | 同上（当时仍处于限流窗口），与 host 无关 | 同上 |
| `{"data":[{"code":-110,"url":null}]}` | **匿名态对该曲无播放权限**（`fee=1/4`），eapi 本身成功 | 记 `eapi-code=-110`，跳到下一层 |

host 路由实测：`interface.music.163.com`（直连 nginx / `x-via: MusicServer`）与 `music.163.com`（走 volc CDN，`x-request-ip` 暴露本机出口 IP）都能返回正常业务 JSON；两者 body 一致。

### 2.4 `level` 取值与实测产出

| 请求 level | 免费曲（fee=0） | `fee=8` 曲 | VIP 曲（fee=1） |
| --- | --- | --- | --- |
| `standard` | 128000 mp3 全曲 | 128000 mp3 全曲 | 481115B / 30s 试听 |
| `higher` | 192000 mp3 全曲 | — | 试听 |
| `exhigh` | 320000 mp3 全曲 | 320000 mp3 全曲 | 481115B / 30s 试听 |
| `lossless` | 320000 mp3（该曲无无损源时降级） | 320000 mp3 | 481115B / 30s 试听 |
| `hires` | 同上降级 | 同上 | 试听 |

**关键实测**：`fee=8`（低音质免费）曲目即使匿名也直接给 **完整 320k 全曲**（`size=10831725`，id=2668397359 晴天 cover）。真正的门只在 `fee=1/4`。

### 2.5 试听片识别（本模块最关键的判定）

VIP 曲的 eapi 响应是 `code:200` 且带 `url`，**但只有 30 秒**：

```json
{"data":[{"id":1409311773,"url":"http://m802.music.126.net/.../3190fe1403ae217c49d55afd450e7b18.mp3?vuutv=...",
"br":128012,"size":481115,"code":200,"expi":1200,"type":"mp3","fee":1,"flag":1028,
"freeTrialInfo":{"fragmentType":-1,"start":0,"end":30,"algData":{"fragSource":"default"}}}]}
```

三条独立判据（任一命中即视为试听，继续下一层）：

1. `freeTrialInfo != null`（`end:30` 或 `end:45`，取决于版权方试听策略）
2. `size ≈ 481115`（恒定值；45s 试听为 720813）
3. **等效码率 = size×8/(dt/1000) < 96 kbps**（`481115×8/261.013 ≈ 15 kbps`）。这条对任何镜像同样适用，是链条里唯一的通用闸门。

模块实现：`netease.js:probe()` + 常量 `FULL_TRACK_MIN_KBPS = 96`。
`expireAt` 从 CDN 路径里的 14 位 `yyyyMMddHHmmss` 解析，+20 分钟（与响应 `expi:1200` 一致）。

---

## 3. weapi —— AES-128-CBC ×2 + RSA 无填充（备用）

| 步骤 | 内容 |
| --- | --- |
| ① 一次 CBC | `b64(AES-128-CBC(text, key="0CoJUm6Qyw8W8jud", iv="0102030405060708"))` |
| ② 随机 key | `secret` = 16 个字符（8 随机字节 → hex → 截 16 位） |
| ③ 二次 CBC | `params = b64(AES-128-CBC(①的结果, key=secret, iv="0102030405060708"))` |
| ④ RSA | `encSecKey = RSA_nopad(reverse(secret), e=0x10001, N=<256 字节 modulus>)`，定长 256 hex（无补零填充，靠左补 `0`） |

```
POST https://music.163.com/weapi/song/enhance/player/url
Content-Type: application/x-www-form-urlencoded
Cookie: os=pc

params=<base64>&encSecKey=<256 hex>
```

真实请求（明文 `{"ids":"[1409311773]","br":999000}`）：

```
params     = FLszr4GW2uCiymX0nYUhdVi2IoYnnCsjXcrdHP4BjlhkEM4qhJqp2yfwqLHdJ5vz...
encSecKey  = 57c3313c1742bb1011295ad91ef881ca8010a098c5b3d991...
```

真实响应（VIP 曲，匿名无权限）：

```json
{"data":[{"id":1409311773,"url":null,"br":0,"size":0,"code":-110,"expi":1200,"fee":1,
"freeTrialInfo":null,"freeTrialPrivilege":{"resConsumable":true,"userConsumable":false}}]}
```

> 注意：weapi 这个老接口对 VIP 曲**连试听片都不给**（`url:null` + `code:-110`），反而不如 eapi。它的价值是在 eapi 被网关限流时确认「加密链路本身是通的」，以及给 `fee=0` 曲做备用。
> `br` 映射：128000 / 192000 / 320000 / 999000 / 1900000（对应 standard→hires）。

---

## 4. outer —— 302 兜底（结果判定必须看 Location）

```
GET https://music.163.com/song/media/outer/url?id=1409311773.mp3    (redirect: manual)
Cookie: os=pc
```

| 曲目 | 状态码 | Location | 判定 |
| --- | --- | --- | --- |
| VIP `1409311773` | 302 | `http://music.163.com/404` | 死链 |
| VIP `29572501` | 302 | `http://music.163.com/404` | 死链 |
| `fee=8` `2668397359` | 302 | `http://m701.music.126.net/20261202090013/.../jdymusic/obj/...` | 真链 |
| 免费 `1842801660` | 302 | `http://m801.music.126.net/...` | 真链 |

**坑**：状态码永远是 `302`，`content-length` 永远是 `0`。只看 200/302 会把 404 当成成功。必须跟一次 Location，再看 `Content-Range` 总长与等效码率（模块里 `viaOuter` 就是干这个）。

---

## 5. 第三方镜像 —— 真正的 VIP 绕过层

### 5.1 gdstudio（**首选**，唯一能给 FLAC）

```
GET https://music-api.gdstudio.xyz/api.php?types=url&source=netease&id=1409311773&br=999
```

真实响应：

```json
{"url":"https://m8.music.126.net/20261202090339/99d51b7a723dd129ee0daba2df1d795d/ymusic/030f/065e/0459/4ef937cc691476f196d633531a01d915.flac",
 "br":1411,"size":33419167,"from":"music.gdstudio.xyz"}
```

Range 校验：`HTTP 206, content-type: audio/mpeg, content-range: bytes 0-4095/33419167, head4=664c6143 ("fLaC"), est=1024kbps` ✅

`br` 映射（本模块 `LEVELS[*].gdBr`）：

| 请求 level | gdstudio `br` | 实测返回 |
| --- | --- | --- |
| `standard` | 128 | 320k mp3（该站不降档） |
| `higher` | 192 | 320k mp3 |
| `exhigh` | 320 | 320k mp3 (`br:320, size:10442754`) |
| `lossless` | 999 | **FLAC** (`br:1411, size:33419167`) |
| `hires` | 2000 | **FLAC** (`br:1411, size:33419167`) |

另一个可用接口（把「歌名+歌手」换成 netease id，是名称兜底的中转）：
`?types=search&source=netease&name=<kw>&count=3&pages=1` → `[{"id":"1409311773","name":"夜に駆ける","artist":["YOASOBI"],...}]`

### 5.2 qijieya meting（备用，320k mp3）

```
GET https://api.qijieya.cn/meting/?type=url&id=1409311773&level=lossless
```

响应**直接是音频流**（不是 JSON，跟随 302 后落地 CDN）：

```
HTTP 200, content-type: audio/mpeg, 10442754 bytes, head4=49443304 ("ID3")
final = https://m8.music.126.net/20261202090340/ae34f8417f54ce4cdd5f884307f305b9/ymusic/0052/510b/055c/78e0ed913ffa8de...
```

`level` 参数被忽略（`lossless` 与不传返回同样 320k mp3）。

### 5.3 酷我（唯一「不依赖网易 id」的一层，按名匹配）

**接口形态有两套，返回内容完全不同（本轮踩到的关键坑）：**

| 请求形态 | 返回 | 结果 |
| --- | --- | --- |
| `?all=<kw>&ft=music&itemset=web_2013&client=kt&pn=0&rn=10` | 10 条，**几乎全是翻唱 / DJ 版 / 演唱会片段**（`十年 (DJ 阿若版)`、`夜に駆ける (cover: YOASOBI)`） | 拿不到原版 |
| `?client=kt&all=<kw>&pn=0&rn=10&uid=0&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1` | 25~28 条，**原版在前**（`十年` / `Eason Chan` / 204s、`江南` / `JJ Lin` / 267s） | 原版可得 |

模块用的是第二套（kwplayer 形态）：

```
① GET http://search.kuwo.cn/r.s?client=kt&all=<urlencode("歌名 歌手")>&pn=0&rn=10&uid=0
       &ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1
       &ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1
   Referer: http://www.kuwo.cn/
   → 文本按 'MUSICRID':'MUSIC_<rid>' 切块，每块提取 SONGNAME / ARTIST / DURATION(秒) / PAY
② GET http://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url&rid=MUSIC_<rid>
   → 纯文本直链 https://kw-lv.kuwo.cn/<hash>/<ts>/resource/30106/trackmedia/M500000bG1Y53ClTLu.mp3
```

单条候选的真实切片（`probe/samples.txt` 同源结构）：

```
376838694','MUTI_VER':'0','MVFLAG':'0','MVPIC':'','NAME':'海のまにまに&nbsp;(任由海波荡漾)','NEW':'0',...
DURATION':'292','ARTIST':'YOASOBI','MUSICRID':'MUSIC_376838694','PAY':'0'
```

> 键是**单引号**（`'NAME':'…'`），值是 `&nbsp;` 实体，`ARTIST` 缺失时为空串，多歌手用 `###` 连接（`Eason Chan###Jay Chou`）。解析必须容忍这三点。

**坑 1：盲取首条必然拿错歌。** 查「夜に駆ける YOASOBI」时酷我首条是 `海のまにまに&nbsp;(任由海波荡漾)`（同歌手另一首，`MUSIC_376838694`，292 秒）。盲取第一条会返回 4,675,498B 的**另一首歌**，且体积/码率都「看起来正常」——只有比对曲名才能发现。→ 必须走按名匹配（见 §6.5）。

**坑 2：酷我原版多为付费，antiserver 只给 181,521B 的试听片段。** `十年`/`江南`/`Blank Space` 的原版匹配分数都是 100（曲名+英文艺名对照+时长都吻合），但 antiserver 返回的直链只有 `181521B`（等效 5~7kbps），被通用闸门挡掉。真正能播的是酷我的免费条目（如 `学猫叫-电视猫品牌推广曲`，3,354,324B / 128kbps）。

> 另：`www.kuwo.cn/api/www/search/searchMusicBykeyWord` 这条新接口回 `{"success":false,"message":"The request is illegal!"}`（要 `kw_token`/csrf 且校验 Referer 与 cookie 配对）；`search.kuwo.cn/r.s` 明文接口无需任何 token。


### 5.4 失败通道与原因（全部实测）

| 通道 | 请求 | 真实结果 | 原因 |
| --- | --- | --- | --- |
| `api.i-meto.com/meting/api?server=netease&type=url&id=` | GET | `HTTP 401` + `服务器未知异常` | 该站已加白名单/停服 |
| `api.injahow.cn/meting/?type=url&id=` | GET | `HTTP 200 audio/mpeg 481115B`（或 720813B） | 它自己也是匿名态，只能换到试听片，等效码率 15~24kbps |
| `api.vkeys.cn/v2/music/netease?id=` | GET | `{"code":500,"message":"业务运行异常！未找到当前歌曲信息"}` | 该接口要 `key` 参数（付费）/曲库不含该曲 |
| `api.xingzhige.com/API/NetEase_CloudMusic/?songid=` | GET | `{"code":-100,"msg":"请输入要搜索的歌名"}` | 参数名不是 `songid`，需 `name`，且返回的是搜索而非直链 |
| `api.lolimi.cn/API/yy/?id=&type=netease` | GET | `TimeoutError`（8005ms 全超时） | 站点不可达/极慢 |
| 酷狗 `wwwapi.kugou.com/yy/index.php?r=play/getdata` | GET（带 `kg_mid`/`kg_dfid` cookie + 32 位 hex mid） | `{"status":0,"err_code":30020,"data":{...}}` | 只给 `SSA-CODE`，无 `play_url`；该曲在酷狗侧是付费曲，`play/getdata` 需登录态 + `signature` 参数。搜索侧正常（`FileHash=2131897FDA53ADBF58825CC3C61D0860`，`HQFileHash=9D5596F2...`，`Privilege=10`），缺的是播放鉴权 |
| 咪咕 `m.music.migu.cn/migu/remoting/scr_search_tag` | GET | 返回 HTML 页面（非 JSON） | 老 remoting 接口已下线，改为需要签名的 v3 接口 |
| `api.paugram.com/netease/?id=` | GET | `200` JSON：`id/title/artist/album/cover/lyric/link/served/cached/remaining`，**无 `url` 字段** | `link` 只是 `music.163.com/song/media/outer/url?id=` 的转发（对 VIP 即 404），只能当歌词/封面元数据源 |
| 明文 `/api/song/enhance/player/url?ids=[id]&br=320000` | GET | `code:-110`，`url` 空 | 该老接口对匿名已不放行任何付费曲，且不返回试听（不如 eapi） |
| 明文 `/api/song/enhance/download/url?br=320000&id=` | GET | `code:-120` | 下载接口要求登录态 |

---

## 6. 模块契约与兜底顺序

`server/sources/netease.js`：

```js
module.exports = {
  code: 'netease',
  label: '网易云音乐',
  async search(keyword, opts),  // -> [{source,id,name,artists[],album,duration,cover,fee,vip,quality[{level,label,br}]}]
  async resolve(track, level),  // -> {url,level,br,size,type,via,expireAt,note}
}
```

`resolve` 的兜底顺序（`netease.js:LAYERS_DEFAULT`；`eapi`/`weapi` 回 `code=404` 时自动切到 `LAYERS_NETEASE_DEAD`，把跨源 joox 提前），成功即返回，失败的原因全部写进 `note` 与 `diag`：

| # | 层 | `via` 值 | 适用 | 实测 |
| --- | --- | --- | --- | --- |
| 1 | eapi（带登录态） | `eapi` | 免费 / fee=8；登录后 VIP | ✅ 全曲 |
| 2 | weapi（带登录态） | `weapi` | 免费 | ✅ 链路通（VIP 匿名返 -110） |
| 3 | **download/url/v1（带登录态）** | `download` | 登录后 VIP 下载直链 | 匿名 `-110(no-login)`；有 cookie 走会员通道 |
| 4 | outer 302 | `outer` | 免费 / fee=8 | ✅ 全曲（VIP → 404） |
| 5 | gdstudio（按 id，**四档回退**） | `mirror:gdstudio` | **全档，含 VIP** | ✅ 含 FLAC |
| 6 | qijieya（按 id，**支持 br**） | `mirror:qijieya` | **VIP** | ✅ 320k / `br=999` → FLAC |
| 7 | gdstudio（按名） | `mirror:gdstudio:name` | id 通道全挂 / 搜索为空 | ✅ 5/5 命中（含 FLAC） |
| 8 | 酷我（按名） | `mirror:kuwo:name` | 不依赖网易 id | ✅ 免费条目；付费原版只给 181521B 试听 |
| 9 | **gdstudio `source=joox`（跨源）** | `mirror:joox` | **网易已撤权（code=404）的曲目** | ✅ 发如雪/晴天/七里香/彩虹 全曲 FLAC |
| 10 | vkeys | `mirror:vkeys` | — | 结构可用但该曲 `url:null` |
| 11 | injahow | `mirror:injahow` | 基本无用（只给试听） | ❌ 试听（br 参数无效） |
| 12 | 酷狗（关键字） | `mirror:kugou` | 需登录态 | ❌ 30020 |

`note` 真实样例（付费曲 lossless）：

```
eapi=eapi-trial(freeTrialInfo={"fragmentType":-1,"start":0,"end":45,...});
weapi=weapi-code=-110;
outer=outer->404;
mirror:gdstudio=ok
```

按名匹配命中时的 note 会带上命中的曲名/歌手/时长/分数，便于人工核对是不是同一首：

```
mirror:gdstudio:name=ok(matched="夜に駆ける"/"YOASOBI" sel=? score=90)
```

工程约束：所有请求 `AbortSignal.timeout(8000)`；`http()` 把任何异常折成 `{status:0,error}`，`resolve` 外层再包一层 try/catch，**不会抛未捕获异常**；全链失败返回 `{url:'', via:'none', note:'<逐层原因>'}`。

---

## 6.5 按名匹配层（同名不同曲防护）

**为什么需要**：gdstudio / 酷我 都要「歌名+歌手」。但搜索首条经常不是目标曲——实测酷我查「夜に駆ける YOASOBI」首条是 `海のまにまに&nbsp;(任由海波荡漾)`，同歌手另一首、292 秒、4.6MB，体积码率都「正常」，盲取就拿错歌。

**打分函数**（`netease.js:nameMatchScore`，阈值 `NAME_MATCH_MIN_SCORE = 65`）：

| 维度 | 规则 | 分值 |
| --- | --- | --- |
| 曲名 | `nameCore()`：先按 `-`/`|` 截断（剥掉 `十年-《明年今日》国语版|…` 这类别名尾巴），再 `normName()`（小写、去 `&nbsp;`、去 `(…)`/`[…]`/`【…】` 装饰、去标点空白） | 完全一致 **+60**；包含关系 **+40**；对不上 **0 直接淘汰** |
| 非原版标记 | 只看**括号内**装饰段：`cover/翻唱/originally performed/伴奏/karaoke/instrumental/纯音乐/remix/弹唱/吉他/钢琴版/激情/片段/宣传片/铃声/30s/demo/live/现场/演唱会/音乐节/艺术节/巡演/tour/unplugged/acoustic/remaster/重制/其他/dj/女声/男声/版`；候选有而查询没有 → 罚 **−40** | ±40 |
| 歌手 | `artistTokens()` 按 `/`、`、`、`,`、`&`、`###`、`feat.` 拆；命中（含 `ARTIST_ALIAS` 中英对照）**+30**，确认不符 **−25**，候选没给歌手 **0** | ±30 / 0 |
| 时长 | 差 <3s **+10** / <8s **+4** / 8~15s 0 / >15s **−20** | ±20 |

**标注样本自检**（`probe/p12-score.mjs`，10/10 通过）：

| 场景 | 分数 | 判定 |
| --- | --- | --- |
| 原曲同曲（曲名+歌手+时长全对） | 100 | ACCEPT |
| 酷我首条 `海のまにまに`（不同曲） | 0 | REJECT |
| `夜に駆ける (cover: YOASOBI) (Live)` | 30 | REJECT |
| `夜に駆ける` / 歌手 `镜音双子`（翻唱） | 45 | REJECT |
| `夜に駆ける (向夜晚奔去)` 时长差 13s | 60 | REJECT |
| `晴天---（周杰伦）` 歌手空、时长完全一致 | 70 | ACCEPT |
| 查询自带「钢琴版」、候选也「钢琴版」 | 70 | ACCEPT |
| `十年 (DJ 阿若版)` | 0 | REJECT |
| `Blank Space` / 歌手 `Some Cover Band` | 45 | REJECT |
| `学猫叫` / 歌手 `Cheney.F`（酷我上的翻唱） | 45 | REJECT |

> **一条踩过的弯路**：中间版本为了处理「中文名 vs 英文艺名」放过「CJK 查询 + 拉丁候选」不算不符，
> 结果 `学猫叫` 匹配到 `Cheney.F` 的翻唱版（70 分）—— 拿错歌手。最终改为**只用 `ARTIST_ALIAS` 表**做中英对照
> （陈奕迅↔Eason Chan、林俊杰↔JJ Lin、泰勒·斯威夫特↔Taylor Swift …），表外一律按不符处理。

**gdstudio 按名层**（`viaGdstudioByName`）：

```
GET https://music-api.gdstudio.xyz/api.php?types=search&source=netease&name=<urlencode("歌名 歌手")>&count=10&pages=1
 → [{"id":"1409311773","name":"夜に駆ける","artist":["YOASOBI"],"album":"夜に駆ける","pic_id":"...","url_id":"1409311773","source":"netease"}]
 → 打分挑最佳 → 复用 types=url&id=<最佳id>&br=<映射> 取直链
```

返回体本身就是 **netease id**，所以它同时充当「网易搜索为空」时的兜底搜索源（`searchViaGdstudio`）。

**实测命中样例**（`scripts/test-netease.log` 第 2c 节）：

| 目标曲 | 层 | 命中曲名 | 命中歌手 | score | 容器 | 字节数 | 可播 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 学猫叫 | kuwo_name | 学猫叫-电视猫品牌推广曲 | (空) | 70 | mp3 | 3354324 | Y |
| 学猫叫 | gdstudio_name | 学猫叫 | 小潘潘（潘柚彤）/小峰峰（陈峰） | 90 | mp3 | 8371245 | Y |
| 十年 | kuwo_name | （匹配到原版 Eason Chan，但 antiserver 只给 181521B 试听 → 挡掉） | — | 100 | — | — | N |
| 十年 | gdstudio_name | 十年 | 陈奕迅 | 90 | mp3 | 8219211 | Y |
| 夜に駆ける | kuwo_name | （首条=海のまにまに，best=`夜に駆ける (奔向黑夜)` 60 分 < 阈值 → 挡掉） | — | 60 | — | — | N |
| 夜に駆ける | gdstudio_name | 夜に駆ける | YOASOBI | 90 | mp3 | 10442754 | Y |
| 晴天 (钢琴版) [原唱: 周杰伦] | gdstudio_name | 晴天 (钢琴版) [原唱: 周杰伦] | 纪钧瀚 (Bryan Chi) | 90 | mp3 | 9526125 | Y |
| Blank Space | gdstudio_name | Blank Space | Taylor Swift | 90 | mp3 | 9275603 | Y |

**端到端验证「id 通道全挂 → 按名兜底」**：拿真实元数据配一个不存在的 id（`987654321`）跑 `resolve(track,'lossless')`：

```
via=mirror:gdstudio:name  type=flac  size=33419167  br=1411000
matched={"id":"1409311773","name":"夜に駆ける","artist":"YOASOBI","score":90,"source":"gdstudio.search"}
note=eapi=eapi-code=404; weapi=weapi-code=404; outer=outer->404;
     mirror:gdstudio=gdstudio-no-url; mirror:qijieya=qijieya-http-200;
     mirror:gdstudio:name=ok(matched="夜に駆ける"/"YOASOBI" sel=? score=90)
验真: http=206 flac 33419167B est=1024kbps head4=664c6143
```

---

## 6.6 镜像缓存与失效重试

| 项 | 实现 |
| --- | --- |
| 缓存键 | `netease|<songId>|<level>`（`netease.js:cacheKey`） |
| TTL | 30 分钟（`CACHE_TTL = 30*60*1000`），过期自动删除 |
| 写入条件 | 只缓存 `via` 以 `mirror:` 开头的结果（网易自家直链的过期由 `expi`/CDN 时间戳决定，缓存反而误导） |
| 命中校验 | 命中后仍发一次 `Range: bytes=0-4095` 验活；活着直接返回（`cached:true`，附 `cacheAgeSec`） |
| 失效处理 | 验活失败（403/404/内容过短/非音频/嗅探失败）→ 删除该缓存 → 把该镜像 host 记入本轮 `staleHosts` → **该 host 的层本轮跳过**，由下一个镜像供链 |
| 不做重试风暴 | 同一 host 一次为限（`staleHosts` / 层内线性单次调用），无循环重试 |

**实测日志**（`scripts/test-netease.log` 第 3 节，付费曲 `晴天 (钢琴版)` id=1945894789 / exhigh）：

```
① 首次   via=mirror:gdstudio cached=false stats={"size":1,"hits":0,"stale":0,"ttlMs":1800000}
② 再调   via=mirror:gdstudio cached=true  age=0s stats={"size":1,"hits":1,"stale":0,...}
   note=cache=hit(mirror:gdstudio,age=0s,verify=ok)
③ 投毒   把缓存 url 换成 https://music.163.com/404 -> true
   dump=[{"key":"netease|1945894789|exhigh","via":"mirror:gdstudio","ageSec":0,"hits":1,"url":"https://music.163.com/404"}]
④ 失效后 via=mirror:qijieya cached=false url=https://m701.music.126.net/20261202091123/86317db4...
   note=cache=stale(sniff-unknown(ct=text/html;charset=utf8,107191B))→invalidated;
        host=music-api.gdstudio.xyz 本轮跳过;
        eapi=eapi-trial(...); weapi=weapi-code=-110; outer=outer->404;
        mirror:gdstudio=skipped(stale-cache-host:music-api.gdstudio.xyz);
        mirror:qijieya=ok
   stats={"size":1,"hits":1,"stale":1,"ttlMs":1800000}
⑤ 再调   via=mirror:qijieya cached=true
   验真: http=206 mp3 9526125B est=320kbps
```

## 6.7 限流冷却（实测触发过）

`gdstudio` 在短时间连续打十几次后回 `HTTP 503`（`gdstudio-name-no-result(503)` / `gdstudio-http-503`），间隔几十秒后同一请求立刻 200。
`http()` 里加了 per-host 冷却：响应 `429/503` → 该 host 冷却 20 秒（`COOLDOWN_MS`），冷却期内直接返回 `{status:0,error:'cooldown(<host>)'}` 不再发网络请求，
避免像首轮 eapi 那样把「限流」打成「全链路失败」。冷却表通过 `_internal.cache.stats()` 之外的调试接口可观测（`http` 返回体的 `cooldown:true`）。


### 无网络 / 被墙时的降级行为

| 层 | 断网 / DNS 失败 / TLS 拦截时的表现 | 其它层是否继续 |
| --- | --- | --- |
| 搜索 `cloudsearch` | `http()` 返回 `status:0`，`search()` 依次退到 `weapi /weapi/cloudsearch/get/web`、`gdstudio types=search`，全失败返回 `[]`（不抛） | 是 |
| `eapi` | 3 个 host 各 try 一次，全失败 → `eapi-nojson(host:0:ERR ...)` | 是 |
| `weapi` | `weapi-nojson` | 是 |
| `outer` | `outer-no-location` | 是 |
| 按 id / 按名的镜像 | 各自 `*-throw/ct/timeout/cooldown` | 是（彼此独立域名） |
| 缓存层 | 缓存命中但验活失败 → 作废并继续 | 是 |
| 全链 | 返回空 url + 完整 note，上层据 `via==='none'` 提示 | — |

**断网时确定不可用的层**：搜索（三条都走 HTTPS）、eapi、weapi、outer、全部镜像、缓存验活（缓存命中也要验活，断网即判失效并作废） —— 即整条链。模块会如实返回 `via:'none'` 与逐层错误，不伪造成功。

---

## 6.8 登录态注入（NETEASE_COOKIE / MUSIC_U）

匿名态下 `song/enhance/player/url/v1` 对 `fee=1/4` 只给 30s 试听、`song/enhance/download/url/v1` 直接 `code=-110`。
注入登录票据后这两层会走会员通道。

| 环境变量 | 作用 | 组装结果 |
| --- | --- | --- |
| `NETEASE_COOKIE` | 整段 cookie 原样使用（优先级最高） | 原样 + 缺失时补 `os` / `appver` |
| `MUSIC_U` | 只给登录票据 | `MUSIC_U=<值>; os=pc; appver=8.9.70; channel=netease` |
| 都不给 | 匿名（行为与之前完全一致） | `os=pc` |

- 判定：`isLoggedIn()` = cookie 里存在 `MUSIC_U=<非空>`；
- `resolve()` 返回体新增 `login: true/false`，`note` 里 `download-code=-110(no-login)` 会明确标注「是没登录，不是接口坏了」；
- 实测校验：`NETEASE_COOKIE` 未设 → `login=false`、`loginCookie()="os=pc"`；设 `MUSIC_U=…` → `login=true` 且请求 header 里确实带上（`/api/nuser/account/get` 返回 `code:200`，`account:null` 说明票据无效但确实被服务端解析）；
- `_internal.login = { isLoggedIn, baseCookie, loginCookie, hasEnvCookie, hasEnvMusicU }` 便于自测断言。

## 6.9 gdstudio 档位全量回退（2000 → 999 → 320 → 192）

`gdstudioFetchUrl()` 对 `types=url` 做四档回退，任何一档拿到可播全曲即停，**每档失败都记进 attempts**：

```
br=2000:ok(flac,size=27549677,est=902kbps)                       ← 命中
br=2000:no-url br=999:no-url neg-cache-set(no-resource)          ← 该 id 在 gdstudio 无资源
br=320:no-url br=2000:no-url br=999:no-url br=192:no-url          ← 旧行为（无 attempts）
```

- 连续两档 `no-url` → 判定「该 source+id 在 gdstudio 完全没资源」，写 **5 分钟负缓存**（`GD_NEG`）并提前结束，避免同一首歌在两个 level 上各打四次把站点打成 503；
- 遇到 `429/503/网络错误` 立即结束该层（配合 §6.7 的 per-host 冷却）；
- note 里出现 `brTrace=...` 时就是这条逐档轨迹。

## 6.10 扩展镜像面（实测结论）

| 通道 | 请求 | 实测（id=185906 发如雪 / id=29572501 Blank Space） | 结论 |
| --- | --- | --- | --- |
| `api.vkeys.cn/v2/music/netease` | `?id=<id>&quality=<1/2/4/6/8>` | 该曲 `code:200` 但 `data.url=null`、`size:"0MB"`、`kbps:"0kbps"`；`quality=4/6` 只改 `data.quality` 文案（`HQ极高（320k）`/`SQ无损`） | 结构可用、拿不到该曲；保留为末段探活层，失败原因写 `vkeys-no-url[q=…:http-…,size=…]` |
| `api.qijieya.cn/meting` **br 参数** | `?type=url&id=<id>&br=999` | 29572501：默认 → `audio/mpeg 9275603B`(320k)；`br=999` → **`fLaC 29558050B`(791kbps)** | **br 参数有效**，已接进 `viaQijieya`（lossless/hires 自动带 999，失败再退默认） |
| `api.injahow.cn/meting` br 参数 | `?type=url&id=<id>&br=999` | 29572501：`481115B`(13kbps) —— 带不带 br 完全一样 | **br 参数无效**，它本身是匿名态只能给试听；保留探活并记录逐档 |
| 网易 `song/enhance/download/url/v1` | eapi POST（需 cookie） | 匿名：`code:-110`（exhigh）/`-120`（lossless 档位） | 已接成独立层 `download`，note 标注 `(no-login)`；注入 `MUSIC_U` 后走会员通道 |
| **`gdstudio source=joox`（跨源）** | `types=search&source=joox&name=` → `types=url&source=joox&id=` | 185906 发如雪 → **`fLaC 36226768B`(969kbps)**；186016 晴天 → 55397039B(1647kbps)；186001 七里香 → 35845646B；185809 彩虹 → 27461517B | **本轮真正的补链**，专治「网易侧已撤权（eapi code=404）但港台源有整曲」 |

`gdstudio` 支持的 source（实测）：`netease` ✅、`joox` ✅；`tencent`/`kugou`/`kuwo`/`migu`/`spotify`/`ytmusic`/`qobuz`/`deezer`/`tidal`/`apple` 一律 `400 {"detail":"Value of `source` is not supported."}`。

> joox 的 `id` 是 base64 串（含 `+` `/` `=`），拼 URL 必须 `encodeURIComponent`，否则 400。

## 6.11 繁简与串烧：跨源匹配必须过的两道坎

跨源（joox / 港台）曲名歌手大量用繁体，实测踩到：

| 现象 | 原因 | 修法 |
| --- | --- | --- |
| `发如雪` 匹配不上 joox 的 `髮如雪/周杰倫`（score 15） | 逐字比较永远不等 | `cjkOverlap()`：CJK 字符集合重叠率，用**较大集合**做分母；`发如雪` vs `髮如雪` = 2/3 = **0.67 ≥ 0.6** 视为同名 |
| 同上，歌手 `周杰伦` vs `周杰倫` 被判不符 | `artistSame()` 里 `if (alias) return alias.includes(...)` **提前 return false**，把后面的繁简判定挡掉了 | 命中别名才 `return true`，没命中继续往下走繁简判定 |
| 酷我给 `七里香` 匹配到 `我的地盘+七里香+借口+…+止战之殇`（40MB 串烧，score 74 被采用） | 包含关系拿 40 分 + 歌手命中 30 分 | `isMedleyName()`：候选名含 `+`/`＋`/`、` 且查询没有 → **−45**，分数掉到 29 被挡 |

修正后实测分数：`髮如雪/周杰倫` = 70（采用）、`七里香/周杰倫` = 90、串烧 = 29（挡掉）、`学猫叫/Cheney.F` = 45（挡掉）。

## 6.12 空 url 诊断（使用者排错硬需求）

| 场景 | 旧行为 | 新行为 |
| --- | --- | --- |
| `resolve()` 收到没有 `id` 的 track | `throw` → 上层 catch 后只剩 `{url:'',note:''}` | 返回 `via:'none'`、`note:"no-id: track.id 缺失(收到 keys=name,artists,duration); 未尝试任何通道"` |
| 全链失败 | `note` 有内容但个别层只有 `fail`，没有 http 码/体积 | `note` 每层都带具体值：`http-503` / `code=-110(no-login)` / `no-url(size=…)` / `unplayable(flac,size=…,est=…kbps,trial-or-low)` / `skipped(stale-cache-host:…)`；末尾追加 `结论=所有通道均未取到可播全曲(N 层已试, login=false)` |
| 网易已撤权 | 无提示 | `note` 插入 `route=netease-dead(404)→跨源前置`，说明为何 joox 被提前 |
| 结构化排错 | 只能正则拆 `note` | 新增 `diag: [{layer, ok, skipped?, detail}]` 数组，逐层可编程读取 |

实测（id=999999999 + 不存在的曲名）：`noteLen=894`、`diagLayers=13`，13 层全部有独立原因。

## 6.13 质量优先选路 + 结果稳定性（同一请求不许抖动）

**症状**：同一首 `186016`《晴天》level=exhigh 反复请求，返回在 `55397039B FLAC(1647kbps)` 与 `4497645B(134kbps)` 之间跳，偶尔 502。

**根因**：链路是「第一个成功就返回」。
- `mirror:joox` 给 55MB FLAC，但偶发 503；
- 一旦 joox 失败就落到 `mirror:gdstudio:name`，它把「晴天」匹配到 `晴天/Jay`（网易上的翻唱/低码率条目）→ 134kbps；
- 502 是 gdstudio 同 host 突发限流（`music-api.gdstudio.xyz` 对突发敏感，实测连打十几次即 503）。

**改法一：质量优先选路**（`netease.js:resolve` 里的 `QUALITY_BAR` / `evaluate` / `buildRouteNote`）

| 请求档位 | 档位线（est_kbps） |
| --- | --- |
| standard | 96 |
| higher | 150 |
| exhigh | 256 |
| lossless | 800（且优先 flac） |
| hires | 1400 |

- 某层成功但 `est < 档位线` → **不立刻返回**，继续往下试，**最多额外试 2 层**（按层数算，不按候选数算），取 `est` 最高的结果；
- 达到档位线立即返回（不额外拖长链路）；
- 等效码率优先用「真实体积 / 真实时长」算——`gdstudio` 返回的 `br` 是**请求档位**不是真实码率，拿它当 est 会误判（曾因此把 1647kbps 的 FLAC 记成 999kbps）；
- note 输出选路决策：

```
route=quality-first(joox 1647kbps > gdstudio 134kbps)
route=quality-first(eapi 320kbps > weapi 320kbps > download 320kbps)(均低于 800kbps 档位线，取最高)
route=quality-first-stop(已额外试 2 层，取最高 est=320kbps)
```

**改法二：结果稳定**——最终选中的结果**一律进缓存**（不再只限 `mirror:*`），键仍为 `netease|<id>|<level>`，TTL 30 分钟，命中仍验活。TTL 内同一请求返回同一份 `url/size/via`。

**改法三：瞬态失败 vs 确定性失败**（`TRANSIENT_RE`）

| 类别 | 匹配 | 处理 |
| --- | --- | --- |
| 瞬态 | `timeout / fetch failed / http-0 / cooldown / http-429 / http-503 / ECONNRESET / ENOTFOUND / aborted` | 链内**对该层重试一次**（间隔 400ms），note 记 `X=transient(...)→retry-once` |
| 确定性 | `code=404 / no-url / no-resource / code=-110 / code=-120 / mismatch / no-keyword / trial` | 不重试，直接下一层 |

全链失败时区分两种结论：

```
结论=所有通道均确定性失败(N 层已试, 确定性 x / 瞬态 y, login=…)
结论=仅瞬态失败(重试后仍失败, y 层, 可稍后重试, login=…)
```

**整链瞬态重试**：一遍跑完若**没有任何确定性失败**（全是 timeout/503/冷却），不等用户点重试——note 记 `retry=whole-chain(仅瞬态失败)→等冷却后重试一次`，等 5s 清掉 `staleHosts` 再跑一遍整链。只有存在确定性失败（`no-url`/`code=404`/付费墙）才直接返回空。

**改法四：per-host 平滑发送**——`HOST_PACE = { 'music-api.gdstudio.xyz': 1500 }`，同 host 两次请求至少间隔 1500ms（实测该站 800ms 间隔仍会连续 503，1.5s 才稳定），配合 `COOLDOWN_MS = 12000` 冷却；冷却剩余 ≤4s 时 `http()` 会先等它过去而不是直接失败，避免把一次瞬时限流放大成「整段链路不可用」。

### 实测稳定性（`probe/p24-stability.mjs`，输出 `probe/stability.log`）

```
id=186016 exhigh ×5：mirror:joox / 55397039 / 1647kbps  ← 5 次全部一致（#2~#5 命中缓存，~95ms）
id=186001 exhigh ×5：mirror:joox / 35845646 / 959kbps   ← 5 次全部一致
id=185906 exhigh ×3：mirror:joox / 36226768 / 969kbps   ← 3 次全部一致
id=210049 exhigh ×3：mirror:gdstudio / 34918981 / 948kbps ← 3 次全部一致
一致性断言: 4 pass / 0 fail
```

## 7. 复现命令

```powershell
cd C:\Users\32088\Desktop\破解付费音乐

# 主自测（3 关键词 / 付费曲 lossless+exhigh / Range 验真 / 逐层验证 / 按名匹配 / 缓存命中与失效 / 两张表）
node scripts/test-netease.mjs

# eapi 加密自证 + host 矩阵 + weapi 探测
node probe/p3-diag.mjs

# 镜像可靠性矩阵（4 首付费曲 × 5 条镜像）
node probe/p7-matrix2.mjs

# 名称匹配打分标注样本自检（10 例）
node probe/p12-score.mjs

# 按名匹配层实测（酷我 / gdstudio，打印命中曲名歌手）
node probe/p10-name-match.mjs

# 酷我候选诊断（看首条为何不是目标曲、分数怎么来的）
node probe/p15-kuwo-diag.mjs

# 采集真实请求/响应样本到 probe/samples.txt
node probe/p9-samples.mjs

# 本轮新增：id=185906 空 url 复现 + 各镜像/接口逐层探测
node probe/p16-185906.mjs

# vkeys 完整结构与直链可播性
node probe/p17-vkeys.mjs

# gdstudio 支持哪些 source（netease/joox）、qijieya/injahow 的 br 参数矩阵
node probe/p18-extend.mjs

# gdstudio source=joox 跨源链路验证（发如雪/晴天/七里香/彩虹）
node probe/p19-joox.mjs

# 改前基线（5 首拿不到全曲的付费曲）
node probe/p20-before.mjs

# 改后验收（同一批 5 首，输出对照表）
node probe/p21-after.mjs

# 只给 id（不带 name/artists）的验收：186016/186001/185906/210049
node probe/p22-meta.mjs   # 元数据接口探测 + 缺陷复现
node probe/p23-idonly.mjs # 改后 4 首 × 2 档验收（输出存 probe/id-only.log）

# 稳定性验收：连打 5 次 / 3 次，size/est/via 必须一致（输出存 probe/stability.log）
node probe/p24-stability.mjs
```

---

## 8. 证据索引

| 内容 | 位置 |
| --- | --- |
| 真实请求/响应样本（含加密 payload 原文） | `probe/samples.txt` |
| 自测输出存档（53 条断言 + 按名匹配表 + 缓存日志 + 新通道验收 + 空 url 诊断 + 稳定性 4c） | `scripts/test-netease.log` |
| 模块实现 | `server/sources/netease.js` |
| 加密自证 + host 矩阵 | `probe/p3-diag.mjs` |
| 镜像矩阵 | `probe/p7-matrix2.mjs` |
| 名称匹配打分标注样本 | `probe/p12-score.mjs` |
| 按名匹配实测 | `probe/p10-name-match.mjs` |
| 酷我候选诊断 | `probe/p15-kuwo-diag.mjs`、`probe/p13-kuwo-variants.mjs` |
| 185906 空 url 复现与逐层探测 | `probe/p16-185906.mjs` |
| vkeys 结构 | `probe/p17-vkeys.mjs` |
| source / br 参数矩阵 | `probe/p18-extend.mjs` |
| joox 跨源验证 | `probe/p19-joox.mjs` |
| 改前 / 改后对照（5 首） | `probe/p20-before.mjs`、`probe/p21-after.mjs`（输出存 `probe/after.log`） |
| 只给 id 的元数据自取与验收 | `probe/p22-meta.mjs`、`probe/p23-idonly.mjs`（输出存 `probe/id-only.log`） |
| 稳定性（连打 5 次一致） | `probe/p24-stability.mjs`（输出存 `probe/stability.log`） |
| 逐层单独验证结果 | `scripts/test-netease.mjs` 第 2b 节 |
