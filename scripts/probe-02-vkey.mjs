// 探针 02：vkey 换取 + CDN 直链真实性（Content-Type / Length / 首字节）
import https from 'node:https';
import http from 'node:http';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, err: 'BAD_URL ' + e.message }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method, headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => { if (Buffer.concat(chunks).length < 4096) chunks.push(c); });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ ok: true, status: res.statusCode, headers: res.headers, body: buf, ms: Date.now() - t0 });
      });
    });
    r.setTimeout(timeout, () => { r.destroy(new Error('TIMEOUT')); });
    r.on('error', (e) => resolve({ ok: false, err: e.code || e.message, ms: Date.now() - t0 }));
    if (body) r.write(body);
    r.end();
  });
}

const mid = process.argv[2] || '0027oMO61wWi55'; // 发如雪（付费）
const guid = process.argv[3] || '10000';

// ---- A. 基础 vkey（无 cookie）----
const bodyObj = {
  req_0: {
    module: 'vkey.GetVkeyServer', method: 'CgiGetVkey',
    param: { guid, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' },
  },
  comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
};
const body = JSON.stringify(bodyObj);
console.log('=== A. vkey 无 cookie ===');
console.log('[REQ_BODY]', body);
const a = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', {
  method: 'POST',
  headers: {
    'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  },
  body,
});
console.log('[STATUS]', a.status, '[MS]', a.ms, '[LEN]', a.body?.length);
const aTxt = a.body?.toString('utf8') || '';
console.log('[RAW]', aTxt.slice(0, 1200));
let aJ = null;
try { aJ = JSON.parse(aTxt); } catch {}
if (aJ) {
  const d = aJ?.req_0?.data;
  console.log('[code]', aJ.code, '[req_0.code]', aJ.req_0?.code);
  console.log('[sip]', JSON.stringify(d?.sip));
  console.log('[midurlinfo]', JSON.stringify(d?.midurlinfo, null, 1));
  console.log('[keys]', d ? Object.keys(d) : null);
  const purl = d?.midurlinfo?.[0]?.purl;
  console.log('[purl]', JSON.stringify(purl), '[len]', purl ? purl.length : 0);
}

// ---- B. 拼 CDN 文件名试探（付费曲关键一步）----
const prefixes = [
  'https://ws.stream.qqmusic.qq.com/',
  'https://isure.stream.qqmusic.qq.com/',
  'http://dl.stream.qqmusic.qq.com/',
  'http://aqqmusic.tc.qq.com/',
];
const files = {
  '128k-mp3': `M500${mid}${mid}.mp3`,
  '320k-mp3': `M800${mid}${mid}.mp3`,
  'flac':     `F000${mid}${mid}.flac`,
  'ape':      `A000${mid}${mid}.ape`,
  'm4a-192k': `C400${mid}${mid}.m4a`,
};
console.log('\n=== B. CDN 文件名猜测（无 vkey）===');
for (const [lvl, fn] of Object.entries(files)) {
  for (const p of prefixes) {
    const url = p + fn;
    const r = await req(url, {
      headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' },
    });
    if (!r.ok) { console.log(`${lvl.padEnd(9)} ${p.padEnd(42)} ERR=${r.err}`); continue; }
    const head = r.body.slice(0, 4).toString('hex');
    const ascii = r.body.slice(0, 4).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
    console.log(`${lvl.padEnd(9)} ${p.padEnd(42)} ${r.status} len=${String(r.headers['content-length'] || '-').padEnd(9)} ct=${String(r.headers['content-type'] || '-').padEnd(24)} cr=${r.headers['content-range'] || '-'} head=${head}/${ascii}`);
  }
}

// ---- C. 免费曲对照（验证 B 的方法本身有效）----
console.log('\n=== C. 免费曲对照 mid=0039MnYb0qxYhV (晴天) ===');
const freeMid = '0039MnYb0qxYhV';
const body2 = JSON.stringify({ ...bodyObj, req_0: { ...bodyObj.req_0, param: { ...bodyObj.req_0.param, songmid: [freeMid] } } });
const c = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', {
  method: 'POST',
  headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body2) },
  body: body2,
});
const cJ = JSON.parse(c.body.toString('utf8'));
console.log('[free purl]', JSON.stringify(cJ?.req_0?.data?.midurlinfo?.[0]?.purl));
console.log('[free sip]', JSON.stringify(cJ?.req_0?.data?.sip?.[0]));
const cJ2 = JSON.stringify(cJ?.req_0?.data?.midurlinfo?.[0], null, 1);
console.log('[free midurlinfo]', cJ2);
