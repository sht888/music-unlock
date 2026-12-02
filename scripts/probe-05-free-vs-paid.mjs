// 探针 05：免费曲 vs 付费曲 vkey 对照（决定性实验）+ 第三方镜像探测
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const guid = Array.from({ length: 38 }, () => crypto.randomInt(0, 10)).join('');

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000, maxBytes = 8192 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, err: 'BAD_URL' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method, headers,
    }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (chunks.length < 64) chunks.push(c); });
      res.on('end', () => resolve({ ok: true, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), total: n, ms: Date.now() - t0 }));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('TIMEOUT')));
    r.on('error', (e) => resolve({ ok: false, err: e.code || e.message, ms: Date.now() - t0 }));
    if (body) r.write(body);
    r.end();
  });
}

async function search(kw) {
  const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=1&n=30&w=${encodeURIComponent(kw)}&new_json=1&cr=1&g_tk=5381&t=0&flag_qc=0`;
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/portal/search.html' }, maxBytes: 262144 });
  if (!r.ok) return null;
  try { return JSON.parse(r.body.toString('utf8')); } catch { return null; }
}

// 挑免费曲：pay.pay_play === 0
const kws = ['纯音乐 钢琴', '免费 轻音乐', 'Canon Pachelbel', '大悲咒 佛教音乐'];
const pool = [];
for (const kw of kws) {
  const j = await search(kw);
  const list = j?.data?.song?.list || [];
  for (const s of list) {
    pool.push({
      mid: s.mid, name: s.name, pay_play: s.pay?.pay_play, pay_down: s.pay?.pay_down,
      price: s.pay?.price_track, interval: s.interval,
      artists: (s.singer || []).map(x => x.name).join('/'),
    });
  }
  console.log(`[search] "${kw}" -> ${list.length} 首`);
}
const uniq = [...new Map(pool.map(x => [x.mid, x])).values()];
console.log('[pool]', uniq.length);
const freeList = uniq.filter(x => x.pay_play === 0 && x.price === 0);
const paidList = uniq.filter(x => x.pay_play === 1);
console.log('[free candidates]', freeList.length, JSON.stringify(freeList.slice(0, 6)));
console.log('[paid candidates]', paidList.length, JSON.stringify(paidList.slice(0, 3)));

async function vkeyFor(mid) {
  const p = {
    req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  };
  const body = JSON.stringify(p);
  const r = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    body, maxBytes: 65536,
  });
  if (!r.ok) return { net: r.err };
  const j = JSON.parse(r.body.toString('utf8'));
  const mi = j?.req_0?.data?.midurlinfo?.[0] || {};
  return { purl: mi.purl, result: mi.result, filename: mi.filename, mid: mi.mid, sip: j?.req_0?.data?.sip?.[0], vkey: mi.vkey, raw: j };
}

console.log('\n=== 免费曲 vkey ===');
const freeOk = [];
for (const s of freeList.slice(0, 8)) {
  const v = await vkeyFor(s.mid);
  console.log(`${s.name.slice(0, 18).padEnd(20)} ${s.mid} pay=${s.pay_play} -> purl=${JSON.stringify(v.purl)?.slice(0, 80)} result=${v.result} fn=${v.filename}`);
  if (v.purl) freeOk.push({ ...s, ...v });
}
console.log('[free purl got]', freeOk.length);

console.log('\n=== 付费曲 vkey ===');
for (const s of paidList.slice(0, 3)) {
  const v = await vkeyFor(s.mid);
  console.log(`${s.name.slice(0, 18).padEnd(20)} ${s.mid} pay=${s.pay_play} -> purl=${JSON.stringify(v.purl)?.slice(0, 80)} result=${v.result} fn=${v.filename}`);
}

// 若免费曲拿到 purl，验证直链可播
if (freeOk.length) {
  console.log('\n=== 免费曲 purl 直链验证 ===');
  for (const f of freeOk.slice(0, 3)) {
    const url = (f.sip || 'http://aqqmusic.tc.qq.com/') + f.purl;
    const r = await req(url, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
    console.log(`${f.name.slice(0, 18).padEnd(20)} ${r.ok ? r.status : 'NET_FAIL ' + r.err} ct=${r.headers?.['content-type']} cl=${r.headers?.['content-length']} head=${r.body?.slice(0, 4).toString('hex')} url=${url.slice(0, 110)}`);
  }
}

// 第三方镜像探测
console.log('\n=== 第三方镜像探测 ===');
const testMid = (paidList[0] || freeList[0] || {}).mid || '0027oMO61wWi55';
const mirrors = [
  ['injahow', `https://api.injahow.cn/meting/?type=url&id=${testMid}&server=tencent`],
  ['i-meto', `https://api.i-meto.com/meting/api?server=tencent&type=url&id=${testMid}`],
  ['vkeys', `https://api.vkeys.cn/v2/music/tencent?id=${testMid}`],
];
for (const [name, url] of mirrors) {
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
  if (!r.ok) { console.log(`${name.padEnd(10)} NET_FAIL ${r.err}`); continue; }
  console.log(`${name.padEnd(10)} ${r.status} ct=${r.headers['content-type']} len=${r.total} body=${r.body.toString('utf8').slice(0, 200)}`);
}
