#!/usr/bin/env node
// 附加订阅节点类型覆盖补丁（在 apply-node-options.mjs 之后运行）：
//   把 handleSub 里两处 `nodeOptions.exclude` 改成 `effectiveNodeExclude(subMatch, nodeOptions)`，
//   使「单条附加订阅自带 nodeExclude」优先于全局「节点下发」配置；没有覆盖时退回全局值。
//
// 依赖：scripts/hidden-admin-src.js 提供 effectiveNodeExclude（apply-admin-entry.mjs 注入）。
//
// 用法：
//   node scripts/apply-sub-overrides.mjs          幂等应用补丁并校验
//   node scripts/apply-sub-overrides.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '_worker.js');
const checkOnly = process.argv.includes('--check');

const PAIRS = [
  [
    'body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6, nodeOptions.exclude);',
    'body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6, effectiveNodeExclude(subMatch, nodeOptions));',
  ],
  [
    'body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, nodeOptions.exclude, isClashMiIosUa(ua));',
    'body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, effectiveNodeExclude(subMatch, nodeOptions), isClashMiIosUa(ua));',
  ],
];

const problems = [];
const original = fs.readFileSync(file, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
let lf = original.replace(/\r\n/g, '\n');

if (!lf.includes('function effectiveNodeExclude(subMatch, nodeOptions) {')) {
  problems.push('_worker.js 缺少 effectiveNodeExclude（先运行 node scripts/apply-admin-entry.mjs）');
}

for (const [oldStr, newStr] of PAIRS) {
  if (lf.includes(newStr)) continue;
  const count = lf.split(oldStr).length - 1;
  if (count !== 1) {
    problems.push(`handleSub 节点覆盖锚点应恰好出现 1 次，实际 ${count} 次：${oldStr}`);
    continue;
  }
  lf = lf.replace(oldStr, newStr);
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}

const text = eol === '\n' ? lf : lf.replace(/\n/g, eol);
if (text !== original) {
  if (checkOnly) {
    console.error('[fail] _worker.js 未应用附加订阅节点覆盖补丁（运行 node scripts/apply-sub-overrides.mjs）');
    process.exit(1);
  }
  fs.writeFileSync(file, text);
  console.log('_worker.js: 附加订阅节点覆盖补丁已应用');
}

const finalLf = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
for (const [, newStr] of PAIRS) {
  if (!finalLf.includes(newStr)) problems.push(`_worker.js 缺少补丁结果：${newStr}`);
}
if (!problems.length && finalLf.includes('生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, nodeOptions.exclude);')) {
  problems.push('_worker.js 仍保留未覆盖的节点下发调用');
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
console.log(checkOnly ? 'Sub node override patch check passed.' : 'Sub node override patch applied.');
