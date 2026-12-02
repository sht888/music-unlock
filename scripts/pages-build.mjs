import fs from 'node:fs';
import path from 'node:path';

/**
 * GitHub Pages 构建：把 public/ 变成纯静态站点，只做一件事 ——
 * 把 public/index.html 里的 <meta name="api-base" content="__API_BASE__">
 * 的占位符替换成仓库变量 vars.API_BASE_URL（为空则替换成空串 = 同源）。
 *
 * 注意只替换 `content="__API_BASE__"` 这一处：
 * JS 里还有 `s === '__API_BASE__'` 之类的守卫字符串，全局替换会把它污染成域名。
 */
const placeholder = '__API_BASE__';
const rawBase = String(process.env.API_BASE_URL || '').trim();
const base = rawBase.replace(/\/+$/, '');
const srcFile = path.join('public', 'index.html');
const outDir = process.env.OUT_DIR || 'dist';
const outFile = path.join(outDir, 'index.html');

const html = fs.readFileSync(srcFile, 'utf8');
const needle = `content="${placeholder}"`;

if (!html.includes(needle)) {
  console.error(`[pages] 警告：${srcFile} 里没找到 ${needle}，页面会保持原样（同源）`);
}

const out = html.replaceAll(needle, `content="${base}"`);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(outFile, out, 'utf8');

console.log(`[pages] API 基址 = ${base || '(空 → 同源)'}`);
console.log(`[pages] 产出 ${outFile}（${Buffer.byteLength(out)} 字节）`);

const check = fs.readFileSync(outFile, 'utf8');
const m = check.match(/<meta\s+name="api-base"\s+content="([^"]*)">/);
console.log(`[pages] 校验 meta：${m ? m[0] : '未找到'}`);
if (!m) process.exit(1);
if (m[1] !== base) {
  console.error('[pages] meta 内容与期望不一致，构建中止');
  process.exit(1);
}
// 拼址逻辑必须还在（防止误删 API_BASE + '/api/...' 的调用点）
for (const need of ["API_BASE + '/api/sources'", "API_BASE + '/api/search", "API_BASE + '/api/stream"]) {
  if (!check.includes(need)) {
    console.error(`[pages] 前端缺少拼址点：${need}`);
    process.exit(1);
  }
}
console.log('[pages] 校验通过');
