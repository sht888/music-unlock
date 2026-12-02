/**
 * QQ 音乐 Web 接口适配器 —— 签名/vkey 换取链路逆向实现
 * ---------------------------------------------------------------
 * 纯 Node 内置模块（node:http / node:https / node:crypto），零第三方依赖。
 *
 * 通道优先级（实测得出，见 scripts/notes-qq.md）：
 *   1. vkey-vip   带 QQ_UIN/QQ_KEY 会员 cookie → 匿名不可得的 320k / flac
 *   2. vkey       匿名 vkey，仅放行 128k mp3(M500) 与 192k m4a(C400)
 *   3. cdn-guess  用 musicu 泄漏的 filemid 直接拼 CDN 文件名（无 vkey 时 403）
 *   4. mirror:*   第三方公共音源兜底（付费曲主力：api.vkeys.cn）
 *
 * 关键逆向结论：
 *   - 音乐文件名的 mid 不是 songmid，而是 midurlinfo[].mid 返回的「filemid」；
 *   - 请求 filename 允许写 <前缀><songmid><songmid>.<ext>，服务端会改写成 filemid；
 *   - 但 C400 不回写，必须直接用 filemid 单写，否则拿到 404 的假 purl；
 *   - 付费曲匿名一律 result=104003，purl 为空字符串。
 */

'use strict';

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

// ───────────────────────── 常量 ─────────────────────────

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TIMEOUT = 8000;
const VKEY_TTL_MS = 3600 * 1000; // vkey 实际有效期约 1 小时

const URL_SEARCH = 'https://c.y.qq.com/soso/fcgi-bin/client_search_cp';
const URL_DETAIL = 'https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg';
const URL_MUSICU = 'https://u.y.qq.com/cgi-bin/musicu.fcg';

// 音质档位定义：prefix + ext，br 为参考码率(kbps)
// useSongMid=true 的档位（RS02 试听）用 songmid，其余一律用 filemid
const LEVELS = {
  try:    { prefix: 'RS02', ext: 'mp3',  br: 30,  type: 'mp3', label: '试听',     useSongMid: true,  minBytes: 10000 },
  '46k':  { prefix: 'C200', ext: 'm4a',  br: 46,  type: 'm4a', label: '低音质',   minBytes: 100000 },
  '96k':  { prefix: 'C400', ext: 'm4a',  br: 93,  type: 'm4a', label: '中音质',   minBytes: 100000 },
  ogg:    { prefix: 'O400', ext: 'ogg',  br: 61,  type: 'mp3', label: 'OGG',      minBytes: 100000 },
  '128k': { prefix: 'M500', ext: 'mp3',  br: 128, type: 'mp3', label: '标准',     minBytes: 100000 },
  '192k': { prefix: 'C400', ext: 'm4a',  br: 192, type: 'm4a', label: '较高',     minBytes: 100000 },
  '320k': { prefix: 'M800', ext: 'mp3',  br: 320, type: 'mp3', label: 'HQ高音质', minBytes: 100000 },
  dolby:  { prefix: 'D001', ext: 'mp4',  br: 447, type: 'm4a', label: '杜比全景声', minBytes: 100000 },
  flac:   { prefix: 'F000', ext: 'flac', br: 808, type: 'flac', label: 'SQ无损',  minBytes: 100000 },
  ape:    { prefix: 'A000', ext: 'ape',  br: 800, type: 'ape',  label: 'APE无损', minBytes: 100000 },
};

// 档位降级顺序。注意：'try'（RS02 试听片段，固定 30 秒）只放在链尾，
// 且返回时必须如实标注为试听 —— 它只有 30s，不能冒充 320k/flac 交付。
const LEVEL_FALLBACK = {
  try:    ['try'],
  '46k':  ['46k', 'try'],
  '96k':  ['96k', '128k', '46k', 'try'],
  ogg:    ['ogg', '128k', '96k', '46k', 'try'],
  '128k': ['128k', '96k', '46k', 'try'],
  '192k': ['192k', '128k', '96k', '46k', 'try'],
  '320k': ['320k', 'dolby', '192k', '128k', '96k', '46k', 'try'],
  dolby:  ['dolby', '320k', '192k', '128k', '96k', '46k', 'try'],
  flac:   ['flac', 'ape', 'dolby', '320k', '192k', '128k', '96k', '46k', 'try'],
  ape:    ['ape', 'flac', 'dolby', '320k', '192k', '128k', '96k', '46k', 'try'],
};

// 从 CDN 文件名前缀反推真实档位（服务端返回的才是事实，不能信我们请求时写的）
const PREFIX_LEVEL = {
  RS02: 'try',
  C200: '46k',
  C400: '192k',
  O400: 'ogg',
  M500: '128k',
  M800: '320k',
  D001: 'dolby',
  F000: 'flac',
  A000: 'ape',
  T002: 'flac',
};

/**
 * 由 URL 里的文件名前缀判断真实音质档位。
 * 前缀形态有两类：一字母三数字(M500/C400/F000/D001/A000/O400/C200/T002)
 * 与两字母两数字(RS02 试听)。先按最长匹配，避免 RS02 被漏判。
 */
function levelFromUrl(url) {
  const fn = String(url || '').split('?')[0].split('/').pop() || '';
  const m = fn.match(/^([A-Z]{1,2}\d{2,3})/i);
  if (!m) return null;
  return PREFIX_LEVEL[m[1].toUpperCase()] || null;
}

const PREVIEW_NOTE = '试听片段(30s)，非完整曲目';

// api.vkeys.cn 的 quality 参数映射（实测 q=1..14）
const VKEYS_QUALITY = {
  try: 1, '46k': 2, '96k': 3, ogg: 5, '128k': 6, '320k': 9, dolby: 0, flac: 10, ape: 10,
};

// CDN 候选前缀（实测 2026-12 全量可用，无 vkey 时统一 403）
const CDN_PREFIXES = [
  'https://ws.stream.qqmusic.qq.com/',
  'https://isure.stream.qqmusic.qq.com/',
  'http://dl.stream.qqmusic.qq.com/',
  'http://aqqmusic.tc.qq.com/',
];

// ───────────────────────── HTTP 底座 ─────────────────────────

/**
 * 极简 HTTP 客户端。永不 reject，永远 resolve 一个结构化结果。
 * @returns {Promise<{ok:boolean,status?:number,headers?:object,body?:Buffer,total?:number,err?:string,ms:number,finalUrl?:string}>}
 */
function request(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeout = TIMEOUT,
    maxBytes = 512 * 1024,
    redirects = 3,
  } = opts;

  return new Promise((resolve) => {
    const t0 = Date.now();
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return resolve({ ok: false, err: 'BAD_URL', ms: 0 });
    }
    const mod = u.protocol === 'http:' ? http : https;
    const port = u.port || (u.protocol === 'http:' ? 80 : 443);
    const hdrs = { 'User-Agent': UA, Accept: '*/*', ...headers };

    let reqRef;
    try {
      reqRef = mod.request(
        { hostname: u.hostname, port, path: u.pathname + u.search, method, headers: hdrs },
        (res) => {
          const chunks = [];
          let n = 0;
          res.on('data', (c) => {
            n += c.length;
            if (n <= maxBytes) chunks.push(c);
          });
          res.on('end', () => {
            const out = {
              ok: true,
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks),
              total: n,
              ms: Date.now() - t0,
              finalUrl: url,
            };
            // 跟随重定向
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && redirects > 0 && res.headers.location) {
              let next;
              try {
                next = new URL(res.headers.location, url).toString();
              } catch {
                return resolve(out);
              }
              request(next, { method, headers, body, timeout, maxBytes, redirects: redirects - 1 })
                .then((r2) => {
                  if (!r2.finalUrl) r2.finalUrl = next;
                  r2.hops = (out.hops || 0) + 1;
                  resolve(r2);
                })
                .catch(() => resolve(out));
              return;
            }
            resolve(out);
          });
          res.on('error', (e) => resolve({ ok: false, err: e.code || e.message || 'RES_ERROR', ms: Date.now() - t0 }));
        }
      );
    } catch (e) {
      return resolve({ ok: false, err: e.code || e.message || 'REQ_THROW', ms: Date.now() - t0 });
    }

    reqRef.setTimeout(timeout, () => reqRef.destroy(new Error('TIMEOUT')));
    reqRef.on('error', (e) => resolve({ ok: false, err: e.code || e.message || 'NET_ERROR', ms: Date.now() - t0 }));
    if (body) reqRef.write(body);
    reqRef.end();
  });
}

/** 解析 JSON，失败返回 null */
function tryJson(res) {
  if (!res.ok || !res.body) return null;
  try {
    return JSON.parse(res.body.toString('utf8'));
  } catch {
    return null;
  }
}

/** 生成 38 位数字 guid，与真实客户端一致 */
function makeGuid() {
  let s = '';
  for (let i = 0; i < 38; i++) s += crypto.randomInt(0, 10);
  return s;
}

/** 会员 cookie 注入：环境变量 QQ_UIN / QQ_KEY */
function memberCookie() {
  const uin = (process.env.QQ_UIN || '').trim();
  const key = (process.env.QQ_KEY || '').trim();
  if (!uin || !key) return null;
  return { uin, key, header: `uin=${uin}; qqmusic_key=${key}; qm_keyst=${key}` };
}

/** 从 content-range / content-length 取真实总字节 */
function realSize(res) {
  if (!res || !res.headers) return 0;
  const cr = String(res.headers['content-range'] || '');
  const m = cr.match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]);
  const cl = Number(res.headers['content-length'] || 0);
  return Number.isFinite(cl) ? cl : 0;
}

/** 音频文件魔数判定，避免把 JSON 错误页当音频 */
function magicOk(buf, type) {
  if (!buf || buf.length < 4) return false;
  const h = buf.slice(0, 4).toString('hex');
  if (type === 'mp3') return h === '49443303' /* ID3 */ || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) || h.startsWith('664c61');
  if (type === 'flac') return h === '664c6143'; // fLaC
  if (type === 'm4a') return h.startsWith('0000') || buf.slice(4, 8).toString('latin1') === 'ftyp';
  if (type === 'ape') return h === '4d414320'; // MAC
  return true;
}

/**
 * 验证一个音频直链「真能播」：Range 取 4 字节 + HEAD 取长度。
 * @returns {Promise<{ok:boolean,size:number,contentType:string,reason?:string}>}
 */
async function validateAudio(url) {
  const rng = await request(url, {
    headers: { Range: 'bytes=0-3', Referer: 'https://y.qq.com/' },
    timeout: TIMEOUT,
    maxBytes: 4096,
  });
  if (!rng.ok) return { ok: false, size: 0, contentType: '', reason: `NET:${rng.err}` };
  if (rng.status !== 200 && rng.status !== 206) {
    return { ok: false, size: 0, contentType: String(rng.headers['content-type'] || ''), reason: `HTTP:${rng.status}` };
  }
  const ct = String(rng.headers['content-type'] || '');
  if (!/audio|octet-stream|video|mpegurl/.test(ct)) {
    return { ok: false, size: 0, contentType: ct, reason: `CT:${ct || 'empty'}` };
  }
  let size = realSize(rng);
  if (!size) {
    const head = await request(url, { method: 'HEAD', headers: { Referer: 'https://y.qq.com/' }, timeout: TIMEOUT, maxBytes: 1024 });
    if (head.ok) size = realSize(head);
  }
  const head = rng.body.slice(0, 4);
  return { ok: true, size, contentType: ct, headHex: head.toString('hex'), reason: '' };
}

// ───────────────────────── 搜索 ─────────────────────────

/** 把搜索接口的 pay 对象翻译成 fee / vip */
function decodePay(s) {
  const p = s.pay || {};
  const price = Number(p.price_track || 0);
  const payPlay = Number(p.pay_play || 0);
  const payDown = Number(p.pay_down || 0);
  const isVip = payPlay === 1 || price > 0;
  let fee = 'free';
  if (isVip) fee = price > 0 ? 'paid' : 'vip';
  else if (payDown === 1) fee = 'vip-down';
  return { fee, vip: isVip, payPlay, payDown, price };
}

/** 可提供的音质清单（按匿名/会员能力标注） */
function qualityList(track) {
  const member = !!memberCookie();
  const base = [
    { level: 'try', label: '试听', br: 30, need: 'free' },
    { level: '96k', label: '96k', br: 93, need: 'free' },
    { level: '128k', label: '标准 128k', br: 128, need: 'free' },
    { level: '192k', label: '较高 192k', br: 192, need: 'free' },
  ];
  const hi = [
    { level: '320k', label: 'HQ 320k', br: 320, need: 'vip' },
    { level: 'dolby', label: '杜比全景声', br: 447, need: 'vip' },
    { level: 'flac', label: 'SQ 无损', br: 808, need: 'vip' },
    { level: 'ape', label: 'APE 无损', br: 800, need: 'vip' },
  ];
  const out = base.map((x) => ({ level: x.level, label: x.label, br: x.br, need: x.need }));
  for (const x of hi) {
    // 付费曲只有会员态才真正拿得到；免费曲同样受码率限制
    out.push({ level: x.level, label: x.label, br: x.br, need: member ? 'ok' : 'vip' });
  }
  return out;
}

/**
 * 搜索曲目
 * @param {string} keyword
 * @param {{limit?:number,page?:number,timeout?:number}} [opts]
 * @returns {Promise<Array>}
 */
async function search(keyword, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit || 30), 1), 30);
  const page = Math.max(Number(opts.page || 1), 1);
  const qs = new URLSearchParams({
    format: 'json',
    p: String(page),
    n: String(limit),
    w: String(keyword || ''),
    new_json: '1',
    cr: '1',
    g_tk: '5381',
    t: '0',
    flag_qc: '0',
  });
  const res = await request(`${URL_SEARCH}?${qs}`, {
    headers: { Referer: 'https://y.qq.com/portal/search.html', Accept: 'application/json' },
    timeout: Number(opts.timeout || TIMEOUT),
    maxBytes: 2 * 1024 * 1024,
  });
  const j = tryJson(res);
  const list = j && j.data && j.data.song && j.data.song.list;
  if (!Array.isArray(list)) return [];

  return list.map((s) => {
    const { fee, vip } = decodePay(s);
    const albumMid = (s.album && s.album.mid) || '';
    return {
      source: 'qq',
      id: s.mid,
      songId: s.id,
      name: s.name || s.title || '',
      artists: (s.singer || []).map((x) => x.name).filter(Boolean),
      artistIds: (s.singer || []).map((x) => x.mid),
      album: (s.album && s.album.name) || '',
      albumMid,
      duration: Number(s.interval || 0) * 1000,
      cover: albumMid ? `https://y.qq.com/music/photo_new/T002R800x800M000${albumMid}.jpg` : '',
      fee,
      vip,
      price: Number((s.pay && s.pay.price_track) || 0),
      quality: qualityList({ vip }),
    };
  });
}

/** mid → 数字 songId（镜像接口要整数 id） */
async function lookupSongId(mid) {
  const qs = new URLSearchParams({ songmid: String(mid), format: 'json', platform: 'yqq' });
  const res = await request(`${URL_DETAIL}?${qs}`, {
    headers: { Referer: 'https://y.qq.com/', Accept: 'application/json' },
    maxBytes: 512 * 1024,
  });
  const j = tryJson(res);
  const d = j && j.data;
  const first = Array.isArray(d) ? d[0] : d && d.track_info ? d.track_info : null;
  const id = first && (first.id || (first.track_info && first.track_info.id));
  return id ? Number(id) : null;
}

// ────────────────────── vkey 链路 ──────────────────────

/** 文件名构造 */
function buildFilename(level, songMid, fileMid) {
  const def = LEVELS[level];
  if (!def) return null;
  const m = def.useSongMid || !fileMid ? songMid : fileMid;
  return `${def.prefix}${m}.${def.ext}`;
}

/**
 * 调 musicu vkey 接口。
 * @param {string} songMid
 * @param {string[]} filenames 要请求的文件名列表
 * @param {{member?:object,guid?:string,platform?:string}} [o]
 * @returns {Promise<{ok:boolean,sip:string,infos:Array,uin:string,msg:string,err?:string}>}
 */
async function vkeyCall(songMid, filenames, o = {}) {
  const guid = o.guid || makeGuid();
  const member = o.member || memberCookie();
  const uin = member ? member.uin : '0';
  const payload = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: {
        guid,
        songmid: filenames.map(() => songMid),
        filename: filenames,
        songtype: filenames.map(() => 0),
        uin,
        loginflag: member ? 1 : 1,
        platform: o.platform || '20',
      },
    },
    comm: {
      uin: member ? Number(member.uin) || 0 : 0,
      format: 'json',
      ct: 24,
      cv: 4747474,
      inCharset: 'utf-8',
      outCharset: 'utf-8',
      notice: 0,
      platform: 'yqq.json',
      needNewCode: 1,
      g_tk_new_20200303: 5381,
      g_tk: 5381,
    },
  };
  const body = JSON.stringify(payload);
  const headers = {
    Referer: 'https://y.qq.com/',
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Origin: 'https://y.qq.com',
  };
  if (member) headers.Cookie = member.header;

  const res = await request(URL_MUSICU, { method: 'POST', headers, body, maxBytes: 512 * 1024 });
  const j = tryJson(res);
  if (!j) return { ok: false, sip: '', infos: [], uin: '', msg: '', err: res.ok ? 'BAD_JSON' : `NET:${res.err}` };
  const d = (j.req_0 && j.req_0.data) || {};
  const infos = Array.isArray(d.midurlinfo) ? d.midurlinfo : [];
  return {
    ok: infos.length > 0,
    sip: (d.sip && d.sip[0]) || 'http://aqqmusic.tc.qq.com/',
    infos,
    uin: d.uin || '',
    msg: d.msg || '',
    guid,
    err: infos.length ? '' : `req_0.code=${(j.req_0 && j.req_0.code) || j.code}`,
  };
}

/**
 * 取得 filemid（真实文件名里的 mid）。
 * 手段：用 M500<songmid><songmid>.mp3 探一次，服务端会把 filename 回写成 filemid 形态。
 * 对免费曲和付费曲都有效（付费曲虽无 purl，但 mid 字段照样返回）。
 */
const fileMidCache = new Map();
async function getFileMid(songMid, member) {
  if (fileMidCache.has(songMid)) return fileMidCache.get(songMid);
  const v = await vkeyCall(songMid, [`M500${songMid}${songMid}.mp3`, `C400${songMid}.m4a`], { member });
  let fm = null;
  for (const info of v.infos) {
    if (info && info.mid) {
      fm = String(info.mid);
      break;
    }
  }
  if (fm) fileMidCache.set(songMid, fm);
  return fm;
}

// ─────────────────────── 镜像层 ───────────────────────

/** api.vkeys.cn —— 付费曲主力通道，需要数字 songId */
async function mirrorVkeys(track, level, note) {
  const songId = Number(track.songId || track.id_numeric || 0) || null;
  const id = songId || (await lookupSongId(track.id));
  if (!id) {
    note.push('mirror:vkeys 跳过（无数字 songId）');
    return null;
  }
  const q = VKEYS_QUALITY[level];
  const url = q && q > 0
    ? `https://api.vkeys.cn/v2/music/tencent?id=${id}&quality=${q}`
    : `https://api.vkeys.cn/v2/music/tencent?id=${id}`;
  const res = await request(url, { headers: { Referer: 'https://y.qq.com/' }, maxBytes: 256 * 1024 });
  const j = tryJson(res);
  if (!j || j.code !== 200 || !j.data || !j.data.url) {
    note.push(`mirror:vkeys 失败 code=${j ? j.code : 'nojson'} ${j ? j.message || '' : res.ok ? '' : res.err}`);
    return null;
  }
  const d = j.data;
  const v = await validateAudio(d.url);
  if (!v.ok) {
    note.push(`mirror:vkeys 直链无效 ${v.reason}`);
    return null;
  }
  // 以服务端返回的文件名前缀为准还原真实档位（vkeys 对受限曲目会降级到试听）
  const qstr = String(d.quality || '');
  const actual = /试听/.test(qstr) ? 'try' : levelFromUrl(d.url) || level;
  const isPreview = actual === 'try';
  // 镜像只给到 30s 试听时，不在镜像层冒充完整曲：让位给层 5 的试听兜底统一标注
  if (isPreview && level !== 'try') {
    note.push(`mirror:vkeys 仅返回试听（quality=${qstr || '-'}），跳过`);
    return null;
  }
  const lvlDef = LEVELS[actual] || LEVELS['128k'];
  const guessedType = /\.flac/i.test(d.url) ? 'flac'
    : /\.ape/i.test(d.url) ? 'ape'
    : /\.m4a|\.mp4/i.test(d.url) ? 'm4a'
    : /\.ogg/i.test(d.url) ? 'mp3' : 'mp3';
  return {
    url: d.url,
    level: actual,
    br: parseInt(String(d.kbps || '').replace(/[^\d]/g, ''), 10) || lvlDef.br,
    size: v.size,
    type: guessedType,
    via: 'mirror:vkeys',
    preview: isPreview,
    expireAt: null,
    note: [
      isPreview ? PREVIEW_NOTE : '',
      `quality=${d.quality || '-'}`,
      `size=${d.size || v.size}`,
      `id=${id}${q ? ' q=' + q : ''}`,
      `file=${String(d.url).split('?')[0].split('/').pop()}`,
    ].filter(Boolean).join(' '),
  };
}

/** api.injahow.cn/meting —— 免费曲可用，付费曲返回空 */
async function mirrorInjahow(track, level, note) {
  if (track.vip || track.fee === 'paid') {
    note.push('mirror:injahow 跳过（付费曲该接口返回空体）');
    return null;
  }
  const url = `https://api.injahow.cn/meting/?type=url&id=${encodeURIComponent(track.id)}&server=tencent`;
  const res = await request(url, { headers: { Referer: 'https://y.qq.com/' }, redirects: 3, maxBytes: 4096 });
  if (!res.ok) {
    note.push(`mirror:injahow 网络失败 ${res.err}`);
    return null;
  }
  const ct = String(res.headers['content-type'] || '');
  let target = res.finalUrl || url;
  if (/json/.test(ct)) {
    const j = tryJson(res);
    target = (j && (j.url || (j.data && j.data.url))) || '';
  }
  if (!target || !/^https?:/.test(target)) {
    note.push(`mirror:injahow 无直链（ct=${ct} len=${res.total}）`);
    return null;
  }
  const v = await validateAudio(target);
  if (!v.ok) {
    note.push(`mirror:injahow 直链无效 ${v.reason}`);
    return null;
  }
  const actual = levelFromUrl(target) || level;
  if (actual === 'try' && level !== 'try') {
    note.push('mirror:injahow 仅返回试听，跳过');
    return null;
  }
  return {
    url: target,
    level: actual,
    br: parseInt(String(LEVELS[actual] ? LEVELS[actual].br : 128), 10),
    size: v.size,
    type: /\.m4a/.test(target) ? 'm4a' : /\.flac/.test(target) ? 'flac' : 'mp3',
    via: 'mirror:injahow',
    preview: actual === 'try',
    expireAt: null,
    note: `${actual === 'try' ? PREVIEW_NOTE + ' ' : ''}redirect→${target.split('?')[0].split('/').pop()}`,
  };
}

/** 其余公共聚合音源（逐个探测，能通就用，不通记 note） */
async function mirrorMisc(track, level, note) {
  const mid = track.id;
  const candidates = [
    ['gdstudio', `https://music-api.gdstudio.xyz/api.php?types=url&source=tencent&id=${mid}&br=320`],
    ['qijieya', `https://api.qijieya.cn/meting/?type=url&id=${mid}&server=tencent`],
  ];
  for (const [name, url] of candidates) {
    const res = await request(url, { headers: { Referer: 'https://y.qq.com/' }, redirects: 3, maxBytes: 16384 });
    if (!res.ok) {
      note.push(`mirror:${name} 网络失败 ${res.err}`);
      continue;
    }
    let target = '';
    const ct = String(res.headers['content-type'] || '');
    if (/json/.test(ct)) {
      const j = tryJson(res);
      target = (j && (j.url || (j.data && j.data.url))) || '';
    } else if (/audio|octet/.test(ct)) {
      target = res.finalUrl || url;
    }
    if (!target) {
      note.push(`mirror:${name} 无直链（ct=${ct} len=${res.total}）`);
      continue;
    }
    const v = await validateAudio(target);
    if (!v.ok) {
      note.push(`mirror:${name} 直链无效 ${v.reason}`);
      continue;
    }
    const actual = levelFromUrl(target) || level;
    if (actual === 'try' && level !== 'try') {
      note.push(`mirror:${name} 仅返回试听，跳过`);
      continue;
    }
    return {
      url: target,
      level: actual,
      br: parseInt(String(LEVELS[actual] ? LEVELS[actual].br : 128), 10),
      size: v.size,
      type: /\.m4a|\.mp4/.test(target) ? 'm4a' : /\.flac/.test(target) ? 'flac' : 'mp3',
      via: `mirror:${name}`,
      preview: actual === 'try',
      expireAt: null,
      note: `${actual === 'try' ? PREVIEW_NOTE + ' ' : ''}size=${v.size}`,
    };
  }
  return null;
}

// ────────────────────── resolve 主流程 ──────────────────────

/**
 * 解析曲目播放直链。多级兜底，失败不抛异常。
 * @param {{id:string,songId?:number,vip?:boolean,fee?:string}} track
 * @param {string} [level] 128k|192k|320k|flac|ape|dolby|96k|46k|ogg|try
 * @returns {Promise<{url:string,level:string,br:number,size:number,type:string,via:string,expireAt:number|null,note:string}>}
 */
async function resolve(track, level) {
  const want = String(level || '128k').toLowerCase();
  const chain = LEVEL_FALLBACK[want] || LEVEL_FALLBACK['128k'];
  const note = [];
  const member = memberCookie();
  const songMid = track && (track.id || track.mid);
  const deadline = Date.now() + 25000; // 总时限，避免多级兜底叠加成几十秒
  if (!songMid) {
    return { url: '', level: want, br: 0, size: 0, type: 'mp3', via: 'none', preview: false, expireAt: null, note: '缺少 track.id(songmid)' };
  }

  // 试听片段(30s)不进主链：它只能当最后兜底，否则会抢在镜像能拿到的完整曲前面。
  const fullChain = chain.filter((l) => l !== 'try');
  const mainChain = fullChain.length ? fullChain : chain;

  // 先拿 filemid（vkey 与 CDN 猜测共用）
  let fileMid = null;
  try {
    fileMid = await getFileMid(songMid, member);
  } catch (e) {
    note.push(`filemid 获取异常 ${e.message}`);
  }
  if (fileMid) note.push(`filemid=${fileMid}`);

  const finish = (r) => {
    r.note = [r.note, ...note.slice(-6)].filter(Boolean).join('; ');
    return r;
  };

  // ── 层 1+2：vkey 批量请求（一次询问所有档位，会员优先）────────
  const levelsForVkey = mainChain;
  const fnames = levelsForVkey.map((lv) => buildFilename(lv, songMid, fileMid)).filter(Boolean);
  if (fnames.length) {
    const passes = [];
    if (member) passes.push('vkey-vip');
    passes.push('vkey');

    for (const via of passes) {
      const v = await vkeyCall(songMid, fnames);
      if (!v.infos || !v.infos.length) {
        note.push(`${via} 无 midurlinfo（${v.err}）`);
        continue;
      }
      // infos 与 fnames 同序
      for (let i = 0; i < v.infos.length; i++) {
        const info = v.infos[i];
        const lv = levelsForVkey[i];
        if (!lv) continue;
        if (!info.purl) {
          if (info.mid && info.mid !== fileMid) {
            fileMid = info.mid;
            fileMidCache.set(songMid, fileMid);
          }
          note.push(`${via}[${lv}] purl空 result=${info.result}`);
          continue;
        }
        const url = v.sip + info.purl;
        const chk = await validateAudio(url);
        if (!chk.ok) {
          note.push(`${via}[${lv}] 直链无效 ${chk.reason}`);
          continue;
        }
        const actual = levelFromUrl(url) || (lv === 'try' ? 'try' : lv);
        return finish({
          url,
          level: actual,
          br: LEVELS[actual] ? LEVELS[actual].br : LEVELS[lv].br,
          size: chk.size,
          type: LEVELS[actual] ? LEVELS[actual].type : LEVELS[lv].type,
          via,
          preview: actual === 'try',
          expireAt: Date.now() + VKEY_TTL_MS,
          note: `filename=${info.filename || fnames[i]} filemid=${fileMid || '-'}`,
        });
      }
      if (Date.now() > deadline) break;
    }
  }

  // ── 层 3：CDN 文件名猜测（无 vkey 时预期 403，仍实测一遍留证据）──
  if (fileMid && Date.now() < deadline) {
    for (const lv of mainChain) {
      const fn = buildFilename(lv, songMid, fileMid);
      if (!fn) continue;
      for (const p of CDN_PREFIXES) {
        const url = p + fn;
        const chk = await validateAudio(url);
        if (chk.ok) {
          const actual = levelFromUrl(url) || lv;
          return finish({
            url,
            level: actual,
            br: LEVELS[actual] ? LEVELS[actual].br : LEVELS[lv].br,
            size: chk.size,
            type: LEVELS[actual] ? LEVELS[actual].type : LEVELS[lv].type,
            via: cdnGuessTag(p),
            preview: actual === 'try',
            expireAt: null,
            note: `无 vkey 直连成功 filename=${fn}`,
          });
        }
        note.push(`cdn-guess[${lv}]@${p.replace(/^https?:\/\//, '').split('/')[0]} ${chk.reason}`);
        break; // 同档位只试主前缀；其余前缀同构
      }
    }
  } else if (!fileMid) {
    note.push('cdn-guess 跳过（未取到 filemid）');
  }

  // ── 层 4：第三方镜像（付费曲主力）────────────────────
  for (const lv of mainChain) {
    if (Date.now() > deadline) {
      note.push('镜像跳过（超出总时限）');
      break;
    }
    const attempts = [
      () => mirrorVkeys({ ...track, songId: track.songId }, lv, note),
      () => mirrorInjahow({ ...track, id: songMid }, lv, note),
      () => mirrorMisc({ ...track, id: songMid }, lv, note),
    ];
    for (const run of attempts) {
      let r = null;
      try {
        r = await run();
      } catch (e) {
        note.push(`镜像异常 ${e.message}`);
      }
      if (r && r.url) return finish(r);
    }
  }

  // ── 层 5：试听兜底（30s 片段，明确标注）────────────────
  if (Date.now() < deadline) {
    const v = await vkeyCall(songMid, [`RS02${songMid}.mp3`]);
    const info = v.infos && v.infos[0];
    if (info && info.purl) {
      const url = v.sip + info.purl;
      const chk = await validateAudio(url);
      if (chk.ok) {
        return finish({
          url,
          level: 'try',
          br: LEVELS.try.br,
          size: chk.size,
          type: 'mp3',
          via: member ? 'vkey-vip' : 'vkey',
          preview: true,
          expireAt: Date.now() + VKEY_TTL_MS,
          note: `${PREVIEW_NOTE}（该曲无匿名完整音源）`,
        });
      }
      note.push(`试听兜底直链无效 ${chk.reason}`);
    } else {
      note.push(`试听兜底无 purl result=${info ? info.result : 'none'}`);
    }
  }

  return {
    url: '',
    level: want,
    br: 0,
    size: 0,
    type: LEVELS[want] ? LEVELS[want].type : 'mp3',
    via: 'none',
    preview: false,
    expireAt: null,
    note: note.join('; '),
  };
}

function cdnGuessTag(prefix) {
  if (/ws\.stream/.test(prefix)) return 'cdn-guess:ws';
  if (/isure\.stream/.test(prefix)) return 'cdn-guess:isure';
  if (/dl\.stream/.test(prefix)) return 'cdn-guess:dl';
  return 'cdn-guess:aqqmusic';
}

module.exports = {
  code: 'qq',
  label: 'QQ音乐',
  search,
  resolve,
  // 便于自测/调试使用的内部开关
  _internal: { LEVELS, LEVEL_FALLBACK, VKEYS_QUALITY, CDN_PREFIXES, PREFIX_LEVEL, buildFilename, vkeyCall, getFileMid, validateAudio, memberCookie, makeGuid, lookupSongId, levelFromUrl },
};
