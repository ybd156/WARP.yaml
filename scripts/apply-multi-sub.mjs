#!/usr/bin/env node
// 给 fork 的 _worker.js 打「多订阅」补丁：
//
//   1) 把 handleSub() 里的主订阅 token 校验替换成 matchSubscription()（主 token 或附加订阅 token 均可），
//      附加订阅拉取时调用 recordExtraSubPull() 计数；
//   2) 附加订阅优先使用自己那套 WARP 设备凭证（subMatch.wg / subMatch.masque），
//      老记录没有独立凭证时退回全局 KV（warp:wg:v1 / warp:masque:v1）；
//   3) 给 export default 增加 scheduled()：定时清理已过期附加订阅并注销其 WARP 设备。
//   matchSubscription / recordExtraSubPull / handleSubs / sweepExpiredExtraSubs 等实现由
//   scripts/hidden-admin-src.js 提供（apply-admin-entry.mjs 注入），所以本脚本必须在
//   apply-admin-entry.mjs 之后运行。
//
// 用法：
//   node scripts/apply-multi-sub.mjs          幂等应用补丁并校验
//   node scripts/apply-multi-sub.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '_worker.js');
const checkOnly = process.argv.includes('--check');

const OLD_BLOCK = [
  '    const stored = await readSubToken(env);',
  '    if (!stored || !safeEqual(token, stored)) return subNotFound();',
].join('\n');

const NEW_BLOCK = [
  '    const subMatch = await matchSubscription(env, token);',
  '    if (!subMatch) return subNotFound();',
  '    await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua);',
].join('\n');

// 旧版补丁结果（只给附加订阅计数）→ 升级成 recordSubPull（主/附加计数 + 来源 IP + 访问日志）
const LEGACY_BLOCK = [
  '    const subMatch = await matchSubscription(env, token);',
  '    if (!subMatch) return subNotFound();',
  '    if (subMatch.kind === "extra") await recordExtraSubPull(env, token);',
].join('\n');

// 上一版 recordSubPull（不含 UA）→ 补上 UA
const PREV_BLOCK = [
  '    const subMatch = await matchSubscription(env, token);',
  '    if (!subMatch) return subNotFound();',
  '    await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "");',
].join('\n');

const CREDS_OLD = [
  '    const wg = await kvJson(env, KV_WG);',
  '    const masque = await kvJson(env, KV_MASQUE);',
  '    if (!wg || !masque) return subNotFound();',
].join('\n');

const CREDS_NEW = [
  '    const ownCreds = subMatch.kind === "extra" && subMatch.wg && subMatch.masque;',
  '    const wg = ownCreds ? subMatch.wg : await kvJson(env, KV_WG);',
  '    const masque = ownCreds ? subMatch.masque : await kvJson(env, KV_MASQUE);',
  '    if (!wg || !masque) return subNotFound();',
].join('\n');

// 性能补丁（apply-perf.mjs）之后的形式：拉取记录走 ctx.waitUntil、凭证并行读
const NEW_BLOCK_PERF = NEW_BLOCK.replace(
  '    await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua);',
  '    await runInBackground(ctx, recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua));',
);
const CREDS_NEW_PERF = CREDS_NEW.replace(
  '    const wg = ownCreds ? subMatch.wg : await kvJson(env, KV_WG);\n    const masque = ownCreds ? subMatch.masque : await kvJson(env, KV_MASQUE);',
  '    const [wg, masque] = ownCreds\n        ? [subMatch.wg, subMatch.masque]\n        : await Promise.all([kvJson(env, KV_WG), kvJson(env, KV_MASQUE)]);',
);

const SCHED_OLD = [
  'export default {',
  '    async fetch(request, env) {',
].join('\n');

const SCHED_NEW = [
  'export default {',
  '    async scheduled(event, env, ctx) {',
  '        try {',
  '            await sweepExpiredExtraSubs(env);',
  '        } catch { /* 定时清理失败不影响下次触发 */ }',
  '    },',
  '    async fetch(request, env) {',
].join('\n');

const REQUIRED_HELPERS = [
  'const KV_EXTRA_SUBS = "sub:extras:v1";',
  'async function matchSubscription(env, token) {',
  'async function recordExtraSubPull(env, token) {',
  'async function registerSubCredentials() {',
  'async function revokeExtraSubCreds(it) {',
  'async function sweepExpiredExtraSubs(env) {',
  'async function handleSubs(env, request, url, host, ua, method) {',
  'if (rel === "/api/subs") {',
];

const problems = [];

const original = fs.readFileSync(file, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
let lf = original.replace(/\r\n/g, '\n');

for (const needle of REQUIRED_HELPERS) {
  if (!lf.includes(needle)) {
    problems.push(`_worker.js 缺少多订阅辅助实现：${needle}（先运行 node scripts/apply-admin-entry.mjs）`);
  }
}

/** 幂等替换一段：已应用则跳过；否则要求 old 恰好出现 1 次。 */
function swap(label, oldStr, newStr) {
  if (lf.includes(newStr)) return;
  const count = lf.split(oldStr).length - 1;
  if (count !== 1) {
    problems.push(`${label} 锚点应恰好出现 1 次，实际 ${count} 次`);
    return;
  }
  lf = lf.replace(oldStr, newStr);
}

if (lf.includes(LEGACY_BLOCK)) lf = lf.replace(LEGACY_BLOCK, NEW_BLOCK);
if (lf.includes(PREV_BLOCK)) lf = lf.replace(PREV_BLOCK, NEW_BLOCK);
if (!lf.includes(NEW_BLOCK) && !lf.includes(NEW_BLOCK_PERF)) swap('handleSub 订阅 token 校验', OLD_BLOCK, NEW_BLOCK);
if (!lf.includes(CREDS_NEW) && !lf.includes(CREDS_NEW_PERF)) swap('handleSub 订阅凭证读取', CREDS_OLD, CREDS_NEW);
const SCHED_NEW_WITH_CRON = SCHED_NEW.replace(
  '        try {\n            await sweepExpiredExtraSubs(env);',
  '        try {\n            await recordCronRun(env);\n            await sweepExpiredExtraSubs(env);',
);
const SCHED_NEW_CTX = SCHED_NEW.replace('    async fetch(request, env) {', '    async fetch(request, env, ctx) {');
const SCHED_NEW_WITH_CRON_CTX = SCHED_NEW_WITH_CRON.replace('    async fetch(request, env) {', '    async fetch(request, env, ctx) {');
if (!lf.includes(SCHED_NEW_WITH_CRON) && !lf.includes(SCHED_NEW_WITH_CRON_CTX) && !lf.includes(SCHED_NEW_CTX)) swap('export default 定时清理入口', SCHED_OLD, SCHED_NEW);

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}

const text = eol === '\n' ? lf : lf.replace(/\n/g, eol);
if (text !== original) {
  if (checkOnly) {
    console.error('[fail] _worker.js 未应用多订阅补丁（运行 node scripts/apply-multi-sub.mjs）');
    process.exit(1);
  }
  fs.writeFileSync(file, text);
  console.log('_worker.js: 多订阅补丁已应用');
}

// 应用后校验
const finalLf = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
if (!finalLf.includes(NEW_BLOCK) && !finalLf.includes(NEW_BLOCK_PERF)) problems.push('_worker.js handleSub 未使用 matchSubscription');
if (finalLf.includes(OLD_BLOCK)) problems.push('_worker.js handleSub 仍保留旧的单 token 校验');
const RECORD_FINAL_OK = finalLf.includes('await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua);')
  || finalLf.includes('runInBackground(ctx, recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua));');
if (!RECORD_FINAL_OK) {
  problems.push('_worker.js handleSub 缺少拉取记录（计数 / IP / 日志）');
}
if (!finalLf.includes(CREDS_NEW) && !finalLf.includes(CREDS_NEW_PERF)) problems.push('_worker.js handleSub 未优先使用附加订阅独立凭证');
const SCHED_FINAL_OK = finalLf.includes(SCHED_NEW) || finalLf.includes(SCHED_NEW_WITH_CRON) || finalLf.includes(SCHED_NEW_CTX) || finalLf.includes(SCHED_NEW_WITH_CRON_CTX);
if (!SCHED_FINAL_OK) problems.push('_worker.js 缺少 scheduled() 定时清理入口');

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
console.log(checkOnly ? 'Multi-subscription patch check passed.' : 'Multi-subscription patch applied.');
