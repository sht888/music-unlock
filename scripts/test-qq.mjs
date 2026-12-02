/**
 * QQ 音乐适配器自测
 *   node scripts/test-qq.mjs
 * 覆盖：3 个关键词搜索 → 付费曲 320k(M800) / flac(F000) 两档解析 → Range 验字节 → 样例表
 */
import { createRequire } from 'node:module';
import https from 'node:https';
import http from 'node:http';

const require = createRequire(import.meta.url);
const qq = require('../server/sources/qq.js');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function rangeProbe(url, timeout = 8000) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve({ ok: false, err: 'BAD_URL' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', Referer: 'https://y.qq.com/' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => { if (chunks.length < 4) chunks.push(c); });
      res.on('end', () => resolve({
        ok: true,
        status: res.statusCode,
        contentType: String(res.headers['content-type'] || ''),
        contentLength: String(res.headers['content-length'] || ''),
        contentRange: String(res.headers['content-range'] || ''),
        head: Buffer.concat(chunks).slice(0, 4),
      }));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('TIMEOUT')));
    r.on('error', (e) => resolve({ ok: false, err: e.code || e.message }));
    r.end();
  });
}

function hex4(buf) { return buf && buf.length ? buf.toString('hex') : '-'; }
function ascii4(buf) { return buf && buf.length ? buf.toString('latin1').replace(/[^\x20-\x7e]/g, '.') : '-'; }
function totalFromRange(cr, cl) {
  const m = String(cr).match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]);
  const n = Number(cl);
  return Number.isFinite(n) ? n : 0;
}

const memberOn = !!(process.env.QQ_UIN && process.env.QQ_KEY);
console.log('='.repeat(96));
console.log('QQ 音乐适配器自测');
console.log(`环境: node ${process.version}  会员cookie: ${memberOn ? '已注入 QQ_UIN=' + process.env.QQ_UIN : '未注入（走匿名通道）'}`);
console.log('='.repeat(96));

/* ───────────── 阶段 1：三个关键词搜索 ───────────── */
const KEYWORDS = [
  ['华语流行', '周杰伦'],
  ['欧美', 'Taylor Swift'],
  ['日文', '米津玄師'],
];

const searchReport = [];
const paidPool = [];

for (const [tag, kw] of KEYWORDS) {
  const t0 = Date.now();
  let list = [];
  try {
    list = await qq.search(kw, { limit: 30 });
  } catch (e) {
    console.log(`[搜索] ${tag} "${kw}" 异常: ${e.message}`);
  }
  const paid = list.filter((x) => x.vip || x.fee === 'paid');
  const free = list.filter((x) => !x.vip && x.fee !== 'paid');
  searchReport.push({ tag, kw, total: list.length, paid: paid.length, free: free.length, ms: Date.now() - t0 });
  console.log(`\n[搜索] ${tag} 关键词="${kw}"  命中 ${list.length} 首 (付费 ${paid.length} / 免费 ${free.length})  ${Date.now() - t0}ms`);
  for (const s of list.slice(0, 3)) {
    console.log(`   - ${s.name}  | ${s.artists.join('/')}  | ${s.album}  | ${(s.duration / 1000).toFixed(0)}s | fee=${s.fee} vip=${s.vip} | mid=${s.id} id=${s.songId}`);
  }
  for (const s of paid.slice(0, 6)) paidPool.push({ ...s, fromKw: tag });
}

/* ───────────── 阶段 2：付费曲 320k / flac 两档解析 ───────────── */
console.log('\n' + '='.repeat(96));
console.log('阶段 2：付费曲 320k(M800) 与 flac(F000) 解析');
console.log('='.repeat(96));

const seen = new Set();
const targets = paidPool.filter((x) => (seen.has(x.id) ? false : (seen.add(x.id), true))).slice(0, 8);
if (!targets.length) console.log('[警告] 未找到付费曲目，改用全部搜索结果前几首');
const finalTargets = targets.length ? targets : paidPool.slice(0, 4);

const rows = [];
for (const t of finalTargets) {
  console.log(`\n── ${t.name} | ${t.artists.join('/')} | mid=${t.id} id=${t.songId} fee=${t.fee}`);
  for (const level of ['320k', 'flac']) {
    const t0 = Date.now();
    let r;
    try {
      r = await qq.resolve(t, level);
    } catch (e) {
      console.log(`   [${level.padEnd(4)}] 抛异常: ${e.message}`);
      rows.push({ name: t.name, mid: t.id, level, size: 0, via: 'EXCEPTION', ok: false });
      continue;
    }
    const ms = Date.now() - t0;
    if (!r.url) {
      console.log(`   [${level.padEnd(4)}] ✗ 无直链  ${ms}ms  note=${String(r.note).slice(0, 150)}`);
      rows.push({ name: t.name, mid: t.id, level, size: 0, via: 'FAIL', ok: false, note: r.note });
      continue;
    }
    const p = await rangeProbe(r.url);
    const total = p.ok ? totalFromRange(p.contentRange, p.contentLength) : 0;
    const pass = p.ok && (p.status === 200 || p.status === 206) && /audio|octet|video/.test(p.contentType) && total > 100000;
    const downgraded = r.level !== level;
    console.log(`   [${level.padEnd(4)}] ${pass ? '✓' : '✗'} via=${r.via} 实际档位=${r.level}${r.preview ? ' (试听片段!)' : ''}${downgraded ? ' ←降级' : ''} br=${r.br} type=${r.type} size=${r.size}`);
    console.log(`          Range: status=${p.ok ? p.status : 'ERR ' + p.err} CT=${p.contentType} CL=${p.contentLength} CR=${p.contentRange || '-'}`);
    console.log(`          首4字节: ${hex4(p.head)} (${ascii4(p.head)})  实际总字节=${total}`);
    console.log(`          URL=${String(r.url).slice(0, 130)}`);
    console.log(`          note=${String(r.note).slice(0, 170)}`);
    rows.push({ name: t.name, mid: t.id, want: level, level: r.level, size: total || r.size, via: r.via, ok: pass, br: r.br, type: r.type, preview: !!r.preview });
  }
}

/* ───────────── 阶段 3：免费曲对照（128k 通道）───────────── */
console.log('\n' + '='.repeat(96));
console.log('阶段 3：免费曲对照（验证匿名 vkey 基础通道）');
console.log('='.repeat(96));
const freeList = (await qq.search('纯音乐 钢琴', { limit: 30 })).filter((x) => !x.vip && x.fee !== 'paid').slice(0, 3);
for (const t of freeList) {
  const r = await qq.resolve(t, '128k');
  const p = r.url ? await rangeProbe(r.url) : null;
  const total = p && p.ok ? totalFromRange(p.contentRange, p.contentLength) : 0;
  console.log(` ${t.name.padEnd(14)} mid=${t.id} via=${r.via} size=${total || r.size} type=${r.type} ${r.url ? (p && p.ok ? p.status + ' ' + hex4(p.head) : 'RANGE_FAIL') : '✗ ' + String(r.note).slice(0, 90)}`);
  if (r.url && total > 100000) rows.push({ name: t.name, mid: t.id, want: '128k', level: r.level, size: total, via: r.via, ok: true, br: r.br, type: r.type, preview: !!r.preview });
}

/* ───────────── 阶段 4：成功样例表 ───────────── */
console.log('\n' + '='.repeat(96));
console.log('成功样例表');
console.log('='.repeat(96));
const okRows = rows.filter((r) => r.ok);
if (!okRows.length) {
  console.log('本次无成功样例（见下方失败明细）');
} else {
  const pad = (s, n) => { const w = (x) => [...String(x)].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0); let o = String(s); while (w(o) < n) o += ' '; return o; };
  console.log(pad('歌名', 22) + pad('mid', 16) + pad('请求档', 8) + pad('实际档', 9) + pad('字节数', 11) + pad('br', 6) + pad('type', 7) + 'via');
  console.log('-'.repeat(110));
  for (const r of okRows) {
    const mark = r.preview ? ' ⚠试听' : '';
    console.log(pad(r.name.slice(0, 10), 22) + pad(r.mid, 16) + pad(r.want, 8) + pad(String(r.level) + mark, 9 + (mark ? 4 : 0)) + pad(String(r.size), 11) + pad(String(r.br || '-'), 6) + pad(String(r.type || '-'), 7) + r.via);
  }
  const real = okRows.filter((r) => !r.preview);
  console.log('-'.repeat(110));
  console.log(`完整曲目 ${real.length} 条 / 试听片段 ${okRows.length - real.length} 条`);
}

const failRows = rows.filter((r) => !r.ok);
if (failRows.length) {
  console.log('\n失败明细');
  console.log('-'.repeat(96));
  for (const r of failRows) {
    console.log(` ${r.name.slice(0, 12).padEnd(14)} ${r.mid.padEnd(16)} ${r.level.padEnd(7)} ${String(r.via).padEnd(16)} ${String(r.note || '').slice(0, 120)}`);
  }
}

/* ───────────── 阶段 5：通道汇总 ───────────── */
console.log('\n' + '='.repeat(96));
const byVia = {};
for (const r of okRows) byVia[r.via] = (byVia[r.via] || 0) + 1;
console.log('通道命中统计:', JSON.stringify(byVia, null, 0) || '{}');
console.log(`搜索: ${searchReport.map((s) => `${s.tag}=${s.total}`).join(' / ')}`);
console.log(`解析: 尝试 ${rows.length} 次，成功 ${okRows.length} 次，失败 ${failRows.length} 次`);
console.log('='.repeat(96));
