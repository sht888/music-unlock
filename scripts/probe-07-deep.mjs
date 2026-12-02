// 探针 07：vkeys.cn 付费曲完整返回 + 重定向跟随 + filemid 音质试探 + 真实文件大小
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const guid = Array.from({ length: 38 }, () => crypto.randomInt(0, 10)).join('');

function req(url, { method = 'GET', headers = {}, body = null, timeout = 8000, maxBytes = 8192, redirects = 0 } = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let u; try { u = new URL(url); } catch { return resolve({ ok: false, err: 'BAD_URL' }); }
    const mod = u.protocol === 'http:' ? http : https;
    const r = mod.request({ hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: u.pathname + u.search, method, headers }, async (res) => {
      const chunks = []; let n = 0;
      res.on('data', (c) => { n += c.length; if (chunks.length < 64) chunks.push(c); });
      res.on('end', async () => {
        const out = { ok: true, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), total: n, ms: Date.now() - t0 };
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && redirects > 0 && res.headers.location) {
          const next = new URL(res.headers.location, url).toString();
          const r2 = await req(next, { method, headers, body, timeout, maxBytes, redirects: redirects - 1 });
          r2.hops = (out.hops || 0) + 1; r2.finalUrl = next;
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
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/portal/search.html' } });
  try { return JSON.parse(r.body.toString('utf8'))?.data?.song?.list || []; } catch { return []; }
}

// ---------- A. vkeys.cn 付费曲完整返回 ----------
console.log('=== A. vkeys.cn 付费曲完整返回 ===');
const paidId = 300099641, paidMid = '001nnncU0VsH5O';
const a = await req(`https://api.vkeys.cn/v2/music/tencent?id=${paidId}`, { headers: { 'User-Agent': UA } });
const aTxt = a.body.toString('utf8');
console.log('[status]', a.status, '[len]', a.total);
console.log(aTxt);
let aJ = null; try { aJ = JSON.parse(aTxt); } catch {}
if (aJ?.data) {
  const urlField = aJ.data.url;
  console.log('\n[url field]', urlField);
  if (urlField) {
    const v = await req(urlField, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
    console.log('[VALIDATE]', v.ok ? `${v.status} ct=${v.headers['content-type']} cl=${v.headers['content-length']} cr=${v.headers['content-range']} head=${v.body.slice(0,4).toString('hex')}` : 'NET_FAIL ' + v.err);
  }
}

// ---------- B. injahow 跟随重定向 ----------
console.log('\n=== B. injahow 跟随重定向 ===');
for (const [tag, url] of [
  ['free', `https://api.injahow.cn/meting/?type=url&id=${'0010rM5F15MXv1'}&server=tencent`],
  ['paid', `https://api.injahow.cn/meting/?type=url&id=${paidMid}&server=tencent`],
]) {
  const r = await req(url, { headers: { 'User-Agent': UA }, redirects: 3 });
  console.log(`[${tag}] ${r.ok ? r.status : 'FAIL ' + r.err} hops=${r.hops || 0} ct=${r.headers?.['content-type']} len=${r.total} finalUrl=${(r.finalUrl || url).slice(0, 160)}`);
  if (r.ok && r.total > 0) console.log('   body:', r.body.toString('utf8').slice(0, 300));
}

// ---------- C. 免费曲 filemid 音质试探 ----------
console.log('\n=== C. 免费曲：用 filemid 请求 M800/F000/M500单 ===');
const freeMid = '0010rM5F15MXv1';
// 先拿 filemid
async function vk(mid, filenames) {
  const p = {
    req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid, songmid: filenames.map(() => mid), filename: filenames, songtype: filenames.map(() => 0), uin: '0', loginflag: 1, platform: '20' } },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  };
  const body = JSON.stringify(p);
  const r = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    body, maxBytes: 65536,
  });
  const j = JSON.parse(r.body.toString('utf8'));
  return { sip: j?.req_0?.data?.sip?.[0], infos: j?.req_0?.data?.midurlinfo || [] };
}
const v1 = await vk(freeMid, [`M500${freeMid}${freeMid}.mp3`]);
const fm = v1.infos?.[0]?.mid;
console.log('[filemid discovered]', fm);
if (fm) {
  const tries = [`M800${fm}.mp3`, `M800${fm}${fm}.mp3`, `F000${fm}.flac`, `F000${fm}${fm}.flac`, `M500${fm}.mp3`, `C400${fm}.m4a`];
  const v2 = await vk(freeMid, tries);
  v2.infos.forEach((mi, i) => {
    console.log(` ${tries[i].padEnd(34)} result=${String(mi.result).padEnd(8)} purl=${mi.purl ? 'YES' : 'NO '} fn=${mi.filename} mid=${mi.mid}`);
    if (mi.purl) console.log(`    => ${v2.sip}${mi.purl.slice(0, 90)}`);
  });
  // 验证能播 + 真实大小
  console.log('\n[play validate]');
  for (const mi of v2.infos) {
    if (!mi.purl) continue;
    const u = v2.sip + mi.purl;
    const head = await req(u, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' } });
    const full = await req(u, { method: 'HEAD', headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
    console.log(` ${mi.filename.padEnd(38)} Rng=${head.ok ? head.status : 'FAIL'} head=${head.body?.slice(0,4).toString('hex')} | HEAD=${full.ok ? full.status + ' cl=' + (full.headers['content-length'] || '-') + ' ct=' + full.headers['content-type'] : 'FAIL'}`);
  }
}

// ---------- D. 付费曲：换多首找是否有个别匿名可用 ----------
console.log('\n=== D. 付费曲批量匿名试探（找例外）===');
const paidList = [];
for (const kw of ['天空之城', '周杰伦', '欧美 流行']) {
  for (const s of await search(kw)) {
    if (s.pay?.pay_play === 1 && paidList.length < 10) paidList.push({ mid: s.mid, name: s.name, id: s.id });
  }
}
for (const s of paidList) {
  const v = await vk(s.mid, [`M500${s.mid}${s.mid}.mp3`, `C400${s.mid}.m4a`]);
  const r0 = v.infos?.[0], r1 = v.infos?.[1];
  console.log(` ${s.name.slice(0, 20).padEnd(22)} ${s.mid} mp3:${String(r0?.result).padEnd(8)}${r0?.purl ? 'PURL' : '-'}  m4a:${String(r1?.result).padEnd(8)}${r1?.purl ? 'PURL' : '-'}`);
}
