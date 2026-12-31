#!/usr/bin/env node
// 「落地家宽 + 落地自动」分流补丁的桩测试：用 vm 抽出 _worker.js 的落地渲染函数 + MIHOMO_TEMPLATE + renderMihomoConfig，
// 验证：敏感规则走「🏠 落地家宽」、普通境外流量走「🚀 节点选择」；无落地节点时敏感流量回退节点选择且不渲染自动组；
//       有落地节点时自动组渲染并挂在落地家宽首项；占位符不残留。
// 用法：node scripts/test-landing-split.mjs

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/\r\n/g, '\n');

function grab(startMarker, endMarker, from = 0) {
  const i = src.indexOf(startMarker, from);
  if (i < 0) throw new Error(`_worker.js 缺少锚点: ${startMarker}`);
  const j = src.indexOf(endMarker, i + startMarker.length);
  if (j < 0) throw new Error(`_worker.js 缺少锚点: ${endMarker}`);
  return src.slice(i, j);
}

const landingBlock = grab('const LANDING_AUTO_GROUP_NAME =', '/**\n * 按 MIHOMO_TEMPLATE 头部注释');
const templateStart = src.indexOf('const MIHOMO_TEMPLATE = `');
if (templateStart < 0) throw new Error('_worker.js 缺少 MIHOMO_TEMPLATE');
// 模板正文注释里可能出现反引号，按行尾的 "\n`;" 定位结束（模板以独占一行的 `; 收尾）
const templateEnd = src.indexOf('\n`;', templateStart);
if (templateEnd < 0) throw new Error('MIHOMO_TEMPLATE 未闭合');
const templateBlock = src.slice(templateStart, templateEnd + 3);
const renderBlock = grab('function renderNodeNames(', 'const LANDING_AUTO_GROUP_NAME =');
const configBlock = grab('function renderMihomoConfig(', '\n/**\n * 生成最终订阅 YAML');

const sandbox = { JSON, String, Array, Error };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(
  [
   // 新上游的落地排序（compareVpnGateNames / vpnGateSortKey）依赖这两个命名常量（定义在渲染区之外）
   'const VPNGATE_LABEL_HOME = "住宅";',
   'const VPNGATE_LABEL_IDC = "机房";',
   'const VPNGATE_NAME_RE = /^(?:[\\u{1F1E6}-\\u{1F1FF}]{2}|🏳️) .+-(?:住宅|机房)-[1-9]\\d*$/u;',
   templateBlock, landingBlock, renderBlock, configBlock,
   'globalThis.__api = { MIHOMO_TEMPLATE, renderLandingProxies, renderLandingAutoGroup, renderMihomoConfig, LANDING_AUTO_GROUP_NAME, LANDING_HOME_GROUP_NAME };'].join('\n'),
  sandbox,
);
const { MIHOMO_TEMPLATE, renderLandingProxies, renderLandingAutoGroup, renderMihomoConfig, LANDING_AUTO_GROUP_NAME, LANDING_HOME_GROUP_NAME } = sandbox.__api;

let failed = 0;
function check(cond, label) {
  if (cond) console.log(`[ok] ${label}`);
  else {
    console.error(`[FAIL] ${label}`);
    failed += 1;
  }
}

const dataLines = (yaml) => yaml.split('\n').filter((l) => !/^\s*#/.test(l));
const groupProxies = (yaml, groupName) => {
  const lines = dataLines(yaml);
  const i = lines.findIndex((l) => l.trim() === `- name: ${JSON.stringify(groupName)}`);
  if (i < 0) return null;
  const line = lines.slice(i + 1).find((l) => l.trim().startsWith('proxies:'));
  if (!line) return null;
  const inner = line.trim().replace(/^proxies:\s*\[/, '').replace(/\]$/, '');
  return inner.split(/,\s*/).map((s) => (s.startsWith('"') ? JSON.parse(s) : s));
};
const FAKE_PROXIES = '\n  - name: "AmneziaWG-1"\n    type: socks5\n    server: 127.0.0.1\n    port: 1080';

// 1) 无落地节点：落地家宽只有 🚀 节点选择（敏感流量回退 WARP 直连），不输出自动组
{
  check(LANDING_AUTO_GROUP_NAME === '🏠 落地自动', '组名 = 🏠 落地自动');
  check(LANDING_HOME_GROUP_NAME === '🏠 落地家宽', '组名 = 🏠 落地家宽');
  check(renderLandingProxies([]) === '["🚀 节点选择"]', 'case1 空落地名 -> 落地家宽仅 [🚀 节点选择]');
  check(renderLandingProxies(null) === '["🚀 节点选择"]', 'case2 null -> 落地家宽仅 [🚀 节点选择]');
  check(renderLandingAutoGroup([]) === '' && renderLandingAutoGroup(['', null]) === '', 'case3 无有效落地名 -> 自动组为空串');
  const yaml = renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: [] });
  const data = dataLines(yaml);
  check(data.some((l) => l.trim() === 'proxies: ["🚀 节点选择"]'), 'case4 无落地节点：落地家宽 proxies = ["🚀 节点选择"]');
  check(!data.some((l) => l.includes('落地自动')), 'case5 无落地节点：不渲染落地自动组');
  check(!data.some((l) => /__[A-Z0-9_]+__/.test(l)), 'case6 无落地节点：占位符不残留');
  check(!yaml.split('\n').some((l) => l.trim() === '__LANDING_AUTO_GROUP__'), 'case7 无落地节点：占位行整行删除');
}

// 2) 有落地节点：自动组渲染 + 挂在落地家宽首项，节点选择第二项
{
const names = ['🇯🇵 日本-住宅-1', '🇹🇭 泰国-住宅-1'];
check(
  renderLandingProxies(names) === '["🏠 落地自动", "🚀 节点选择", "🇯🇵 日本-住宅-1", "🇹🇭 泰国-住宅-1"]',
    'case8 有落地节点：落地家宽成员顺序 = 落地自动 / 节点选择 / 各落地节点',
  );
  check(renderLandingProxies(['', null, 'A']) === '["🏠 落地自动", "🚀 节点选择", "A"]', 'case9 空名/ null 被过滤');
  check(
  renderLandingProxies(['🇹🇭 泰国-住宅-1', '🇯🇵 日本-住宅-10', '🇯🇵 日本-住宅-2', '🇯🇵 日本-机房-1', '🇦🇺 澳大利亚-住宅-1']) ===
  '["🏠 落地自动", "🚀 节点选择", "🇦🇺 澳大利亚-住宅-1", "🇯🇵 日本-住宅-2", "🇯🇵 日本-住宅-10", "🇯🇵 日本-机房-1", "🇹🇭 泰国-住宅-1"]',
    'case9b 落地节点按「国家代码升序 → 住宅先于机房 → 序号数值升序」排序（保留新上游排序行为）',
  );
  const auto = renderLandingAutoGroup(names);
  const autoLines = auto.split('\n').filter((l) => !/^\s*#/.test(l));
  check(auto.includes('- name: "🏠 落地自动"'), 'case10 自动组 name 正确');
  check(autoLines.some((l) => l.trim() === 'type: url-test'), 'case11 自动组 type: url-test');
  check(autoLines.some((l) => l.trim() === 'url: "https://www.gstatic.com/generate_204"'), 'case12 自动组测速 url 正确');
  check(autoLines.some((l) => l.trim() === 'interval: 300') && autoLines.some((l) => l.trim() === 'tolerance: 50'), 'case13 interval 300 / tolerance 50');
check(autoLines.some((l) => l.trim() === 'proxies: ["🇯🇵 日本-住宅-1", "🇹🇭 泰国-住宅-1"]'), 'case14 自动组成员只含落地节点（不含 🚀 节点选择）');
  check(!autoLines.some((l) => l.includes('节点选择')), 'case15 自动组不含 🚀 节点选择（防止直连测速永远胜出）');
  check(autoLines.every((l) => /^ {2}- name:/.test(l) || /^ {4}[a-z-]+:/.test(l)), 'case16 自动组缩进合法（2 空格列表项 / 4 空格属性）');

  const yaml = renderMihomoConfig(MIHOMO_TEMPLATE, {
    proxies: FAKE_PROXIES,
    nodeNames: ['AmneziaWG-1'],
    vpnGateNames: names,
  });
  const data = dataLines(yaml);
  check(data.filter((l) => l.trim() === '- name: "🏠 落地自动"').length === 1, 'case17 成品里落地自动组恰好出现 1 次');
check(data.some((l) => l.trim() === 'proxies: ["🏠 落地自动", "🚀 节点选择", "🇯🇵 日本-住宅-1", "🇹🇭 泰国-住宅-1"]'), 'case18 成品里落地家宽含落地自动');
  check(!data.some((l) => /__[A-Z0-9_]+__/.test(l)), 'case19 有落地节点：占位符不残留');
  const iHome = data.findIndex((l) => l.trim() === '- name: "🏠 落地家宽"');
  const iAuto = data.findIndex((l) => l.trim() === '- name: "🏠 落地自动"');
  const iRule = data.findIndex((l) => l.trim() === 'rule-providers:');
  check(iHome >= 0 && iAuto > iHome && iAuto < iRule, 'case20 落地自动组位于落地家宽之后、rule-providers 之前（仍在 proxy-groups 段内）');
  check(data.filter((l) => l.trim() === '- name: "AmneziaWG-1"').length === 1, 'case21 原有节点块仍存在');
  check(yaml === renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: names }), 'case22 输出确定性（两次渲染一致）');
}

// 3) 只传一个落地节点（不传 vpnGateProxies）：组内引用名仍合法（名来自 vpnGateNames）
{
  const yaml = renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: ['X1'] });
  const data = dataLines(yaml);
  check(data.some((l) => l.trim() === 'proxies: ["X1"]'), 'case23 单落地节点：自动组 proxies = ["X1"]');
  check(data.some((l) => l.trim() === 'proxies: ["🏠 落地自动", "🚀 节点选择", "X1"]'), 'case24 单落地节点：落地家宽正确');
}

// 3.5) Clash Mi iOS 启动测速保护：自动组只取少量代表节点，手选组和全量节点保持不变
{
  const allNodes = [
    'AmneziaWG-1', 'AmneziaWG-2', 'AmneziaWG-3',
    'MASQUE_H2-1', 'MASQUE_H2-2', 'MASQUE_H2-3',
    'MASQUE_H3-1', 'MASQUE_H3-2', 'MASQUE_H3-3',
  ];
  const expectedAuto = ['AmneziaWG-1', 'MASQUE_H2-1', 'MASQUE_H3-1'];
  const gateNames = ['🇯🇵 日本-住宅-1', '🇹🇭 泰国-住宅-1', '🇦🇺 澳大利亚-住宅-1', '🇺🇸 美国-住宅-1', '🇬🇧 英国-住宅-1', '🇸🇬 新加坡-住宅-1'];
  const sortedGateNames = ['🇦🇺 澳大利亚-住宅-1', '🇬🇧 英国-住宅-1', '🇯🇵 日本-住宅-1', '🇸🇬 新加坡-住宅-1', '🇹🇭 泰国-住宅-1', '🇺🇸 美国-住宅-1'];
  const build = (safeAutoTest) => renderMihomoConfig(MIHOMO_TEMPLATE, {
    proxies: FAKE_PROXIES,
    nodeNames: allNodes,
    vpnGateNames: gateNames,
    safeAutoTest,
  });
  const full = build(false);
  const safe = build(true);
  check(JSON.stringify(groupProxies(full, '⚡ 自动选择')) === JSON.stringify(allNodes), 'case32 默认自动组仍包含全部 WARP 节点（旧行为不变）');
  check(JSON.stringify(groupProxies(safe, '⚡ 自动选择')) === JSON.stringify(expectedAuto), 'case33 Clash Mi iOS 自动组每类协议只留 1 个测速候选');
  check(JSON.stringify(groupProxies(safe, '🚀 节点选择')) === JSON.stringify(['⚡ 自动选择', ...allNodes, 'DIRECT']), 'case34 Clash Mi iOS 手选组仍保留全部节点');
  check(JSON.stringify(groupProxies(full, '🏠 落地自动')) === JSON.stringify(sortedGateNames), 'case35 默认落地自动组包含全部落地节点');
  const safeLandingAuto = groupProxies(safe, '🏠 落地自动');
  check(Array.isArray(safeLandingAuto) && safeLandingAuto.length === 2, 'case36 Clash Mi iOS 落地自动组最多 2 个 OpenVPN 候选');
  check(JSON.stringify(groupProxies(safe, '🏠 落地家宽')) === JSON.stringify(['🏠 落地自动', '🚀 节点选择', ...sortedGateNames]), 'case37 Clash Mi iOS 落地手选组仍保留全部落地节点');
  check(safe.includes('AmneziaWG-3') && safe.includes('MASQUE_H2-3') && safe.includes('MASQUE_H3-3'), 'case38 未进入自动组的节点仍完整下发');
  check(!dataLines(safe).some((l) => /__[A-Z0-9_]+__/.test(l)), 'case39 Clash Mi iOS 输出无占位符残留');
}

// 4) 规则与规则集：敏感走落地家宽，普通境外走节点选择，顺序正确
{
const yaml = renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: ['🇯🇵 日本-住宅-1'] });
  const data = dataLines(yaml);
  const providers = ['landing-netflix', 'landing-disney', 'landing-hbo', 'landing-primevideo', 'landing-spotify', 'landing-tiktok', 'landing-paypal', 'landing-finance'];
  check(providers.every((p) => data.some((l) => l.trim() === `${p}:`)), 'case25 8 个落地敏感规则集都存在');
  check(data.filter((l) => /^ {2}- RULE-SET,landing-[a-z]+,🏠 落地家宽$/.test(l)).length === 8, 'case26 8 条落地敏感规则全部指向 🏠 落地家宽');
  check(data.some((l) => l.trim() === '- RULE-SET,proxy-domain,🚀 节点选择'), 'case27 proxy-domain 指向 🚀 节点选择');
  check(data.some((l) => l.trim() === '- MATCH,🚀 节点选择'), 'case28 MATCH 指向 🚀 节点选择');
  const idx = (needle) => data.findIndex((l) => l.trim() === needle);
  const iCn = idx('- RULE-SET,cn-domain,DIRECT');
  const iAi = idx('- RULE-SET,ai,🤖 AI智能体');
  const iProxy = idx('- RULE-SET,proxy-domain,🚀 节点选择');
  const iGeo = idx('- GEOIP,CN,DIRECT');
  const iMatch = idx('- MATCH,🚀 节点选择');
  check(iCn >= 0 && iCn < iAi && iAi < iProxy && iProxy < iGeo && iGeo < iMatch, 'case29 规则顺序：cn-domain < AI 分组 < proxy-domain < GEOIP < MATCH');
  check(!yaml.includes('落地选择'), 'case30 模板/成品里不再出现旧组名「落地选择」');
  check(!data.some((l) => l.includes('#🏠 落地家宽') || l.includes('#🏠 落地选择')), 'case31 DNS 代理后缀只用 🚀 节点选择（无落地组后缀）');
  check(JSON.stringify(groupProxies(yaml, '🤖 AI智能体')) === JSON.stringify(['🏠 落地家宽', '🇯🇵 日本-住宅-1']), 'case40 AI 分组默认跟随 🏠 落地家宽 并共享落地成员');
  const noLanding = renderMihomoConfig(MIHOMO_TEMPLATE, { proxies: FAKE_PROXIES, nodeNames: ['AmneziaWG-1'], vpnGateNames: [] });
  check(JSON.stringify(groupProxies(noLanding, '🤖 AI智能体')) === JSON.stringify(['🏠 落地家宽']), 'case41 无落地节点时 AI 分组只保留 🏠 落地家宽');
}

if (failed) {
  console.error(`${failed} 项失败`);
  process.exit(1);
}
console.log('All landing split group checks passed.');
