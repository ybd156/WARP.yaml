#!/usr/bin/env node
// 给 _worker.js 注入「隐藏后台入口」：默认 /、/admin、/api 全部 404，
// 只有隐藏路径（默认 /warp-panel-7f3c9a2e，可用 env ADMIN_PATH 覆盖）能进入管理员后台。
// 注入内容来自 scripts/hidden-admin-src.js，重复运行幂等。
//
// 用法：
//   node scripts/apply-admin-entry.mjs          应用并校验
//   node scripts/apply-admin-entry.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerPath = path.join(root, '_worker.js');
const fragmentPath = path.join(root, 'scripts', 'hidden-admin-src.js');
const checkOnly = process.argv.includes('--check');

const fragment = fs.readFileSync(fragmentPath, 'utf8').replace(/\r\n/g, '\n').trim();
if (!fragment.includes('/* ==== HIDDEN_ADMIN_START ==== */') ||
    !fragment.includes('/* ==== HIDDEN_ADMIN_END ==== */')) {
  console.error('[fatal] hidden-admin-src.js 缺少 HIDDEN_ADMIN 标记');
  process.exit(1);
}

const original = fs.readFileSync(workerPath, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
const norm = original.replace(/\r\n/g, '\n');

const BLOCK_RE = /\/\* ==== HIDDEN_ADMIN_START ==== \*\/[\s\S]*?\/\* ==== HIDDEN_ADMIN_END ==== \*\/\n?/;
const HOOK_RE = /\n[ \t]*\/\* HIDDEN_ADMIN_HOOK \*\/\n[ \t]*const __hiddenAdmin = await handleHiddenAdmin\(request, env, url, host, ua, method\);\n[ \t]*if \(__hiddenAdmin\) return __hiddenAdmin;/;

function build(src) {
  let out = src.replace(BLOCK_RE, '').replace(HOOK_RE, '');
  // 收敛移除块之后 export default 前的空行，保证重复运行结果稳定
  out = out.replace(/\n{2,}(export default \{)/, '\n\n$1');

  const exportIdx = out.indexOf('\nexport default {');
  if (exportIdx < 0) throw new Error('找不到 `export default {` 入口');
  out = out.slice(0, exportIdx) + '\n\n' + fragment + '\n' + out.slice(exportIdx);

  let fetchIdx = out.indexOf('async fetch(request, env, ctx) {');
  if (fetchIdx < 0) fetchIdx = out.indexOf('async fetch(request, env) {');
  if (fetchIdx < 0) throw new Error('找不到 async fetch(request, env) {');
  const methodIdx = out.indexOf('const method = request.method.toUpperCase();', fetchIdx);
  if (methodIdx < 0) throw new Error('fetch 里找不到 method 声明');
  const m = /\n[ \t]*try \{\n/.exec(out.slice(methodIdx));
  if (!m) throw new Error('fetch 里找不到 try {');
  let at = methodIdx + m.index + m[0].length;
  // 若首次部署引导（apply-onboarding.mjs）已注入 hook，则把隐藏后台 hook 放在它后面，
  // 保证「引导先接管 / 与 /setup，再由隐藏后台门禁处理其余路径」的顺序，重建结果逐字节稳定。
  const ONBOARD_HOOK_RE = /[ \t]*\/\* ONBOARDING_HOOK \*\/\n[\s\S]*?if \(__onboardCfg\) env = withOnboardingAdmin\(env, __onboardCfg\);\n/;
  const ob = ONBOARD_HOOK_RE.exec(out.slice(at));
  if (ob) at = at + ob.index + ob[0].length;
  const hook = [
    '            /* HIDDEN_ADMIN_HOOK */',
    '            const __hiddenAdmin = await handleHiddenAdmin(request, env, url, host, ua, method);',
    '            if (__hiddenAdmin) return __hiddenAdmin;',
    '',
  ].join('\n');
  out = out.slice(0, at) + hook + out.slice(at);
  return out;
}

let built;
try {
  built = build(norm);
} catch (e) {
  console.error(`[fatal] ${e.message}`);
  process.exit(1);
}

const result = eol === '\r\n' ? built.replace(/\n/g, '\r\n') : built;

if (checkOnly) {
  if (result !== original) {
    console.error('[fail] 隐藏后台入口未注入或与 scripts/hidden-admin-src.js 不一致（运行 node scripts/apply-admin-entry.mjs 重新应用）');
    process.exit(1);
  }
  console.log('Hidden admin entry check passed.');
  process.exit(0);
}

if (result !== original) {
  fs.writeFileSync(workerPath, result);
  console.log('Hidden admin entry applied.');
} else {
  console.log('Hidden admin entry already up to date.');
}
