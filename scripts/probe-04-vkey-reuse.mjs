// 探针 04：vkey 复用测试 + 带 vkey 的 CDN 文件名猜测
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000, maxBytes = 4096 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, err: 'BAD_URL ' + e.message }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search, method, headers,
    }, (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (n <= maxBytes * 4) chunks.push(c); });
      res.on('end', () => resolve({ ok: true, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), total: n, ms: Date.now() - t0 }));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('TIMEOUT')));
    r.on('error', (e) => resolve({ ok: false, err: e.code || e.message, ms: Date.now() - t0 }));
    if (body) r.write(body);
    r.end();
  });
}

const mid = process.argv[2] || '0039MnYb0qxYhV';
const guid = Array.from({ length: 38 }, () => crypto.randomInt(0, 10)).join('');

const payload = {
  req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
  comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
};
const body = JSON.stringify(payload);
const vres = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', {
  method: 'POST',
  headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  body, maxBytes: 65536,
});
const vj = JSON.parse(vres.body.toString('utf8'));
const d = vj.req_0.data;
const sip = d.sip?.[0] || 'http://aqqmusic.tc.qq.com/';
const tf = d.testfile2g || '';
const [tfPath, tfQuery] = tf.split('?');
const tfVkey = new URLSearchParams(tfQuery).get('vkey');
const tfGuid = new URLSearchParams(tfQuery).get('guid');
console.log('=== vkey 服务返回 ===');
console.log('[guid_used]', guid);
console.log('[sip]', sip);
console.log('[testfile2g]', tf);
console.log('[testfile2g.filename]', tfPath);
console.log('[testfile2g.vkey]', tfVkey?.slice(0, 40) + '... (len ' + tfVkey?.length + ')');
console.log('[testfile2g.guid]', tfGuid);
console.log('[msg]', d.msg, '[retcode]', d.retcode);

function stat(label, r) {
  if (!r.ok) { console.log(`${label.padEnd(46)} NET_FAIL ${r.err}`); return false; }
  const head = r.body.slice(0, 4).toString('hex');
  const ascii = r.body.slice(0, 4).toString('latin1').replace(/[^\x20-\x7e]/g, '.');
  const ok = r.status === 200 && /audio|octet/.test(String(r.headers['content-type'] || ''));
  console.log(`${label.padEnd(46)} ${r.status} ct=${String(r.headers['content-type'] || '-').padEnd(22)} cl=${String(r.headers['content-length'] || '-').padEnd(10)} head=${head}/${ascii}`);
  return ok;
}

console.log('\n=== A. 基线：直接用 testfile2g 的原样 URL（验证 vkey 本身有效）===');
{
  const r = await req(sip + tf, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
  stat('testfile2g 原样', r);
  console.log('   full-url =', sip + tf);
}

console.log('\n=== B. vkey 复用：同一 vkey 套到目标曲目的各音质文件名 ===');
const targets = {
  'M500双mid.mp3': `M500${mid}${mid}.mp3`,
  'M800双mid.mp3': `M800${mid}${mid}.mp3`,
  'C400单mid.m4a': `C400${mid}.m4a`,
  'C400双mid.m4a': `C400${mid}${mid}.m4a`,
  'F000双mid.flac': `F000${mid}${mid}.flac`,
};
const sips = Array.from(new Set([sip, 'https://ws.stream.qqmusic.qq.com/', 'https://isure.stream.qqmusic.qq.com/', 'http://dl.stream.qqmusic.qq.com/']));
for (const [lvl, fn] of Object.entries(targets)) {
  for (const s of sips) {
    const url = `${s}${fn}?guid=${tfGuid}&vkey=${tfVkey}&uin=&fromtag=3`;
    const r = await req(url, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
    stat(`${lvl} @ ${s.replace(/^https?:\/\//, '').slice(0, 26)}`, r);
  }
}

console.log('\n=== C. 无 vkey 对照（确认 403 判定基线）===');
for (const [lvl, fn] of Object.entries(targets)) {
  const r = await req(`https://ws.stream.qqmusic.qq.com/${fn}`, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
  stat(`${lvl} no-vkey`, r);
}
