// 探针 03：vkey 多接口/多参数变体穷举
import https from 'node:https';
import http from 'node:http';
import crypto from 'node:crypto';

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
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ ok: true, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), ms: Date.now() - t0 }));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('TIMEOUT')));
    r.on('error', (e) => resolve({ ok: false, err: e.code || e.message, ms: Date.now() - t0 }));
    if (body) r.write(body);
    r.end();
  });
}

const mid = process.argv[2] || '0039MnYb0qxYhV'; // 晴天(免费)
// 38 位随机数字 guid，和真实客户端一致
const guid38 = Array.from({ length: 38 }, () => crypto.randomInt(0, 10)).join('');

async function post(label, url, bodyObj, extraHeaders = {}) {
  const body = JSON.stringify(bodyObj);
  const r = await req(url, {
    method: 'POST',
    headers: {
      'User-Agent': UA, 'Referer': 'https://y.qq.com/', 'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body), ...extraHeaders,
    },
    body,
  });
  if (!r.ok) { console.log(`\n----- ${label} -----\n[NET_FAIL] ${r.err}`); return null; }
  const txt = r.body.toString('utf8');
  let j = null; try { j = JSON.parse(txt); } catch {}
  const purl = j?.req_0?.data?.midurlinfo?.[0]?.purl ?? j?.data?.items?.[0]?.vkey ?? null;
  const result = j?.req_0?.data?.midurlinfo?.[0]?.result;
  console.log(`\n----- ${label} -----`);
  console.log(`[${r.status}] ${r.ms}ms purl=${JSON.stringify(purl)} result=${result}`);
  if (!purl) console.log('[RAW]', txt.slice(0, 300));
  return j;
}

const COMM_FULL = {
  uin: 0, format: 'json', ct: 24, cv: 4747474,
  inCharset: 'utf-8', outCharset: 'utf-8', notice: 0,
  platform: 'yqq.json', needNewCode: 1, g_tk_new_20200303: 5381, g_tk: 5381,
};

// V1: 原始 comm（已知失败，作基线对照）
await post('V1 原始comm guid=10000', 'https://u.y.qq.com/cgi-bin/musicu.fcg', {
  req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: '10000', songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
  comm: { uin: 0, format: 'json', ct: 24, cv: 0 },
});

// V2: 完整 comm + 38位 guid + platform 20
await post('V2 完整comm guid38', 'https://u.y.qq.com/cgi-bin/musicu.fcg', {
  req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: guid38, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
  comm: COMM_FULL,
});

// V3: 带 filename 显式请求（vkey 支持 filename 数组）
const filenames = [`M500${mid}${mid}.mp3`, `M800${mid}${mid}.mp3`, `C400${mid}${mid}.m4a`, `F000${mid}${mid}.flac`];
await post('V3 带filename数组', 'https://u.y.qq.com/cgi-bin/musicu.fcg', {
  req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: guid38, songmid: [mid, mid, mid, mid], filename: filenames, songtype: [0, 0, 0, 0], uin: '0', loginflag: 1, platform: '20' } },
  comm: COMM_FULL,
});

// V4: 老接口 fcg_music_express_mobile3
{
  const fn = `C400${mid}.m4a`;
  const url = `https://c.y.qq.com/base/fcgi-bin/fcg_music_express_mobile3.fcg?format=json&platform=yqq&cid=205361747&songmid=${mid}&filename=${encodeURIComponent(fn)}&guid=${guid38}&uin=0`;
  console.log('\n----- V4 fcg_music_express_mobile3 -----');
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
  if (!r.ok) console.log('[NET_FAIL]', r.err);
  else console.log(`[${r.status}] ${r.ms}ms`, r.body.toString('utf8').slice(0, 600));
}

// V5: V4 变体，filename 用 M500 双 mid
{
  const fn = `M500${mid}${mid}.mp3`;
  const url = `https://c.y.qq.com/base/fcgi-bin/fcg_music_express_mobile3.fcg?format=json&platform=yqq&cid=205361747&songmid=${mid}&filename=${encodeURIComponent(fn)}&guid=${guid38}&uin=0`;
  console.log('\n----- V5 express M500 双mid -----');
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
  if (!r.ok) console.log('[NET_FAIL]', r.err);
  else console.log(`[${r.status}] ${r.ms}ms`, r.body.toString('utf8').slice(0, 600));
}

// V6: musicu.fcg 用 GET data= 传参（浏览器真实行为）
{
  const payload = {
    req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: guid38, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
    comm: COMM_FULL,
  };
  const url = `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=${encodeURIComponent(JSON.stringify(payload))}`;
  console.log('\n----- V6 GET data= -----');
  const r = await req(url, { headers: { 'User-Agent': UA, 'Referer': 'https://y.qq.com/' } });
  if (!r.ok) console.log('[NET_FAIL]', r.err);
  else {
    const txt = r.body.toString('utf8');
    let j = null; try { j = JSON.parse(txt); } catch {}
    console.log(`[${r.status}] ${r.ms}ms purl=${JSON.stringify(j?.req_0?.data?.midurlinfo?.[0]?.purl)}`);
    console.log('[RAW]', txt.slice(0, 400));
  }
}

// V7: 带 Cookie（空 uin 模拟浏览器匿名）
await post('V7 带匿名cookie', 'https://u.y.qq.com/cgi-bin/musicu.fcg', {
  req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: guid38, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
  comm: COMM_FULL,
}, { Cookie: `uin=; qqmusic_key=; qm_keyst=; pgv_pvid=${guid38.slice(0, 10)}` });

// V8: vip 模块 GetVkey（music.vkey）
await post('V8 music.vkey.GetVkey', 'https://u.y.qq.com/cgi-bin/musicu.fcg', {
  req_0: { module: 'music.vkey.GetVkey', method: 'CgiGetVkey', param: { guid: guid38, songmid: [mid], songtype: [0], uin: '0', loginflag: 1, platform: '20' } },
  comm: COMM_FULL,
});

// V9: uin 用真实 QQ 号形态占位（10000）
await post('V9 uin=10000 loginflag=1', 'https://u.y.qq.com/cgi-bin/musicu.fcg', {
  req_0: { module: 'vkey.GetVkeyServer', method: 'CgiGetVkey', param: { guid: guid38, songmid: [mid], songtype: [0], uin: '10000', loginflag: 1, platform: '20' } },
  comm: { ...COMM_FULL, uin: '10000' },
});
console.log('\n[GUID38]', guid38);
