// 探针 10：vkeys.cn 付费曲覆盖率 + 残余镜像 + 高音质档位
import https from 'node:https';
import http from 'node:http';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000, maxBytes = 32768, redirects = 0 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u; try { u = new URL(url); } catch { return resolve({ ok: false, err: 'BAD_URL' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + u.search, method, headers }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (chunks.length < 64) chunks.push(c); });
      res.on('end', async () => {
        const out = { ok: true, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), total: n, ms: Date.now() - t0 };
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && redirects > 0 && res.headers.location) {
          const r2 = await req(new URL(res.headers.location, url).toString(), { method, headers, body, timeout, maxBytes, redirects: redirects - 1 });
          return resolve(r2);
        }
        resolve(out);
      });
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
  try { return JSON.parse(r.body.toString('utf8'))?.data?.song?.list || []; } catch { return []; }
}

// ---------- A. 付费曲覆盖率 ----------
console.log('=== A. vkeys.cn 付费曲覆盖率（14 首）===');
const pool = new Map();
for (const kw of ['天空之城', '周杰伦', 'Taylor Swift', '米津玄師', '陈奕迅']) {
  for (const s of await search(kw)) {
    if (s.pay?.pay_play === 1 && !pool.has(s.mid)) {
      pool.set(s.mid, { mid: s.mid, id: s.id, name: s.name, artist: (s.singer || []).map(x => x.name).join('/') });
    }
  }
}
const targets = [...pool.values()].slice(0, 14);
let okCount = 0;
const okList = [];
for (const t of targets) {
  const r = await req(`https://api.vkeys.cn/v2/music/tencent?id=${t.id}`, { headers: { 'User-Agent': UA }, timeout: 8000 });
  let j = null; try { j = JSON.parse(r.body?.toString('utf8') || '{}'); } catch {}
  const got = j?.code === 200 && j?.data?.url;
  if (got) {
    okCount++;
    okList.push({ ...t, url: j.data.url, kbps: j.data.kbps, quality: j.data.quality, size: j.data.size });
    console.log(` OK   ${t.name.slice(0, 18).padEnd(20)} id=${t.id} ${j.data.kbps} ${j.data.quality} size=${j.data.size}`);
    console.log(`      ${String(j.data.url).slice(0, 100)}`);
  } else {
    console.log(` FAIL ${t.name.slice(0, 18).padEnd(20)} id=${t.id} code=${j?.code} msg=${j?.message}`);
  }
  await new Promise(r2 => setTimeout(r2, 250));
}
console.log(`[覆盖率] ${okCount}/${targets.length}`);

// 验证 OK 的直链真能播
console.log('\n[直链验证]');
for (const t of okList) {
  const v = await req(t.url, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
  const cr = v.headers?.['content-range'] || '';
  const total = (cr.match(/\/(\d+)/) || [])[1] || v.headers?.['content-length'];
  console.log(` ${t.name.slice(0, 18).padEnd(20)} ${v.ok ? v.status + ' ct=' + v.headers['content-type'] + ' total=' + total + ' head=' + v.body.slice(0, 4).toString('hex') : 'FAIL ' + v.err}`);
}

// ---------- B. 高音质档位（quality > 8）----------
console.log('\n=== B. quality 9-14 是否更高 ===');
const probe = okList[0] || { id: 300099641 };
for (const q of [9, 10, 11, 12, 13, 14]) {
  const r = await req(`https://api.vkeys.cn/v2/music/tencent?id=${probe.id}&quality=${q}`, { headers: { 'User-Agent': UA } });
  let j = null; try { j = JSON.parse(r.body?.toString('utf8') || '{}'); } catch {}
  console.log(` q=${q} code=${j?.code} kbps=${j?.data?.kbps} quality=${j?.data?.quality} url=${String(j?.data?.url || '-').slice(0, 70)}`);
}

// ---------- C. 残余镜像 ----------
console.log('\n=== C. 残余镜像 ===');
const mids = targets.slice(0, 2);
const more = [
  ['heheda', (t) => `https://music-api.heheda.top/api.php?types=url&source=tencent&id=${t.mid}&br=320`],
  ['cenguigui', (t) => `https://api.cenguigui.cn/api/qqmusic/?mid=${t.mid}&type=json`],
  ['kxzjoker', (t) => `https://api.kxzjoker.cn/api/qqmusic?mid=${t.mid}`],
  ['yimian', (t) => `https://api.yimian.xyz/msc?type=qq&id=${t.mid}`],
  ['liu17', (t) => `https://api.liu17.com/API/qqmusic/?mid=${t.mid}`],
  ['vkeys-q-default', (t) => `https://api.vkeys.cn/v2/music/tencent?id=${t.id}`],
];
for (const t of mids) {
  console.log(`-- ${t.name} ${t.mid} id=${t.id}`);
  for (const [tag, mk] of more) {
    const r = await req(mk(t), { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' }, redirects: 2, timeout: 8000 });
    if (!r.ok) { console.log(`   ${tag.padEnd(15)} NET_FAIL ${r.err}`); continue; }
    const ct = String(r.headers['content-type'] || '');
    const txt = r.body.toString('utf8').replace(/\s+/g, ' ');
    console.log(`   ${tag.padEnd(15)} ${r.status} ct=${ct.slice(0, 18)} len=${r.total} ${txt.slice(0, 110)}`);
  }
}
