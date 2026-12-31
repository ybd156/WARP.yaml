#!/usr/bin/env node
// 性能优化补丁（/sub 热路径）：
//   1) 入口 fetch 接住 ctx；handleSub 的拉取记录（访问日志 + 拉取计数）改为 ctx.waitUntil 后台执行，
//      不阻塞订阅响应；无 ctx（如单测两参调用）时仍原样 await，保证行为可测。
//   2) matchSubscription 的 token / 主订阅到期 / 附加订阅列表三次 KV 读取合并为一轮并行。
//   3) handleSub 里主订阅的 wg / masque 凭证两次 KV 读取合并为一轮并行。
// 其中 (2) 与 runInBackground 位于隐藏后台源码 scripts/hidden-admin-src.js，需要同步改两份：
//   该片段文件本身 + _worker.js 内嵌块（两者必须逐字一致，否则 apply-node-options 校验会报不一致）。
// 必须在 apply-sub-stats.mjs 之后运行（依赖其 handleSub 签名与 recordSubPull 调用）。
//
// 用法：
//   node scripts/apply-perf.mjs          应用并校验
//   node scripts/apply-perf.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerFile = path.join(root, '_worker.js');
const fragmentFile = path.join(root, 'scripts', 'hidden-admin-src.js');
const checkOnly = process.argv.includes('--check');

const HELPER = [
  '/** 有 ctx 时把收尾工作（访问日志 / 拉取统计）放进 waitUntil，不阻塞响应；无 ctx（测试）时原样等待。 */',
  'function runInBackground(ctx, promise) {',
  '    if (ctx && typeof ctx.waitUntil === "function") {',
  '        try {',
  '            ctx.waitUntil(Promise.resolve(promise).catch(() => {}));',
  '            return;',
  '        } catch { /* waitUntil 不可用时回退为等待 */ }',
  '    }',
  '    return promise;',
  '}',
  '',
].join('\n');

const MATCH_OLD = [
  '    const main = await readSubToken(env);',
  '    if (main && safeEqual(token, main)) {',
  '        const mainExpiresAt = await readMainSubExpiry(env);',
  '        if (isMainSubExpired(mainExpiresAt)) return null;',
  '        return { kind: "main", token: main };',
  '    }',
  '    const list = await readExtraSubs(env);',
].join('\n');

const MATCH_NEW = [
  '    // 三个 KV 读互不依赖，合并为一轮并行，省一次 /sub 往返',
  '    const [main, list, mainExpiresAt] = await Promise.all([',
  '        readSubToken(env),',
  '        readExtraSubs(env),',
  '        readMainSubExpiry(env),',
  '    ]);',
  '    if (main && safeEqual(token, main)) {',
  '        if (isMainSubExpired(mainExpiresAt)) return null;',
  '        return { kind: "main", token: main };',
  '    }',
].join('\n');

const RECORD_OLD = '    await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua);';
const RECORD_NEW = '    await runInBackground(ctx, recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua));';

const CREDS_OLD = [
  '    const wg = ownCreds ? subMatch.wg : await kvJson(env, KV_WG);',
  '    const masque = ownCreds ? subMatch.masque : await kvJson(env, KV_MASQUE);',
].join('\n');
const CREDS_NEW = [
  '    const [wg, masque] = ownCreds',
  '        ? [subMatch.wg, subMatch.masque]',
  '        : await Promise.all([kvJson(env, KV_WG), kvJson(env, KV_MASQUE)]);',
].join('\n');

const SIG_OLD = 'async function handleSub(env, url, ua, includeIpv6 = false, clientIp = "") {';
const SIG_NEW = 'async function handleSub(env, url, ua, includeIpv6 = false, clientIp = "", ctx = null) {';

const CALL_OLD = 'return await handleSub(env, url, ua, isIpv6Request(request), requestClientIp(request));';
const CALL_NEW = 'return await handleSub(env, url, ua, isIpv6Request(request), requestClientIp(request), ctx);';

const FETCH_OLD = '    async fetch(request, env) {';
const FETCH_NEW = '    async fetch(request, env, ctx) {';

const problems = [];

function patchFile(label, filePath, mode) {
  const original = fs.readFileSync(filePath, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let lf = original.replace(/\r\n/g, '\n');

  function swap(name, oldStr, newStr) {
    if (lf.includes(newStr)) return;
    const count = lf.split(oldStr).length - 1;
    if (count !== 1) {
      problems.push(`${label} ${name} 锚点应恰好出现 1 次，实际 ${count} 次`);
      return;
    }
    lf = lf.replace(oldStr, newStr);
  }

  if (mode === 'fragment') {
    if (!lf.includes('function runInBackground(ctx, promise) {')) {
      const anchor = 'async function matchSubscription(env, token) {';
      const cnt = lf.split(anchor).length - 1;
      if (cnt !== 1) problems.push(`${label} runInBackground 插入点应恰好出现 1 次，实际 ${cnt} 次`);
      else lf = lf.replace(anchor, HELPER + '\n' + anchor);
    }
    swap('matchSubscription 并行读 KV', MATCH_OLD, MATCH_NEW);
  } else {
    swap('handleSub 签名补 ctx', SIG_OLD, SIG_NEW);
    swap('fetch 向 handleSub 传 ctx', CALL_OLD, CALL_NEW);
    swap('handleSub 拉取记录后台执行', RECORD_OLD, RECORD_NEW);
    swap('handleSub 凭证并行读', CREDS_OLD, CREDS_NEW);
    swap('export default fetch 接住 ctx', FETCH_OLD, FETCH_NEW);
  }

  const text = eol === '\n' ? lf : lf.replace(/\n/g, eol);
  if (text !== original) {
    if (checkOnly) {
      problems.push(`${label} 未应用性能补丁（运行 node scripts/apply-perf.mjs）`);
    } else {
      fs.writeFileSync(filePath, text);
      console.log(`${label}: 性能补丁已应用`);
    }
  }

  const finalLf = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  const need = mode === 'fragment'
    ? ['function runInBackground(ctx, promise) {', MATCH_NEW]
    : [SIG_NEW, CALL_NEW, RECORD_NEW, CREDS_NEW, FETCH_NEW];
  for (const s of need) {
    if (!finalLf.includes(s)) problems.push(`${label} 缺少性能补丁片段：${s.split('\n')[0]}`);
  }
}

patchFile('scripts/hidden-admin-src.js', fragmentFile, 'fragment');
patchFile('_worker.js', workerFile, 'worker');

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
console.log(checkOnly ? 'Perf patch check passed.' : 'Perf patch applied.');
