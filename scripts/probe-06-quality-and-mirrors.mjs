// 探针 06：多音质 filename 请求 + 数字 songid + 镜像修正 + 付费曲 CDN 可读性
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const guid = Array.from({ length: 38 }, () => crypto.randomInt(0, 10)).join('');

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u; try { u = new URL(url); } catch { return resolve({ ok: false, err: 'BAD_URL' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + u.search, method, headers }, (res) => {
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
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/portal/search.html' } });
  if (!r.ok) return [];
  try { return JSON.parse(r.body.toString('utf8'))?.data?.song?.list || []; } catch { return []; }
}

// 收集免费/付费样本（带数字 id）
const pool = new Map();
for (const kw of ['纯音乐 钢琴', '免费 轻音乐', 'Canon Pachelbel', '天空之城', '周杰伦']) {
  for (const s of await search(kw)) {
    pool.set(s.mid, {
      mid: s.mid, id: s.id, name: s.name, pay_play: s.pay?.pay_play, price: s.pay?.price_track,
      artists: (s.singer || []).map(x => x.name).join('/'), interval: s.interval,
      albummid: s.album?.mid,
    });
  }
}
const all = [...pool.values()];
const free = all.filter(x => x.pay_play === 0 && x.price === 0);
const paid = all.filter(x => x.pay_play === 1);
console.log(`[pool] ${all.length} free=${free.length} paid=${paid.length}`);
console.log('[free ids]', JSON.stringify(free.slice(0, 4), null, 1));
console.log('[paid ids]', JSON.stringify(paid.slice(0, 3), null, 1));

async function vkeyMulti(mid) {
  // 一次请求 5 个 filename 变体
  const variants = [
    ['m4a-C400单', `C400${mid}.m4a`],
    ['mp3-M500双', `M500${mid}${mid}.mp3`],
    ['mp3-M800双', `M800${mid}${mid}.mp3`],
    ['flac-F000双', `F000${mid}${mid}.flac`],
    ['ape-A000双', `A000${mid}${mid}.ape`],
  ];
  const p = {
    req_0: {
      module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
      param: {
        guid, songmid: variants.map(() => mid), filename: variants.map(v => v[1]),
        songtype: variants.map(() => 0), uin: '0', loginflag: 1, platform: '20',
      },
    },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  };
  const body = JSON.stringify(p);
  const r = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    body,
  });
  if (!r.ok) return { net: r.err };
  const j = JSON.parse(r.body.toString('utf8'));
  const infos = j?.req_0?.data?.midurlinfo || [];
  return { sip: j?.req_0?.data?.sip?.[0], infos, variants };
}

console.log('\n=== A. 免费曲：显式请求多音质 filename ===');
const freeTop = free.find(x => x.name === '梦中的婚礼') || free[0];
const vA = await vkeyMulti(freeTop.mid);
console.log(`[song] ${freeTop.name} mid=${freeTop.mid}`);
if (vA.infos) {
  vA.infos.forEach((mi, i) => {
    console.log(` ${(vA.variants[i]?.[0] || '?').padEnd(14)} req=${vA.variants[i]?.[1] || '?'}`.padEnd(60) + ` -> fn=${mi.filename} result=${mi.result} purl=${mi.purl ? 'YES(len ' + mi.purl.length + ')' : 'NO'}`);
    if (mi.purl) console.log(`   URL=${vA.sip}${mi.purl.slice(0, 100)}`);
  });
  // 验证每个拿到的 purl 是否真能播
  for (const mi of vA.infos) {
    if (!mi.purl) continue;
    const url = vA.sip + mi.purl;
    const r = await req(url, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
    console.log(`  [PLAY] ${mi.filename.padEnd(30)} ${r.ok ? r.status : 'FAIL ' + r.err} ct=${r.headers?.['content-type']} head=${r.body?.slice(0, 4).toString('hex')}`);
  }
}

console.log('\n=== B. 付费曲：同样显式请求（预期 104003）===');
const paidTop = paid.find(x => x.name === '天空之城') || paid[0];
const vB = await vkeyMulti(paidTop.mid);
console.log(`[song] ${paidTop.name} mid=${paidTop.mid}`);
if (vB.infos) vB.infos.forEach((mi, i) => {
  console.log(` ${(vB.variants[i]?.[0] || '?').padEnd(14)} -> fn=${mi.filename} result=${mi.result} purl=${mi.purl ? 'YES' : 'NO'} mid=${mi.mid}`);
});

console.log('\n=== C. 付费曲：用 return 的 file-mid 拼 CDN 无 vkey 试探（是否可直读）===');
const fileMid = vB.infos?.[0]?.mid;
console.log('[fileMid]', fileMid);
if (fileMid) {
  const cands = [
    `C400${fileMid}.m4a`, `M500${fileMid}${fileMid}.mp3`, `M800${fileMid}${fileMid}.mp3`,
    `F000${fileMid}${fileMid}.flac`,
  ];
  for (const fn of cands) {
    for (const s of ['https://ws.stream.qqmusic.qq.com/', 'http://dl.stream.qqmusic.qq.com/']) {
      const r = await req(s + fn, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
      console.log(`  ${fn.padEnd(34)} @${s.replace(/^https?:\/\//, '').slice(0, 18).padEnd(19)} ${r.ok ? r.status + ' cl=' + (r.headers['content-length'] || '-') : 'NET_FAIL'}`);
    }
  }
}

console.log('\n=== D. 镜像修正：用数字 songid ===');
const testTargets = [
  ['free', freeTop.name, freeTop.mid, freeTop.id],
  ['paid', paidTop.name, paidTop.mid, paidTop.id],
];
for (const [kind, name, mid, sid] of testTargets) {
  console.log(`-- ${kind} ${name} mid=${mid} id=${sid}`);
  const urls = [
    ['vkeys-id', `https://api.vkeys.cn/v2/music/tencent?id=${sid}`],
    ['vkeys-mid', `https://api.vkeys.cn/v2/music/tencent?id=${mid}`],
    ['injahow-id', `https://api.injahow.cn/meting/?type=url&id=${mid}&server=tencent`],
    ['injahow-txt', `https://api.injahow.cn/meting/?type=url&id=${mid}&server=tencent&format=text`],
    ['meting-official', `https://api.injahow.cn/meting/?server=tencent&type=url&id=${mid}`],
  ];
  for (const [tag, url] of urls) {
    const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
    if (!r.ok) { console.log(`   ${tag.padEnd(16)} NET_FAIL ${r.err}`); continue; }
    const txt = r.body.toString('utf8').replace(/\s+/g, ' ').slice(0, 220);
    console.log(`   ${tag.padEnd(16)} ${r.status} ct=${String(r.headers['content-type']).slice(0, 24).padEnd(25)} len=${String(r.total).padEnd(6)} ${txt}`);
  }
}
