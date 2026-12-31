#!/usr/bin/env node
// 「节点下发过滤 + 订阅自动更新间隔」补丁：
//
//   1) _worker.js
//      - 新增辅助块 NODE_OPTIONS_HELPERS（KV: setting:nodes:v1）：normalizeNodeOptions /
//        loadNodeOptions / saveNodeOptions / activeProtocolOrder / parseSubInterval；
//      - 生成proxies / 生成完整配置 / 生成Shadowrocket链接 / 生成Shadowrocket订阅 追加尾参
//        `exclude = []`：按面板勾选跳过不下发的节点类型（AmneziaWG / MASQUE_H2 / MASQUE_H3），
//        exclude 含 "VPNGate" 时不下发 VPN Gate 落地节点；三类 WARP 全勾掉时回退为全部下发；
//      - handleSub：并行读 loadNodeOptions(env)，把 exclude 传给 mihomo / Shadowrocket 两条分支；
//      - YAML 响应头 profile-update-interval 改为按 /sub?interval=<小时> 计算（缺省 24，夹 1–168）；
//      - 所有 subUrl 带上 &interval=24，订阅链接自带自动更新间隔。
//   2) scripts/hidden-admin-src.js
//      - 新增 GET/POST /api/nodes（handleNodeOptions）：读/写 KV setting:nodes:v1；
//      - subUrl 同样带上 &interval=24。
//   3) 末尾重新运行 apply-admin-entry.mjs，把 hidden-admin-src.js 同步进 _worker.js。
//
// 用法：
//   node scripts/apply-node-options.mjs          幂等应用补丁并校验
//   node scripts/apply-node-options.mjs --check  只校验（CI 用，不写文件）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerFile = path.join(root, '_worker.js');
const hiddenFile = path.join(root, 'scripts', 'hidden-admin-src.js');
const checkOnly = process.argv.includes('--check');

const problems = [];
const notes = [];

const H_START = '/* ==== NODE_OPTIONS_HELPERS_START ==== */';
const H_END = '/* ==== NODE_OPTIONS_HELPERS_END ==== */';
const HELPERS = [
  H_START,
  '/* ---------------------------------------------------------------------------',
  ' * 7.z 节点下发过滤 + 订阅自动更新间隔（面板「节点下发」维护；KV: setting:nodes:v1）',
  ' *',
  ' * exclude 列出「不下发」的节点类型：AmneziaWG / MASQUE_H2 / MASQUE_H3 / VPNGate。',
  ' * 缺省（无记录 / 读取失败）一律不下发过滤 = 全部下发；三类 WARP 全勾掉时回退为全部下发，',
  ' * 避免订阅里一个节点都没有。',
  ' * 订阅链接自带 &interval=24（小时），/sub 按它回 profile-update-interval（1–168，非法回退 24）。',
  ' * ------------------------------------------------------------------------- */',
  'const KV_NODE_OPTIONS = "setting:nodes:v1";',
  'const NODE_CATEGORIES = [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3, "VPNGate"];',
  'const SUB_INTERVAL_DEFAULT_HOURS = 24;',
  'const SUB_INTERVAL_MIN_HOURS = 1;',
  'const SUB_INTERVAL_MAX_HOURS = 168;',
  '',
  '/** 归一化节点下发过滤：只保留已知类型，按固定顺序去重。 */',
  'function normalizeNodeOptions(raw) {',
  '    const src = raw && Array.isArray(raw.exclude) ? raw.exclude : [];',
  '    return { exclude: NODE_CATEGORIES.filter((name) => src.includes(name)) };',
  '}',
  '',
  '/** 读取 KV 里的节点下发过滤；缺省 / 失败 / 数据损坏一律「全部下发」。 */',
  'async function loadNodeOptions(env) {',
  '    try {',
  '        if (!env || !env.KV) return normalizeNodeOptions(null);',
  '        return normalizeNodeOptions(await kvJson(env, KV_NODE_OPTIONS));',
  '    } catch {',
  '        return normalizeNodeOptions(null);',
  '    }',
  '}',
  '',
  '/** 写入节点下发过滤；返回是否写成功。 */',
  'async function saveNodeOptions(env, raw) {',
  '    try {',
  '        if (!env || !env.KV) return false;',
  '        return await kvPutJson(env, KV_NODE_OPTIONS, normalizeNodeOptions(raw));',
  '    } catch {',
  '        return false;',
  '    }',
  '}',
  '',
  '/** 过滤后要生成的协议列表；全被勾掉时回退为全部下发。 */',
  'function activeProtocolOrder(exclude) {',
  '    const list = Array.isArray(exclude) ? exclude : [];',
  '    const kept = PROTOCOL_ORDER.filter((p) => !list.includes(p));',
  '    return kept.length ? kept : PROTOCOL_ORDER.slice();',
  '}',
  '',
  '/** /sub?interval=<小时>：自动更新间隔（1–168，缺省 / 非法回退 24）。 */',
  'function parseSubInterval(url) {',
  '    let raw = null;',
  '    try { raw = url && url.searchParams ? url.searchParams.get("interval") : null; } catch { raw = null; }',
  '    if (raw === null || raw === "" || !/^\\d+$/.test(raw)) return SUB_INTERVAL_DEFAULT_HOURS;',
  '    const n = Number(raw);',
  '    if (!Number.isFinite(n)) return SUB_INTERVAL_DEFAULT_HOURS;',
  '    return Math.min(SUB_INTERVAL_MAX_HOURS, Math.max(SUB_INTERVAL_MIN_HOURS, Math.trunc(n)));',
  '}',
  H_END,
].join('\n');

/** 订阅链接统一带上 &interval=24（已带则不重复）。 */
function addIntervalSuffix(text) {
  return text.replace(/(`\$\{url\.origin\}\/sub\?token=\$\{[A-Za-z0-9_$.]+\})(?!&interval)/g, '$1&interval=24');
}

/* ============================ _worker.js ============================ */
{
  const original = fs.readFileSync(workerFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let text = original;

  function replaceOnce(label, oldStr, newStr, appliedIf) {
    const o = toEol(oldStr);
    const n = toEol(newStr);
    if (text.includes(n)) return; // 已应用
    if (appliedIf && text.includes(toEol(appliedIf))) return; // 已被其它补丁改写后的形态
    const count = text.split(o).length - 1;
    if (count !== 1) {
      problems.push(`${label}：锚点出现 ${count} 次（期望 1 次）`);
      return;
    }
    text = text.replace(o, n);
    notes.push(`${label}：已应用`);
  }

  /* ---- 1. 辅助函数块（插在 IPv6 辅助块之后） ---- */
  const s = text.indexOf(H_START);
  const e = text.indexOf(H_END);
  if (s >= 0 && e > s) {
    const existing = text.slice(s, e + H_END.length);
    if (existing !== toEol(HELPERS)) {
      text = text.slice(0, s) + toEol(HELPERS) + text.slice(e + H_END.length);
      notes.push('NODE_OPTIONS helpers 块：已原位更新');
    }
  } else {
    const ipv6End = '/* ==== IPV6_TOGGLE_HELPERS_END ==== */';
    const at = text.indexOf(ipv6End);
    if (at < 0) {
      problems.push('_worker.js：找不到 IPV6_TOGGLE_HELPERS_END 锚点');
    } else {
      const cut = at + ipv6End.length;
      text = text.slice(0, cut) + '\n\n' + toEol(HELPERS) + text.slice(cut);
      notes.push('NODE_OPTIONS helpers 块：已插入');
    }
  }

  /* ---- 2. 生成proxies：追加 exclude 尾参，按 activeProtocolOrder 循环 ---- */
  replaceOnce(
    '生成proxies 签名与循环',
    [
      'function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false) {',
      '    const used = new Set();',
      '    const nodeNames = [];',
      '    const blocks = [];',
      '',
      '    for (const protocol of PROTOCOL_ORDER) {',
    ].join('\n'),
    [
      'function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false, exclude = []) {',
      '    const used = new Set();',
      '    const nodeNames = [];',
      '    const blocks = [];',
      '',
      '    for (const protocol of activeProtocolOrder(exclude)) {',
    ].join('\n'),
    'function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false, exclude = []) {',
  );

  /* ---- 3. 生成完整配置：追加 exclude 尾参，透传 生成proxies，VPNGate 可被过滤 ---- */
  replaceOnce(
    '生成完整配置 签名与调用',
    [
      'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, safeAutoTest = false) {',
      '    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel);',
      '    const gate = Array.isArray(vpnGateNodes) ? vpnGateNodes : [];',
    ].join('\n'),
    [
      'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, exclude = [], safeAutoTest = false) {',
      '    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel, exclude);',
      '    const gate = Array.isArray(vpnGateNodes) && !(Array.isArray(exclude) && exclude.includes("VPNGate")) ? vpnGateNodes : [];',
    ].join('\n'),
    'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, exclude = [], safeAutoTest = false) {',
  );

  /* ---- 4. Shadowrocket 链接 / 订阅：同样支持 exclude ---- */
  replaceOnce(
    '生成Shadowrocket链接 签名与循环',
    [
      'function 生成Shadowrocket链接(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false) {',
      '    const used = new Set();',
      '    const links = [];',
      '',
      '    for (const protocol of PROTOCOL_ORDER) {',
    ].join('\n'),
    [
      'function 生成Shadowrocket链接(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {',
      '    const used = new Set();',
      '    const links = [];',
      '',
      '    for (const protocol of activeProtocolOrder(exclude)) {',
    ].join('\n'),
    'function 生成Shadowrocket链接(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {',
  );
  replaceOnce(
    '生成Shadowrocket订阅 签名与透传',
    [
      'function 生成Shadowrocket订阅(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false) {',
      '    const links = 生成Shadowrocket链接(wg, masque, endpoints, includeIpv6);',
    ].join('\n'),
    [
      'function 生成Shadowrocket订阅(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {',
      '    const links = 生成Shadowrocket链接(wg, masque, endpoints, includeIpv6, exclude);',
    ].join('\n'),
    'function 生成Shadowrocket订阅(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {',
  );

  /* ---- 5. handleSub：读取节点下发过滤并传给两条分支 ---- */
  replaceOnce(
    'handleSub Shadowrocket 分支读过滤',
    [
      '            const endpoints = await resolveEndpoints(env, ua);',
      '            body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6);',
    ].join('\n'),
    [
      '            const [endpoints, nodeOptions] = await Promise.all([resolveEndpoints(env, ua), loadNodeOptions(env)]);',
      '            body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6, nodeOptions.exclude);',
    ].join('\n'),
    'const [endpoints, nodeOptions] = await Promise.all([resolveEndpoints(env, ua), loadNodeOptions(env)]);',
  );
  replaceOnce(
    'handleSub YAML 分支读过滤',
    [
      '            const [vpnGateNodes, endpoints, chainNodes, customRules, tunnelIpv6] = await Promise.all([',
      '                loadVPNGatePool(env),',
      '                resolveEndpoints(env, ua),',
      '                readChainNodes(env),',
      '                loadCustomRules(env),',
      '                loadTunnelIpv6(env),',
      '            ]);',
      '            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, isClashMiIosUa(ua));',
    ].join('\n'),
    [
      '            const [vpnGateNodes, endpoints, chainNodes, customRules, tunnelIpv6, nodeOptions] = await Promise.all([',
      '                loadVPNGatePool(env),',
      '                resolveEndpoints(env, ua),',
      '                readChainNodes(env),',
      '                loadCustomRules(env),',
      '                loadTunnelIpv6(env),',
      '                loadNodeOptions(env),',
      '            ]);',
      '            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, nodeOptions.exclude, isClashMiIosUa(ua));',
    ].join('\n'),
    'const [vpnGateNodes, endpoints, chainNodes, customRules, tunnelIpv6, nodeOptions] = await Promise.all([',
  );

  /* ---- 6. YAML 响应头：自动更新间隔按 ?interval= 计算 ---- */
  replaceOnce(
    'handleSub profile-update-interval',
    '            "profile-update-interval": "24",',
    '            "profile-update-interval": String(parseSubInterval(url)),',
    '"profile-update-interval": String(parseSubInterval(url)),',
  );

  /* ---- 7. 订阅链接带上 &interval=24 ---- */
  const withSuffix = addIntervalSuffix(text);
  if (withSuffix !== text) {
    text = withSuffix;
    notes.push('_worker.js subUrl：已追加 &interval=24');
  }

  if (text !== original && !checkOnly) fs.writeFileSync(workerFile, text);
}

/* ============================ scripts/hidden-admin-src.js ============================ */
{
  const original = fs.readFileSync(hiddenFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let text = original;

  /* ---- 1. 路由 /api/nodes ---- */
  const routeBlock = [
    '        if (rel === "/api/nodes") {',
    '            return await handleNodeOptions(env, request, method);',
    '        }',
    '',
  ].join('\n');
  if (!text.includes('if (rel === "/api/nodes") {')) {
    const anchor = '        if (rel === "/api/subs") {';
    if (text.split(anchor).length - 1 !== 1) {
      problems.push('hidden-admin-src.js：/api/subs 路由锚点不唯一');
    } else {
      text = text.replace(anchor, toEol(routeBlock) + anchor);
      notes.push('hidden-admin-src.js：已加 /api/nodes 路由');
    }
  }

  /* ---- 2. handleNodeOptions 函数块（放在 HIDDEN_ADMIN_END 之前） ---- */
  const FN_START = '/* ==== NODE_OPTIONS_START ==== */';
  const FN_END = '/* ==== NODE_OPTIONS_END ==== */';
  const FN = [
    FN_START,
    '/* GET /api/nodes → { ok, exclude, categories, interval }；POST /api/nodes { exclude: [...] } → 写 KV。 */',
    'async function handleNodeOptions(env, request, method) {',
    '    if (method === "GET") {',
    '        const opts = await loadNodeOptions(env);',
    '        return json({ ok: true, exclude: opts.exclude, categories: NODE_CATEGORIES.slice(), interval: SUB_INTERVAL_DEFAULT_HOURS });',
    '    }',
    '    if (method === "POST") {',
    '        let payload = null;',
    '        try { payload = await request.json(); } catch { payload = null; }',
    '        if (!payload || !Array.isArray(payload.exclude)) {',
    '            return json({ ok: false, error: "请求体必须是 { exclude: [...] }" }, 400);',
    '        }',
    '        const bad = payload.exclude.find((x) => !NODE_CATEGORIES.includes(x));',
    '        if (bad !== undefined) {',
    '            return json({ ok: false, error: `未知的节点类型：${String(bad)}` }, 400);',
    '        }',
    '        const opts = normalizeNodeOptions(payload);',
    '        if (!PROTOCOL_ORDER.some((p) => !opts.exclude.includes(p))) {',
    '            return json({ ok: false, error: "至少保留一类 WARP 节点（AmneziaWG / MASQUE_H2 / MASQUE_H3）" }, 400);',
    '        }',
    '        if (!(await saveNodeOptions(env, opts))) {',
    '            return json({ ok: false, error: "写入 KV 失败" }, 500);',
    '        }',
    '        return json({ ok: true, exclude: opts.exclude });',
    '    }',
    '    return json({ ok: false, error: "请用 GET 或 POST" }, 405);',
    '}',
    FN_END,
  ].join('\n');

  const s = text.indexOf(FN_START);
  const e = text.indexOf(FN_END);
  if (s >= 0 && e > s) {
    const existing = text.slice(s, e + FN_END.length);
    if (existing !== toEol(FN)) {
      text = text.slice(0, s) + toEol(FN) + text.slice(e + FN_END.length);
      notes.push('hidden-admin-src.js：handleNodeOptions 已原位更新');
    }
  } else {
    const endMark = '/* ==== HIDDEN_ADMIN_END ==== */';
    const at = text.indexOf(endMark);
    if (at < 0) {
      problems.push('hidden-admin-src.js：找不到 HIDDEN_ADMIN_END 标记');
    } else {
      text = text.slice(0, at) + toEol(FN) + '\n\n' + text.slice(at);
      notes.push('hidden-admin-src.js：已插入 handleNodeOptions');
    }
  }

  /* ---- 3. 订阅链接带上 &interval=24 ---- */
  const withSuffix = addIntervalSuffix(text);
  if (withSuffix !== text) {
    text = withSuffix;
    notes.push('hidden-admin-src.js subUrl：已追加 &interval=24');
  }

  if (text !== original && !checkOnly) fs.writeFileSync(hiddenFile, text);
}

/* ============================ 同步 hidden-admin-src.js 进 _worker.js ============================ */
if (!checkOnly) {
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'apply-admin-entry.mjs')], { cwd: root, stdio: 'pipe' });
  } catch (err) {
    problems.push(`apply-admin-entry.mjs 失败：${String(err && err.stderr ? err.stderr : err).slice(0, 300)}`);
  }
}

/* ============================ 校验 ============================ */
{
  const w = fs.readFileSync(workerFile, 'utf8').replace(/\r\n/g, '\n');
  const h = fs.readFileSync(hiddenFile, 'utf8').replace(/\r\n/g, '\n');
  const needW = [
    [H_START, 'NODE_OPTIONS helpers 起始标记'],
    [H_END, 'NODE_OPTIONS helpers 结束标记'],
    ['const KV_NODE_OPTIONS = "setting:nodes:v1";', 'KV_NODE_OPTIONS 常量'],
    ['async function loadNodeOptions(env) {', 'loadNodeOptions 函数'],
    ['async function saveNodeOptions(env, raw) {', 'saveNodeOptions 函数'],
    ['function activeProtocolOrder(exclude) {', 'activeProtocolOrder 函数'],
    ['function parseSubInterval(url) {', 'parseSubInterval 函数'],
    ['function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false, exclude = []) {', '生成proxies 签名'],
    ['for (const protocol of activeProtocolOrder(exclude)) {', '生成proxies 循环'],
    ['function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, exclude = [], safeAutoTest = false) {', '生成完整配置 签名'],
    ['生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel, exclude);', '生成完整配置 透传 exclude'],
    ['exclude.includes("VPNGate")', 'VPNGate 过滤'],
    ['function 生成Shadowrocket链接(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {', '生成Shadowrocket链接 签名'],
    ['function 生成Shadowrocket订阅(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {', '生成Shadowrocket订阅 签名'],
    ['body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6, nodeOptions.exclude);', 'handleSub Shadowrocket 传过滤'],
    ['body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, nodeOptions.exclude, isClashMiIosUa(ua));', 'handleSub YAML 传过滤'],
    ['"profile-update-interval": String(parseSubInterval(url)),', 'profile-update-interval 按 interval 计算'],
    ['/sub?token=${token}&interval=24`', 'subUrl 带 interval'],
  ];
  for (const [needle, label] of needW) {
    let hit = w.includes(needle);
    // apply-sub-overrides 会在本脚本之后把 nodeOptions.exclude 换成按订阅覆盖的 effectiveNodeExclude(...)
    if (!hit && label === 'handleSub Shadowrocket 传过滤') hit = w.includes('body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6, effectiveNodeExclude(subMatch, nodeOptions));');
    if (!hit && label === 'handleSub YAML 传过滤') hit = w.includes('body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, effectiveNodeExclude(subMatch, nodeOptions), isClashMiIosUa(ua));');
    if (!hit) problems.push(`_worker.js 缺少：${label}（${needle}）`);
  }
  const needH = [
    ['if (rel === "/api/nodes") {', '/api/nodes 路由'],
    ['async function handleNodeOptions(env, request, method) {', 'handleNodeOptions 函数'],
    ['/sub?token=${it.token}&interval=24`', '附加订阅 subUrl 带 interval'],
    // 主订阅 subUrl 现在由 mainSubView() 统一生成（带有效期后不再内联在 GET /api/subs 里）
    ['/sub?token=${token}&interval=24`', '主订阅 subUrl 带 interval'],
  ];
  for (const [needle, label] of needH) {
    if (!h.includes(needle)) problems.push(`hidden-admin-src.js 缺少：${label}（${needle}）`);
  }
  // _worker.js 里嵌入的隐藏后台块必须与源文件一致
  if (!w.includes(h.trim())) problems.push('_worker.js 内嵌的隐藏后台块与 scripts/hidden-admin-src.js 不一致（运行 node scripts/apply-admin-entry.mjs）');
}

if (problems.length) {
  for (const p of problems) console.error('[fail] ' + p);
  process.exit(1);
}
for (const n of notes) console.log('  - ' + n);
console.log(checkOnly ? 'Node options patch check passed.' : 'Node options patch applied.');
