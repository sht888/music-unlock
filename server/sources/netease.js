'use strict';
/**
 * 网易云音乐音源模块（逆向实现，纯 node: 内置依赖）
 *
 * 契约：
 *   module.exports = { code:'netease', label:'网易云音乐', search(kw, opts), resolve(track, level) }
 *
 * 逆向要点（详见 scripts/notes-netease.md）：
 *   - 搜索：明文 GET /api/cloudsearch/pc
 *   - 直链主通道：eapi（AES-128-ECB / key=e82ckenh8dichen8 / md5 digest 校验）
 *   - 直链备用：weapi（AES-128-CBC ×2 + RSA 无填充）
 *   - 免费兜底：/song/media/outer/url 302
 *   - 付费曲兜底：第三方音源镜像（gdstudio / qijieya / kuwo / kugou），逐个探活
 *
 * 所有网络请求 8s 超时；任何异常都不外抛，失败写进 note 继续下一级。
 */

const crypto = require('node:crypto');

/* ============================== 常量 ============================== */

const UA_PC =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const UA_AND =
  'NeteaseMusic/8.9.70.240401130602(8009070);Dalvik/2.1.0 (Linux; U; Android 11; MI 8 MIUI/V12.5.1)';

const REFERER = 'https://music.163.com/';
const TIMEOUT = 8000;

/* ============================== 登录态（可选注入） ============================== */
// NETEASE_COOKIE：整段 cookie（原样使用）；MUSIC_U：只给 MUSIC_U 字段，自动补 os/appver
// 没有这两个环境变量时行为与匿名完全一致（login:false）
const ENV_COOKIE = String(process.env.NETEASE_COOKIE || '').trim();
const ENV_MUSIC_U = String(process.env.MUSIC_U || '').trim();

/** 生效 cookie：NETEASE_COOKIE > MUSIC_U > 匿名 os=pc */
function baseCookie() {
  if (ENV_COOKIE) return ENV_COOKIE;
  if (ENV_MUSIC_U) {
    return (/MUSIC_U=/.test(ENV_MUSIC_U) ? ENV_MUSIC_U : `MUSIC_U=${ENV_MUSIC_U}`) + '; os=pc; appver=8.9.70; channel=netease';
  }
  return 'os=pc';
}

/** 带登录态的 cookie（保留 os/appver 供网关识别） */
function loginCookie() {
  const c = baseCookie();
  if (isLoggedIn()) {
    const hasOs = /(^|;\s*)os=/.test(c);
    const hasAppver = /(^|;\s*)appver=/.test(c);
    return c + (hasOs ? '' : '; os=pc') + (hasAppver ? '' : '; appver=8.9.70');
  }
  return c;
}

/** 是否注入了登录态（MUSIC_U 是网易的登录票据） */
function isLoggedIn() {
  return /MUSIC_U=[^;\s]+/.test(baseCookie());
}


// eapi
const EAPI_KEY = Buffer.from('e82ckenh8dichen8', 'utf8');
const EAPI_SEP = '-36cd479b6b5-';
const EAPI_PATH = '/api/song/enhance/player/url/v1';
const EAPI_HOSTS = ['https://interface.music.163.com', 'https://interface3.music.163.com', 'https://music.163.com'];

// weapi
const WEAPI_IV = Buffer.from('0102030405060708');
const WEAPI_PRESET = Buffer.from('0CoJUm6Qyw8W8jud');
const WEAPI_MODULUS =
  '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';
const WEAPI_PUBKEY = '010001';

// 音质档位：eapi level / weapi br / gdstudio br
const LEVELS = {
  standard: { eapi: 'standard', weapiBr: 128000, gdBr: 128, label: '标准 128k', ext: 'mp3' },
  higher: { eapi: 'higher', weapiBr: 192000, gdBr: 192, label: '较高 192k', ext: 'mp3' },
  exhigh: { eapi: 'exhigh', weapiBr: 320000, gdBr: 320, label: '极高 320k', ext: 'mp3' },
  lossless: { eapi: 'lossless', weapiBr: 999000, gdBr: 999, label: '无损 FLAC', ext: 'flac' },
  hires: { eapi: 'hires', weapiBr: 1900000, gdBr: 2000, label: 'Hi-Res', ext: 'flac' },
};

// 判定「完整曲目」的最低等效码率（kbps）。30 秒试听片：481115B/30s ≈ 15~128kbps 的稀疏档，
// 实测估算值 ~15kbps，完整曲目 ≥ 128kbps，用 96 做分界线足够安全。
const FULL_TRACK_MIN_KBPS = 96;
const FULL_TRACK_MIN_BYTES = 100000;

/* ============================== 工具 ============================== */

const md5hex = (s) => crypto.createHash('md5').update(s, 'utf8').digest('hex');
const nowSec = () => Math.floor(Date.now() / 1000);
const rand = (n) => Math.floor(Math.random() * n);

function r32() {
  return String(1000 + rand(9000));
}

/* ============================== 限流冷却（避免重试风暴） ============================== */

const COOLDOWN_MS = 12000;
const COOLDOWN = new Map(); // host -> 解禁时间戳

/** 单 host 最小请求间隔（ms）：gdstudio 对突发很敏感，实测连打十几次就 503 */
const HOST_PACE = { 'music-api.gdstudio.xyz': 1500 };
const HOST_NEXT = new Map(); // host -> 下次允许时间

const hostOfUrl = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};
const inCooldown = (host) => {
  const until = COOLDOWN.get(host);
  return !!(until && Date.now() < until);
};
const markCooldown = (host) => {
  if (host) COOLDOWN.set(host, Date.now() + COOLDOWN_MS);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 平滑发送：同 host 两次请求之间至少间隔 HOST_PACE[host] */
async function hostPace(host) {
  const pace = HOST_PACE[host];
  if (!pace) return;
  const wait = (HOST_NEXT.get(host) || 0) - Date.now();
  if (wait > 0) await sleep(wait);
  HOST_NEXT.set(host, Date.now() + pace);
}

/** 统一 fetch 包装：永不抛，返回 {ok,status,headers,text,buf,url,ms,error}；429/503 自动进入冷却 */
async function http(url, opt = {}) {
  const t0 = Date.now();
  const host = hostOfUrl(url);
  if (inCooldown(host)) {
    // 冷却剩余不多时先等它过去（≤4s），避免把一次瞬时限流放大成「整段链路不可用」
    const remain = (COOLDOWN.get(host) || 0) - Date.now();
    if (remain > 0 && remain <= 4000) {
      await sleep(remain + 60);
      COOLDOWN.delete(host);
    } else if (remain > 0) {
      return {
        ok: false,
        status: 0,
        headers: new Headers(),
        text: '',
        buf: Buffer.alloc(0),
        url,
        ms: 0,
        error: `cooldown(${host},remain=${Math.ceil(remain / 1000)}s)`,
        cooldown: true,
      };
    }
  }
  await hostPace(host);
  try {
    const res = await fetch(url, {
      method: opt.method || 'GET',
      headers: {
        'User-Agent': opt.ua || UA_PC,
        Referer: opt.referer || REFERER,
        ...(opt.headers || {}),
      },
      body: opt.body,
      redirect: opt.redirect || 'follow',
      signal: AbortSignal.timeout(opt.timeout || TIMEOUT),
    });
    if (res.status === 429 || res.status === 503) markCooldown(host);
    let buf;
    if (opt.binary === false) {
      buf = Buffer.from(await res.text(), 'utf8');
    } else {
      buf = Buffer.from(await res.arrayBuffer());
    }
    return {
      ok: res.status >= 200 && res.status < 400,
      status: res.status,
      headers: res.headers,
      text: buf.toString('utf8'),
      buf,
      url: res.url,
      ms: Date.now() - t0,
    };
  } catch (e) {
    return { ok: false, status: 0, headers: new Headers(), text: '', buf: Buffer.alloc(0), url, ms: Date.now() - t0, error: `${e.name}: ${e.message}` };
  }
}

async function httpJson(url, opt = {}) {
  const r = await http(url, opt);
  try {
    return { ...r, json: JSON.parse(r.text) };
  } catch {
    return { ...r, json: null };
  }
}

/** 容器嗅探：判断真实音频类型 */
function sniff(buf) {
  if (buf.length < 8) return 'unknown';
  const latin = (a, b) => buf.subarray(a, b).toString('latin1');
  if (latin(0, 3) === 'ID3') return 'mp3';
  if (latin(0, 4) === 'fLaC') return 'flac';
  if (latin(4, 8) === 'ftyp') return 'm4a';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  return 'unknown';
}

/**
 * 直链探活：Range 取前 4KB，靠 Content-Range 拿总长，用「总长 × 8 / 时长」估算等效码率，
 * 借此把 30 秒试听片段筛掉（试听片体积恒定 ≈481115B，估算码率远低于 96kbps）。
 */
async function probe(url, durationMs, timeout = TIMEOUT) {
  const r = await http(url, {
    headers: { Range: 'bytes=0-4095' },
    timeout,
  });
  if (r.error) return { ok: false, reason: `probe:${r.error}` };
  if (r.status >= 400) return { ok: false, reason: `http-${r.status}` };

  const ct = (r.headers.get('content-type') || '').toLowerCase();
  const cr = r.headers.get('content-range') || '';
  const total = cr.includes('/') ? Number(cr.split('/').pop()) : r.buf.length;
  const type = sniff(r.buf);
  const estKbps = durationMs > 0 && total > 0 ? Math.round((total * 8) / (durationMs / 1000) / 1000) : 0;
  const audioCt = /audio|octet-stream|application\/octet/.test(ct);

  if (type === 'unknown') return { ok: false, reason: `sniff-unknown(ct=${ct.slice(0, 24)},${total}B)` };
  if (!audioCt && !/mpegurl|mpeg/.test(ct)) return { ok: false, reason: `ct=${ct.slice(0, 24)}` };
  if (total < FULL_TRACK_MIN_BYTES) return { ok: false, reason: `too-small(${total}B)` };
  if (estKbps > 0 && estKbps < FULL_TRACK_MIN_KBPS) {
    return { ok: false, reason: `trial-or-low(${total}B,est=${estKbps}kbps)` };
  }
  return { ok: true, type, size: total, br: estKbps > 0 ? estKbps * 1000 : 0, estKbps, contentType: ct, httpStatus: r.status };
}

/** 从 CDN 直链里解析过期时间（路径里带 14 位 yyyyMMddHHmmss，网易 CDN 有效期 20 分钟） */
function expireFromUrl(url) {
  const m = /(?:^|\/)(\d{14})\//.exec(url || '');
  if (m) {
    const s = m[1];
    const d = new Date(
      Number(s.slice(0, 4)),
      Number(s.slice(4, 6)) - 1,
      Number(s.slice(6, 8)),
      Number(s.slice(8, 10)),
      Number(s.slice(10, 12)),
      Number(s.slice(12, 14))
    );
    const t = d.getTime() + 20 * 60 * 1000;
    if (!Number.isNaN(t)) return new Date(t).toISOString();
  }
  return new Date(Date.now() + 20 * 60 * 1000).toISOString();
}

/* ============================== eapi 加密 ============================== */

function eapiEncrypt(url, text) {
  const digest = md5hex('nobody' + url + 'use' + text + 'md5forencrypt');
  const payload = `${url}${EAPI_SEP}${text}${EAPI_SEP}${digest}`;
  const c = crypto.createCipheriv('aes-128-ecb', EAPI_KEY, null);
  c.setAutoPadding(true); // PKCS7
  return Buffer.concat([c.update(payload, 'utf8'), c.final()]).toString('hex').toUpperCase();
}

/** 仅供自检：把 params 还原成 "<url>-36cd479b6b5-<text>-36cd479b6b5-<digest>" */
function eapiDecrypt(hex) {
  const d = crypto.createDecipheriv('aes-128-ecb', EAPI_KEY, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(Buffer.from(hex, 'hex')), d.final()]).toString('utf8');
}

function eapiHeader() {
  return JSON.stringify({
    osver: '',
    deviceId: '',
    appver: '8.9.70',
    versioncode: '140',
    mobilename: '',
    buildver: String(nowSec()),
    resolution: '1920x1080',
    __csrf: '',
    os: 'android',
    channel: 'netease',
    requestId: `${Date.now()}_${r32()}`,
  });
}

/** eapi POST：逐个 host 尝试，返回 {json, text, host, status} */
async function eapiPost(path, obj, opt = {}) {
  const text = JSON.stringify(obj);
  const hex = eapiEncrypt(path, text);
  const sub = '/eapi' + path.replace(/^\/api/, '');
  const last = [];
  for (const host of EAPI_HOSTS) {
    const r = await http(host + sub, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': opt.ua || UA_PC,
        Cookie: opt.cookie || loginCookie(),
      },
      body: 'params=' + hex,
      timeout: opt.timeout,
      binary: false,
    });
    let json = null;
    try {
      json = JSON.parse(r.text);
    } catch {
      /* 400 参数错误等非 JSON/重复体，交给上层记 note */
    }
    if (json) return { json, text: r.text, host, status: r.status, reqHex: hex, plain: text };
    last.push(`${host.replace('https://', '')}:${r.status}:${(r.text || r.error || '').slice(0, 40)}`);
  }
  return { json: null, text: '', host: null, status: 0, failures: last, reqHex: hex, plain: text };
}

/* ============================== weapi 加密 ============================== */

function aesCbcB64(text, key) {
  const c = crypto.createCipheriv('aes-128-cbc', key, WEAPI_IV);
  c.setAutoPadding(true); // PKCS7
  return Buffer.concat([c.update(Buffer.from(text, 'utf8')), c.final()]).toString('base64');
}

/** RSA 无填充：明文串反转 → 大端整数 → modpow(e=0x10001) → 256 hex 定长 */
function rsaEncryptNoPad(text) {
  const reversed = Buffer.from(text, 'utf8').reverse();
  const biText = BigInt('0x' + reversed.toString('hex'));
  const biEx = BigInt('0x' + WEAPI_PUBKEY);
  const biMod = BigInt('0x' + WEAPI_MODULUS);
  const biRet = biText ** biEx % biMod;
  return biRet.toString(16).padStart(256, '0');
}

function weapiEncrypt(obj) {
  const text = JSON.stringify(obj);
  const secret = crypto.randomBytes(8).toString('hex').slice(0, 16); // 16 字符随机 key
  const params = aesCbcB64(aesCbcB64(text, WEAPI_PRESET), Buffer.from(secret, 'utf8'));
  return { params, encSecKey: rsaEncryptNoPad(secret), _secret: secret };
}

async function weapiPost(path, obj, opt = {}) {
  const { params, encSecKey } = weapiEncrypt(obj);
  const r = await http('https://music.163.com' + path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA_PC,
      Cookie: opt.cookie || loginCookie(),
    },
    body: `params=${encodeURIComponent(params)}&encSecKey=${encSecKey}`,
    timeout: opt.timeout,
    binary: false,
  });
  let json = null;
  try {
    json = JSON.parse(r.text);
  } catch {
    /* ignore */
  }
  return { json, text: r.text, status: r.status, params: params.slice(0, 64), encSecKey: encSecKey.slice(0, 48) };
}

/* ============================== 音质推导 ============================== */

function qualityOf(song) {
  const pr = song.privilege || {};
  const maxbr = Number(pr.maxbr || pr.playMaxbr || 0);
  const maxLevel = pr.maxBrLevel || pr.playMaxBrLevel || 'none';
  const out = [];
  const push = (level, br) => out.push({ level, label: LEVELS[level].label, br });
  if (maxbr >= 128000) push('standard', 128000);
  if (maxbr >= 192000) push('higher', 192000);
  if (maxbr >= 320000) push('exhigh', 320000);
  if (maxbr >= 999000 || maxLevel === 'lossless') push('lossless', 999000);
  if (maxLevel === 'hires') push('hires', 1900000);
  if (!out.length) push('standard', 128000);
  return out;
}

/** fee 语义：0 免费 / 1 VIP / 4 付费专辑 / 8 低音质免费（可匿名取到 320k 全曲，实测） */
function isVipFee(fee) {
  return fee === 1 || fee === 3 || fee === 4;
}

/* ============================== search ============================== */

function normalizeSong(s) {
  const artists = (s.ar || s.artists || []).map((a) => a.name).filter(Boolean);
  const album = s.al || s.album || {};
  const cover = album.picUrl || s.picUrl || '';
  const fee = typeof s.fee === 'number' ? s.fee : Number(s.fee || 0);
  const pr = s.privilege || {};
  return {
    source: 'netease',
    id: s.id,
    name: s.name,
    artists: artists.length ? artists : ['未知'],
    album: album.name || s.album || '',
    duration: s.dt || s.duration || 0,
    cover,
    fee,
    vip: isVipFee(fee) || pr.pl === 0,
    quality: qualityOf(s),
  };
}

async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 100);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  // 明文通道，无需任何加密
  const url =
    'https://music.163.com/api/cloudsearch/pc?s=' +
    encodeURIComponent(String(keyword || '')) +
    `&type=1&limit=${limit}&offset=${offset}`;
  const r = await httpJson(url, { headers: { Cookie: loginCookie() }, binary: false });
  const songs = r.json && r.json.result && r.json.result.songs;
  if (Array.isArray(songs) && songs.length) return songs.map(normalizeSong);

  // 降级 1：weapi 搜索（部分网络环境下 cloudsearch 被墙时可用）
  const w = await weapiPost('/weapi/cloudsearch/get/web', {
    s: String(keyword || ''),
    type: 1,
    limit,
    offset,
    total: true,
  });
  const ws = w.json && w.json.result && w.json.result.songs;
  if (Array.isArray(ws) && ws.length) return ws.map(normalizeSong);

  // 降级 2：gdstudio 搜索（返的是 netease id，能直接喂给 resolve；无 fee/privilege 信息）
  return searchViaGdstudio(keyword, limit);
}

/** gdstudio 搜索：作为「网易搜索为空」时的按名兜底（返回体是 netease id，可直接 resolve） */
async function searchViaGdstudio(keyword, limit = 30) {
  const g = await httpJson(
    `https://music-api.gdstudio.xyz/api.php?types=search&source=netease&name=${encodeURIComponent(String(keyword || ''))}&count=${limit}&pages=1`,
    { binary: false }
  );
  const gl = Array.isArray(g.json) ? g.json : [];
  return gl
    .filter((it) => it.id)
    .map((it) => ({
      source: 'netease',
      id: Number(it.id) || it.id,
      name: it.name || '',
      artists: Array.isArray(it.artist) ? it.artist : it.artist ? [it.artist] : ['未知'],
      album: it.album || '',
      duration: Number(it.duration || 0) * 1000,
      cover: it.pic_id ? `https://p1.music.126.net/${it.pic_id}.jpg` : '',
      fee: -1, // gdstudio 不返回版权字段，-1 表示未知
      vip: false,
      quality: [
        { level: 'standard', label: LEVELS.standard.label, br: 128000 },
        { level: 'exhigh', label: LEVELS.exhigh.label, br: 320000 },
        { level: 'lossless', label: LEVELS.lossless.label, br: 999000 },
      ],
    }));
}

/* ============================== 名称匹配（同名不同曲防护） ============================== */

/**
 * 归一化：小写、去实体、去括号装饰、去标点与空白。
 * 「晴天 (钢琴版) [原唱: 周杰伦]」→「晴天」
 */
function normName(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/[（(\[【{].*?[）)\]】}]/g, '')
    .replace(/[\u3000\s]+/g, '')
    .replace(/[·•・,，.。!！?？'"“”‘’\-—_/\\|:：;；~～+&*#@%^]/g, '')
    .trim();
}

/** 曲名主体：先按 "-" / "|" 截断（酷我原版名常写成「十年-《明年今日》国语版|《摆渡人》电影插曲」），再归一化 */
function nameCore(s) {
  return normName(String(s == null ? '' : s).split(/[-–—|｜]/)[0]);
}

/* ---------- 繁简互通（无 opencc 依赖的近似方案） ---------- */

const cjkChars = (s) => [...String(s == null ? '' : s)].filter((ch) => /[\u3400-\u9fff]/.test(ch));

/**
 * 繁简字符重叠率（用较大集合做分母，避免「晴天」被「晴天娃娃」高估）。
 * 「发如雪」vs「髮如雪」= 2/3 ≈ 0.67；「晴天」vs「雨天」= 1/2 = 0.5。
 * joox / 港台源大量使用繁体（髮如雪 / 周杰倫），没有这层就永远匹配不上。
 */
function cjkOverlap(a, b) {
  const A = new Set(cjkChars(a));
  const B = new Set(cjkChars(b));
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const ch of A) if (B.has(ch)) hit += 1;
  return hit / Math.max(A.size, B.size);
}

const CJK_EQUIV_MIN = 0.6;

/** 串烧 / 合集标记：`我的地盘+七里香+借口+…+止战之殇`、`A、B、C` 这类拼接名不是单曲 */
const MEDLEY_RE = /[+＋]|、/;
const isMedleyName = (s) => MEDLEY_RE.test(String(s == null ? '' : s));

/** 歌手串拆分成可比对 token：支持 "/" "、" "," "&" "###" "feat." */
function artistTokens(s) {
  return String(s == null ? '' : s)
    .replace(/&nbsp;/g, ' ')
    .split(/[/、,&，]|#{2,}|feat\.?|ft\.?/i)
    .map(normName)
    .filter(Boolean);
}

/**
 * 艺名对照表：中文名 ↔ 拉丁名（酷我原版条目常用英文/英文译名，网易用中文名，反之亦然）。
 * 命中即算歌手一致，避免「陈奕迅 vs Eason Chan」「Taylor Swift vs 泰勒·斯威夫特」被当成两个人。
 * 键值在构建时统一归一化（去空白/标点），所以表里怎么写都能对上。
 */
const ARTIST_ALIAS = new Map(
  Object.entries({
    // 华语
    陈奕迅: ['easonchan', 'eason'],
    林俊杰: ['jjlin', 'jj'],
    周杰伦: ['jaychou', 'jay'],
    梁静茹: ['fishleong'],
    刘若英: ['reneyok', 'rene'],
    五月天: ['mayday'],
    邓紫棋: ['gem', 'gloria'],
    薛之谦: ['jokerxue'],
    李荣浩: ['lironghao'],
    王菲: ['fayewong'],
    孙燕姿: ['stefaniesun'],
    罗志祥: ['showlo'],
    王力宏: ['leehomwang', 'leehom'],
    陶喆: ['davidtao'],
    张惠妹: ['amit', 'amei'],
    田馥甄: ['hebe'],
    杨丞琳: ['rainie'],
    范玮琪: ['christinefan'],
    林宥嘉: ['yogalin'],
    张学友: ['jackycheung'],
    刘德华: ['andylau'],
    郭富城: ['aaronkwok'],
    黎明: ['leonlai'],
    莫文蔚: ['karenmok'],
    蔡依林: ['jolintsai'],
    萧亚轩: ['elvahsiao'],
    潘玮柏: ['willpan'],
    方大同: ['khalilfong'],
    胡彦斌: ['tigerhu'],
    许嵩: ['vae'],
    汪苏泷: ['silencewang'],
    张杰: ['jasonzhang'],
    华晨宇: ['huachenyu'],
    周深: ['zhoushen'],
    毛不易: ['maobuyi'],
    张碧晨: ['zhangbichen'],
    朴树: ['pushu'],
    许巍: ['xuwei'],
    郑源: ['zhengyuan'],
    凤凰传奇: ['fenghuangchuanqi'],
    筷子兄弟: ['chopsticksbrothers'],
    小潘潘: ['xiaopanpan', 'panyoutong'],
    // 欧美（酷我把这些歌手写成中文译名）
    泰勒斯威夫特: ['taylorswift', 'taylor'],
    艾德希兰: ['edsheeran', 'ed'],
    贾斯汀比伯: ['justinbieber', 'justin'],
    阿黛尔: ['adele'],
    碧昂丝: ['beyonce'],
    布鲁诺马尔斯: ['brunomars', 'bruno'],
    蕾哈娜: ['rihanna'],
    麦当娜: ['madonna'],
    迈克尔杰克逊: ['michaeljackson'],
    埃米纳姆: ['eminem'],
    酷玩乐队: ['coldplay'],
    林肯公园: ['linkinpark'],
    魔力红: ['maroon5'],
    西城男孩: ['westlife'],
    后街男孩: ['backstreetboys'],
    单向组合: ['onedirection'],
    比莉艾利什: ['billieeilish', 'billie'],
    奥利维亚罗德里戈: ['oliviarodrigo'],
    爱莉安娜格兰德: ['arianagrande', 'ariana'],
    赛琳娜戈麦斯: ['selenagomez'],
    黛米洛瓦托: ['demilovato'],
    查莉普斯: ['charlieputh'],
    肖恩蒙德兹: ['shawnmendes'],
    卡米拉卡贝洛: ['camilacabello'],
    杜阿利帕: ['dualipa'],
    哈里斯特尔斯: ['harrystyles'],
  }).map(([cn, ens]) => [normName(cn), ens.map(normName)])
);


/** 判断两个艺人 token 是否为同一人（含中英对照、繁简近似） */
function artistSame(a, b) {
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  // 注意：别名表命中就返回 true，但**没命中不能直接返回 false**，否则会挡掉后面的繁简判定
  const alias = ARTIST_ALIAS.get(a) || ARTIST_ALIAS.get(b);
  if (alias && (alias.includes(b) || alias.includes(a))) return true;
  for (const [cn, ens] of ARTIST_ALIAS) {
    if ((a === cn && ens.includes(b)) || (b === cn && ens.includes(a))) return true;
  }
  // 繁简近似：周杰倫 ↔ 周杰伦
  if (cjkOverlap(a, b) >= CJK_EQUIV_MIN) return true;
  return false;
}

const hasCJK = (s) => /[\u3400-\u9fff]/.test(String(s || ''));

/**
 * 非原版标记：只看**括号里**的装饰段（`(Live)` `(cover: X)` `(DJ 阿若版)` `[原唱: 周杰伦]` …），
 * 避免把「十年-《明年今日》国语版」这种正式版别名误判成翻唱。
 */
const MARKER_RE =
  /cover|翻唱|originally performed|performed by|伴奏|accompaniment|karaoke|instrumental|纯音乐|remix|弹唱|吉他|钢琴版|激情|片段|宣传片|铃声|短版|30s|demo|live|现场|演唱会|音乐节|艺术节|巡演|tour|unplugged|acoustic|remaster|重制|其他|dj|女声|男声|版/i;

function markerSet(rawName) {
  const out = new Set();
  const brackets = String(rawName == null ? '' : rawName).match(/[（(【\[]([^）)】\]]*)[）)】\]]/g) || [];
  for (const seg of brackets) {
    const inner = seg.replace(/^[（(【\[]|[）)】\]]$/g, '');
    const hits = inner.match(MARKER_RE);
    if (hits) hits.forEach((h) => out.add(String(h).toLowerCase()));
    if (/\d{4}/.test(inner) && /站|节/.test(inner)) out.add('event');
  }
  return out;
}

/** 候选带有查询没有的非原版标记 → 罚分 */
function unmatchedMarkerPenalty(queryName, candName) {
  const q = markerSet(queryName);
  const c = markerSet(candName);
  let extra = 0;
  for (const m of c) if (!q.has(m)) extra += 1;
  return extra ? -40 : 0;
}

/**
 * 同名匹配打分（阈值见 NAME_MATCH_MIN_SCORE）：
 *   曲名主体完全一致 +60，包含关系 +40，对不上直接 0 淘汰；
 *   候选带翻唱/DJ/伴奏标记（查询自身不带同类标记时）扣 40；
 *   歌手：命中 +30 / 明确不符 -25 / 候选没给歌手 0 /
 *        「中文查询 vs 拉丁候选」按待定 0（中文平台常把艺人存成英文名）；
 *   时长差 <3s +10 / <8s +4 / 8~15s 0 / >15s -20。
 *
 * 典型分值：原曲同曲 100；同名翻唱 20~45（淘汰）；歌手对不上 45（淘汰）；
 *          中文名+英文艺名且时长吻合 70（采用）。
 */
function nameMatchScore(query, cand) {
  const qn = nameCore(query.name);
  const cn = nameCore(cand.name);
  if (!qn || !cn) return 0;
  let score;
  if (qn === cn) score = 60;
  else if (cn.includes(qn) || qn.includes(cn)) score = 40;
  else if (cjkOverlap(qn, cn) >= CJK_EQUIV_MIN) score = 40; // 繁简近似：发如雪 ↔ 髮如雪
  else return 0;

  // 串烧 / 合集（`A+B+C`、`A、B`）不是单曲：重罚，避免拿到 40MB 的整张串烧
  if (isMedleyName(cand.rawName || cand.name) && !isMedleyName(query.name)) score -= 45;

  // 非原版标记：候选括号里的标记若查询没有，重罚（同名 Live/翻唱/DJ 版就是这么筛掉的）
  score += unmatchedMarkerPenalty(query.name, cand.rawName || cand.name);

  const qa = (query.artists || []).map(normName).filter(Boolean);
  const ca = artistTokens(cand.artist);
  if (ca.length) {
    const hit = qa.some((a) => ca.some((c) => artistSame(a, c)));
    // 未能确认同一人（含中文名 vs 英文艺名且不在对照表里）一律按不符处理：
    // 实测「学猫叫」的酷我候选是 Cheney.F 翻唱版，若对「中文查询+拉丁候选」放行就会拿错。
    score += hit ? 30 : -25;
  } // 候选没给歌手 -> 0，不当证据（靠曲名主体 + 时长判定）

  if (query.duration > 0 && cand.duration > 0) {
    const d = Math.abs(cand.duration - query.duration);
    if (d < 3000) score += 10;
    else if (d < 8000) score += 4;
    else if (d > 15000) score -= 20;
  }
  return score;
}

/** 低于该分数视为没匹配上（宁缺毋滥：同名翻唱、歌手对不上都会被挡在门外） */
const NAME_MATCH_MIN_SCORE = 65;

/* ============================== 镜像结果缓存（进程内 30 分钟） ============================== */

const CACHE_TTL = 30 * 60 * 1000;
const CACHE = new Map(); // key = `netease|<id>|<level>` -> { res, at, hits }

let cacheHits = 0;
let cacheStale = 0;

const cacheKey = (id, level) => `netease|${id}|${level}`;

function cacheGet(id, level) {
  const k = cacheKey(id, level);
  const e = CACHE.get(k);
  if (!e) return null;
  if (Date.now() - e.at > CACHE_TTL) {
    CACHE.delete(k);
    return null;
  }
  return e;
}

function cacheSet(id, level, res) {
  CACHE.set(cacheKey(id, level), { res: { ...res }, at: Date.now(), hits: 0 });
}

function cacheDel(id, level) {
  return CACHE.delete(cacheKey(id, level));
}

/** via → host，用于「失效后同一 host 本轮不再重复打」 */
const LAYER_HOST = {
  eapi: 'interface.music.163.com',
  weapi: 'music.163.com',
  outer: 'music.163.com#outer',
  'mirror:gdstudio': 'music-api.gdstudio.xyz',
  'mirror:gdstudio:name': 'music-api.gdstudio.xyz',
  'mirror:qijieya': 'api.qijieya.cn',
  'mirror:kuwo:name': 'search.kuwo.cn',
  'mirror:injahow': 'api.injahow.cn',
  'mirror:kugou': 'songsearch.kugou.com',
};

const hostOfLayer = (name) => LAYER_HOST[name] || name;

/* ============================== resolve 各层 ============================== */

/** L1: eapi —— 核心通道。返回 {url,br,size,type} 或 {reason} */
async function viaEapi(track, level) {
  const lv = LEVELS[level] ? level : 'exhigh';
  const body = {
    ids: `[${track.id}]`,
    level: lv,
    encodeType: 'flac',
    header: eapiHeader(),
  };
  const r = await eapiPost(EAPI_PATH, body, { ua: UA_AND, cookie: 'os=android; appver=8.9.70; osver=11; channel=netease' });
  if (!r.json) return { reason: 'eapi-nojson(' + (r.failures || []).join('|') + ')' };
  const d = (r.json.data && r.json.data[0]) || {};
  if (d.code !== 200 || !d.url) return { reason: `eapi-code=${d.code}` };
  if (d.freeTrialInfo || d.freeTrialPrivilegeIsUsable) return { reason: `eapi-trial(freeTrialInfo=${JSON.stringify(d.freeTrialInfo)})` };
  const p = await probe(d.url, track.duration);
  if (!p.ok) return { reason: `eapi-url-unplayable(${p.reason})` };
  return { url: d.url, br: d.br || p.br, size: d.size || p.size, type: d.type || p.type, via: 'eapi', trial: false };
}

/** L2: weapi —— AES-CBC×2 + RSA 无填充 */
async function viaWeapi(track, level) {
  const lv = LEVELS[level] ? level : 'exhigh';
  const br = LEVELS[lv].weapiBr;
  const r = await weapiPost('/weapi/song/enhance/player/url', { ids: `[${track.id}]`, br });
  if (!r.json) return { reason: 'weapi-nojson' };
  const d = (r.json.data && r.json.data[0]) || {};
  if (d.code !== 200 || !d.url) return { reason: `weapi-code=${d.code}` };
  if (d.freeTrialInfo) return { reason: `weapi-trial(${JSON.stringify(d.freeTrialInfo).slice(0, 60)})` };
  const p = await probe(d.url, track.duration);
  if (!p.ok) return { reason: `weapi-url-unplayable(${p.reason})` };
  return { url: d.url, br: d.br || p.br, size: d.size || p.size, type: d.type || p.type, via: 'weapi' };
}

/** L3: outer 302 —— 必须跟随 Location 后判定，不能只看状态码 */
async function viaOuter(track) {
  const r = await http(`https://music.163.com/song/media/outer/url?id=${track.id}.mp3`, {
    redirect: 'manual',
    headers: { Cookie: loginCookie() },
  });
  const loc = r.headers.get('location') || '';
  if (!loc) return { reason: 'outer-no-location' };
  if (/\/(404|error)\b/.test(loc)) return { reason: 'outer->404' };
  const abs = loc.startsWith('http') ? loc : new URL(loc, 'https://music.163.com').toString();
  const p = await probe(abs, track.duration);
  if (!p.ok) return { reason: `outer-unplayable(${p.reason})` };
  return { url: abs, br: p.br, size: p.size, type: p.type, via: 'outer' };
}

/**
 * gdstudio 取直链（可指定 source 与 id），内部做 **档位全量回退**：
 * br 依次 2000 → 999 → 320 → 192，任何一档拿到可播全曲即停；
 * 每档失败都记进 attempts（http 码 / size / est_kbps / 原因），供 note 排错。
 * 命中「该 source+id 在 gdstudio 完全没有资源」时写 5 分钟负缓存，避免同一首歌重复打四档把站点打成 503。
 */
const GD_NEG_TTL = 5 * 60 * 1000;
const GD_NEG = new Map(); // `source|id` -> ts

async function gdstudioFetchUrl(source, id, level, durationMs, label) {
  const attempts = [];
  const negKey = `${source}|${id}`;
  const negAt = GD_NEG.get(negKey);
  if (negAt && Date.now() - negAt < GD_NEG_TTL) {
    return { attempts: ['neg-cache:no-resource'], reason: `${label}-no-resource(neg-cache ${Math.round((Date.now() - negAt) / 1000)}s)` };
  }
  let consecutiveNoUrl = 0;
  for (const br of [2000, 999, 320, 192]) {
    const r = await httpJson(
      `https://music-api.gdstudio.xyz/api.php?types=url&source=${source}&id=${encodeURIComponent(id)}&br=${br}`,
      { binary: false }
    );
    if (!r.json) {
      attempts.push(`br=${br}:http-${r.status}`);
      if (r.status === 429 || r.status === 503 || r.error) break; // 被限流就不再硬打
      continue;
    }
    if (!r.json.url) {
      attempts.push(`br=${br}:no-url${r.json.size ? `(size=${r.json.size})` : ''}`);
      consecutiveNoUrl += 1;
      if (consecutiveNoUrl >= 2) {
        GD_NEG.set(negKey, Date.now());
        attempts.push('neg-cache-set(no-resource)');
        break;
      }
      continue;
    }
    consecutiveNoUrl = 0;
    const p = await probe(r.json.url, durationMs);
    if (!p.ok) {
      attempts.push(`br=${br}:unplayable(${p.type || '?'},size=${p.size || r.json.size || 0},est=${p.estKbps || 0}kbps,${p.reason})`);
      continue;
    }
    attempts.push(`br=${br}:ok(${p.type},size=${p.size},est=${p.estKbps}kbps)`);
    return {
      url: r.json.url,
      br: r.json.br ? r.json.br * 1000 : p.br,
      size: r.json.size || p.size,
      type: p.type,
      brUsed: br,
      attempts,
    };
  }
  return { attempts, reason: `${label}-all-br-failed[${attempts.join(' ')}]` };
}

/** L4: gdstudio 镜像（按 netease id，档位全量回退 2000→999→320→192） */
async function viaGdstudio(track, level) {
  const r = await gdstudioFetchUrl('netease', track.id, level, track.duration, 'gdstudio');
  if (!r.url) return { reason: r.reason, attempts: r.attempts };
  return {
    url: r.url,
    br: r.br,
    size: r.size,
    type: r.type,
    via: 'mirror:gdstudio',
    brUsed: r.brUsed,
    noteDetail: `br=${r.brUsed}`,
    attempts: r.attempts,
  };
}

/** L4b: gdstudio 按名匹配（网易 id 通道全挂 / 搜索为空时的兜底），同样做档位回退 */
async function viaGdstudioByName(track, level) {
  const kw = `${track.name || ''} ${(track.artists && track.artists[0]) || ''}`.trim();
  if (!kw) return { reason: 'gdstudio-name-no-keyword' };
  const s = await httpJson(
    `https://music-api.gdstudio.xyz/api.php?types=search&source=netease&name=${encodeURIComponent(kw)}&count=10&pages=1`,
    { binary: false }
  );
  const list = Array.isArray(s.json) ? s.json : [];
  if (!list.length) return { reason: `gdstudio-name-no-result(http-${s.status})` };

  let best = null;
  for (const it of list) {
    const cand = {
      id: it.id || it.url_id,
      name: it.name,
      artist: Array.isArray(it.artist) ? it.artist.join('/') : it.artist,
      duration: Number(it.duration || 0) * 1000,
    };
    const score = nameMatchScore(track, cand);
    if (!best || score > best.score) best = { ...cand, score };
  }
  if (!best || best.score < NAME_MATCH_MIN_SCORE) {
    return { reason: `gdstudio-name-mismatch(best="${best ? best.name + '/' + best.artist + ' score=' + best.score : 'none'}")` };
  }

  const r = await gdstudioFetchUrl('netease', best.id, level, track.duration, `gdstudio:name id=${best.id}`);
  if (!r.url) return { reason: r.reason, attempts: r.attempts };
  return {
    url: r.url,
    br: r.br,
    size: r.size,
    type: r.type,
    via: 'mirror:gdstudio:name',
    noteDetail: `br=${r.brUsed}`,
    matched: { id: best.id, name: best.name, artist: best.artist, duration: best.duration, score: best.score, source: 'gdstudio.search' },
    attempts: r.attempts,
  };
}


/**
 * L2b: 网易 download/url/v1（下载直链接口）—— 匿名 code=-110；注入 MUSIC_U 登录态后才会给直链。
 * 这是「登录态注入」最直接受益的一层。
 */
async function viaDownloadV1(track, level) {
  const lv = LEVELS[level] ? level : 'exhigh';
  const body = {
    id: track.id,
    ids: `[${track.id}]`,
    level: lv,
    encodeType: 'flac',
    header: eapiHeader(),
  };
  const r = await eapiPost('/api/song/enhance/download/url/v1', body, { cookie: loginCookie() });
  if (!r.json) return { reason: `download-nojson(${(r.failures || []).join('|') || r.status})` };
  const d = r.json.data && (Array.isArray(r.json.data) ? r.json.data[0] : r.json.data);
  if (!d) return { reason: `download-nodata(code=${r.json.code})` };
  if (d.code !== 200 || !d.url) return { reason: `download-code=${d.code}${isLoggedIn() ? '' : '(no-login)'}` };
  const p = await probe(d.url, track.duration);
  if (!p.ok) return { reason: `download-unplayable(${p.type},size=${p.size},est=${p.estKbps}kbps,${p.reason})` };
  return { url: d.url, br: d.br || p.br, size: d.size || p.size, type: d.type || p.type, via: 'download' };
}

/** L7b: vkeys 网易镜像（返回 JSON，data.url / data.quality / data.size） */
async function viaVkeys(track, level) {
  const lv = LEVELS[level] ? level : 'exhigh';
  const q = { standard: 1, higher: 2, exhigh: 4, lossless: 6, hires: 8 }[lv] || 4;
  const attempts = [];
  for (const url of [
    `https://api.vkeys.cn/v2/music/netease?id=${track.id}&quality=${q}`,
    `https://api.vkeys.cn/v2/music/netease?id=${track.id}`,
  ]) {
    const r = await httpJson(url, { binary: false });
    const d = r.json && r.json.data;
    const link = d && (d.url || d.link_audio || d.play_url);
    if (!d || !link) {
      attempts.push(`${url.includes('quality') ? `q=${q}` : 'q=default'}:http-${r.status},${(r.json && (r.json.message || r.json.code)) || 'no-data'}${d && d.size ? `,size=${d.size}` : ''}`);
      continue;
    }
    const p = await probe(link, track.duration);
    if (!p.ok) {
      attempts.push(`q=${q}:unplayable(size=${p.size},est=${p.estKbps}kbps,${p.reason})`);
      continue;
    }
    return { url: link, br: p.br, size: p.size, type: p.type, via: 'mirror:vkeys', noteDetail: `quality=${d.quality || q}` };
  }
  return { reason: `vkeys-no-url[${attempts.join(' ')}]`, attempts };
}

/**
 * L9: gdstudio source=joox 跨源兜底 —— 专治「网易侧已撤权（eapi code=404）但港台源有全曲」这一类。
 * 搜索用繁体名也能命中（走 CJK 重叠匹配，发如雪 ↔ 髮如雪），id 是 joox 的 base64 串，必须 urlencode。
 */
async function viaJoox(track, level) {
  const kw = `${track.name || ''} ${(track.artists && track.artists[0]) || ''}`.trim();
  if (!kw) return { reason: 'joox-no-keyword' };
  const s = await httpJson(
    `https://music-api.gdstudio.xyz/api.php?types=search&source=joox&name=${encodeURIComponent(kw)}&count=10&pages=1`,
    { binary: false }
  );
  const list = Array.isArray(s.json) ? s.json : [];
  if (!list.length) return { reason: `joox-no-result(http-${s.status})` };

  let best = null;
  for (const it of list) {
    const cand = {
      id: it.id,
      name: it.name,
      artist: Array.isArray(it.artist) ? it.artist.join('/') : it.artist,
      duration: Number(it.duration || 0) * 1000,
    };
    const score = nameMatchScore(track, cand);
    if (!best || score > best.score) best = { ...cand, score };
  }
  if (!best || best.score < NAME_MATCH_MIN_SCORE) {
    return { reason: `joox-mismatch(best="${best ? best.name + '/' + best.artist + ' score=' + best.score : 'none'}")` };
  }

  const r = await gdstudioFetchUrl('joox', best.id, level, track.duration, `joox id=${String(best.id).slice(0, 16)}`);
  if (!r.url) return { reason: r.reason, attempts: r.attempts };
  return {
    url: r.url,
    br: r.br,
    size: r.size,
    type: r.type,
    via: 'mirror:joox',
    noteDetail: `br=${r.brUsed}`,
    matched: { id: best.id, name: best.name, artist: best.artist, duration: best.duration, score: best.score, source: 'gdstudio.joox' },
    attempts: r.attempts,
  };
}

/** L5: qijieya meting 镜像（直接回音频流；支持 &br=999 拿 FLAC，实测 29572501 → 29558050B flac） */
async function viaQijieya(track, level) {
  const lv = LEVELS[level] ? level : 'exhigh';
  const br = LEVELS[lv].gdBr;
  const attempts = [];
  for (const [suffix, tag] of [[`&br=${br}`, `br=${br}`], ['', 'br=default']]) {
    const r = await http(`https://api.qijieya.cn/meting/?type=url&id=${track.id}${suffix}`, { redirect: 'follow' });
    if (r.status >= 400 || !r.buf.length) {
      attempts.push(`${tag}:http-${r.status},bytes=${r.buf.length},ct=${(r.headers.get('content-type') || '-').slice(0, 18)}`);
      continue;
    }
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    const type = sniff(r.buf);
    const size = r.buf.length;
    const estKbps = track.duration > 0 ? Math.round((size * 8) / (track.duration / 1000) / 1000) : 0;
    if (!/audio|octet/.test(ct) || type === 'unknown') {
      attempts.push(`${tag}:not-audio(ct=${ct.slice(0, 18)},bytes=${size})`);
      continue;
    }
    if (size < FULL_TRACK_MIN_BYTES || (estKbps > 0 && estKbps < FULL_TRACK_MIN_KBPS)) {
      attempts.push(`${tag}:trial-or-low(size=${size},est=${estKbps}kbps)`);
      continue;
    }
    attempts.push(`${tag}:ok(${type},size=${size},est=${estKbps}kbps)`);
    return { url: r.url, br: estKbps * 1000, size, type, via: 'mirror:qijieya', noteDetail: tag, attempts };
  }
  return { reason: `qijieya-failed[${attempts.join(' ')}]`, attempts };
}

/** L8: injahow meting（br 参数实测无效，保留探活与逐档记录） */
async function viaInjahow(track, level) {
  const lv = LEVELS[level] ? level : 'exhigh';
  const attempts = [];
  for (const [suffix, tag] of [[`&br=${LEVELS[lv].gdBr}`, `br=${LEVELS[lv].gdBr}`], ['', 'br=default']]) {
    const r = await http(`https://api.injahow.cn/meting/?type=url&id=${track.id}${suffix}`, { redirect: 'follow' });
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    const type = sniff(r.buf);
    const size = r.buf.length;
    const estKbps = track.duration > 0 ? Math.round((size * 8) / (track.duration / 1000) / 1000) : 0;
    if (!/audio|octet/.test(ct) || type === 'unknown') {
      attempts.push(`${tag}:not-audio(http-${r.status},ct=${ct.slice(0, 18)},bytes=${size})`);
      continue;
    }
    if (size < FULL_TRACK_MIN_BYTES || (estKbps > 0 && estKbps < FULL_TRACK_MIN_KBPS)) {
      attempts.push(`${tag}:trial(size=${size},est=${estKbps}kbps)`);
      continue;
    }
    attempts.push(`${tag}:ok(${type},size=${size},est=${estKbps}kbps)`);
    return { url: r.url, br: estKbps * 1000, size, type, via: 'mirror:injahow', noteDetail: tag, attempts };
  }
  return { reason: `injahow-failed[${attempts.join(' ')}]`, attempts };
}

/**
 * L7: 酷我 按名匹配兜底（search.kuwo.cn/r.s 明文 → antiserver.anti.s）
 *
 * 关键点：**不能取首条结果**。实测「夜に駆ける YOASOBI」的搜索首条是
 * `海のまにまに&nbsp;(任由海波荡漾)`（同歌手不同曲），盲取第一条会拿错歌。
 * 因此解析 abslist 全部条目、逐条打分（曲名归一化 + 歌手 token + 时长差），
 * 分数 ≥ NAME_MATCH_MIN_SCORE 才采用，并把命中的名字/歌手带回去供人工核对。
 */
async function viaKuwoByName(track) {
  const kw = `${track.name || ''} ${(track.artists && track.artists[0]) || ''}`.trim();
  if (!kw) return { reason: 'kuwo-name-no-keyword' };
  const s = await http(
    'http://search.kuwo.cn/r.s?client=kt' +
      `&all=${encodeURIComponent(kw)}` +
      '&pn=0&rn=10&uid=0&ver=kwplayer_ar_9.2.2.1&vipver=1&show_copyright_off=1&newver=1' +
      '&ft=music&cluster=0&strategy=2012&encoding=utf8&rformat=json&vermerge=1&mobi=1',
    { referer: 'http://www.kuwo.cn/', binary: false }
  );
  const txt = s.text || '';
  // 单引号键值是酷我老接口的格式（SONGNAME/ARTIST），MUSICRID 是双引号
  const grab = (chunk, key) => {
    const m = new RegExp(`${key}['"]?\\s*:\\s*['"]([^'"]*)['"]`).exec(chunk);
    return m ? m[1] : '';
  };
  const chunks = txt.split(/'MUSICRID'\s*:\s*'MUSIC_|\"MUSICRID\"\s*:\s*\"MUSIC_/).slice(1);
  const candidates = [];
  for (const ch of chunks) {
    const rid = /^(\d+)/.exec(ch);
    if (!rid) continue;
    const nameRaw = (grab(ch, 'SONGNAME') || grab(ch, 'NAME')).replace(/&nbsp;/g, ' ').trim();
    const artist = grab(ch, 'ARTIST').replace(/&nbsp;/g, ' ').trim();
    const durSec = Number(grab(ch, 'DURATION'));
    const cand = {
      rid: rid[1],
      name: nameRaw,
      rawName: nameRaw, // 原始名（含 (cover: X) 这类标记），打分时用来识别非原版
      artist,
      duration: durSec > 0 ? durSec * 1000 : 0,
    };
    cand.score = nameMatchScore(track, cand);
    candidates.push(cand);
  }
  if (!candidates.length) return { reason: `kuwo-name-no-candidate(${s.status})` };

  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (best.score < NAME_MATCH_MIN_SCORE) {
    return {
      reason: `kuwo-name-mismatch(best="${best.name}/${best.artist}" score=${best.score},首条=${candidates[0].name})`,
    };
  }

  const a = await http(`http://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url&rid=MUSIC_${best.rid}`, {
    referer: 'http://www.kuwo.cn/',
    binary: false,
  });
  const link = (a.text || '').trim();
  if (!/^https?:\/\//.test(link)) return { reason: `kuwo-name-anti-fail(${link.slice(0, 40)})` };
  const p = await probe(link, track.duration);
  if (!p.ok) return { reason: `kuwo-name-unplayable(${p.reason})` };
  return {
    url: link,
    br: p.br,
    size: p.size,
    type: p.type,
    via: 'mirror:kuwo:name',
    matched: {
      rid: `MUSIC_${best.rid}`,
      name: best.name,
      artist: best.artist,
      duration: best.duration,
      score: best.score,
      source: 'kuwo.search',
      firstHit: { name: candidates[0].name, artist: candidates[0].artist },
    },
  };
}


/** L8: 酷狗 关键字兜底（搜索 hash → playdata；当前线上返回 err 30020，保留探活） */
async function viaKugou(track) {
  const kw = encodeURIComponent(`${track.name || ''} ${(track.artists && track.artists[0]) || ''}`.trim());
  if (!kw) return { reason: 'kugou-no-keyword' };
  const s = await httpJson(
    `https://songsearch.kugou.com/song_search_v2?keyword=${kw}&page=1&pagesize=3&platform=WebFilter&userid=-1&clientver=2000&iscorrection=1&privilege_filter=0&filter=10`,
    { referer: 'https://www.kugou.com/', binary: false }
  );
  const it = s.json && s.json.data && s.json.data.lists && s.json.data.lists[0];
  if (!it) return { reason: `kugou-no-result(${s.status})` };
  const hash = it.HQFileHash || it.FileHash;
  const mid = md5hex(String(Date.now()) + Math.random());
  const dfid = md5hex('dfid' + Date.now()).slice(0, 20);
  const p = await httpJson(
    `https://wwwapi.kugou.com/yy/index.php?r=play/getdata&hash=${hash}&album_id=${it.AlbumID || ''}&dfid=${dfid}&appid=1014&mid=${mid}&platid=4&_=${Date.now()}`,
    { referer: 'https://www.kugou.com/', headers: { Cookie: `kg_mid=${mid}; kg_dfid=${dfid}` }, binary: false }
  );
  const d = (p.json && p.json.data) || {};
  const link = d.play_url || (Array.isArray(d.backup_url) ? d.backup_url[0] : '');
  if (!link) return { reason: `kugou-err=${p.json && p.json.err_code}` };
  const v = await probe(link, track.duration);
  if (!v.ok) return { reason: `kugou-unplayable(${v.reason})` };
  return { url: link, br: v.br, size: v.size, type: v.type, via: 'mirror:kugou' };
}

/* ============================== 元数据自取（只给 id 时的必需步骤） ============================== */

const META_TTL = 10 * 60 * 1000;
const META_CACHE = new Map(); // `meta|<id>` -> { at, data, source }

/**
 * 只给 id 时自取元数据。按名匹配层（joox / gdstudio:name / kuwo:name）全靠 name+artist，
 * 调用方只给 id 时这些层会直接 no-keyword —— 所以这里必须先补元数据。
 * 通道：明文 /api/song/detail → weapi /weapi/v3/song/detail → weapi /weapi/song/detail。
 */
async function fetchMeta(id) {
  const key = `meta|${id}`;
  const c = META_CACHE.get(key);
  if (c && Date.now() - c.at < META_TTL) return { ...c.data, ok: true, cached: true, source: c.source };

  const norm = (s) => ({
    name: s.name || '',
    artists: ((s.ar || s.artists || []).map((a) => a.name).filter(Boolean)),
    duration: s.dt || s.duration || 0,
    album: (s.al && s.al.name) || (s.album && s.album.name) || '',
    cover: ((s.al && s.al.picUrl) || (s.album && s.album.picUrl)) || '',
    fee: typeof s.fee === 'number' ? s.fee : Number(s.fee || 0),
  });

  const fails = [];
  // 1) 明文
  const r = await httpJson(`https://music.163.com/api/song/detail/?ids=[${id}]`, {
    headers: { Cookie: loginCookie() },
    binary: false,
  });
  let s = r.json && Array.isArray(r.json.songs) ? r.json.songs[0] : null;
  let source = 'song/detail';
  if (!s) fails.push(`song/detail:http-${r.status},${(r.json && r.json.code) || 'no-songs'}`);
  // 2) weapi v3
  if (!s) {
    const w = await weapiPost('/weapi/v3/song/detail', { c: JSON.stringify([{ id: Number(id) }]) });
    s = w.json && Array.isArray(w.json.songs) ? w.json.songs[0] : null;
    source = 'weapi/v3';
    if (!s) fails.push(`weapi/v3:http-${w.status},code=${w.json && w.json.code}`);
  }
  // 3) weapi v1
  if (!s) {
    const w = await weapiPost('/weapi/song/detail', { ids: `[${Number(id)}]` });
    s = w.json && Array.isArray(w.json.songs) ? w.json.songs[0] : null;
    source = 'weapi/v1';
    if (!s) fails.push(`weapi/v1:http-${w.status},code=${w.json && w.json.code}`);
  }
  if (!s) return { ok: false, reason: fails.join('|') || 'no-result' };

  const data = norm(s);
  if (!data.name) return { ok: false, reason: `${source}:empty-name` };
  META_CACHE.set(key, { at: Date.now(), data, source });
  return { ...data, ok: true, source, cached: false };
}

/* ============================== resolve 主流程 ============================== */

/**
 * 兜底层全表。`neteaseDead`（eapi/weapi 回 code=404，即该曲在网易侧已撤权/无版权）为真时，
 * 把跨源的 joox 提前到 id 类镜像之前——因为这类曲目网易 id 在所有 id 镜像上都是空，
 * 而 joox（港台源）通常还有整曲。
 */
const LAYERS_DEFAULT = [
  ['eapi', viaEapi],
  ['weapi', viaWeapi],
  ['download', viaDownloadV1],
  ['outer', viaOuter],
  ['mirror:gdstudio', viaGdstudio],
  ['mirror:qijieya', viaQijieya],
  ['mirror:gdstudio:name', viaGdstudioByName],
  ['mirror:kuwo:name', viaKuwoByName],
  ['mirror:joox', viaJoox],
  ['mirror:vkeys', viaVkeys],
  ['mirror:injahow', viaInjahow],
  ['mirror:kugou', viaKugou],
];

const LAYERS_NETEASE_DEAD = [
  ['eapi', viaEapi],
  ['weapi', viaWeapi],
  ['download', viaDownloadV1],
  ['outer', viaOuter],
  ['mirror:joox', viaJoox],
  ['mirror:gdstudio', viaGdstudio],
  ['mirror:qijieya', viaQijieya],
  ['mirror:gdstudio:name', viaGdstudioByName],
  ['mirror:kuwo:name', viaKuwoByName],
  ['mirror:vkeys', viaVkeys],
  ['mirror:injahow', viaInjahow],
  ['mirror:kugou', viaKugou],
];

/** 兼容旧引用 */
const FALLBACK_ORDER = LAYERS_DEFAULT;

/** 只有镜像结果进缓存（网易自家直链的过期由 expi/CDN 时间戳决定，缓存反而误导） */
const CACHEABLE = (via) => typeof via === 'string' && via.startsWith('mirror:');

async function resolve(track, level = 'exhigh') {
  const raw = typeof track === 'object' && track !== null ? track : { id: track, duration: 0, name: '', artists: [] };
  const lv = LEVELS[level] ? level : 'exhigh';
  const login = isLoggedIn();
  const notes = [];
  const tried = []; // 结构化逐层记录，note 与 diag 都从它生成
  const staleHosts = new Set(); // 本轮被判定失效的 host：不再重复打（不做重试风暴）

  // 硬需求：resolve 永不抛异常，空 url 也要给出可排错的 note
  if (!raw.id) {
    const keys = Object.keys(raw).join(',') || '(空对象)';
    const note = `no-id: track.id 缺失(收到 keys=${keys}); 未尝试任何通道`;
    return { url: '', level: lv, br: 0, size: 0, type: LEVELS[lv].ext, via: 'none', expireAt: null, note, cached: false, login, diag: [] };
  }

  /* ---------- 元数据自取（只给 id 的情况） ---------- */
  // 按名层（joox / gdstudio:name / kuwo:name）依赖 name+artists；调用方只给 id 时先去查，
  // 否则付费曲会直接退化成空 url 或试听片。
  let t = { ...raw, id: String(raw.id) };
  let metaNote = '';
  const hasName = !!(t.name && String(t.name).trim());
  const hasArtist = Array.isArray(t.artists) && t.artists.filter(Boolean).length > 0;
  if (!hasName || !hasArtist || !Number(t.duration)) {
    const m = await fetchMeta(t.id);
    if (m.ok) {
      t = {
        ...t,
        name: hasName ? t.name : m.name,
        artists: hasArtist ? t.artists : m.artists,
        duration: Number(t.duration) || m.duration || 0,
        album: t.album || m.album,
        cover: t.cover || m.cover,
        fee: typeof t.fee === 'number' && t.fee >= 0 ? t.fee : m.fee,
      };
      metaNote = `meta=self("${m.name}"/"${(m.artists || []).join('/')}",dt=${m.duration}ms,src=${m.source}${m.cached ? ',cached' : ''})`;
    } else {
      metaNote = `meta=fail(${m.reason})`;
    }
    notes.push(metaNote);
    tried.push({ layer: 'meta', ok: !!m.ok, detail: metaNote });
  }
  const trackWithMeta = t;

  const build = (res, extraNote, extra = {}) => ({
    url: res.url,
    level: lv,
    br: res.br || 0,
    size: res.size || 0,
    type: res.type || LEVELS[lv].ext,
    via: res.via,
    expireAt: expireFromUrl(res.url),
    note: extraNote,
    login,
    meta: metaNote || undefined,
    ...extra,
  });

  /* ---------- 0. 缓存命中：先验活，活着直接返回，死了作废并跳过同源 ---------- */
  const hit = cacheGet(t.id, lv);
  if (hit) {
    const p = await probe(hit.res.url, t.duration);
    if (p.ok) {
      cacheHits += 1;
      const age = Math.round((Date.now() - hit.at) / 1000);
      hit.hits += 1;
      const hitNote = `cache=hit(${hit.res.via},age=${age}s,verify=ok)${metaNote ? '; ' + metaNote : ''}; ${hit.res.note || ''}`;
      return build(hit.res, hitNote.trim(), {
        cached: true,
        cacheAgeSec: age,
        matched: hit.res.matched,
        diag: [{ layer: 'cache', ok: true, detail: `hit ${hit.res.via} age=${age}s` }],
        meta: metaNote || undefined,
      });
    }
    cacheDel(t.id, lv);
    cacheStale += 1;
    const h = hostOfLayer(hit.res.via);
    staleHosts.add(h);
    notes.push(`cache=stale(${p.type || '?'},size=${p.size || 0},_reason=${p.reason})→invalidated; host=${h} 本轮跳过`);
    tried.push({ layer: 'cache', ok: false, detail: `stale ${hit.res.via}: ${p.reason} → invalidated, host ${h} skipped` });
  }

  /* ---------- 1. 按顺序兜底（质量优先选路 + 瞬态失败重试 + 整链瞬态重试一次） ---------- */

  const runLayer = async (name, fn) => {
    let res;
    try {
      res = await fn(trackWithMeta, lv);
    } catch (e) {
      res = { reason: `${name}-throw:${e.message}` };
    }
    return res;
  };

  /**
   * 瞬态失败（超时 / 429 / 503 / 冷却 / 网络错）不算定论：链内对该层再试一次。
   * 确定性失败（no-url / 404 / 付费墙 / 关键词缺失 / 匹配不上 / 试听片）不重试。
   */
  const TRANSIENT_RE = /throw|timeout|timed out|fetch failed|http-0\b|cooldown|http-429|http-503|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|aborted/i;
  const isTransient = (reason) => TRANSIENT_RE.test(String(reason || ''));

  /** 各档位的最低可接受等效码率（低于该值视为「明显低于请求档位」，继续找更好的） */
  const QUALITY_BAR = { standard: 96, higher: 150, exhigh: 256, lossless: 800, hires: 1400 };
  const bar = QUALITY_BAR[lv] || 256;
  const wantFlac = lv === 'lossless' || lv === 'hires';
  const MAX_EXTRA = 2; // 低于档位后最多再多试 2 层（按层数算，不按候选数算）

  const candidates = []; // 成功的候选（含低于档位的），用于质量优先选路
  let best = null;

  const finish = (pick, routeNote) => {
    const noteParts = [...notes];
    if (routeNote) noteParts.push(routeNote);
    // 稳定性：最终选中的结果一律进缓存（不再只限 mirror:*），TTL 内同一请求返回同一份
    cacheSet(t.id, lv, pick.res);
    tried.push({ layer: pick.name, ok: true, chosen: true, detail: `${pick.name} est=${pick.est}kbps${pick.meets ? ' (meets-bar)' : ' (best-effort)'}` });
    return build(pick.res, noteParts.join('; '), { cached: false, matched: pick.res.matched, diag: tried, login, quality: pick.meets ? 'meets' : 'below-request' });
  };

  const evaluate = (name, res) => {
    // 等效码率优先用「实际体积 / 实际时长」算（gdstudio 返回的 br 是请求档位，不是真实码率）
    const est =
      (trackWithMeta.duration > 0 && res.size ? Math.round((res.size * 8) / (trackWithMeta.duration / 1000) / 1000) : 0) ||
      res.estKbps ||
      (res.br ? Math.round(res.br / 1000) : 0);
    let tag = `${name}=ok`;
    if (res.noteDetail) tag += `(${res.noteDetail})`;
    if (res.matched) {
      tag += `(matched="${res.matched.name}"/"${res.matched.artist}" sel=${res.matched.duration ? res.matched.duration + 'ms' : '?'} score=${res.matched.score})`;
    }
    if (res.attempts && res.attempts.length > 1) tag += `(brTrace=${res.attempts.join('|')})`;
    tag += `(est=${est}kbps,${res.type || '?'})`;
    notes.push(tag);
    tried.push({ layer: name, ok: true, detail: tag });
    const meets = est >= bar && (!wantFlac || res.type === 'flac' || est >= bar);
    return { name, res, est, meets };
  };

  /** 跑一整条链；返回最终结果对象，或 null 表示「仅瞬态失败，可整链重试」 */
  const runPass = async (passNo) => {
    let neteaseDead = false;
    let trialSeen = false;
    let order = LAYERS_DEFAULT;
    let extraStart = -1; // 首次出现「低于档位但可用」的候选所在层序号
    best = null;

    for (let i = 0; i < order.length; i += 1) {
      // 前两层跑完后根据 eapi/weapi 的 code 决定是否切到「网易已撤权」顺序
      if (i === 3 && neteaseDead && order === LAYERS_DEFAULT) {
        order = LAYERS_NETEASE_DEAD;
        notes.push('route=netease-dead(404)→跨源前置');
        tried.push({ layer: 'route', ok: true, detail: 'netease code=404 → joox 提前' });
      }
      const [name, fn] = order[i];
      // 已有「低于档位」的候选时，按层数限制额外尝试（最多 MAX_EXTRA 层）
      if (best && extraStart >= 0 && i - extraStart > MAX_EXTRA) {
        notes.push(`route=quality-first-stop(已额外试 ${i - extraStart - 1} 层，取最高 est=${best.est}kbps)`);
        break;
      }
      const h = hostOfLayer(name);
      if (staleHosts.has(h)) {
        notes.push(`${name}=skipped(stale-cache-host:${h})`);
        tried.push({ layer: name, ok: false, skipped: true, detail: `stale-cache-host:${h}` });
        continue;
      }
      let res = await runLayer(name, fn);
      // 瞬态失败 → 同层重试一次（间隔后）
      if (!(res && res.url) && isTransient(res && res.reason)) {
        notes.push(`${name}=transient(${(res && res.reason) || '?'})→retry-once`);
        await sleep(1500);
        const again = await runLayer(name, fn);
        res = again && again.url ? again : { reason: `${(res && res.reason) || 'fail'}|retry:${(again && again.reason) || 'fail'}` };
      }
      if (res && res.url) {
        const cand = evaluate(name, res);
        if (cand.est > 0 && trackWithMeta.duration > 0 && cand.est < FULL_TRACK_MIN_KBPS) {
          trialSeen = true;
          notes.push(`${name}=trial-detected(${res.type || '?'},size=${res.size || 0},est=${cand.est}kbps)`);
          continue;
        }
        candidates.push(cand);
        if (cand.meets) return finish(cand, candidates.length > 1 ? buildRouteNote(candidates) : '');
        if (best === null) extraStart = i;
        if (!best || cand.est > best.est) best = cand;
        continue;
      }
      const reason = res && res.reason ? res.reason : 'fail(no-reason)';
      if (/trial/.test(reason)) trialSeen = true;
      notes.push(`${name}=${reason}`);
      tried.push({ layer: name, ok: false, detail: reason });
      // eapi / weapi 明确回 404 = 该曲在网易侧已撤权
      if ((name === 'eapi' || name === 'weapi') && /code=404/.test(reason)) neteaseDead = true;
    }

    // 有候选但都不达标 → 取 est 最高的（质量优先），并写明决策
    if (best) return finish(best, buildRouteNote(candidates) + `(均低于 ${bar}kbps 档位线，取最高)`);

    // id 类层只给到试听片时，用自取到的 name 再走一次按名/跨源层
    if (trialSeen && trackWithMeta.name) {
      const retryOrder = [
        ['mirror:joox', viaJoox],
        ['mirror:gdstudio:name', viaGdstudioByName],
        ['mirror:kuwo:name', viaKuwoByName],
      ];
      notes.push(`retry=name-cross-source(trial-seen, meta="${trackWithMeta.name}"/"${(trackWithMeta.artists || [])[0] || ''}")`);
      tried.push({ layer: 'retry', ok: true, detail: `trial-seen → 按名重试 joox/gdstudio:name/kuwo:name` });
      for (const [name, fn] of retryOrder) {
        let res = await runLayer(name, fn);
        if (!(res && res.url) && isTransient(res && res.reason)) {
          notes.push(`retry:${name}=transient→retry-once`);
          await sleep(1500);
          res = await runLayer(name, fn);
        }
        if (res && res.url) {
          const cand = evaluate(`retry:${name}`, res);
          if (cand.est > 0 && trackWithMeta.duration > 0 && cand.est < FULL_TRACK_MIN_KBPS) {
            notes.push(`retry:${name}=trial-detected(est=${cand.est}kbps)`);
            continue;
          }
          candidates.push(cand);
          if (!best || cand.est > best.est) best = cand;
          if (cand.meets) return finish(cand, buildRouteNote(candidates));
          continue;
        }
        const reason = res && res.reason ? res.reason : 'fail';
        notes.push(`retry:${name}=${reason}`);
        tried.push({ layer: `retry:${name}`, ok: false, detail: reason });
      }
      if (best) return finish(best, buildRouteNote(candidates) + `(均低于 ${bar}kbps 档位线，取最高)`);
    }
    return null;
  };

  // 整链最多跑 2 遍：第一遍只有瞬态失败时，等冷却后再跑一遍（瞬态失败不算定论）
  let result = null;
  for (let pass = 0; pass < 2; pass += 1) {
    result = await runPass(pass);
    if (result) return result;
    if (pass === 0) {
      const deterministic = tried.filter((x) => x.ok === false && !x.skipped && !isTransient(x.detail));
      if (deterministic.length) break; // 已有确定性失败 → 不必整链重试
      notes.push('retry=whole-chain(仅瞬态失败)→等冷却后重试一次');
      await sleep(5000);
      staleHosts.clear();
      best = null;
    }
  }

  // 全链失败：note 必非空，且逐层原因齐全（使用者排错的硬需求）
  const deterministic = tried.filter((x) => x.ok === false && !x.skipped && !isTransient(x.detail));
  const transientOnly = tried.filter((x) => x.ok === false && !x.skipped && isTransient(x.detail));
  const note = notes.length ? notes.join('; ') : 'no-layer-ran(内部异常：层表为空)';
  const verdict = deterministic.length
    ? `结论=所有通道均确定性失败(${tried.length} 层已试, 确定性 ${deterministic.length} / 瞬态 ${transientOnly.length}, login=${login})`
    : `结论=仅瞬态失败(重试后仍失败, ${transientOnly.length} 层, 可稍后重试, login=${login})`;
  return {
    url: '',
    level: lv,
    br: 0,
    size: 0,
    type: LEVELS[lv].ext,
    via: 'none',
    expireAt: null,
    note: `${note}; ${verdict}`,
    cached: false,
    login,
    diag: tried,
    meta: metaNote || undefined,
    transientOnly: !deterministic.length,
  };
}

/** 选路决策串：route=quality-first(joox 1647kbps > gdstudio 134kbps) */
function buildRouteNote(cands) {
  const sorted = [...cands].sort((a, b) => b.est - a.est);
  const win = sorted[0];
  const rest = sorted.slice(1).map((c) => `${String(c.name).replace(/^mirror:/, '')} ${c.est}kbps`);
  const left = rest.length ? ` > ${rest.join(' > ')}` : '';
  return `route=quality-first(${String(win.name).replace(/^mirror:/, '')} ${win.est}kbps${left})`;
}

/* ============================== 自检导出 ============================== */

module.exports = {
  code: 'netease',
  label: '网易云音乐',
  search,
  resolve,
  // 供自测脚本/其它角色复用的内部工具（不影响契约）
  _internal: {
    eapiEncrypt,
    eapiDecrypt,
    weapiEncrypt,
    eapiPost,
    weapiPost,
    probe,
    sniff,
    LEVELS,
    http,
    httpJson,
    expireFromUrl,
    normName,
    nameCore,
    cjkOverlap,
    artistSame,
    isMedleyName,
    nameMatchScore,
    fetchMeta,
    metaCache: {
      ttl: META_TTL,
      size: () => META_CACHE.size,
      dump: () => [...META_CACHE.entries()].map(([k, v]) => ({ key: k, name: v.data.name, artists: v.data.artists, duration: v.data.duration, source: v.source, ageSec: Math.round((Date.now() - v.at) / 1000) })),
      clear: () => META_CACHE.clear(),
    },
    searchViaGdstudio,
    NAME_MATCH_MIN_SCORE,
    // 缓存控制（自测脚本用它观测命中/失效）
    cache: {
      ttl: CACHE_TTL,
      size: () => CACHE.size,
      dump: () => [...CACHE.entries()].map(([k, v]) => ({ key: k, via: v.res.via, ageSec: Math.round((Date.now() - v.at) / 1000), hits: v.hits, url: v.res.url })),
      clear: () => {
        CACHE.clear();
        cacheHits = 0;
        cacheStale = 0;
        return true;
      },
      stats: () => ({ size: CACHE.size, hits: cacheHits, stale: cacheStale, ttlMs: CACHE_TTL }),
      // 自测用：把某条缓存塞成坏链，验证「失效→作废→换下一个镜像」的真实路径
      poison: (id, level, badUrl) => {
        const k = cacheKey(id, level);
        const cur = CACHE.get(k);
        if (!cur) return false;
        cur.res = { ...cur.res, url: badUrl };
        cur.at = Date.now();
        return true;
      },
    },
    // 分层函数：便于自测脚本逐层验证与排障
    layers: {
      eapi: viaEapi,
      weapi: viaWeapi,
      download: viaDownloadV1,
      outer: viaOuter,
      gdstudio: viaGdstudio,
      qijieya: viaQijieya,
      gdstudio_name: viaGdstudioByName,
      kuwo_name: viaKuwoByName,
      joox: viaJoox,
      vkeys: viaVkeys,
      injahow: viaInjahow,
      kugou: viaKugou,
    },
    // 登录态（自测脚本用它断言注入是否生效）
    login: { isLoggedIn, baseCookie, loginCookie, hasEnvCookie: ENV_COOKIE, hasEnvMusicU: ENV_MUSIC_U },
    orders: { default: () => LAYERS_DEFAULT.map(([n]) => n), neteaseDead: () => LAYERS_NETEASE_DEAD.map(([n]) => n) },
  },
};
