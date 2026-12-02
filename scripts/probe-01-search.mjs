// 探针 01：搜索接口实测（明文，无需签名）
import http from 'node:http';
import https from 'node:https';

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

const kw = process.argv[2] || '周杰伦';
const url = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?format=json&p=1&n=30&w=${encodeURIComponent(kw)}&new_json=1&cr=1&g_tk=5381&t=0&flag_qc=0`;
console.log('[REQ]', url);
const res = await req(url, {
  headers: {
    'User-Agent': UA,
    'Referer': 'https://y.qq.com/portal/search.html',
    'Accept': '*/*',
  },
});
if (!res.ok) { console.log('[FAIL]', res.err); process.exit(1); }
console.log('[STATUS]', res.status, '[MS]', res.ms, '[CT]', res.headers['content-type'], '[LEN]', res.body.length);
const text = res.body.toString('utf8');
console.log('[HEAD200]', JSON.stringify(text.slice(0, 200)));
let j;
try { j = JSON.parse(text); } catch (e) { console.log('[JSON_FAIL]', e.message); process.exit(2); }
console.log('[code]', j.code, '[top-keys]', Object.keys(j));
const list = j?.data?.song?.list;
if (!Array.isArray(list)) { console.log('[NO_LIST]', JSON.stringify(j).slice(0, 800)); process.exit(3); }
console.log('[COUNT]', list.length);
const pick = list[0];
console.log('[SAMPLE0 keys]', Object.keys(pick));
console.log('[SAMPLE0]', JSON.stringify({
  mid: pick.mid, name: pick.name, singer: pick.singer?.map(s => s.name), album: pick.album?.name,
  albummid: pick.album?.mid, interval: pick.interval, pay: pick.pay,
}, null, 1));
// 付费标记分布
const payStat = {};
for (const s of list) {
  const k = `pay=${s.pay} action=${JSON.stringify(s.action || null)}`;
  payStat[k] = (payStat[k] || 0) + 1;
}
console.log('[PAY_STAT]', JSON.stringify(payStat, null, 1));
// 前 5 首全字段 dump 一份，供后面判断 VIP 字段
const dump = list.slice(0, 5).map(s => ({
  mid: s.mid, name: s.name, interval: s.interval, pay: s.pay,
  pay_play: s.pay_play, pay_down: s.pay_down, pay_month: s.pay_month, pay_pay: s.pay_pay,
  price_track: s.price_track, size128: s.size128, size320: s.size320, sizeflac: s.sizeflac,
  singer: s.singer?.map(x => x.name), album: s.album?.name, albummid: s.album?.mid,
  vs: s.vs ? Object.keys(s.vs) : null,
}));
console.log('[DUMP5]', JSON.stringify(dump, null, 1));
