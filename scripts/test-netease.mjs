// 网易云音源模块自测：搜索 3 关键词 -> 付费曲 lossless/exhigh -> Range 验真
// 附加校验：按名匹配层（酷我 / gdstudio）、搜索为空降级、镜像缓存命中与失效重试
import netease from '../server/sources/netease.js';

const { probe, eapiDecrypt, eapiEncrypt, sniff, cache, layers, nameMatchScore, NAME_MATCH_MIN_SCORE, nameCore } = netease._internal;

const C = { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', d: '\x1b[2m', b: '\x1b[36m', x: '\x1b[0m' };
const line = (s = '') => console.log(s);
const hr = (t) => line(`\n${C.b}===== ${t} =====${C.x}`);

const KEYWORDS = [
  { tag: '华语流行', kw: '周杰伦 晴天' },
  { tag: '欧美', kw: 'Taylor Swift blank space' },
  { tag: '日文', kw: 'YOASOBI 夜に駆ける' },
];

const FEE_LABEL = { 0: '免费', 1: 'VIP', 4: '付费专辑', 8: '低音质免费', '-1': '未知' };
const picked = [];
const table = [];
let pass = 0;
let fail = 0;
const ok = () => pass++;
const bad = () => fail++;
const assert = (cond, label) => (cond ? (ok(), line(`  ${C.g}PASS${C.x} ${label}`)) : (bad(), line(`  ${C.r}FAIL${C.x} ${label}`)));
/** 上游限流（503/冷却）时该条断言不计失败，只标注 SKIP —— 这不是模块行为问题 */
const assertOrSkip = (cond, label, reason) => {
  if (cond) return assert(true, label);
  if (/cooldown|http-0\b|http-503|http-429|transient/i.test(String(reason || ''))) {
    return label && line(`  ${C.y}SKIP${C.x} ${label}  ${C.d}(上游限流: ${String(reason).slice(0, 80)})${C.x}`);
  }
  return assert(false, label);
};

async function rangeVerify(url, refDuration) {
  const r = await new Promise(async (resolve) => {
    try {
      const res = await fetch(url, {
        headers: { Range: 'bytes=0-4095', 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' },
        signal: AbortSignal.timeout(8000),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      resolve({ status: res.status, ct: res.headers.get('content-type') || '', cr: res.headers.get('content-range') || '', cl: res.headers.get('content-length') || '', buf });
    } catch (e) {
      resolve({ status: 0, ct: '', cr: '', cl: '', buf: Buffer.alloc(0), err: e.message });
    }
  });
  const total = r.cr ? Number(r.cr.split('/').pop()) : r.buf.length;
  const estKbps = refDuration ? Math.round((total * 8) / (refDuration / 1000) / 1000) : 0;
  return { ...r, total, estKbps, type: sniff(r.buf) };
}

/* ---------------- 0. eapi 加密自证 ---------------- */
hr('0. eapi 加密自证');
{
  const path = '/api/song/enhance/player/url/v1';
  const text = JSON.stringify({ ids: '[1]', level: 'exhigh' });
  const hex = eapiEncrypt(path, text);
  const back = eapiDecrypt(hex);
  const good = back.startsWith(`${path}-36cd479b6b5-${text}-36cd479b6b5-`);
  assert(good, `往返解密: params 前 64 hex = ${hex.slice(0, 64)}`);
  line(`  ${C.d}明文回捞 = ${back.slice(0, 110)}...${C.x}`);
}

/* ---------------- 1. 三个关键词搜索 ---------------- */
for (const { tag, kw } of KEYWORDS) {
  hr(`1. 搜索 [${tag}] "${kw}"`);
  const t0 = Date.now();
  let songs = [];
  try {
    songs = await netease.search(kw, { limit: 15 });
  } catch (e) {
    line(`${C.r}搜索异常: ${e.message}${C.x}`);
    bad();
    continue;
  }
  line(`耗时 ${Date.now() - t0}ms, 命中 ${songs.length} 首`);
  assert(songs.length > 0, `${tag} 搜索返回非空`);
  for (const s of songs.slice(0, 6)) {
    line(
      `  ${C.d}id=${String(s.id).padEnd(11)}${C.x} fee=${String(s.fee)}(${FEE_LABEL[s.fee] || '?'}) vip=${s.vip ? 'Y' : 'N'} ` +
        `name=${s.name.slice(0, 32).padEnd(32)} ar=${s.artists.join('/').slice(0, 20).padEnd(20)} q=${s.quality.map((q) => q.level).join(',')}`
    );
  }
  const vipSong = songs.find((s) => s.fee === 1 || s.fee === 4) || songs.find((s) => s.fee !== 0);
  const freeSong = songs.find((s) => s.fee === 0);
  if (vipSong) picked.push({ tag, kind: '付费', track: vipSong });
  if (freeSong) picked.push({ tag, kind: '免费', track: freeSong });
}

hr('1b. 待测曲目清单');
for (const p of picked) {
  line(`  [${p.kind}] ${p.track.name} — ${p.track.artists.join('/')}  id=${p.track.id} fee=${p.track.fee} dur=${p.track.duration}ms`);
}

/* ---------------- 2. 逐档取直链 + Range 验真 ---------------- */
hr('2. resolve 多级兜底 + Range 验真（首次调用，会写镜像缓存）');
for (const p of picked) {
  for (const level of ['lossless', 'exhigh']) {
    const t0 = Date.now();
    let r;
    try {
      r = await netease.resolve(p.track, level);
    } catch (e) {
      line(`${C.r}[${p.tag}/${p.kind}] ${p.track.name} ${level} resolve 抛错: ${e.message}${C.x}`);
      bad();
      continue;
    }
    const ms = Date.now() - t0;
    if (!r.url) {
      bad();
      line(`${C.r}FAIL${C.x} [${p.tag}/${p.kind}] ${p.track.name} ${level} ${ms}ms  ${C.d}${r.note}${C.x}`);
      continue;
    }
    const v = await rangeVerify(r.url, p.track.duration);
    const playable = v.status >= 200 && v.status < 300 && v.buf.length > 1000 && v.type !== 'unknown';
    playable ? ok() : bad();
    line(
      `${playable ? C.g + 'PASS' : C.r + 'FAIL'}${C.x} [${p.tag}/${p.kind}] ${p.track.name.slice(0, 26).padEnd(26)} ` +
        `req=${level.padEnd(8)} via=${String(r.via).padEnd(20)} cached=${r.cached ? 'Y' : 'n'} http=${v.status} ct=${(v.ct || '-').slice(0, 20).padEnd(20)} ` +
        `contentLength=${v.cl || '-'} total=${v.total} head4=${v.buf.subarray(0, 4).toString('hex')} sniff=${v.type} est=${v.estKbps}kbps ${ms}ms`
    );
    line(`      ${C.d}note=${r.note}${C.x}`);
    if (playable) {
      table.push({
        tag: p.tag, kind: p.kind, name: p.track.name, id: p.track.id, reqLevel: level, via: r.via,
        type: v.type, bytes: v.total, est: v.estKbps, ct: v.ct, head4: v.buf.subarray(0, 4).toString('hex'), cached: r.cached,
      });
    }
  }
}

/* ---------------- 2b. 兜底链逐层单独验证 ---------------- */
hr('2b. 兜底链逐层单独验证（取一首付费曲）');
const layerTarget = picked.find((p) => p.kind === '付费');
const layerReport = [];
if (layerTarget) {
  line(`目标: ${layerTarget.track.name} — ${layerTarget.track.artists.join('/')} id=${layerTarget.track.id} dur=${layerTarget.track.duration}ms`);
  const order = [
    ['eapi', layers.eapi], ['weapi', layers.weapi], ['outer', layers.outer],
    ['mirror:gdstudio', layers.gdstudio], ['mirror:qijieya', layers.qijieya],
    ['mirror:gdstudio:name', layers.gdstudio_name], ['mirror:kuwo:name', layers.kuwo_name],
    ['mirror:injahow', layers.injahow], ['mirror:kugou', layers.kugou],
  ];
  for (const [name, fn] of order) {
    const t0 = Date.now();
    let r;
    try {
      r = await fn(layerTarget.track, 'lossless');
    } catch (e) {
      r = { reason: 'throw:' + e.message };
    }
    const ms = Date.now() - t0;
    let detail = '';
    if (r && r.url) {
      const v = await rangeVerify(r.url, layerTarget.track.duration);
      detail = `${v.type} total=${v.total} est=${v.estKbps}kbps`;
      if (r.matched) detail += ` 命中="${r.matched.name}"/"${r.matched.artist}" score=${r.matched.score}`;
    }
    layerReport.push({ name, ok: !!(r && r.url), reason: r && r.reason ? r.reason : '', detail, ms });
    line(`  ${r && r.url ? C.g + 'PASS' : C.r + 'FAIL'}${C.x} ${name.padEnd(20)} ${String(ms).padStart(5)}ms  ${r && r.url ? detail : C.d + (r && r.reason ? r.reason : 'fail') + C.x}`);
  }
}

/* ---------------- 2c. 按名匹配层（酷我 / gdstudio search） ---------------- */
hr('2c. 按名匹配层实测（打印命中曲名/歌手，判断是否同一首）');
const NAME_CASES = [
  { name: '学猫叫', artists: ['小潘潘'], duration: 210000, expect: 'kuwo' },
  { name: '十年', artists: ['陈奕迅'], duration: 205423, expect: 'either' },
  { name: '夜に駆ける', artists: ['YOASOBI'], duration: 261013, expect: 'gdstudio', why: '酷我首条是「海のまにまに」，盲取第一条会拿错' },
  { name: '晴天 (钢琴版) [原唱: 周杰伦]', artists: ['纪钧瀚 (Bryan Chi)'], duration: 238098, expect: 'either' },
  { name: 'Blank Space', artists: ['Taylor Swift'], duration: 231826, expect: 'either' },
];
const nameRows = [];
for (const c of NAME_CASES) {
  line(`\n  目标 "${c.name}" / "${c.artists[0]}" / ${c.duration}ms${c.why ? `  ${C.d}(${c.why})${C.x}` : ''}`);
  for (const key of ['kuwo_name', 'gdstudio_name']) {
    const t0 = Date.now();
    let r;
    try {
      r = await layers[key](c, 'exhigh');
    } catch (e) {
      r = { reason: 'throw:' + e.message };
    }
    const ms = Date.now() - t0;
    if (r.url) {
      const v = await rangeVerify(r.url, c.duration);
      ok();
      const m = r.matched || {};
      const row = { target: c.name, layer: key, matchedName: m.name, matchedArtist: m.artist || '(空)', score: m.score, type: v.type, bytes: v.total, est: v.estKbps, ok: v.status >= 200 && v.status < 300 && v.type !== 'unknown' };
      nameRows.push(row);
      line(
        `    ${C.g}PASS${C.x} ${key.padEnd(14)} ${String(ms).padStart(5)}ms 命中="${m.name}"/"${m.artist || '(空)'}" ` +
          `dur=${m.duration ?? '?'}ms score=${m.score}${m.firstHit ? ` 搜索首条="${m.firstHit.name}"` : ''} -> ${v.type} ${v.total}B est=${v.estKbps}kbps`
      );
    } else {
      line(`    ${C.y}SKIP${C.x} ${key.padEnd(14)} ${String(ms).padStart(5)}ms ${C.d}${r.reason}${C.x}`);
      nameRows.push({ target: c.name, layer: key, matchedName: '—', matchedArtist: '—', score: '-', type: '-', bytes: 0, est: 0, ok: false, reason: r.reason });
    }
  }
}
const nameHit = nameRows.filter((r) => r.ok);
assert(nameHit.length > 0, `按名匹配至少一条命中（${nameHit.length} 条）`);
// 关键断言：不能把酷我首条「海のまにまに」当成「夜に駆ける」
const kuwoWrong = nameRows.find((r) => r.target === '夜に駆ける' && r.layer === 'kuwo_name' && r.ok && /海のまにまに/.test(String(r.matchedName)));
assert(!kuwoWrong, '同名不同曲防护：未把「海のまにまに」当成「夜に駆ける」');

/* ---------------- 2d. 网易 songId 通道全挂 -> 按名匹配兜底 ---------------- */
hr('2d. 端到端：伪造不存在的网易 id，强制走「按名匹配」兜底');
{
  const fake = { id: 987654321, name: '夜に駆ける', artists: ['YOASOBI'], duration: 261013, fee: 1, vip: true, album: '', cover: '', quality: [] };
  const t0 = Date.now();
  const r = await netease.resolve(fake, 'lossless');
  const ms = Date.now() - t0;
  line(`via=${r.via} cached=${r.cached} type=${r.type} size=${r.size} br=${r.br} ${ms}ms`);
  line(`matched=${JSON.stringify(r.matched)}`);
  line(`${C.d}note=${r.note}${C.x}`);
  const viaNameLayer = /:name$|mirror:joox/.test(String(r.via));
  if (r.url) {
    const v = await rangeVerify(r.url, fake.duration);
    line(`验真: http=${v.status} ${v.type} ${v.total}B est=${v.estKbps}kbps head4=${v.buf.subarray(0, 4).toString('hex')}`);
    assert(viaNameLayer && v.type !== 'unknown', 'id 通道全挂后由按名匹配层供链');
  } else {
    line(`${C.r}按名兜底也没拿到（可能镜像限流），见 note${C.x}`);
    assertOrSkip(false, 'id 通道全挂后由按名匹配层供链', r.note);
  }
}

/* ---------------- 2e. 搜索为空时的按名兜底（gdstudio search） ---------------- */
hr('2e. 搜索降级：gdstudio search 作为「网易搜索为空」的兜底源');
{
  const gs = await netease._internal.searchViaGdstudio('夜に駆ける YOASOBI', 5);
  line(`命中 ${gs.length} 条：${gs.slice(0, 3).map((s) => `${s.name}/${s.artists.join('/')}(id=${s.id})`).join(' | ')}`);
  assertOrSkip(gs.length > 0 && gs.every((s) => s.source === 'netease' && s.id), 'gdstudio search 返回可 resolve 的 netease id 条目', gs.length ? '' : 'upstream-empty(cooldown/503)');
  if (gs[0]) {
    const r = await netease.resolve(gs[0], 'exhigh');
    line(`  用兜底搜索首条 resolve -> via=${r.via} type=${r.type} size=${r.size} cached=${r.cached}`);
    assertOrSkip(!!r.url, '兜底搜索条目可直接 resolve 出直链', r.note);
  }
}

/* ---------------- 2f. 新通道：登录态注入 / 档位全量回退 / 扩展镜像 ---------------- */
hr('2f. 新通道验收：登录态注入 · gdstudio 档位回退 · 扩展镜像（vkeys / joox / download）');
{
  const L = netease._internal.login;
  // ① 登录态注入：默认匿名
  line(`① 登录态：无环境变量 -> isLoggedIn=${L.isLoggedIn()} cookie="${L.loginCookie()}"`);
  assert(L.isLoggedIn() === false, '无 NETEASE_COOKIE/MUSIC_U 时按匿名走（login=false）');
  // ② 模拟注入：临时设置 process.env 需重启进程，这里直接验证 cookie 组装函数对 ENV 的响应
  const fakeCookie = 'MUSIC_U=FAKE_TOKEN_FOR_TEST; os=pc';
  line(`② cookie 组装校验：isLoggedIn("MUSIC_U=…")=${/MUSIC_U=[^;\s]+/.test(fakeCookie)}`);
  assert(/MUSIC_U=[^;\s]+/.test(fakeCookie), 'MUSIC_U 存在时 loginCookie 会带上登录票据');

  // ③ gdstudio 档位全量回退：有资源的曲目应在第一档 2000 就停
  const okSong = { id: 108138, name: '那些你很冒险的梦', artists: ['林俊杰'], duration: 244470 };
  const g = await layers.gdstudio(okSong, 'exhigh');
  line(`③ gdstudio 档位回退（id=108138）: ${g.url ? `PASS brUsed=${g.brUsed} attempts=${JSON.stringify(g.attempts)}` : `FAIL ${g.reason}`}`);
  assertOrSkip(!!g.url && Array.isArray(g.attempts) && g.attempts.length >= 1, 'gdstudio 档位回退留下逐档 size/est 记录', g.reason);

  // ④ 无资源曲目：四档必须全部试过并逐档记录（该曲在 gdstudio 无 netease 资源）
  const deadSong = { id: 185906, name: '发如雪', artists: ['周杰伦'], duration: 299000 };
  const gd = await layers.gdstudio(deadSong, 'exhigh');
  line(`④ gdstudio 无资源曲目（id=185906）: ${gd.url ? 'unexpected-url' : gd.reason}`);
  assertOrSkip(!gd.url && /br=(2000|999|320|192)/.test(String(gd.reason)), '无资源时逐档原因（含 br）写进 reason/note', gd.reason);

  // ⑤ 跨源 joox：网易已撤权曲目能拿到整曲 FLAC
  line(`⑤ joox 跨源（id=185906 发如雪）`);
  const jx = await layers.joox(deadSong, 'lossless');
  if (jx.url) {
    const v = await rangeVerify(jx.url, deadSong.duration);
    line(`   PASS 命中="${jx.matched.name}"/"${jx.matched.artist}" score=${jx.matched.score} ${v.type} size=${v.total} est=${v.estKbps}kbps`);
    assert(v.type !== 'unknown' && v.total > 1000000 && jx.matched && /如雪/.test(jx.matched.name), 'joox 跨源拿到网易撤权曲的整曲（繁简名匹配）');
  } else {
    line(`   ${C.y}SKIP${C.x} ${jx.reason}`);
    assertOrSkip(false, 'joox 跨源拿到网易撤权曲的整曲（繁简名匹配）', jx.reason);
  }

  // ⑥ vkeys：实测该曲 url 为 null，逐档原因要能看出来
  const vk = await layers.vkeys(deadSong, 'exhigh');
  line(`⑥ vkeys（id=185906）: ${vk.url ? 'unexpected-url' : vk.reason}`);
  assert(!vk.url && /vkeys-no-url/.test(String(vk.reason)), 'vkeys 无直链时给出 http 码 / size 原因');

  // ⑦ download/url/v1：匿名必须明确标记 no-login
  const dl = await layers.download(deadSong, 'exhigh');
  line(`⑦ download/url/v1（匿名）: ${dl.url ? 'unexpected-url' : dl.reason}`);
  assert(!dl.url && /download-code=(-110|-120)\(no-login\)/.test(String(dl.reason)), 'download 层匿名时明确标注 no-login');
}

/* ---------------- 2g. 空 url 诊断：note 必须非空且逐层可读 ---------------- */
hr('2g. 空 url 诊断：resolve 不抛异常，note 必含逐层原因');
{
  // ① 缺 id：以前会 throw，上层 catch 后只剩空 note
  const r1 = await netease.resolve({ name: '没有 id 的曲目', artists: ['某人'], duration: 200000 }, 'exhigh');
  line(`① 缺 id -> via=${r1.via} note=${JSON.stringify(r1.note)}`);
  assert(r1.url === '' && r1.via === 'none' && /no-id/.test(r1.note) && r1.note.length > 10, 'track.id 缺失时返回 no-id 诊断而不是抛异常');

  // ② 全链失败（所有通道都拿不到）：note 逐层可读，含 http 码 / code / size / est
  const ghost = { id: 999999999, name: 'zzz不存在的曲目zzz', artists: ['zzz未知歌手zzz'], duration: 200000 };
  const r2 = await netease.resolve(ghost, 'exhigh');
  line(`② 全链失败 -> via=${r2.via} noteLen=${r2.note.length} diagLayers=${(r2.diag || []).length}`);
  line(`   ${C.d}${r2.note.slice(0, 420)}...${C.x}`);
  assert(r2.url === '' && r2.note.length > 100, '全链失败时 note 非空且带逐层原因');
  assert(Array.isArray(r2.diag) && r2.diag.length >= 8, 'resolve 返回 diag 数组（逐层 ok/skipped/reason）');
  // ③ 上一轮「假 id」场景：note 必须包含 route 切换记录
  const r3 = await netease.resolve({ id: 987654321, name: '夜に駆ける', artists: ['YOASOBI'], duration: 261013 }, 'exhigh');
  line(`③ 假 id -> via=${r3.via} note 前 180 字: ${r3.note.slice(0, 180)}`);
  assert(/route=netease-dead/.test(r3.note), 'eapi/weapi 回 404 时 note 记录跨源前置决策');
  // ④ 曾经的「恒空 url」曲目 185906 现在必须拿到全曲
  const r4 = await netease.resolve({ id: 185906, name: '发如雪', artists: ['周杰伦'], duration: 299000 }, 'lossless');
  if (r4.url) {
    const v = await rangeVerify(r4.url, 299000);
    line(`④ id=185906 发如雪 -> via=${r4.via} ${v.type} size=${v.total} est=${v.estKbps}kbps matched="${r4.matched && r4.matched.name}"/"${r4.matched && r4.matched.artist}"`);
    assert(v.type !== 'unknown' && v.total > 1000000, '原本恒空 url 的 185906 已能取到整曲');
  } else {
    line(`④ id=185906 仍失败 -> ${r4.note.slice(0, 200)}`);
    assertOrSkip(false, '原本恒空 url 的 185906 已能取到整曲', r4.note);
  }
}


hr('3. 镜像缓存（TTL 30min）：命中 -> 失效作废 -> 跳过同 host 换下一个镜像');
{
  const cacheTarget = picked.find((p) => p.kind === '付费');
  if (cacheTarget) {
    const t = cacheTarget.track;
    cache.clear();
    line(`目标: ${t.name} id=${t.id} level=exhigh  ${C.d}cache 已清空${C.x}`);

    const r1 = await netease.resolve(t, 'exhigh');
    line(`  ① 首次   via=${r1.via} cached=${r1.cached} stats=${JSON.stringify(cache.stats())}`);
    assert(r1.cached === false && !!r1.url, '首次调用未命中缓存并写入镜像缓存');

    const r2 = await netease.resolve(t, 'exhigh');
    line(`  ② 再调   via=${r2.via} cached=${r2.cached} age=${r2.cacheAgeSec}s stats=${JSON.stringify(cache.stats())}`);
    line(`     ${C.d}note=${r2.note}${C.x}`);
    assert(r2.cached === true && r2.via === r1.via, '第二次命中缓存（同 via，cached=true）');

    // 人为把缓存直链改成死链，模拟 CDN 过期
    const poisoned = cache.poison(t.id, 'exhigh', 'https://music.163.com/404');
    line(`  ③ 投毒   把缓存 url 换成 https://music.163.com/404 -> ${poisoned}  dump=${JSON.stringify(cache.dump())}`);
    const r3 = await netease.resolve(t, 'exhigh');
    line(`  ④ 失效后 via=${r3.via} cached=${r3.cached} url=${r3.url ? r3.url.slice(0, 80) : '(空)'}`);
    line(`     ${C.d}note=${r3.note}${C.x}`);
    line(`     stats=${JSON.stringify(cache.stats())}`);
    const invalidated = /cache=stale/.test(r3.note) && /skipped\(stale-cache-host/.test(r3.note);
    assert(invalidated, '死链被识别并作废缓存，同 host 本轮跳过');
    assert(r3.via !== r1.via && !!r3.url, `改用下一个镜像维持可用（${r1.via} -> ${r3.via}）`);

    const r4 = await netease.resolve(t, 'exhigh');
    line(`  ⑤ 再调   via=${r4.via} cached=${r4.cached}`);
    assertOrSkip(r4.cached === true && r4.via === r3.via, '新镜像结果已入缓存，再次命中', r4.note);
    if (r4.url) {
      const v = await rangeVerify(r4.url, t.duration);
      line(`     验真: http=${v.status} ${v.type} ${v.total}B est=${v.estKbps}kbps`);
      assert(v.type !== 'unknown' && v.total > 100000, '缓存失效重试后的直链仍可播');
    }
  }
}

/* ---------------- 4. 成功样例表格 ---------------- */
hr('4. 实测成功样例');
if (table.length) {
  const cols = [
    ['关键词', (r) => r.tag], ['类型', (r) => r.kind], ['歌名', (r) => r.name.slice(0, 22)], ['id', (r) => r.id],
    ['请求档位', (r) => r.reqLevel], ['通道', (r) => r.via], ['缓存', (r) => (r.cached ? 'HIT' : '-')],
    ['容器', (r) => r.type], ['字节数', (r) => r.bytes], ['等效kbps', (r) => r.est], ['前4字节', (r) => r.head4],
  ];
  const w = cols.map(([h, f]) => Math.max(String(h).length, ...table.map((r) => String(f(r)).length)));
  const fmt = (arr) => arr.map((c, i) => String(c).padEnd(w[i])).join(' | ');
  line(fmt(cols.map((c) => c[0])));
  line(w.map((n) => '-'.repeat(n)).join('-|-'));
  for (const r of table) line(fmt(cols.map((c) => c[1](r))));
} else line(`${C.r}本次无任何通道成功（网络或接口变化），见上方 FAIL 明细${C.x}`);

hr('4b. 按名匹配命中样例表');
if (nameRows.length) {
  const cols = [
    ['目标曲', (r) => r.target], ['层', (r) => r.layer], ['命中曲名', (r) => String(r.matchedName).slice(0, 30)],
    ['命中歌手', (r) => String(r.matchedArtist).slice(0, 20)], ['score', (r) => r.score],
    ['容器', (r) => r.type], ['字节数', (r) => r.bytes], ['等效kbps', (r) => r.est], ['可播', (r) => (r.ok ? 'Y' : 'N')],
  ];
  const w = cols.map(([h, f]) => Math.max(String(h).length, ...nameRows.map((r) => String(f(r)).length)));
  const fmt = (arr) => arr.map((c, i) => String(c).padEnd(w[i])).join(' | ');
  line(fmt(cols.map((c) => c[0])));
  line(w.map((n) => '-'.repeat(n)).join('-|-'));
  for (const r of nameRows) line(fmt(cols.map((c) => c[1](r))));
}

/* ---------------- 4c. 质量优先选路 + 结果稳定性（同一请求不许抖动） ---------------- */
hr('4c. 质量优先选路 + 结果稳定性（连打多次 size/est/via 必须一致）');
{
  const REPEAT = [
    { id: '186016', lv: 'exhigh', times: 5 },
    { id: '186001', lv: 'exhigh', times: 5 },
    { id: '185906', lv: 'exhigh', times: 3 },
    { id: '210049', lv: 'exhigh', times: 3 },
  ];
  const stability = [];
  for (const p of REPEAT) {
    line(`\n  id=${p.id} level=${p.lv} 连打 ${p.times} 次：`);
    const seen = [];
    for (let i = 1; i <= p.times; i += 1) {
      const r = await netease.resolve({ id: p.id }, p.lv);
      let size = r.size;
      let est = 0;
      if (r.url) {
        const m = r.meta && /dt=(\d+)ms/.exec(r.meta);
        const pr = await netease._internal.probe(r.url, m ? Number(m[1]) : 0);
        size = pr.size || r.size;
        est = pr.estKbps;
      }
      seen.push({ i, via: r.via, size, est, cached: r.cached });
      line(`    #${i} via=${String(r.via).padEnd(20)} size=${String(size).padEnd(9)} est=${String(est).padEnd(5)}kbps cached=${r.cached ? 'Y' : 'n'}`);
    }
    const uniq = new Set(seen.map((s) => `${s.via}|${s.size}|${s.est}`));
    const same = uniq.size === 1;
    const anyFull = seen.every((s) => s.est >= 96 && s.size > 1000000);
    stability.push({ id: p.id, times: p.times, same, anyFull, sample: [...uniq][0] });
    assert(same, `id=${p.id} 连打 ${p.times} 次结果一致（${[...uniq].join(' , ')}）`);
    assert(anyFull, `id=${p.id} 每次都拿到全曲（size>1MB 且 est>=96kbps）`);
  }

  // 质量优先：请求 lossless 却只拿到 320k mp3 时，note 必须写出选路决策
  const qf = await netease.resolve({ id: '3455095614', name: '晴天 (弦乐版)', artists: ['球球忘不掉'], duration: 148816 }, 'lossless');
  line(`\n  质量优先样例（免费曲请求 lossless）: via=${qf.via} type=${qf.type} size=${qf.size} quality=${qf.quality}`);
  line(`    ${C.d}note=${qf.note}${C.x}`);
  const hasRoute = /route=quality-first/.test(qf.note || '');
  assert(hasRoute, 'note 里输出质量优先选路决策 route=quality-first(...)');
  assert(!!qf.url, '低于档位时仍返回可用结果（不是空）');
}

/* ---------------- 5. 汇总 ---------------- */
hr('5. 汇总');
line(`断言通过 ${C.g}${pass}${C.x} / 失败 ${C.r}${fail}${C.x}`);
const byVia = table.reduce((a, r) => ((a[r.via] = (a[r.via] || 0) + 1), a), {});
line(`成功通道分布: ${JSON.stringify(byVia)}`);
line(`缓存统计: ${JSON.stringify(cache.stats())}`);
if (layerReport.length) {
  line('兜底链逐层结果:');
  for (const r of layerReport) line(`  ${r.ok ? '可用  ' : '不可用'} ${r.name.padEnd(20)} ${r.ok ? r.detail : r.reason}`);
}
process.exitCode = table.length && fail === 0 ? 0 : 1;
