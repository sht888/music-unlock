/**
 * 契约与健壮性验收
 *   node scripts/test-qq-contract.mjs
 */
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const pass = [];
const fail = [];
function check(name, cond, detail) {
  (cond ? pass : fail).push(`${name}${detail ? ' :: ' + detail : ''}`);
}

// 1) 加载模块
let qq;
try {
  qq = require('../server/sources/qq.js');
  check('require 成功', true);
} catch (e) {
  check('require 成功', false, e.message);
  console.log('FAIL 无法加载模块:', e.message);
  process.exit(1);
}

// 2) 固定导出契约
check('code === qq', qq.code === 'qq', String(qq.code));
check('label 为字符串', typeof qq.label === 'string', qq.label);
check('search 是函数', typeof qq.search === 'function');
check('resolve 是函数', typeof qq.resolve === 'function');

// 3) 纯内置依赖（源码不得出现第三方 require）
import fs from 'node:fs';
const src = fs.readFileSync(new URL('../server/sources/qq.js', import.meta.url), 'utf8');
const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
check('只依赖 node: 内置', reqs.every((r) => r.startsWith('node:')), reqs.join(','));
check('使用 CommonJS 导出', /module\.exports\s*=/.test(src));

// 4) resolve 契约字段（无网络依赖的失败路径 + 真实成功路径）
const track = { id: '0010rM5F15MXv1', songId: 285428678, vip: false, fee: 'free' };
const r1 = await qq.resolve(track, '128k');
const keys = ['url', 'level', 'br', 'size', 'type', 'via', 'expireAt', 'note'];
for (const k of keys) {
  check(`resolve 返回字段 ${k}`, Object.prototype.hasOwnProperty.call(r1, k), typeof r1[k]);
}
check('resolve 成功拿到 url', typeof r1.url === 'string' && r1.url.length > 0, String(r1.url).slice(0, 80));
check('resolve type 在契约枚举内', ['mp3', 'flac', 'm4a', 'ape'].includes(r1.type) || r1.preview === true, r1.type);
check('resolve br 为正数', Number(r1.br) > 0, String(r1.br));
check('resolve size > 100000', Number(r1.size) > 100000, String(r1.size));

// 5) 非法输入不抛异常
const badCases = [
  ['null track', null, '128k'],
  ['空对象', {}, '128k'],
  ['缺 id', { vip: true }, 'flac'],
  ['未知档位', track, 'ultra9999'],
  ['档位大小写', track, '128K'],
  ['档位为空', track, undefined],
];
for (const [name, t, lv] of badCases) {
  let threw = false;
  let out = null;
  try {
    out = await qq.resolve(t, lv);
  } catch (e) {
    threw = true;
    check(`resolve(${name}) 不抛异常`, false, e.message);
  }
  if (!threw) {
    check(`resolve(${name}) 不抛异常`, true);
    check(`resolve(${name}) 返回结构完整`, out && typeof out === 'object' && 'url' in out && 'via' in out && 'note' in out);
  }
}

// 6) 缺 id 时应给出明确 note
const r2 = await qq.resolve({}, '128k');
check('缺 id 时 url 为空且 note 说明', r2.url === '' && /songmid/.test(r2.note), r2.note);

// 7) search 非法关键词不抛异常
for (const kw of ['', '   ', 'a'.repeat(300), '不存在的歌手名zzzz@@@']) {
  let ok = true;
  let out = [];
  try {
    out = await qq.search(kw, { limit: 5 });
  } catch (e) {
    ok = false;
    check(`search("${kw.slice(0, 12)}") 不抛异常`, false, e.message);
  }
  if (ok) {
    check(`search("${kw.slice(0, 12)}") 返回数组`, Array.isArray(out), `len=${out.length}`);
  }
}

// 8) search 返回字段完整性（用真实关键词）
const list = await qq.search('周杰伦', { limit: 3 });
check('search 有结果', list.length > 0, `len=${list.length}`);
if (list[0]) {
  const s = list[0];
  for (const k of ['source', 'id', 'name', 'artists', 'album', 'duration', 'cover', 'fee', 'vip', 'quality']) {
    check(`search 字段 ${k}`, Object.prototype.hasOwnProperty.call(s, k), typeof s[k]);
  }
  check('search.source 为 qq', s.source === 'qq', s.source);
  check('search.artists 是字符串数组', Array.isArray(s.artists) && s.artists.every((x) => typeof x === 'string'), JSON.stringify(s.artists));
  check('search.duration 为毫秒级(>10000)', Number(s.duration) > 10000, String(s.duration));
  check('search.quality 是非空数组', Array.isArray(s.quality) && s.quality.length > 0, `len=${(s.quality || []).length}`);
  check('search.quality 元素含 level/label/br', s.quality.every((q) => q.level && q.label && q.br !== undefined));
  check('search.fee 在枚举内', ['free', 'paid', 'vip', 'vip-down'].includes(s.fee), s.fee);
  check('search.vip 为布尔', typeof s.vip === 'boolean', String(s.vip));
  check('search.cover 为空或 URL', s.cover === '' || /^https:\/\//.test(s.cover), s.cover.slice(0, 60));
}

// 9) 超时设置生效（8s），用不可达地址验证不挂死
const t0 = Date.now();
await qq.resolve({ id: 'ZZZZZZZZZZZZZZ', vip: true, fee: 'paid' }, 'flac');
const cost = Date.now() - t0;
check('无效 mid 全链兜底在 40s 内结束', cost < 40000, `${cost}ms`);

console.log('='.repeat(80));
console.log(`契约验收: 通过 ${pass.length} / 失败 ${fail.length}`);
console.log('='.repeat(80));
for (const p of pass) console.log('  ✓ ' + p);
if (fail.length) {
  console.log('\n失败项:');
  for (const f of fail) console.log('  ✗ ' + f);
  process.exitCode = 1;
} else {
  console.log('\n全部通过');
}
