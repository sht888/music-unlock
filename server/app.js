'use strict';

/**
 * 本地音乐网页服务（零 npm 依赖，纯 node: 内置模块）
 *
 * 音源适配模块由外部提供：server/sources/netease.js、server/sources/qq.js
 * 契约：
 *   module.exports = {
 *     code: 'netease' | 'qq',
 *     label: '网易云音乐' | 'QQ音乐',
 *     async search(keyword, opts),
 *     async resolve(track, level),
 *   }
 * 本文件只按契约 require，缺失时降级返回 200 + errors，不崩。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

/* ------------------------------------------------ 云托管：HOST 自动切换 */
// 本地习惯不变：什么都不设 → 127.0.0.1。
// 平台注入任一云环境变量且没显式设 HOST → 自动监听 0.0.0.0（云平台的反向代理必须能打到进程）。
// Hugging Face Spaces（Docker SDK）额外要求：容器必须监听 7860，平台只注入 SPACE_ID / SPACE_HOST。
const HOST_RAW = process.env.HOST == null ? '' : String(process.env.HOST).trim();
const PORT_RAW = process.env.PORT == null ? '' : String(process.env.PORT).trim();
const SPACE_ID_RAW = process.env.SPACE_ID == null ? '' : String(process.env.SPACE_ID).trim();
const ON_SPACE = SPACE_ID_RAW !== '';
const PLATFORM_MARKERS = ['SPACE_ID', 'RENDER', 'FLY_APP_NAME', 'RAILWAY_ENVIRONMENT', 'DYNO', 'PORT'];
const PLATFORM_FLAGS = PLATFORM_MARKERS.filter((k) => {
  const v = process.env[k];
  return v != null && String(v).trim() !== '';
});
const ON_CLOUD = PLATFORM_FLAGS.length > 0;
const HOST = HOST_RAW || (ON_CLOUD ? '0.0.0.0' : '127.0.0.1');
// 端口优先级：显式 PORT > HF Space 的 7860 > 本地 8080
const PORT = PORT_RAW ? Number(PORT_RAW) : (ON_SPACE ? 7860 : 8080);

const SERVER_DIR = __dirname;
const PROJECT_DIR = path.resolve(SERVER_DIR, '..');
const PUBLIC_DIR = path.join(PROJECT_DIR, 'public');
const SOURCE_DIR = process.env.SOURCE_DIR
  ? path.resolve(process.env.SOURCE_DIR)
  : path.join(SERVER_DIR, 'sources');

/** package.json 里的版本号，/healthz 与启动日志共用（读不到就 0.0.0） */
const PKG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, 'package.json'), 'utf8')); } catch { return {}; }
})();
const VERSION = String(process.env.APP_VERSION || PKG.version || '0.0.0');

const RESOLVE_TTL = 10 * 60 * 1000;   // resolve 结果内存缓存 10 分钟
const SEARCH_TIMEOUT = 20000;         // 单音源搜索超时
// 单音源 resolve 超时（大 FLAC 的镜像校验会顶到 20s 边界）。云上出网更慢，可用 RESOLVE_TIMEOUT_MS 调
const RESOLVE_TIMEOUT = (() => {
  const n = Number(process.env.RESOLVE_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? Math.round(n) : 30000;
})();
// 上游响应头超时；不单独设就用 RESOLVE_TIMEOUT_MS 的一半以上，避免比 resolve 总时限还长
const HEAD_TIMEOUT = (() => {
  const n = Number(process.env.UPSTREAM_TIMEOUT_MS);
  if (Number.isFinite(n) && n >= 1000) return Math.round(n);
  return process.env.RESOLVE_TIMEOUT_MS ? Math.max(5000, Math.min(20000, Math.round(RESOLVE_TIMEOUT / 2))) : 20000;
})();
const MIN_AUDIO_BYTES = 1024;         // 无 Range 时小于此字节视为异常内容
const MAX_DEBUG_BYTES = 4096;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const SOURCE_DEFS = [
  { code: 'netease', label: '网易云音乐', file: 'netease.js' },
  { code: 'qq', label: 'QQ音乐', file: 'qq.js' },
];

const LEVELS = [
  { level: 'standard', label: '标准', br: 128000 },
  { level: 'higher', label: '较高', br: 192000 },
  { level: 'exhigh', label: '极高', br: 320000 },
  { level: 'lossless', label: '无损', br: 999000 },
  { level: 'hires', label: 'Hi-Res', br: 1999000 },
];
const LEVEL_ALIAS = {
  standard: 'standard', std: 'standard', '128': 'standard', '128k': 'standard',
  higher: 'higher', high: 'higher', '192': 'higher', '192k': 'higher',
  exhigh: 'exhigh', '320': 'exhigh', '320k': 'exhigh', veryhigh: 'exhigh',
  lossless: 'lossless', flac: 'lossless', sq: 'lossless',
  hires: 'hires', 'hi-res': 'hires', hi_res: 'hires', hr: 'hires',
};
const EXT_BY_TYPE = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/mp4': 'm4a', 'audio/aac': 'm4a', 'audio/x-m4a': 'm4a', 'audio/ogg': 'ogg',
  'audio/wav': 'wav', 'audio/x-wav': 'wav',
};

/* ------------------------------------------------------------------ 小工具 */

function nowIso() { return new Date().toISOString(); }

function normalizeLevel(level) {
  const k = String(level == null || level === '' ? 'exhigh' : level).trim().toLowerCase();
  return LEVEL_ALIAS[k] || 'exhigh';
}

function levelMeta(level) {
  return LEVELS.find((l) => l.level === level) || LEVELS[2];
}

function clampInt(v, def, min, max) {
  const n = Number.parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

/** 响应头里出现的非 ASCII 字符会被 node 拒绝，这里先压平 */
function safeHeader(value, max = 300) {
  const s = String(value == null ? '' : value).replace(/[^\x20-\x7E]/g, '_').replace(/[\r\n\t]/g, ' ');
  return s.length > max ? s.slice(0, max) + '...' : s;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* --------------------------------------------------------------- CORS 层 */
// GitHub Pages 只放前端静态页，API 跑在别的域名上 → 浏览器跨域，必须放行 /api/* 与 /healthz。
// 回显 Origin（带凭据场景友好），没有 Origin 时退化成 *。暴露头给前端读 Range/质量标记。
const CORS_ALLOW_METHODS = 'GET,HEAD,OPTIONS';
const CORS_ALLOW_HEADERS = 'Range,Content-Type';
const CORS_EXPOSE_HEADERS = [
  'Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Disposition',
  'X-Via', 'X-Cross-Source', 'X-Est-Kbps', 'X-Preview', 'X-Degraded-Quality',
  'X-Quality-Unknown', 'X-Upstream-Error',
].join(',');

function isCorsPath(pathname) {
  return pathname === '/healthz' || pathname === '/api' || pathname.startsWith('/api/');
}

function buildCorsHeaders(origin) {
  const o = origin == null ? '' : String(origin).trim();
  return {
    'access-control-allow-origin': o || '*',
    'access-control-allow-methods': CORS_ALLOW_METHODS,
    'access-control-allow-headers': CORS_ALLOW_HEADERS,
    'access-control-expose-headers': CORS_EXPOSE_HEADERS,
    'access-control-max-age': '86400',
    'vary': 'Origin',
  };
}

/** 每个请求进 handler 时把 CORS 头挂在 res 上，各响应路径统一取用 */
function corsOf(res) {
  const h = res && res.__cors;
  return h ? Object.assign({}, h) : { 'access-control-allow-origin': '*' };
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  res.writeHead(status, Object.assign({
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  }, corsOf(res), extraHeaders || {}));
  res.end(body);
}

function fail(res, status, error, extraHeaders) {
  sendJson(res, status, { ok: false, error: String(error == null ? 'unknown error' : error) }, extraHeaders);
}

/* ------------------------------------------------------- 音源模块动态加载 */

const moduleCache = new Map(); // code -> { stamp, entry }

function loadSource(def) {
  const file = path.join(SOURCE_DIR, def.file);
  const rel = path.relative(PROJECT_DIR, file);

  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { available: false, reason: `音源模块缺失：${rel}（放入该文件后自动生效，无需重启服务）` };
  }

  const stamp = `${st.mtimeMs}:${st.size}`;
  const cached = moduleCache.get(def.code);
  if (cached && cached.stamp === stamp) return cached.entry;

  let entry;
  try {
    try { delete require.cache[require.resolve(file)]; } catch { /* 未解析过，忽略 */ }
    const mod = require(file);
    if (!mod || typeof mod !== 'object') {
      entry = { available: false, reason: `音源模块 ${rel} 未导出对象` };
    } else if (typeof mod.search !== 'function') {
      entry = { available: false, reason: `音源模块 ${rel} 缺少 search(keyword, opts) 方法` };
    } else if (typeof mod.resolve !== 'function') {
      entry = { available: false, reason: `音源模块 ${rel} 缺少 resolve(track, level) 方法` };
    } else {
      entry = {
        available: true,
        reason: '',
        label: typeof mod.label === 'string' && mod.label ? mod.label : def.label,
        mod,
      };
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    entry = { available: false, reason: `音源模块 ${rel} 加载抛错：${msg}` };
  }

  moduleCache.set(def.code, { stamp, entry });
  return entry;
}

function resolveSourceCode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const hit = SOURCE_DEFS.find((d) => d.code === s);
  return hit ? hit.code : '';
}

function parseSourceSel(raw) {
  const s = String(raw || 'all').trim().toLowerCase();
  if (!s || s === 'all' || s === '*') return SOURCE_DEFS.map((d) => d.code);
  const wanted = s.split(',').map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (const w of wanted) {
    const code = resolveSourceCode(w);
    if (code && !out.includes(code)) out.push(code);
  }
  return out;
}

/* ------------------------------------------------------------ 结果整形 */

function normalizeArtists(a) {
  if (Array.isArray(a)) return a.map((x) => String(x)).filter(Boolean);
  if (a == null || a === '') return [];
  return [String(a)];
}

function normalizeQuality(q) {
  if (!Array.isArray(q)) return [];
  const out = [];
  for (const item of q) {
    if (!item) continue;
    if (typeof item === 'string') {
      out.push({ level: normalizeLevel(item), label: levelMeta(normalizeLevel(item)).label, br: levelMeta(normalizeLevel(item)).br });
      continue;
    }
    const level = normalizeLevel(item.level);
    const meta = levelMeta(level);
    out.push({
      level,
      label: item.label ? String(item.label) : meta.label,
      br: Number(item.br) > 0 ? Number(item.br) : meta.br,
    });
  }
  return out;
}

function normalizeTrack(raw, code) {
  if (!raw || typeof raw !== 'object') return null;
  const id = raw.id == null ? '' : String(raw.id);
  if (!id) return null;
  const duration = Number(raw.duration);
  return {
    source: resolveSourceCode(raw.source) || code,
    id,
    name: raw.name == null ? '' : String(raw.name),
    artists: normalizeArtists(raw.artists),
    album: raw.album == null ? '' : String(raw.album),
    duration: Number.isFinite(duration) && duration > 0 ? Math.round(duration) : 0,
    cover: raw.cover == null ? '' : String(raw.cover),
    fee: raw.fee == null ? null : raw.fee,
    vip: Boolean(raw.vip),
    quality: normalizeQuality(raw.quality),
  };
}

function normalizeResolved(raw, level) {
  if (!raw || typeof raw !== 'object') throw new Error('resolve 未返回对象');
  const url = raw.url == null ? '' : String(raw.url);
  if (!/^https?:\/\//i.test(url)) throw new Error(`resolve 返回的播放地址无效：${url ? url.slice(0, 80) : '(空)'}`);
  const meta = levelMeta(level);
  const expire = Number(raw.expireAt);
  return {
    url,
    level: normalizeLevel(raw.level || level),
    br: Number(raw.br) > 0 ? Number(raw.br) : meta.br,
    size: Number(raw.size) > 0 ? Number(raw.size) : 0,
    type: raw.type == null ? '' : String(raw.type),
    via: raw.via == null ? 'unknown' : String(raw.via),
    preview: Boolean(raw.preview),
    expireAt: Number.isFinite(expire) && expire > 0 ? Math.round(expire) : 0,
    note: raw.note == null ? '' : String(raw.note),
    headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : null,
  };
}

/* ------------------------------------------------------- resolve 内存缓存 */

const resolveCache = new Map(); // key -> { data, expire, stamp }
const inflight = new Map();     // key -> Promise

function cacheKey(code, id, level) { return `${code}:${id}:${level}`; }

function readCache(key) {
  const hit = resolveCache.get(key);
  if (!hit) return null;
  if (hit.expire <= Date.now()) {
    resolveCache.delete(key);
    return null;
  }
  return hit.data;
}

function writeCache(key, data) {
  const hard = Date.now() + RESOLVE_TTL;
  const soft = data.expireAt ? data.expireAt - 30 * 1000 : Infinity;
  const expire = Math.min(hard, soft);
  if (expire <= Date.now()) return;
  resolveCache.set(key, { data, expire, stamp: Date.now() });
  if (resolveCache.size > 500) {
    const oldest = [...resolveCache.entries()].sort((a, b) => a[1].stamp - b[1].stamp)[0];
    if (oldest) resolveCache.delete(oldest[0]);
  }
}

async function resolveTrack(code, id, level, opts) {
  const def = SOURCE_DEFS.find((d) => d.code === code);
  if (!def) throw new Error(`未知音源：${code}`);
  const entry = loadSource(def);
  if (!entry.available) throw new Error(entry.reason);

  const key = cacheKey(code, id, level);
  const cached = readCache(key);
  if (cached) return Object.assign({}, cached, { cached: true });

  if (inflight.has(key)) return inflight.get(key);

  const track = (opts && opts.track) || { source: code, id };
  const p = (async () => {
    const raw = await withTimeout(
      Promise.resolve().then(() => entry.mod.resolve(track, level)),
      RESOLVE_TIMEOUT,
      `${def.label} resolve `,
    );
    const data = normalizeResolved(raw, level);
    writeCache(key, data);
    return data;
  })().finally(() => inflight.delete(key));

  inflight.set(key, p);
  return p;
}

/* ------------------------------------------- 跨源兜底：标题/歌手匹配打分 */

const MATCH_TITLE_MIN = 0.60;   // 歌名相似度下限
const MATCH_SCORE_MIN = 0.66;   // 综合分下限
const MATCH_GOOD_ENOUGH = 0.90; // 高到这个分就不再多搜一轮

function stripBrackets(s) {
  return String(s == null ? '' : s).replace(/[（(\[【][^）)\]】]*[）)\]】]/g, ' ');
}

function normKey(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/\b(feat|ft)\.?/g, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·・•\-—_.,，。!！?？'"“”‘’`:：;；&+/\\]/g, '');
}

function bigrams(s) {
  const out = [];
  for (let i = 0; i < s.length - 1; i += 1) out.push(s.slice(i, i + 2));
  return out;
}

function diceCoefficient(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.length || !B.length) return a === b ? 1 : 0;
  const pool = new Map();
  for (const g of A) pool.set(g, (pool.get(g) || 0) + 1);
  let inter = 0;
  for (const g of B) {
    const left = pool.get(g) || 0;
    if (left > 0) { inter += 1; pool.set(g, left - 1); }
  }
  return (2 * inter) / (A.length + B.length);
}

function titleSimilarity(a, b) {
  const a1 = normKey(a);
  const b1 = normKey(b);
  if (!a1 || !b1) return 0;
  if (a1 === b1) return 1;
  const a2 = normKey(stripBrackets(a));
  const b2 = normKey(stripBrackets(b));
  let s = diceCoefficient(a1, b1);
  if (a2 && b2) {
    if (a2 === b2) s = Math.max(s, 0.97);
    s = Math.max(s, diceCoefficient(a2, b2));
  }
  if (a1.includes(b1) || b1.includes(a1)) s = Math.max(s, 0.82);
  return s;
}

function artistOverlap(want, got) {
  const W = (want || []).map(normKey).filter(Boolean);
  const G = (got || []).map(normKey).filter(Boolean);
  if (!W.length || !G.length) return 0;
  for (const w of W) if (G.includes(w)) return 1;
  for (const w of W) {
    for (const g of G) {
      if (w.length >= 2 && g.length >= 2 && (w.includes(g) || g.includes(w))) return 0.7;
    }
  }
  return 0;
}

function scoreCandidate(want, cand) {
  const titleSim = titleSimilarity(want.name, cand.name);
  const artistSim = artistOverlap(want.artists, cand.artists);
  let durationAdj = 0;
  const wd = Number(want.duration) || 0;
  const cd = Number(cand.duration) || 0;
  if (wd > 0 && cd > 0) {
    const diff = Math.abs(wd - cd) / Math.max(wd, cd);
    if (diff <= 0.03) durationAdj = 0.04;        // 时长几乎一致：强证据
    else if (diff <= 0.10) durationAdj = 0.01;
    else if (diff > 0.25) durationAdj = -0.15;   // 差太多：可能是 Live/翻唱/剪辑版
    else if (diff > 0.15) durationAdj = -0.08;
  }
  const score = Math.min(1, Math.max(0, 0.7 * titleSim + 0.3 * artistSim + durationAdj));
  return { score, titleSim, artistSim, durationDiff: durationAdj };
}

function isAcceptableMatch(sc, want) {
  const noArtist = !(want.artists && want.artists.length);
  if (noArtist) return sc.titleSim >= 0.9 && sc.score >= MATCH_SCORE_MIN;
  return sc.titleSim >= MATCH_TITLE_MIN && sc.artistSim > 0 && sc.score >= MATCH_SCORE_MIN;
}

/* --------------------------------------------------- 全曲 / 试听 / 降档判定 */

/**
 * 判据不看「请求档位」，只看**实际拿到的东西**：用体积和曲目时长反推实际码率。
 * 试听片只有几秒~几十秒，按全曲时长反推出来的码率会低到离谱（<96kbps），因此
 *   - est_kbps = size * 8 / (duration_ms / 1000) / 1000
 *   - est_kbps < 96          → 试听片（96 是下限，不随档位变动）
 *   - 用 est_kbps 反推时长 < 曲目时长 50% → 试听片
 *   - 否则是全曲；若 est_kbps 明显低于请求档位 → degradedQuality（降档，不是试听）
 * 这样「请求 320k、镜像只给完整 128k」不会被误杀。
 */
const MIN_FULL_KBPS = 96;         // 全曲码率下限：低于它才是真试听片
const COVERAGE_MIN = 0.5;         // 反推时长覆盖率下限
const DURATION_TOLERANCE = 0.08;  // 反推时长与曲目时长的期望偏差

// 参考码率档（用于把 est_kbps 落到最近的"编码档"上再反推时长做一致性校验）
const KBPS_BANDS = [64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 640, 768, 1000, 1200, 1400, 1600, 2000, 2400, 2800];

function nearestBand(kbps) {
  let best = KBPS_BANDS[0];
  let diff = Infinity;
  for (const b of KBPS_BANDS) {
    const d = Math.abs(b - kbps);
    if (d < diff) { diff = d; best = b; }
  }
  return best;
}

function levelFromKbps(kbps) {
  if (kbps < 160) return 'standard';
  if (kbps < 224) return 'higher';
  if (kbps < 352) return 'exhigh';
  if (kbps < 1000) return 'lossless';
  return 'hires';
}

function analyzeQuality(data, track, level) {
  const durMs = Number(track && track.duration) || 0;
  const size = Number(data && data.size) || 0;
  const reqLevel = normalizeLevel(level || (data && data.level));
  const requestedBr = levelMeta(reqLevel).br;
  const out = {
    trial: '',
    estKbps: 0,
    actualLevel: '',
    degradedQuality: false,
    size,
    durationMs: durMs,
    requestedLevel: reqLevel,
    requestedBr,
    bandKbps: 0,
    durationFromSizeMs: 0,
    durationDeviation: 0,
    coverage: 0,
    reason: '',
  };
  if (!data) { out.trial = '无 resolve 结果'; out.reason = out.trial; return out; }

  if (size > 0 && durMs >= 30000) {
    const estKbps = Math.round((size * 8) / (durMs / 1000) / 1000);
    const band = nearestBand(estKbps);
    const durationFromSizeMs = Math.round(((size * 8) / (band * 1000)) * 1000);
    const dev = Math.abs(durationFromSizeMs - durMs) / durMs;
    const coverage = durationFromSizeMs / durMs;

    out.estKbps = estKbps;
    out.actualLevel = levelFromKbps(estKbps);
    out.bandKbps = band;
    out.durationFromSizeMs = durationFromSizeMs;
    out.durationDeviation = Number(dev.toFixed(3));
    out.coverage = Number(coverage.toFixed(3));

    if (estKbps < MIN_FULL_KBPS) {
      out.trial = `实测约 ${estKbps}kbps（${size} 字节 / ${Math.round(durMs / 1000)}s），低于 ${MIN_FULL_KBPS}kbps 下限，判定为试听片段`;
      out.reason = out.trial;
      return out;
    }
    if (coverage < COVERAGE_MIN) {
      out.trial = `按 ${band}kbps 反推时长 ${Math.round(durationFromSizeMs / 1000)}s，仅覆盖曲目 ${Math.round(durMs / 1000)}s 的 ${Math.round(coverage * 100)}%，判定为试听片段`;
      out.reason = out.trial;
      return out;
    }
    const requestedKbps = Math.round(requestedBr / 1000);
    out.requestedKbps = requestedKbps;
    if (estKbps < requestedKbps * 0.85) {
      out.degradedQuality = true;
      out.reason = `请求 ${requestedKbps}kbps（${reqLevel}），实得约 ${estKbps}kbps（${out.actualLevel}），降档但仍是全曲`;
    } else {
      out.reason = `实测约 ${estKbps}kbps（${out.actualLevel}），与请求 ${requestedKbps}kbps 相符`;
    }
    if (dev > DURATION_TOLERANCE && !out.degradedQuality) {
      out.reason += `；注意：反推时长与曲目时长偏差 ${Math.round(dev * 100)}%（>${Math.round(DURATION_TOLERANCE * 100)}%）`;
    }
    return out;
  }

  // 缺 size 或时长：没法用体积/码率校验，只能信模块的 preview 标记 → 明确标成 unknown，不静默通过
  out.unknown = true;
  if (data.preview) {
    out.trial = '元数据缺失 + resolve 标记 preview:true（无法用体积校验，按试听片处理）';
    out.reason = out.trial;
  } else {
    out.reason = '元数据缺失，无法按码率校验，仅依据音源标记判为可用（未标 preview）';
  }
  return out;
}

/** 兼容旧调用点：只取试听原因字符串 */
function trialReason(data, track, level) {
  return analyzeQuality(data, track, level).trial;
}

const smartCache = new Map();  // key -> { value, stamp, expire }

function smartKey(params) {
  return `${SMART_PREFIX}${params.source}:${params.id}:${params.level}:` +
    `${normKey(params.name)}|${normKey((params.artists || []).join('/'))}`;
}

function readSmartCache(key) {
  const hit = smartCache.get(key);
  if (!hit) return null;
  if (hit.expire <= Date.now()) { smartCache.delete(key); return null; }
  return hit.value;
}

function writeSmartCache(key, value) {
  const expireAt = Number(value && value.data && value.data.expireAt) || 0;
  const expire = Math.min(Date.now() + RESOLVE_TTL, expireAt ? expireAt - 30 * 1000 : Infinity);
  if (expire <= Date.now()) return;
  smartCache.set(key, { value, stamp: Date.now(), expire });
  if (smartCache.size > 300) {
    const oldest = [...smartCache.entries()].sort((a, b) => a[1].stamp - b[1].stamp)[0];
    if (oldest) smartCache.delete(oldest[0]);
  }
}

const SMART_PREFIX = 'smart:';

/**
 * 只有 id、没有歌名/歌手时，向音源模块要元数据：
 *   1) 模块若实现 getTrack(id) 就直接用（契约外的可选方法，有则优先）
 *   2) 否则用一次轻量 search(按 id) 反查，命中 id 完全一致的才算数
 * 拿不到就返回 null，不抛错、不阻塞主流程。
 */
const META_LOOKUP_TIMEOUT = 5000;

// id → 歌曲详情（只发一次 GET、只取 name/artists/duration，失败就跳过）
const DETAIL_URLS = {
  qq: (id) => `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${encodeURIComponent(id)}&format=json&platform=yqq`,
  netease: (id) => `https://music.163.com/api/song/detail/?ids=[${encodeURIComponent(id)}]`,
};

function detailHeadersFor(code) {
  if (code === 'qq') return { referer: 'https://y.qq.com/', accept: 'application/json' };
  return { referer: 'https://music.163.com/', cookie: 'os=pc', accept: 'application/json' };
}

function pickMetaFromDetail(code, json) {
  if (!json) return null;
  try {
    if (code === 'qq') {
      const arr = Array.isArray(json.data) ? json.data : (json.data && json.data.track_info ? [json.data.track_info] : []);
      const s = arr[0];
      if (!s) return null;
      const info = s.track_info || s;
      const singers = Array.isArray(info.singer) ? info.singer.map((x) => x && x.name).filter(Boolean) : [];
      const dur = Number(info.interval) > 0 ? Number(info.interval) * 1000 : 0;
      return { name: info.name || info.title || '', artists: singers, duration: dur, album: (info.album && info.album.name) || '' };
    }
    const s = Array.isArray(json.songs) ? json.songs[0] : null;
    if (!s) return null;
    return {
      name: s.name || '',
      artists: Array.isArray(s.artists) ? s.artists.map((x) => x && x.name).filter(Boolean) : [],
      duration: Number(s.dt) || 0,
      album: (s.album && s.album.name) || '',
    };
  } catch {
    return null;
  }
}

async function probeMetaDirect(code, id) {
  const build = DETAIL_URLS[code];
  if (!build) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), META_LOOKUP_TIMEOUT);
  timer.unref && timer.unref();
  try {
    const r = await fetch(build(id), {
      method: 'GET',
      headers: Object.assign({ 'user-agent': UA, 'accept-encoding': 'identity' }, detailHeadersFor(code)),
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!r.ok) return null;
    const text = (await r.text()).slice(0, 262144);
    let json = null;
    try { json = JSON.parse(text); } catch { return null; }
    const meta = pickMetaFromDetail(code, json);
    if (meta && (meta.name || (meta.artists && meta.artists.length))) {
      return { source: code, id: String(id), name: meta.name, artists: meta.artists, duration: meta.duration, album: meta.album };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 只有 id、没有歌名/歌手时，向音源模块要元数据，逐级降级：
 *   1) 模块若实现 getTrack(id) 就直接用（契约外的可选方法，有则优先）
 *   2) 模块的内部 fetchMeta(id)（网易云有，返回 name/artists/duration）
 *   3) 一次轻量 search(按 id) 反查，命中 id 完全一致的才算数
 *   4) 直连歌曲详情接口（QQ / 网易云各一个 GET）
 * 拿不到就返回 null，不抛错、不阻塞主流程。
 */
async function lookupTrackMeta(code, id, tried) {
  const def = SOURCE_DEFS.find((d) => d.code === code);
  if (!def) return null;
  const entry = loadSource(def);
  if (!entry.available) return null;

  if (typeof entry.mod.getTrack === 'function') {
    try {
      const raw = await withTimeout(
        Promise.resolve().then(() => entry.mod.getTrack(id)),
        META_LOOKUP_TIMEOUT,
        `${def.label} getTrack `,
      );
      const t = normalizeTrack(raw, code);
      if (t && (t.name || (t.artists && t.artists.length))) return t;
    } catch { /* 继续降级 */ }
  }

  const internals = entry.mod._internal;
  if (internals && typeof internals.fetchMeta === 'function') {
    try {
      const raw = await withTimeout(
        Promise.resolve().then(() => internals.fetchMeta(id)),
        META_LOOKUP_TIMEOUT,
        `${def.label} fetchMeta `,
      );
      const t = normalizeTrack(raw && Object.assign({ source: code, id }, raw), code);
      if (t && (t.name || (t.artists && t.artists.length))) return t;
    } catch { /* 继续降级 */ }
  }

  try {
    const rows = await withTimeout(
      Promise.resolve().then(() => entry.mod.search(String(id), { limit: 8, keyword: String(id) })),
      META_LOOKUP_TIMEOUT,
      `${def.label} 按 id 反查 `,
    );
    if (Array.isArray(rows)) {
      const list = rows.map((r) => normalizeTrack(r, code)).filter(Boolean);
      const exact = list.find((x) => String(x.id) === String(id));
      if (exact && (exact.name || (exact.artists && exact.artists.length))) return exact;
    }
  } catch { /* 继续降级 */ }

  const probed = await probeMetaDirect(code, id);
  if (probed) return probed;
  return null;
}

/**
 * 在另一个源里搜同一首歌并 resolve。
 * 查询策略（逐级放宽，命中足够高就停）：
 *   1) 「歌名 主歌手」limit 10
 *   2) 「歌名」limit 10
 *   3) 「主歌手 歌名」limit 30
 *   4) 「主歌手」limit 60 —— 有些源按歌名搜会过滤掉版权原曲，按歌手搜才搜得到，靠歌名相似度筛
 * 命中后按分数从高到低最多试 3 个候选，跳过试听片。
 */
async function crossResolve(def, want, level, tried) {
  const entry = loadSource(def);
  if (!entry.available) {
    tried.push({ source: def.code, reason: entry.reason });
    return null;
  }
  const lead = (want.artists || [])[0] || '';
  const plans = [];
  if (want.name && lead) plans.push({ q: `${want.name} ${lead}`, limit: 10, kind: '歌名+歌手' });
  if (want.name) plans.push({ q: want.name, limit: 10, kind: '歌名' });
  if (want.name && lead) plans.push({ q: `${lead} ${want.name}`, limit: 30, kind: '歌手+歌名' });
  if (lead) plans.push({ q: lead, limit: 100, kind: '歌手' });

  // 歌名/歌手都没有 → 一次查询都发不出去，直接写清原因（不留「试过 ，…」这种破损串）
  if (!plans.length) {
    tried.push({
      source: def.code,
      reason: `未提供歌名/歌手，且无法从 ${entry.label} 反查到元数据（id=${want.id}），未发起跨源查询`,
    });
    return null;
  }

  const seen = new Set();
  const ranked = [];
  const usedQueries = [];

  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    usedQueries.push(`${plan.kind}「${plan.q}」`);
    let rows;
    try {
      rows = await withTimeout(
        Promise.resolve().then(() => entry.mod.search(plan.q, { limit: plan.limit, keyword: plan.q })),
        SEARCH_TIMEOUT,
        `${entry.label} 跨源搜索 `,
      );
    } catch (err) {
      tried.push({
        source: def.code,
        reason: `${entry.label} 跨源搜索（${plan.kind}「${plan.q}」）失败：${err && err.message ? err.message : err}`,
      });
      continue;
    }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      const cand = normalizeTrack(row, def.code);
      if (!cand || seen.has(cand.id)) continue;
      seen.add(cand.id);
      const sc = scoreCandidate(want, cand);
      if (!isAcceptableMatch(sc, want)) continue;
      ranked.push({ cand, sc, plan });
    }
    // 前两轮就拿到高分命中就不用再花代价搜歌手
    if (i >= 1 && ranked.some((r) => r.sc.score >= MATCH_GOOD_ENOUGH)) break;
  }

  if (!ranked.length) {
    tried.push({
      source: def.code,
      reason: `${entry.label} 跨源没匹配到同一首歌（试过 ${usedQueries.join('、')}，歌名相似度/歌手交集均未达阈值）`,
    });
    return null;
  }

  ranked.sort((a, b) => b.sc.score - a.sc.score);
  const attempts = ranked.slice(0, 3);
  let trialFallback = null;
  const startedAt = Date.now();

  for (let i = 0; i < attempts.length; i += 1) {
    const { cand, sc, plan } = attempts[i];
    if (i > 0 && Date.now() - startedAt > 25000) break;   // 候选多次尝试要控时
    const matched = {
      source: def.code,
      label: entry.label,
      id: cand.id,
      name: cand.name,
      artists: cand.artists,
      album: cand.album,
      duration: cand.duration,
      score: Number(sc.score.toFixed(3)),
      titleSim: Number(sc.titleSim.toFixed(3)),
      artistSim: Number(sc.artistSim.toFixed(3)),
      query: `${plan.kind}「${plan.q}」`,
      attempt: i + 1,
    };
    try {
      const data = await resolveTrack(def.code, cand.id, level, { track: cand });
      const q = analyzeQuality(data, cand, level);
      if (!q.trial) {
        // 全曲就接受（哪怕是降档的 128k，也比试听片强）
        return {
          data,
          matched: Object.assign({}, matched, { estKbps: q.estKbps, actualLevel: q.actualLevel, degradedQuality: q.degradedQuality }),
          trial: '',
          quality: q,
          cand,
        };
      }
      tried.push({
        source: def.code,
        reason: `${entry.label} 命中《${cand.name}》(${cand.id}) 但只有试听片：${q.trial} [est_kbps=${q.estKbps || '?'} size=${q.size || '?'}]`,
        estKbps: q.estKbps,
        size: q.size,
      });
      if (!trialFallback) trialFallback = { data, matched, trial: q.trial, quality: q, cand };
    } catch (err) {
      tried.push({
        source: def.code,
        reason: `${entry.label} 命中《${cand.name}》(${cand.id}) 但 resolve 失败：${err && err.message ? err.message : err}`,
      });
    }
  }

  return trialFallback;
}

/**
 * 跨源兜底主流程：本源 → 失败/试听 → 另一源按歌名+歌手匹配 → 取最高分
 * 返回 { ok, data, cross, matched, trial, tried, error }
 */
async function resolveSmart(params) {
  const want = {
    source: params.source,
    id: params.id,
    name: params.name || '',
    artists: params.artists || [],
    duration: Number(params.duration) || 0,
  };
  const level = params.level;
  const key = smartKey(params);
  const cached = readSmartCache(key);
  if (cached) return Object.assign({}, cached, { smartCached: true });

  const tried = [];
  const def = SOURCE_DEFS.find((d) => d.code === want.source);
  if (!def) {
    return { ok: false, data: null, cross: false, matched: null, tried, error: `未知音源：${want.source}` };
  }
  const other = SOURCE_DEFS.find((d) => d.code !== want.source);

  // 只有 id、没有歌名/歌手：先向起始源要元数据，拿不到再问另一个源，否则跨源无从匹配
  let metaBackfilled = false;
  if (!want.name && !(want.artists && want.artists.length)) {
    const meta = (await lookupTrackMeta(def.code, want.id, tried)) ||
      (other ? await lookupTrackMeta(other.code, want.id, tried) : null);
    if (meta) {
      want.name = want.name || meta.name || '';
      want.artists = want.artists && want.artists.length ? want.artists : (meta.artists || []);
      want.duration = want.duration || Number(meta.duration) || 0;
      metaBackfilled = Boolean(want.name || (want.artists && want.artists.length));
      want.metaFrom = meta.source;
    }
  }
  const metaInfo = {
    backfilled: metaBackfilled,
    name: want.name || '',
    artists: want.artists || [],
    duration: want.duration || 0,
    from: want.metaFrom || '',
  };

  let fallback = null;   // 试听片兜底（本源或跨源拿到的）
  const keepFallback = (data, matched, trial, label, quality) => {
    if (!data || !data.url) return;
    // 优先留码率高的那个；码率相同再比体积
    const curKbps = Number(quality && quality.estKbps) || 0;
    const oldKbps = Number(fallback && fallback.quality && fallback.quality.estKbps) || 0;
    if (!fallback || curKbps > oldKbps ||
      (curKbps === oldKbps && (Number(data.size) || 0) > (Number(fallback.data.size) || 0))) {
      fallback = { data, matched, trial, label, quality };
    }
  };

  /* 1) 先走本源 */
  const entry1 = loadSource(def);
  if (!entry1.available) {
    tried.push({ source: def.code, reason: entry1.reason });
  } else {
    try {
      const data = await resolveTrack(def.code, want.id, level, { track: want });
      const q = analyzeQuality(data, want, level);
      if (!q.trial) {
        const out = {
          ok: true,
          data: Object.assign({}, data, {
            estKbps: q.estKbps,
            actualLevel: q.actualLevel,
            degradedQuality: q.degradedQuality,
            qualityNote: q.reason,
          }),
          cross: false,
          matched: null,
          trial: '',
          quality: q,
          tried,
          meta: metaInfo,
          source: def.code,
        };
        writeSmartCache(key, out);
        return out;
      }
      tried.push({
        source: def.code,
        reason: `${entry1.label}：${q.trial} [est_kbps=${q.estKbps || '?'} size=${q.size || '?'}]`,
        estKbps: q.estKbps,
        size: q.size,
      });
      keepFallback(data, null, q.trial, entry1.label, q);
    } catch (err) {
      tried.push({ source: def.code, reason: `${entry1.label}：${err && err.message ? err.message : err}` });
    }
  }

  /* 2) 跨到另一个源 */
  if (other) {
    const cross = await crossResolve(other, want, level, tried);
    if (cross && !cross.trial) {
      const q = cross.quality || analyzeQuality(cross.data, cross.cand, level);
      const out = {
        ok: true,
        data: Object.assign({}, cross.data, {
          estKbps: q.estKbps,
          actualLevel: q.actualLevel,
          degradedQuality: q.degradedQuality,
          qualityUnknown: Boolean(q.unknown),
          qualityNote: q.reason,
        }),
        cross: true,
        matched: cross.matched,
        trial: '',
        quality: q,
        tried,
        meta: metaInfo,
        source: other.code,
      };
      writeSmartCache(key, out);
      return out;
    }
    if (cross && cross.trial) {
      keepFallback(cross.data, cross.matched, cross.trial, (cross.matched && cross.matched.label) || other.label, cross.quality);
    }
  }

  /* 3) 两源都没拿到全曲：有试听片就退回试听片（前端标 ⚠ 试听），否则如实失败 */
  if (fallback) {
    const fq = fallback.quality || analyzeQuality(fallback.data, null, level);
    const out = {
      ok: true,
      data: Object.assign({}, fallback.data, {
        estKbps: fq.estKbps,
        actualLevel: fq.actualLevel,
        qualityUnknown: Boolean(fq.unknown),
        qualityNote: fq.reason,
      }),
      cross: Boolean(fallback.matched),
      matched: fallback.matched,
      trial: fallback.trial,
      tried,
      meta: metaInfo,
      source: fallback.matched ? fallback.matched.source : def.code,
      degraded: true,
    };
    writeSmartCache(key, out);
    return out;
  }

  return {
    ok: false,
    data: null,
    cross: false,
    matched: null,
    trial: '',
    tried,
    error: `两个音源都拿不到播放地址（${tried.map((t) => t.source).join(' / ') || '无可用源'}）`,
  };
}

/** 解析一次「可播放」数据：source=auto 走跨源兜底（需 from= 起始音源），固定 source 保持原行为 */
async function resolvePlayback(params) {
  if (params.source === 'auto') {
    const start = params.from || '';
    if (!start) {
      const err = new Error('source=auto 需要 from=<netease|qq> 指明起始音源（id 属于哪个源）');
      err.status = 400;
      err.tried = [];
      throw err;
    }
    const r = await resolveSmart(Object.assign({}, params, { source: start }));
    if (!r.ok) {
      const err = new Error(r.error || '跨源兜底失败');
      err.tried = r.tried;
      throw err;
    }
    const data = Object.assign({}, r.data, {
      cross: r.cross,
      matched: r.matched,
      tried: r.tried,
      source: r.source,
      degraded: Boolean(r.degraded),
      smartCached: Boolean(r.smartCached),
    });
    return { data, cross: r.cross, matched: r.matched, tried: r.tried, trial: r.trial, quality: r.quality, meta: r.meta };
  }
  const track = {
    source: params.source,
    id: params.id,
    name: params.name || '',
    artists: params.artists || [],
    duration: Number(params.duration) || 0,
  };

  // 固定源也必须拿到元数据：否则 duration=0 → analyzeQuality 的码率/体积校验整段失效，
  // 30 秒试听片会被当成全曲放出去。这里和跨源用同一套四级反查。
  let metaBackfilled = false;
  if (!track.name || !track.duration) {
    const meta = await lookupTrackMeta(params.source, params.id, []);
    if (meta) {
      track.name = track.name || meta.name || '';
      track.artists = track.artists && track.artists.length ? track.artists : (meta.artists || []);
      track.duration = track.duration || Number(meta.duration) || 0;
      metaBackfilled = Boolean(track.duration || track.name);
    }
  }

  const data = await resolveTrack(params.source, params.id, params.level, { track });
  const q = analyzeQuality(data, track, params.level);
  return {
    data: Object.assign({}, data, {
      estKbps: q.estKbps,
      actualLevel: q.actualLevel,
      degradedQuality: q.degradedQuality,
      qualityUnknown: Boolean(q.unknown),
      qualityNote: q.reason,
    }),
    cross: false,
    matched: null,
    tried: [],
    trial: q.trial,
    quality: q,
    meta: {
      backfilled: metaBackfilled,
      name: track.name || '',
      artists: track.artists || [],
      duration: track.duration || 0,
      from: metaBackfilled ? params.source : '',
    },
  };
}

/* --------------------------------------------------------- 上游代理核心 */

function buildUpstreamHeaders(req, data, extra) {
  const headers = {
    'user-agent': UA,
    'accept': '*/*',
    'accept-encoding': 'identity',
    'connection': 'close',
  };
  if (data && data.headers && typeof data.headers === 'object') {
    for (const [k, v] of Object.entries(data.headers)) {
      if (v == null || v === '') continue;
      headers[String(k).toLowerCase()] = String(v);
    }
  }
  if (extra && extra.referer && !headers.referer) headers.referer = extra.referer;
  const range = req && req.headers && req.headers.range;
  if (range) headers.range = range;
  return headers;
}

function parseRange(rangeHeader) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader || '').trim());
  if (!m) return null;
  const start = m[1] === '' ? null : Number(m[1]);
  const end = m[2] === '' ? null : Number(m[2]);
  if (start == null && end == null) return null;
  return { start, end };
}

function slicer(start, end) {
  let pos = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      const chunkStart = pos;
      const chunkEnd = pos + chunk.length - 1;
      pos += chunk.length;
      if (chunkEnd < start || chunkStart > end) return cb();
      const from = Math.max(start, chunkStart) - chunkStart;
      const to = Math.min(end, chunkEnd) - chunkStart + 1;
      cb(null, chunk.subarray(from, to));
    },
  });
}

function guessContentType(data) {
  const t = String(data && data.type ? data.type : '').toLowerCase().replace(/^\./, '');
  if (t) {
    if (t === 'mp3') return 'audio/mpeg';
    if (t === 'flac') return 'audio/flac';
    if (t === 'm4a' || t === 'aac' || t === 'mp4') return 'audio/mp4';
    if (t === 'ogg') return 'audio/ogg';
    if (t === 'wav') return 'audio/wav';
    if (t.includes('/')) return t;
  }
  const url = String(data && data.url ? data.url : '');
  if (/\.flac(\?|$)/i.test(url)) return 'audio/flac';
  if (/\.m4a(\?|$)/i.test(url)) return 'audio/mp4';
  if (/\.(ogg|opus)(\?|$)/i.test(url)) return 'audio/ogg';
  if (/\.wav(\?|$)/i.test(url)) return 'audio/wav';
  return 'audio/mpeg';
}

function guessExt(data) {
  const t = String(data && data.type ? data.type : '').toLowerCase().replace(/^\./, '');
  if (t && /^(mp3|flac|m4a|ape|ogg|wav|aac|opus|wma)$/.test(t)) return t;
  // 没有 type 就按 URL 后缀推
  const url = String(data && data.url ? data.url : '');
  const m = /\.(mp3|flac|m4a|ape|ogg|wav|aac|opus|wma)(?:[?#]|$)/i.exec(url);
  if (m) return m[1].toLowerCase();
  const ct = guessContentType(data);
  return EXT_BY_TYPE[ct] || 'mp3';
}

/** 清掉文件名里的非法字符（; = 与换行是之前被 note 串污染的元凶） */
function sanitizeBase(name) {
  let base = String(name == null ? '' : name)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')          // 控制字符 / 换行 / tab
    .replace(/[\\/:*?"<>|;=]/g, ' ')                 // Windows 非法 + 路由诊断串常见分隔符
    .replace(/[《》]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (base.length > 120) base = base.slice(0, 120).trim();
  return base;
}

function sanitizeFilename(name, ext) {
  let base = sanitizeBase(name);
  if (!base) base = 'audio';
  const e = String(ext || '').toLowerCase();
  if (e && !base.toLowerCase().endsWith('.' + e)) base += '.' + e;
  return base;
}

/**
 * 下载文件名的候选顺序（**注意：永远不用 note 当文件名**，note 是路由诊断串，
 * 含 `code=`、`route=`、`;` 等，会做出一堆非法文件名）：
 *   fname → name → 元数据回填的歌名 → 模块返回的曲名 → `<source>-<id>`
 */
function pickDownloadName(opts, data, ext) {
  const candidates = []
    .concat(opts && opts.filenameCandidates ? opts.filenameCandidates : [])
    .concat([opts && opts.filename, opts && opts.fname, opts && opts.name]);
  for (const c of candidates) {
    const base = sanitizeBase(c);
    if (base) return sanitizeFilename(base, ext);
  }
  const src = (data && (data.source || (data.matched && data.matched.source))) || (opts && opts.source) || 'audio';
  const id = (data && data.id) || (opts && opts.id) || 'unknown';
  return sanitizeFilename(`${src}-${id}`, ext);
}

/**
 * 把上游音频流代理给浏览器。
 * - Range 原样透传；上游忽略 Range（返回 200）且长度已知时，本地切片成 206，保证进度条可拖动
 * - 2xx 但内容明显不是音频（html/json/极短）→ 502 + X-Upstream-Error
 */
async function proxyAudio(req, res, data, opts = {}) {
  const download = Boolean(opts.download);
  const controller = new AbortController();
  const headerTimer = setTimeout(() => controller.abort(), HEAD_TIMEOUT);
  headerTimer.unref && headerTimer.unref();

  let upstream;
  try {
    upstream = await fetch(data.url, {
      method: 'GET',
      headers: buildUpstreamHeaders(req, data),
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(headerTimer);
    const msg = err && err.name === 'AbortError'
      ? `上游响应超时（${HEAD_TIMEOUT}ms）`
      : `上游连接失败：${err && err.message ? err.message : err}`;
    return fail(res, 502, msg, { 'x-upstream-error': safeHeader(msg) });
  }
  clearTimeout(headerTimer);

  const status = upstream.status;
  const ctype = upstream.headers.get('content-type') || '';
  const clenRaw = upstream.headers.get('content-length');
  const clen = clenRaw && Number.isFinite(Number(clenRaw)) ? Number(clenRaw) : null;
  const rangeHeader = req.headers.range;
  const isPartial = status === 206;

  if (status !== 200 && status !== 206) {
    let detail = `上游返回 HTTP ${status}`;
    try {
      const text = (await withTimeout(upstream.text(), 5000, '读取上游错误体')).slice(0, MAX_DEBUG_BYTES);
      if (text) detail += '：' + text.replace(/\s+/g, ' ').slice(0, 300);
    } catch { /* 忽略 */ }
    return fail(res, 502, detail, {
      'x-upstream-error': safeHeader(detail),
      'x-upstream-status': String(status),
    });
  }

  const looksLikeText = /text\/html|application\/json|text\/plain|application\/xml/i.test(ctype);
  if (looksLikeText) {
    const detail = `上游返回的不是音频（content-type: ${ctype || '空'}）`;
    return fail(res, 502, detail, {
      'x-upstream-error': safeHeader(detail),
      'x-upstream-status': String(status),
    });
  }

  if (!isPartial && clen != null && clen < MIN_AUDIO_BYTES) {
    const detail = `上游内容过短（content-length: ${clen} 字节，疑似被拦截或鉴权失败）`;
    return fail(res, 502, detail, {
      'x-upstream-error': safeHeader(detail),
      'x-upstream-status': String(status),
    });
  }

  const baseType = /audio\//i.test(ctype) ? ctype : guessContentType(data);
  const upstreamRanges = upstream.headers.get('accept-ranges');
  const headers = Object.assign({
    'content-type': baseType,
    // 上游声明支持 Range 就照抄，否则本地切片兜底 —— 两种情况都声明支持，进度条才能拖
    'accept-ranges': safeHeader(upstreamRanges, 20) || 'bytes',
    'cache-control': 'no-store',
  }, corsOf(res), {
    'x-via': safeHeader(data.via, 80),
    'x-level': safeHeader(data.level, 32),
    'x-upstream-status': String(status),
  });
  if (data.cross && data.matched && data.matched.source) {
    headers['x-cross-source'] = safeHeader(data.matched.source, 32);
    headers['x-cross-score'] = String(data.matched.score == null ? '' : data.matched.score);
  }
  if (data.preview) headers['x-preview'] = '1';
  if (data.estKbps) headers['x-est-kbps'] = String(data.estKbps);
  if (data.degradedQuality) headers['x-degraded-quality'] = '1';
  if (data.qualityUnknown) headers['x-quality-unknown'] = '1';
  const etag = upstream.headers.get('etag');
  const lastMod = upstream.headers.get('last-modified');
  if (etag) headers.etag = safeHeader(etag, 200);
  if (lastMod) headers['last-modified'] = safeHeader(lastMod, 100);
  // 上游自带的其它 x-* 头（有的镜像会回 x-cache / x-served-by）一并透传，本地同名头优先
  for (const [k, v] of upstream.headers.entries()) {
    const key = String(k).toLowerCase();
    if (!key.startsWith('x-')) continue;
    if (headers[key]) continue;
    headers[key] = safeHeader(v, 200);
  }

  if (download) {
    const ext = guessExt(data);
    const fn = pickDownloadName(opts, data, ext);
    headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(fn)}`;
  }

  // 上游忽略 Range：本地切片成 206，否则浏览器无法 seek
  const wantRange = parseRange(rangeHeader);
  if (!isPartial && status === 200 && wantRange && clen != null && clen > 0) {
    const start = wantRange.start == null ? Math.max(0, clen - (wantRange.end || 0)) : wantRange.start;
    const end = wantRange.end == null ? clen - 1 : Math.min(wantRange.end, clen - 1);
    if (start > end || start >= clen) {
      headers['content-range'] = `bytes */${clen}`;
      res.writeHead(416, headers);
      res.end();
      return;
    }
    headers['content-range'] = `bytes ${start}-${end}/${clen}`;
    headers['content-length'] = String(end - start + 1);
    res.writeHead(206, headers);
    const body = Readable.fromWeb(upstream.body);
    res.on('close', () => { try { controller.abort(); } catch { } try { body.destroy(); } catch { } });
    try {
      await pipeline(body, slicer(start, end), res);
    } catch (err) {
      if (!/aborted|premature|ECONNRESET|ERR_STREAM_PREMATURE_CLOSE/i.test(String(err && err.message))) {
        console.error('[stream] 切片传输中断:', err && err.message);
      }
    }
    return;
  }

  if (clen != null) headers['content-length'] = String(clen);
  const cr = upstream.headers.get('content-range');
  if (cr) headers['content-range'] = safeHeader(cr, 100);

  res.writeHead(status, headers);
  const body = Readable.fromWeb(upstream.body);
  res.on('close', () => { try { controller.abort(); } catch { } try { body.destroy(); } catch { } });
  try {
    await pipeline(body, res);
  } catch (err) {
    if (!/aborted|premature|ECONNRESET|ERR_STREAM_PREMATURE_CLOSE/i.test(String(err && err.message))) {
      console.error('[stream] 传输中断:', err && err.message);
    }
  }
}

/* -------------------------------------------------------------- 路由实现 */

async function handleSources(req, res) {
  const list = SOURCE_DEFS.map((def) => {
    const entry = loadSource(def);
    return {
      code: def.code,
      label: entry.available ? entry.label : def.label,
      available: Boolean(entry.available),
      reason: entry.available ? '' : entry.reason,
    };
  });
  sendJson(res, 200, list);
}

async function handleSearch(req, res, url) {
  const kw = (url.searchParams.get('kw') || url.searchParams.get('keyword') || url.searchParams.get('q') || '').trim();
  if (!kw) return fail(res, 400, '缺少查询参数 kw');
  const codes = parseSourceSel(url.searchParams.get('sources'));
  if (!codes.length) return fail(res, 400, 'sources 参数无效（可选 all / netease / qq / netease,qq）');
  const limit = clampInt(url.searchParams.get('limit'), 30, 1, 100);
  const startAt = Date.now();

  const errors = {};
  const tasks = [];
  const usedLabel = {};

  for (const code of codes) {
    const def = SOURCE_DEFS.find((d) => d.code === code);
    const entry = loadSource(def);
    if (!entry.available) {
      errors[code] = entry.reason;
      continue;
    }
    usedLabel[code] = entry.label;
    const p = withTimeout(
      Promise.resolve().then(() => entry.mod.search(kw, { limit, keyword: kw })),
      SEARCH_TIMEOUT,
      `${entry.label} search `,
    ).then(
      (rows) => ({ code, rows: Array.isArray(rows) ? rows : (rows && Array.isArray(rows.songs) ? rows.songs : []) }),
      (err) => {
        errors[code] = err && err.message ? err.message : String(err);
        return { code, rows: [] };
      },
    );
    tasks.push(p);
  }

  const settled = await Promise.all(tasks);
  const results = [];
  const counts = {};
  for (const { code, rows } of settled) {
    let n = 0;
    for (const row of rows) {
      const t = normalizeTrack(row, code);
      if (!t) continue;
      if (n >= limit) break;
      results.push(t);
      n += 1;
    }
    counts[code] = n;
  }

  sendJson(res, 200, {
    ok: true,
    keyword: kw,
    sources: codes,
    labels: usedLabel,
    limit,
    counts,
    total: results.length,
    took: Date.now() - startAt,
    results,
    errors,
  });
}

function parsePlayParams(url) {
  const raw = String(url.searchParams.get('source') || '').trim().toLowerCase();
  const auto = raw === 'auto';
  const fromRaw = String(url.searchParams.get('from') || url.searchParams.get('origin') || '').trim().toLowerCase();
  const artistsRaw = String(url.searchParams.get('artists') || url.searchParams.get('artist') || '').trim();
  const artists = artistsRaw
    ? artistsRaw.split(/[,，/|、]+/).map((s) => s.trim()).filter(Boolean)
    : [];
  return {
    auto,
    source: auto ? 'auto' : resolveSourceCode(raw),
    from: resolveSourceCode(fromRaw),
    id: String(url.searchParams.get('id') || '').trim(),
    level: normalizeLevel(url.searchParams.get('level')),
    name: url.searchParams.get('name') || '',
    fname: url.searchParams.get('fname') || '',
    artists,
    duration: Number(url.searchParams.get('duration')) || 0,
  };
}

const SOURCE_PARAM_HINT = '缺少或无效的 source 参数（netease / qq / auto）';
// 三个端点（smart-url / url / stream+download）对「auto 缺 from」必须返回同一个 400 与同一句话
const AUTO_NEEDS_FROM = 'source=auto 需要 from=<netease|qq> 指明起始音源（id 属于哪个源）';

async function handleUrl(req, res, url) {
  const p = parsePlayParams(url);
  if (!p.auto && !p.source) return fail(res, 400, SOURCE_PARAM_HINT);
  if (p.auto && !p.from) return fail(res, 400, AUTO_NEEDS_FROM);
  if (!p.id) return fail(res, 400, '缺少 id 参数');

  try {
    const r = await resolvePlayback(p);
    sendJson(res, 200, {
      ok: true,
      data: Object.assign({}, r.data, {
        cross: r.cross,
        matched: r.matched,
        trial: r.trial || '',
        estKbps: (r.quality && r.quality.estKbps) || r.data.estKbps || 0,
        actualLevel: (r.quality && r.quality.actualLevel) || r.data.actualLevel || '',
        degradedQuality: Boolean((r.quality && r.quality.degradedQuality) || r.data.degradedQuality),
        qualityUnknown: Boolean((r.quality && r.quality.unknown) || r.data.qualityUnknown),
        qualityNote: (r.quality && r.quality.reason) || r.data.qualityNote || '',
        meta: r.meta || null,
      }),
    });
  } catch (err) {
    const status = Number(err && err.status) || 502;
    const msg = `resolve 失败：${err && err.message ? err.message : err}`;
    const body = { ok: false, error: msg };
    if (err && err.tried) body.tried = err.tried;
    sendJson(res, status, body, { 'x-upstream-error': safeHeader(msg) });
  }
}

async function handleSmartUrl(req, res, url) {
  const p = parsePlayParams(url);
  if (!p.auto && !p.source) return fail(res, 400, SOURCE_PARAM_HINT);
  if (p.auto && !p.from) return fail(res, 400, AUTO_NEEDS_FROM);
  if (!p.id) return fail(res, 400, '缺少 id 参数');
  // source=auto 时用 from 作为起始音源，走同一套跨源兜底
  const startSource = p.auto ? p.from : p.source;

  try {
    const r = await resolveSmart(Object.assign({}, p, { source: startSource }));
    if (r.ok) {
      // N3：tried 统一放顶层（data.tried 保留同内容做兼容）
      return sendJson(res, 200, {
        ok: true,
        data: Object.assign({}, r.data, {
          cross: Boolean(r.cross),
          matched: r.matched,
          tried: r.tried,
          resolvedFrom: r.source,
          degraded: Boolean(r.degraded),
          trial: r.trial || '',
          smartCached: Boolean(r.smartCached),
          quality: r.quality || null,
          meta: r.meta || null,
        }),
        tried: r.tried || [],
        meta: r.meta || null,
      });
    }
    return sendJson(res, 502, {
      ok: false,
      error: r.error,
      tried: r.tried || [],
    }, { 'x-upstream-error': safeHeader(r.error || 'smart resolve failed') });
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    const body = { ok: false, error: msg, tried: (err && err.tried) || [] };
    sendJson(res, 502, body, { 'x-upstream-error': safeHeader(msg) });
  }
}

/* ------------------------------------------------- 省带宽：直链 302（可选） */
/**
 * `?direct=1` 时，如果这条通路本来就是「无 Referer 校验的公网直链」，直接 302 让浏览器
 * 从上游取流，不占本机出网带宽（一首 35MB FLAC 播一遍就是 35MB 出网）。
 *
 * 只在两个条件下放行，其余一律回落到代理：
 *   1) via 以 `mirror:` 开头（本机自己算出来的镜像直链，不是需要 referer 的 eapi/vkey 通路）
 *   2) 上游 host 落在已知不校验 Referer 的 CDN：`*.music.126.net`、`*.music.joox.com`
 * eapi / weapi / vkey / vkey-vip / download / outer 这类带 Referer 或带签名的通路继续走代理。
 */
const DIRECT_HOST_OK = (host) => {
  const h = String(host || '').toLowerCase();
  return h === 'music.126.net' || h.endsWith('.music.126.net') || h.endsWith('.music.joox.com');
};

function directRedirectUrl(data) {
  const via = String((data && data.via) || '');
  if (!via.startsWith('mirror:')) return '';
  const raw = String((data && data.url) || '');
  if (!/^https?:\/\//i.test(raw)) return '';
  let u;
  try { u = new URL(raw); } catch { return ''; }
  if (!DIRECT_HOST_OK(u.hostname)) return '';
  return u.toString();
}

async function handleStream(req, res, url) {
  const p = parsePlayParams(url);
  if (!p.auto && !p.source) return fail(res, 400, SOURCE_PARAM_HINT);
  if (p.auto && !p.from) return fail(res, 400, AUTO_NEEDS_FROM);
  if (!p.id) return fail(res, 400, '缺少 id 参数');

  let r;
  try {
    r = await resolvePlayback(p);
  } catch (err) {
    const msg = `resolve 失败：${err && err.message ? err.message : err}`;
    const body = { ok: false, error: msg };
    if (err && err.tried) body.tried = err.tried;
    return sendJson(res, 502, body, { 'x-upstream-error': safeHeader(msg) });
  }

  // 文件名候选：fname → name → 元数据回填/跨源匹配到的歌名 → 模块曲名 → `<source>-<id>`
  // 绝不把 note（路由诊断串）当文件名
  const metaName = (r.meta && r.meta.name) || (r.data && r.data.meta && r.data.meta.name) || '';
  const matchedName = (r.matched && r.matched.name) || '';
  const moduleName = (r.data && (r.data.name || r.data.trackName)) || '';
  const filenameCandidates = [p.fname, p.name, metaName, matchedName, moduleName]
    .map((x) => (x == null ? '' : String(x).trim()))
    .filter(Boolean);

  const data = Object.assign({}, r.data, {
    cross: Boolean(r.cross),
    matched: r.matched,
    qualityUnknown: Boolean((r.quality && r.quality.unknown) || r.data.qualityUnknown),
    estKbps: (r.quality && r.quality.estKbps) || r.data.estKbps || 0,
    degradedQuality: Boolean((r.quality && r.quality.degradedQuality) || r.data.degradedQuality),
  });

  // direct=1 且走的是免 Referer 的镜像直链 → 302，把出网带宽让给浏览器直连
  if (url.pathname === '/api/stream' && url.searchParams.get('direct') === '1') {
    const loc = directRedirectUrl(data);
    if (loc) {
      res.writeHead(302, Object.assign({}, corsOf(res), {
        location: loc,
        'content-length': '0',
        'cache-control': 'no-store',
        'x-direct': '1',
        'x-via': safeHeader(data.via, 80),
      }));
      res.end();
      return;
    }
  }

  await proxyAudio(req, res, data, {
    download: url.pathname === '/api/download',
    filenameCandidates,
    source: data.source || r.source || p.from || p.source,
    id: p.id,
  });
}

/* --------------------------------------------------------------- /healthz */

async function handleHealth(req, res) {
  const sources = SOURCE_DEFS.map((def) => {
    const entry = loadSource(def);
    return { code: def.code, available: Boolean(entry.available) };
  });
  sendJson(res, 200, {
    ok: true,
    uptime: Number(process.uptime().toFixed(3)),
    sources,
    version: VERSION,
    host: HOST,
    port: PORT,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cloud: ON_CLOUD ? PLATFORM_FLAGS.join(',') : '',
  });
}

async function handleDebug(req, res, url) {
  const p = parsePlayParams(url);
  if (!p.auto && !p.source) return fail(res, 400, SOURCE_PARAM_HINT);
  const code = p.source;
  const id = p.id;
  if (!id) return fail(res, 400, '缺少 id 参数');
  const level = p.level;

  const out = {
    ok: true,
    query: { source: code, id, level, name: p.name, artists: p.artists, duration: p.duration },
    resolve: null,
    resolveError: '',
    head: null,
    headError: '',
  };

  if (p.auto) {
    try {
      const startFrom = p.from;
      if (!startFrom) {
        out.resolveError = 'source=auto 需要 from=<netease|qq> 指明起始音源';
      } else {
        const r = await resolveSmart(Object.assign({}, p, { source: startFrom }));
        out.smart = {
          ok: r.ok,
          cross: r.cross,
          matched: r.matched,
          trial: r.trial || '',
          tried: r.tried,
          resolvedFrom: r.source,
          degraded: Boolean(r.degraded),
          smartCached: Boolean(r.smartCached),
        };
        out.resolve = r.data;
        if (!r.ok) out.resolveError = r.error;
      }
    } catch (err) {
      out.resolveError = err && err.message ? err.message : String(err);
    }
  } else {
    try {
      out.resolve = await resolveTrack(code, id, level, {
        track: { source: code, id, name: p.name, artists: p.artists, duration: p.duration },
      });
    } catch (err) {
      out.resolveError = err && err.message ? err.message : String(err);
    }
  }

  if (out.resolve) {
    const judgeTrack = {
      source: p.auto ? p.from : code,
      id,
      name: p.name,
      artists: p.artists,
      duration: p.duration,
    };
    out.quality = analyzeQuality(out.resolve, judgeTrack, level);
  }

  if (out.resolve && out.resolve.url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEAD_TIMEOUT);
    timer.unref && timer.unref();
    try {
      const r = await fetch(out.resolve.url, {
        method: 'HEAD',
        headers: buildUpstreamHeaders(null, out.resolve),
        redirect: 'follow',
        signal: controller.signal,
      });
      const headers = {};
      for (const [k, v] of r.headers.entries()) headers[k] = v;
      out.head = { status: r.status, ok: r.ok, headers };
      try { await r.arrayBuffer(); } catch { /* HEAD 无体 */ }
    } catch (err) {
      out.headError = err && err.name === 'AbortError'
        ? `上游 HEAD 超时（${HEAD_TIMEOUT}ms）`
        : `上游 HEAD 失败：${err && err.message ? err.message : err}`;
    } finally {
      clearTimeout(timer);
    }
  }

  const ck = p.auto ? smartKey(p) : cacheKey(code, id, level);
  out.cache = {
    key: ck,
    hit: p.auto ? Boolean(readSmartCache(ck)) : Boolean(readCache(ck)),
    ttlMs: RESOLVE_TTL,
  };

  sendJson(res, 200, out);
}

function serveIndex(res) {
  const file = path.join(PUBLIC_DIR, 'index.html');
  let html;
  try {
    html = fs.readFileSync(file);
  } catch (err) {
    return fail(res, 500, `无法读取 ${path.relative(PROJECT_DIR, file)}：${err && err.message ? err.message : err}`);
  }
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(html.length),
    'cache-control': 'no-cache',
  });
  res.end(html);
}

function serveStatic(res, pathname) {
  const rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  const target = path.resolve(PUBLIC_DIR, rel);
  if (!target.startsWith(PUBLIC_DIR + path.sep) && target !== PUBLIC_DIR) {
    return fail(res, 403, '路径越界');
  }
  let buf;
  try {
    const st = fs.statSync(target);
    if (!st.isFile()) throw new Error('不是文件');
    buf = fs.readFileSync(target);
  } catch {
    return fail(res, 404, `未找到：${pathname}`);
  }
  const ext = path.extname(target).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webp': 'image/webp',
  };
  res.writeHead(200, {
    'content-type': types[ext] || 'application/octet-stream',
    'content-length': String(buf.length),
    'cache-control': 'no-cache',
  });
  res.end(buf);
}

/* ------------------------------------------------------------------ 服务器 */

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  } catch {
    return fail(res, 400, '无法解析请求 URL');
  }

  // CORS 头一次算好挂在 res 上，后面所有响应路径（JSON / 音频流 / 302）统一取用
  if (isCorsPath(url.pathname)) res.__cors = buildCorsHeaders(req.headers.origin);

  res.on('finish', () => {
    if (process.env.LOG_REQUESTS) {
      console.log(`[${nowIso()}] ${req.method} ${url.pathname}${url.search} -> ${res.statusCode} (${Date.now() - started}ms)`);
    }
  });

  try {
    // 预检直接放行，不进业务逻辑（浏览器跨域播放必须过这一关）
    if (req.method === 'OPTIONS') {
      if (isCorsPath(url.pathname)) {
        res.writeHead(204, Object.assign({}, corsOf(res), { 'content-length': '0' }));
        return res.end();
      }
      return fail(res, 405, `只支持 GET / HEAD，收到 ${req.method}`);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return fail(res, 405, `只支持 GET / HEAD，收到 ${req.method}`);
    }

    const p = url.pathname.replace(/\/+$/, '') || '/';

    if (p === '/' || p === '/index.html') return serveIndex(res);
    if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (p === '/healthz') return await handleHealth(req, res);
    if (p === '/api/sources') return await handleSources(req, res);
    if (p === '/api/search') return await handleSearch(req, res, url);
    if (p === '/api/url') return await handleUrl(req, res, url);
    if (p === '/api/smart-url') return await handleSmartUrl(req, res, url);
    if (p === '/api/stream') return await handleStream(req, res, url);
    if (p === '/api/download') return await handleStream(req, res, url);
    if (p === '/api/debug') return await handleDebug(req, res, url);

    return serveStatic(res, url.pathname);
  } catch (err) {
    console.error('[handler] 未捕获异常:', err && err.stack ? err.stack : err);
    if (!res.headersSent) {
      fail(res, 500, `服务内部错误：${err && err.message ? err.message : err}`);
    } else {
      try { res.end(); } catch { /* 已断开 */ }
    }
  }
});

server.on('clientError', (err, socket) => {
  if (socket && socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\r\ncontent-type: application/json; charset=utf-8\r\n\r\n{"ok":false,"error":"bad request"}');
  }
});

process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException:', err && err.stack ? err.stack : err);
});
process.on('unhandledRejection', (err) => {
  console.error('[process] unhandledRejection:', err && err.stack ? err.stack : err);
});

server.listen(PORT, HOST, () => {
  console.log('==================================================');
  console.log(`  音乐解锁网页已启动： http://${HOST}:${PORT}/`);
  console.log(`  版本： ${VERSION}   健康检查： http://${HOST}:${PORT}/healthz`);
  console.log(`  监听来源： ${HOST_RAW ? `HOST=${HOST_RAW}（显式指定）` : (ON_CLOUD ? `平台变量 ${PLATFORM_FLAGS.join(',')} → 自动 0.0.0.0` : '默认 127.0.0.1')}`);
  console.log(`  超时： resolve=${RESOLVE_TIMEOUT}ms upstream=${HEAD_TIMEOUT}ms`);
  console.log(`  工作目录： ${PROJECT_DIR}`);
  console.log(`  音源目录： ${SOURCE_DIR}`);
  for (const def of SOURCE_DEFS) {
    const entry = loadSource(def);
    console.log(`  - ${def.code.padEnd(8)} ${entry.available ? '可用' : '缺失'}  ${entry.available ? entry.label : entry.reason}`);
  }
  console.log('  按 Ctrl+C 停止');
  console.log('==================================================');
});

function shutdown(sig) {
  console.log(`\n[server] 收到 ${sig}，正在关闭...`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
