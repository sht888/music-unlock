/**
 * 定向验证：付费曲经镜像通道拿到真实 320k / flac（不是试听片段）
 *   node scripts/test-qq-paid.mjs
 */
import { createRequire } from 'node:module';
import https from 'node:https';
import http from 'node:http';

const require = createRequire(import.meta.url);
const qq = require('../server/sources/qq.js');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function rangeProbe(url, timeout = 12000) {
  return new Promise((resolve) => {
    let u; try { u = new URL(url); } catch { return resolve({ ok: false, err: 'BAD_URL' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method: 'GET',
      headers: { 'User-Agent': UA, Range: 'bytes=0-3', Referer: 'https://y.qq.com/' },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => { if (chunks.length < 4) chunks.push(c); });
      res.on('end', () => resolve({
        ok: true, status: res.statusCode,
        type: String(res.headers['content-type'] || ''),
        len: String(res.headers['content-length'] || ''),
        range: String(res.headers['content-range'] || ''),
        head: Buffer.concat(chunks).slice(0, 4),
      }));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('TIMEOUT')));
    r.on('error', (e) => resolve({ ok: false, err: e.code || e.message }));
    r.end();
  });
}
const total = (cr, cl) => {
  const m = String(cr).match(/\/(\d+)\s*$/);
  if (m) return Number(m[1]);
  const n = Number(cl); return Number.isFinite(n) ? n : 0;
};

// 这些 mid 是实测 api.vkeys.cn 有完整音源的付费曲（见 notes-qq.md 覆盖率章节）
const CASES = [
  { name: '天空之城 (Live)', mid: '0017CNzV2j064M', songId: 107673567, fee: 'paid', vip: true, expect: ['320k', 'flac'] },
  { name: '天空之城 (钢琴版)', mid: '001nnncU0VsH5O', songId: 300099641, fee: 'paid', vip: true, expect: ['320k', 'flac', 'dolby'] },
];

console.log('='.repeat(104));
console.log('付费曲定向验证：请求 320k / flac，看是否拿到完整音源');
console.log('='.repeat(104));

const rows = [];
for (const c of CASES) {
  // 先用 search 校验 mid / 数字 id 与线上一致
  const found = await qq.search(c.name.replace(/\s*\(.*\)$/, ''), { limit: 30 });
  const hit = found.find((x) => x.id === c.mid);
  console.log(`\n── ${c.name}  mid=${c.mid}  songId=${c.songId}`);
  console.log(`   搜索校验: ${hit ? `命中 "${hit.name}" fee=${hit.fee} vip=${hit.vip} songId=${hit.songId}` : '搜索未命中（仍用已知 mid 继续）'}`);

  const track = hit || { id: c.mid, songId: c.songId, vip: true, fee: 'paid' };
  for (const lv of c.expect) {
    const t0 = Date.now();
    const r = await qq.resolve(track, lv);
    const ms = Date.now() - t0;
    if (!r.url) {
      console.log(`   [${lv.padEnd(5)}] ✗ 无直链 ${ms}ms  ${String(r.note).slice(0, 160)}`);
      rows.push({ name: c.name, mid: c.mid, lv, ok: false });
      continue;
    }
    const p = await rangeProbe(r.url);
    const size = p.ok ? total(p.range, p.len) : 0;
    const ok = p.ok && (p.status === 200 || p.status === 206) && /audio|octet|video/.test(p.type) && size > 100000 && !r.preview;
    console.log(`   [${lv.padEnd(5)}] ${ok ? '✓' : '✗'} via=${r.via} 实际档位=${r.level} preview=${r.preview} br=${r.br}kbps type=${r.type} ${ms}ms`);
    console.log(`           Range status=${p.ok ? p.status : 'ERR ' + p.err} CT=${p.type} CR=${p.range || '-'} 总字节=${size}`);
    console.log(`           首4字节=${p.head ? p.head.toString('hex') : '-'} (${p.head ? p.head.toString('latin1').replace(/[^\x20-\x7e]/g, '.') : '-'})`);
    console.log(`           ${String(r.url).slice(0, 150)}`);
    console.log(`           note=${String(r.note).slice(0, 150)}`);
    rows.push({ name: c.name, mid: c.mid, lv, real: r.level, br: r.br, size, via: r.via, ok, type: r.type });
  }
}

console.log('\n' + '='.repeat(104));
console.log('样例表（付费曲 / 完整音源）');
console.log('='.repeat(104));
const pad = (s, n) => { const w = (x) => [...String(x)].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 0); let o = String(s); while (w(o) < n) o += ' '; return o; };
console.log(pad('歌名', 22) + pad('mid', 16) + pad('请求', 7) + pad('实际', 7) + pad('字节数', 11) + pad('br', 6) + pad('type', 7) + 'via');
console.log('-'.repeat(104));
for (const r of rows) {
  if (!r.ok) { console.log(pad(r.name.slice(0, 10), 22) + pad(r.mid, 16) + pad(r.lv, 7) + 'FAILED'); continue; }
  console.log(pad(r.name.slice(0, 10), 22) + pad(r.mid, 16) + pad(r.lv, 7) + pad(r.real, 7) + pad(String(r.size), 11) + pad(String(r.br), 6) + pad(String(r.type), 7) + r.via);
}
console.log('='.repeat(104));
