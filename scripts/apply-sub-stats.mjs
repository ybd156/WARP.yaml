#!/usr/bin/env node
// 订阅统计与访问日志补丁（配合 scripts/hidden-admin-src.js 的 recordSubPull / appendAccessLog / handleAccessLogs）：
//
//   1) handleSub() 增加第 5 个参数 clientIp，fetch 路由把 requestClientIp(request) 传进去
//      （拉取来源 IP 用于面板展示与访问日志）；
//   2) handleLogin() 成功与失败都写一条登录日志（账号、IP、UA）；
//   3) 校验 hidden-admin-src 注入的辅助函数（recordSubPull / handleAccessLogs / /api/logs 路由）存在。
//
// 用法：
//   node scripts/apply-sub-stats.mjs          幂等应用补丁并校验
//   node scripts/apply-sub-stats.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '_worker.js');
const checkOnly = process.argv.includes('--check');

const SIG_OLD = 'async function handleSub(env, url, ua, includeIpv6 = false) {';
const SIG_NEW = 'async function handleSub(env, url, ua, includeIpv6 = false, clientIp = "") {';
const SIG_NEW_CTX = 'async function handleSub(env, url, ua, includeIpv6 = false, clientIp = "", ctx = null) {';

const CALL_OLD = 'return await handleSub(env, url, ua, isIpv6Request(request));';
const CALL_NEW = 'return await handleSub(env, url, ua, isIpv6Request(request), requestClientIp(request));';
const CALL_NEW_CTX = 'return await handleSub(env, url, ua, isIpv6Request(request), requestClientIp(request), ctx);';

const LOGIN_FAIL_OLD = [
  '        recordLoginFailure(ip);',
  '        return json({ ok: false, error: "账号或密码不正确" }, 401);',
].join('\n');
const LOGIN_FAIL_NEW = [
  '        recordLoginFailure(ip);',
  '        await appendAccessLog(env, { type: "login", ok: false, user: username, ip: requestClientIp(request) || ip, ua: requestUa(request) });',
  '        return json({ ok: false, error: "账号或密码不正确" }, 401);',
].join('\n');

const LOGIN_OK_OLD = [
  '    LOGIN_FAIL_STORE.delete(ip);',
  '    const headers = new Headers(JSON_HEADERS);',
].join('\n');
const LOGIN_OK_NEW = [
  '    LOGIN_FAIL_STORE.delete(ip);',
  '    await appendAccessLog(env, { type: "login", ok: true, user: username, ip: requestClientIp(request) || ip, ua: requestUa(request) });',
  '    const headers = new Headers(JSON_HEADERS);',
].join('\n');

const REQUIRED_HELPERS = [
  'async function recordSubPull(env, subMatch, ip, ua) {',
  'async function appendAccessLog(env, entry) {',
  'async function handleAccessLogs(env) {',
  'async function handlePrivacy(env, request, method) {',
  'async function handleAuditLogs(env) {',
  'async function handleDiag(env, url, host, ua, request) {',
  'async function recordCronRun(env) {',
  'if (rel === "/api/logs") {',
  'if (rel === "/api/privacy") {',
  'if (rel === "/api/audit") {',
  'if (rel === "/api/diag") {',
  'recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua)',
];

const CRON_OLD = [
  '        try {',
  '            await sweepExpiredExtraSubs(env);',
  '        } catch { /* 定时清理失败不影响下次触发 */ }',
].join('\n');
const CRON_NEW = [
  '        try {',
  '            await recordCronRun(env);',
  '            await sweepExpiredExtraSubs(env);',
  '        } catch { /* 定时清理失败不影响下次触发 */ }',
].join('\n');

const RESET_OLD = [
  '    const token = next.token;',
  '    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}&interval=24`, revoked: { wg: revokedWg, masque: revokedMasque } });',
].join('\n');
const RESET_NEW = [
  '    const token = next.token;',
  '    await appendAuditLog(env, "subtoken.reset", "重置主订阅链接（轮换 WARP 设备）", "", ua);',
  '    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}&interval=24`, revoked: { wg: revokedWg, masque: revokedMasque } });',
].join('\n');

const problems = [];

const original = fs.readFileSync(file, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
let lf = original.replace(/\r\n/g, '\n');

for (const needle of REQUIRED_HELPERS) {
  if (!lf.includes(needle)) {
    problems.push(`_worker.js 缺少订阅统计辅助实现：${needle}（先运行 node scripts/apply-admin-entry.mjs 与 apply-multi-sub.mjs）`);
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

if (!lf.includes(SIG_NEW) && !lf.includes(SIG_NEW_CTX)) swap('handleSub 增加 clientIp 参数', SIG_OLD, SIG_NEW);
if (!lf.includes(CALL_NEW) && !lf.includes(CALL_NEW_CTX)) swap('fetch 向 handleSub 传来源 IP', CALL_OLD, CALL_NEW);
swap('handleLogin 记录失败登录', LOGIN_FAIL_OLD, LOGIN_FAIL_NEW);
swap('handleLogin 记录成功登录', LOGIN_OK_OLD, LOGIN_OK_NEW);
swap('scheduled 记录 cron 运行时间', CRON_OLD, CRON_NEW);
swap('handleSubTokenReset 写操作审计', RESET_OLD, RESET_NEW);

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}

const text = eol === '\n' ? lf : lf.replace(/\n/g, eol);
if (text !== original) {
  if (checkOnly) {
    console.error('[fail] _worker.js 未应用订阅统计补丁（运行 node scripts/apply-sub-stats.mjs）');
    process.exit(1);
  }
  fs.writeFileSync(file, text);
  console.log('_worker.js: 订阅统计与访问日志补丁已应用');
}

const finalLf = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
for (const needle of [SIG_NEW, CALL_NEW, 'await recordCronRun(env);', 'await appendAuditLog(env, "subtoken.reset"']) {
  const alt = needle === SIG_NEW ? SIG_NEW_CTX : (needle === CALL_NEW ? CALL_NEW_CTX : null);
  if (!finalLf.includes(needle) && !(alt && finalLf.includes(alt))) problems.push(`_worker.js 缺少补丁结果：${needle}`);
}
if (!finalLf.includes('await appendAccessLog(env, { type: "login", ok: true, user: username')) {
  problems.push('_worker.js handleLogin 缺少成功登录日志');
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
console.log(checkOnly ? 'Sub stats patch check passed.' : 'Sub stats patch applied.');
