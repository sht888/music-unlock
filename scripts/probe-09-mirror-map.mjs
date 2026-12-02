// 探针 09：vkeys.cn 音质映射 + 镜像扩充 + 503 抖动重试
import https from 'node:https';
import http from 'node:http';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000, maxBytes = 16384, redirects = 0 } = {}) {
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

async function validate(url) {
  const v = await req(url, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' }, timeout: 8000 });
  if (!v.ok) return 'NET_FAIL ' + v.err;
  const cr = v.headers['content-range'] || '';
  const total = (cr.match(/\/(\d+)/) || [])[1] || v.headers['content-length'];
  return `${v.status} ct=${v.headers['content-type']} total=${total} head=${v.body.slice(0, 4).toString('hex')}`;
}

const PAID = { mid: '001nnncU0VsH5O', id: 300099641, name: '天空之城' };

// ---------- A. vkeys.cn quality 映射 ----------
console.log('=== A. vkeys.cn quality 参数映射（天空之城）===');
for (const q of [1, 2, 3, 4, 5, 6, 7, 8]) {
  const r = await req(`https://api.vkeys.cn/v2/music/tencent?id=${PAID.id}&quality=${q}`, { headers: { 'User-Agent': UA }, timeout: 8000 });
  if (!r.ok) { console.log(` q=${q}  NET_FAIL ${r.err}`); continue; }
  let j = null; try { j = JSON.parse(r.body.toString('utf8')); } catch {}
  if (j?.code !== 200) { console.log(` q=${q}  code=${j?.code} msg=${j?.message}`); continue; }
  const d = j.data;
  console.log(` q=${q}  kbps=${d.kbps} size=${d.size} quality=${d.quality} url=${String(d.url).slice(0, 78)}`);
  console.log(`        -> ${await validate(d.url)}`);
}

// ---------- B. 503 抖动重试 ----------
console.log('\n=== B. 发如雪 503 是否抖动（连续 4 次）===');
for (let i = 1; i <= 4; i++) {
  const r = await req('https://api.vkeys.cn/v2/music/tencent?id=200448993', { headers: { 'User-Agent': UA }, timeout: 8000 });
  let j = null; try { j = JSON.parse(r.body?.toString('utf8') || '{}'); } catch {}
  console.log(` #${i} code=${j?.code} msg=${j?.message} url=${j?.data?.url ? String(j.data.url).slice(0, 70) : '-'}`);
  await new Promise(r2 => setTimeout(r2, 600));
}

// ---------- C. 镜像扩充 ----------
console.log('\n=== C. 镜像扩充探测（付费曲）===');
const extra = [
  ['gdstudio-qq', `https://music-api.gdstudio.xyz/api.php?types=url&source=qq&id=${PAID.mid}&br=320`],
  ['gdstudio-tencent', `https://music-api.gdstudio.xyz/api.php?types=url&source=tencent&id=${PAID.id}&br=320`],
  ['gdstudio-search', `https://music-api.gdstudio.xyz/api.php?types=search&source=tencent&name=${encodeURIComponent('天空之城')}&count=3&pages=1`],
  ['cyapi', `https://cyapi.top/api/qqmusic?mid=${PAID.mid}`],
  ['lolimi-qqdg', `https://api.lolimi.cn/API/qqdg/?mid=${PAID.mid}`],
  ['dujin', `https://api.dujin.org/qqmusic/?mid=${PAID.mid}`],
  ['jsososo', `https://api.qq.jsososo.com/song/urls?id=${PAID.mid}`],
  ['vkeys-search', `https://api.vkeys.cn/v2/music/tencent?word=${encodeURIComponent('天空之城')}`],
];
for (const [tag, url] of extra) {
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' }, redirects: 2, timeout: 8000 });
  if (!r.ok) { console.log(` ${tag.padEnd(16)} NET_FAIL ${r.err}`); continue; }
  const ct = String(r.headers['content-type'] || '');
  const t = r.body.toString('utf8').replace(/\s+/g, ' ');
  console.log(` ${tag.padEnd(16)} ${r.status} ct=${ct.slice(0, 20)} len=${r.total} ${t.slice(0, 150)}`);
}

// ---------- D. 免费曲走 vkeys.cn 是否通 ----------
console.log('\n=== D. 免费曲 vkeys.cn（数字 id）===');
for (const [name, id] of [['梦中的婚礼', 285428678], ['千与千寻', 281036566], ['Kiss the Rain', 106516916]]) {
  const r = await req(`https://api.vkeys.cn/v2/music/tencent?id=${id}`, { headers: { 'User-Agent': UA }, timeout: 8000 });
  let j = null; try { j = JSON.parse(r.body?.toString('utf8') || '{}'); } catch {}
  console.log(` ${name.padEnd(14)} code=${j?.code} kbps=${j?.data?.kbps} url=${j?.data?.url ? 'YES' : 'NO'} ${String(j?.message || '')}`);
  if (j?.data?.url) console.log(`    -> ${await validate(j.data.url)}`);
}
