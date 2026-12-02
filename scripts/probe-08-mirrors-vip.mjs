// 探针 08：镜像冗余矩阵 + 音质参数 + VIP cookie 通道实测
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const guid = Array.from({ length: 38 }, () => crypto.randomInt(0, 10)).join('');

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
          const next = new URL(res.headers.location, url).toString();
          const r2 = await req(next, { method, headers, body, timeout, maxBytes, redirects: redirects - 1 });
          r2.finalUrl = next; return resolve(r2);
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

const PAID = { mid: '001nnncU0VsH5O', id: 300099641, name: '天空之城' };
const PAID2 = { mid: '0027oMO61wWi55', id: 200448993, name: '发如雪' };

function looksAudio(r) {
  if (!r.ok) return false;
  const ct = String(r.headers['content-type'] || '');
  const cl = Number(r.headers['content-length'] || 0);
  const cr = r.headers['content-range'] || '';
  const total = Number((cr.match(/\/(\d+)/) || [])[1] || cl || 0);
  return (r.status === 200 || r.status === 206) && (/audio|octet-stream|video/.test(ct)) && total > 100000;
}

// ---------- A. 镜像矩阵 ----------
console.log('=== A. 镜像矩阵（付费曲 天空之城 / 发如雪）===');
const mirrorDefs = [
  ['vkeys-id', (t) => `https://api.vkeys.cn/v2/music/tencent?id=${t.id}`],
  ['vkeys-id-q4', (t) => `https://api.vkeys.cn/v2/music/tencent?id=${t.id}&quality=4`],
  ['meting-injahow', (t) => `https://api.injahow.cn/meting/?type=url&id=${t.mid}&server=tencent`],
  ['gdstudio', (t) => `https://music-api.gdstudio.xyz/api.php?types=url&source=tencent&id=${t.mid}&br=320`],
  ['qijieya', (t) => `https://api.qijieya.cn/meting/?type=url&id=${t.mid}&server=tencent`],
  ['huh-moe', (t) => `https://meting.huh.moe/api?server=tencent&type=url&id=${t.mid}`],
  ['haitangw', (t) => `https://musicapi.haitangw.net/music/qq.php?id=${t.mid}`],
  ['netease-cloud-qq', (t) => `https://api.injahow.cn/meting/?type=url&id=${t.mid}&server=tencent&br=320`],
];
for (const target of [PAID, PAID2]) {
  console.log(`\n-- ${target.name} mid=${target.mid} id=${target.id}`);
  for (const [tag, mk] of mirrorDefs) {
    const url = mk(target);
    const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' }, redirects: 3, timeout: 8000 });
    if (!r.ok) { console.log(`   ${tag.padEnd(16)} NET_FAIL ${r.err}`); continue; }
    const ct = String(r.headers['content-type'] || '');
    let note = `status=${r.status} ct=${ct.slice(0, 22)} len=${r.total}`;
    if (/json|html|text/.test(ct)) {
      const t = r.body.toString('utf8').replace(/\s+/g, ' ');
      const m = t.match(/"(url|data)"\s*:\s*"([^"]+)"/);
      note += ` json/` + (m ? m[2].slice(0, 90) : t.slice(0, 90));
      // 若是 json 带 url，取出来验证
      let j = null; try { j = JSON.parse(t); } catch {}
      const cand = j?.data?.url || j?.url || (Array.isArray(j) ? j[0]?.url : null);
      if (cand) {
        const v = await req(cand, { headers: { 'User-Agent': UA, 'Range': 'bytes=0-3', 'Referer': 'https://y.qq.com/' }, timeout: 8000 });
        note += `\n      -> VALIDATE ${v.ok ? v.status + ' ct=' + v.headers['content-type'] + ' cr=' + (v.headers['content-range'] || '-') + ' head=' + v.body.slice(0, 4).toString('hex') : 'NET_FAIL ' + v.err}`;
      }
    } else if (/audio|octet|video/.test(ct)) {
      note += ` AUDIO head=${r.body.slice(0, 4).toString('hex')} cr=${r.headers['content-range'] || '-'} ${looksAudio(r) ? 'PASS' : 'THIN'}`;
    } else {
      note += ` finalUrl=${(r.finalUrl || url).slice(0, 100)}`;
    }
    console.log(`   ${tag.padEnd(16)} ${note}`);
  }
}

// ---------- B. VIP cookie 通道 ----------
console.log('\n=== B. VIP cookie 通道实测（QQ_UIN/QQ_KEY 未注入 vs 假 cookie）===');
async function vkeyWithCookie(mid, cookie) {
  const body = JSON.stringify({
    req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  });
  const headers = { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
  if (cookie) headers.Cookie = cookie;
  const r = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', { method: 'POST', headers, body, maxBytes: 65536 });
  if (!r.ok) return { net: r.err };
  const j = JSON.parse(r.body.toString('utf8'));
  const mi = j?.req_0?.data?.midurlinfo?.[0] || {};
  return { purl: mi.purl, result: mi.result, uin: j?.req_0?.data?.uin, verify_type: j?.req_0?.data?.verify_type, msg: j?.req_0?.data?.msg };
}
for (const [tag, cookie] of [
  ['无cookie', null],
  ['假uin+假key', 'uin=10001; qqmusic_key=Qm_fakekey0000000000'],
  ['空key', 'uin=10001; qqmusic_key='],
]) {
  const v = await vkeyWithCookie(PAID.mid, cookie);
  console.log(`   ${tag.padEnd(14)} purl=${JSON.stringify(v.purl)} result=${v.result} uin=${JSON.stringify(v.uin)} verify_type=${v.verify_type} msg=${v.msg}`);
}

// ---------- C. M800/F000 是否对「免登录高音质曲」存在 ----------
console.log('\n=== C. 免费曲 M800/F000 权限位确认（多首）===');
const freeMids = [
  ['梦中的婚礼', '0010rM5F15MXv1'],
  ['千与千寻', '000dkZDx1pwNRW'],
  ['Kiss the Rain', '000VzEEN08nfYU'],
  ['虫儿飞', '002NnPUp0e5t7F'],
];
for (const [name, mid] of freeMids) {
  const body = JSON.stringify({
    req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid, songmid: [mid, mid, mid], filename: [`M500${mid}${mid}.mp3`, `M800${mid}${mid}.mp3`, `F000${mid}${mid}.flac`], songtype: [0, 0, 0], uin: '0', loginflag: 1, platform: '20' } },
    comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
  });
  const r = await req('https://u.y.qq.com/cgi-bin/musicu.fcg', { method: 'POST', headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, body, maxBytes: 65536 });
  const infos = JSON.parse(r.body.toString('utf8'))?.req_0?.data?.midurlinfo || [];
  console.log(`   ${name.padEnd(14)} 128k:${String(infos[0]?.result).padEnd(8)}${infos[0]?.purl ? 'OK' : '--'}  320k:${String(infos[1]?.result).padEnd(8)}${infos[1]?.purl ? 'OK' : '--'}  flac:${String(infos[2]?.result).padEnd(8)}${infos[2]?.purl ? 'OK' : '--'}`);
}
