#!/usr/bin/env node
// 「隧道内 IPv6」开关 —— 后端补丁：
//
//   1) _worker.js
//      - 新增 KV_IPV6_TUNNEL（setting:ipv6:v1）与 normalizeTunnelIpv6 / loadTunnelIpv6 / saveTunnelIpv6；
//      - 节点生成函数（GetAmneziaWG / masqueNode / GetMASQUEH3 / GetMASQUEH2 / renderProxy / 生成proxies）
//        增加 ipv6Tunnel 参数：打开时节点追加 ipv6 字段（AmneziaWG 为 <addressV6>/128 并放开 ::/0 路由；MASQUE 为裸地址，与上游一致）；
//      - renderMihomoConfig 增加 ipv6Tunnel 参数：打开时把模板里的 `ipv6: false`（全局 + dns）改为 true；
//      - 生成完整配置 增加 ipv6Tunnel 参数并向下透传；
//      - handleSub 在 YAML 分支并行读取 loadTunnelIpv6(env) 并传入（Shadowrocket 链接无 IPv6 字段，不变）。
//   2) scripts/hidden-admin-src.js：/api/ipv6 路由（GET 读开关，POST { enabled: boolean } 写开关）。
//      —— 改完本文件后需要重新执行 apply-admin-entry.mjs 才会注入到 _worker.js；本脚本末尾会自动同步一遍。
//
// 用法：
//   node scripts/apply-ipv6-toggle.mjs          幂等应用补丁并校验
//   node scripts/apply-ipv6-toggle.mjs --check  只校验（CI 用，不写文件）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerFile = path.join(root, '_worker.js');
const hiddenSrcFile = path.join(root, 'scripts', 'hidden-admin-src.js');
const checkOnly = process.argv.includes('--check');

const problems = [];
const notes = [];

function fail(msg) {
  console.error('[fatal] ' + msg);
  process.exit(1);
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
    if (appliedIf && text.includes(toEol(appliedIf))) return; // 已被后续补丁改写（如追加 exclude 尾参）
    if (!text.includes(o)) {
      problems.push(`${label}：找不到锚点，且补丁未应用`);
      return;
    }
    text = text.replace(o, n);
    notes.push(`${label}：已应用`);
  }

  function replaceAllCount(label, oldStr, newStr, expected) {
    const o = toEol(oldStr);
    const n = toEol(newStr);
    const count = text.split(o).length - 1;
    if (count === 0) {
      if (!text.includes(n)) problems.push(`${label}：找不到锚点，且补丁未应用`);
      return;
    }
    if (count !== expected) {
      problems.push(`${label}：锚点出现 ${count} 次，预期 ${expected} 次`);
      return;
    }
    text = text.split(o).join(n);
    notes.push(`${label}：已替换 ${count} 处`);
  }

  /* ---- 1. 辅助函数块（插在 renderNodeNames 的 JSDoc 之前） ---- */
  const H_START = '/* ==== IPV6_TOGGLE_HELPERS_START ==== */';
  const H_END = '/* ==== IPV6_TOGGLE_HELPERS_END ==== */';
  const HELPERS = [
    H_START,
    '/* ---------------------------------------------------------------------------',
    ' * 7.y 隧道内 IPv6 开关（面板「隧道 IPv6」维护；KV: setting:ipv6:v1）',
    ' *',
    ' * 关闭（默认）：订阅里所有节点只带 IPv4 地址，mihomo 全局 ipv6 / dns.ipv6 为 false。',
    ' * 打开：节点追加 ipv6 字段（AmneziaWG 为 <addressV6>/128 并放开 ::/0；MASQUE 为裸地址），',
    ' *       mihomo 全局 ipv6 / dns.ipv6 改为 true。Shadowrocket 链接格式没有 IPv6 字段，不受影响。',
    ' * 任何读取失败都按关闭处理，订阅照常生成。',
    ' * ------------------------------------------------------------------------- */',
    'const KV_IPV6_TUNNEL = "setting:ipv6:v1";',
    '',
    '/** 归一化开关值：只认 KV 里的 { enabled: true }（兼容 true / 1 / "true" / "1"）。 */',
    'function normalizeTunnelIpv6(raw) {',
    '    if (raw && typeof raw === "object" && !Array.isArray(raw)) {',
    '        const v = raw.enabled;',
    '        if (typeof v === "boolean") return v;',
    '        if (typeof v === "number") return v === 1;',
    '        if (typeof v === "string") return v.toLowerCase() === "true" || v === "1";',
    '    }',
    '    return false;',
    '}',
    '',
    '/** 读取 KV 里的隧道内 IPv6 开关；缺省 / 失败 / 数据损坏一律 false。 */',
    'async function loadTunnelIpv6(env) {',
    '    try {',
    '        if (!env || !env.KV) return false;',
    '        return normalizeTunnelIpv6(await kvJson(env, KV_IPV6_TUNNEL));',
    '    } catch {',
    '        return false;',
    '    }',
    '}',
    '',
    '/** 写入 KV 里的隧道内 IPv6 开关；成功返回 true。 */',
    'async function saveTunnelIpv6(env, enabled) {',
    '    if (!env || !env.KV) return false;',
    '    return await kvPutJson(env, KV_IPV6_TUNNEL, { enabled: enabled === true, at: Date.now() });',
    '}',
    H_END,
  ].join('\n');

  const anchorDoc = '/**\n * 把节点名列表渲染成流式列表里的带引号节点名';
  if (text.includes(H_START)) {
    const s = text.indexOf(H_START);
    const e = text.indexOf(H_END, s);
    if (e < 0) fail('_worker.js：IPV6_TOGGLE_HELPERS_START 缺少 END 标记');
    const endPos = e + H_END.length;
    const existing = text.slice(s, endPos);
    if (existing !== toEol(HELPERS)) {
      text = text.slice(0, s) + toEol(HELPERS) + text.slice(endPos);
      notes.push('IPv6 helpers 块：已原位更新');
    }
  } else {
    if (!text.includes(anchorDoc)) fail('_worker.js：找不到 renderNodeNames JSDoc 锚点');
    text = text.replace(anchorDoc, toEol(HELPERS) + '\n\n' + anchorDoc);
    notes.push('IPv6 helpers 块：已插入');
  }

  /* ---- 2. 节点生成函数：传入 ipv6Tunnel ---- */
  replaceOnce(
    'GetAmneziaWG 签名',
    'function GetAmneziaWG(dev, endpoint, name = PROTOCOL_AWG) {',
    'function GetAmneziaWG(dev, endpoint, name = PROTOCOL_AWG, ipv6Tunnel = false) {'
  );
  replaceOnce(
    'masqueNode 签名',
    'function masqueNode(dev, endpoint, name, network) {',
    'function masqueNode(dev, endpoint, name, network, ipv6Tunnel = false) {'
  );
  replaceAllCount(
    '节点 ipv6 字段判定',
    '    const v6 = CFG.enableIpv6 && dev.addressV6 ? `\\n    ipv6: ${withMask(dev.addressV6, "/128")}` : "";',
    '    const v6 = (ipv6Tunnel || CFG.enableIpv6) && dev.addressV6 ? `\\n    ipv6: ${withMask(dev.addressV6, "/128")}` : "";',
    1
  );
  // 上游已把 MASQUE 的 ipv6 改为裸地址（不带 /128，兼容 iOS Karing）；这里只改判定条件，保持裸地址输出
  replaceOnce(
    'masqueNode ipv6 字段判定',
    '    const ipv6 = CFG.enableIpv6 && dev.addressV6 ? String(dev.addressV6).split("/")[0].trim() : "";',
    '    const ipv6 = (ipv6Tunnel || CFG.enableIpv6) && dev.addressV6 ? String(dev.addressV6).split("/")[0].trim() : "";'
  );
  replaceOnce(
    'GetMASQUEH3 透传',
    'function GetMASQUEH3(dev, endpoint, name = PROTOCOL_H3) {\n    return masqueNode(dev, endpoint, name, "quic");\n}',
    'function GetMASQUEH3(dev, endpoint, name = PROTOCOL_H3, ipv6Tunnel = false) {\n    return masqueNode(dev, endpoint, name, "quic", ipv6Tunnel);\n}'
  );
  replaceOnce(
    'GetMASQUEH2 透传',
    'function GetMASQUEH2(dev, endpoint, name = PROTOCOL_H2) {\n    return masqueNode(dev, endpoint, name, "h2");\n}',
    'function GetMASQUEH2(dev, endpoint, name = PROTOCOL_H2, ipv6Tunnel = false) {\n    return masqueNode(dev, endpoint, name, "h2", ipv6Tunnel);\n}'
  );
  replaceOnce(
    'renderProxy 透传',
    'function renderProxy(protocol, wg, masque, endpoint, name) {\n    if (protocol === PROTOCOL_AWG) return GetAmneziaWG(wg, endpoint, name);\n    if (protocol === PROTOCOL_H2) return GetMASQUEH2(masque, endpoint, name);\n    return GetMASQUEH3(masque, endpoint, name);\n}',
    'function renderProxy(protocol, wg, masque, endpoint, name, ipv6Tunnel = false) {\n    if (protocol === PROTOCOL_AWG) return GetAmneziaWG(wg, endpoint, name, ipv6Tunnel);\n    if (protocol === PROTOCOL_H2) return GetMASQUEH2(masque, endpoint, name, ipv6Tunnel);\n    return GetMASQUEH3(masque, endpoint, name, ipv6Tunnel);\n}'
  );
  replaceOnce(
    '生成proxies 签名',
    'function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false) {',
    'function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false) {',
    'function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false, exclude = []) {'
  );
  replaceOnce(
    '生成proxies 调用 renderProxy',
    'blocks.push(renderProxy(protocol, wg, masque, endpoint, name));',
    'blocks.push(renderProxy(protocol, wg, masque, endpoint, name, ipv6Tunnel));'
  );

  /* ---- 3. renderMihomoConfig：ipv6Tunnel 翻转模板 ipv6 行 ---- */
  replaceOnce(
    'renderMihomoConfig 签名',
    [
      '    chainProxies = "",',
      '    chainNames = [],',
      '    customRules = [],',
      '    safeAutoTest = false,',
      '}) {',
    ].join('\n'),
    [
      '    chainProxies = "",',
      '    chainNames = [],',
      '    customRules = [],',
      '    ipv6Tunnel = false,',
      '    safeAutoTest = false,',
      '}) {',
    ].join('\n'),
    '    chainNames = [],\n    customRules = [],\n    ipv6Tunnel = false,\n    safeAutoTest = false,\n}) {'
  );
  replaceOnce(
    'renderMihomoConfig 输出行 ipv6 翻转',
    [
      '        lines.push(line',
      '            .split("__AUTO_NODE_NAMES__").join(autoNames)',
      '            .split("__NODE_NAMES__").join(names)',
      '            .split("__LANDING_PROXIES__").join(landing)',
      '            .split("__AI_PROXIES__").join(aiLanding));',
    ].join('\n'),
    [
      '        const rendered = line',
      '            .split("__AUTO_NODE_NAMES__").join(autoNames)',
      '            .split("__NODE_NAMES__").join(names)',
      '            .split("__LANDING_PROXIES__").join(landing)',
      '            .split("__AI_PROXIES__").join(aiLanding);',
      '        lines.push(ipv6Tunnel && /^\\s*ipv6:\\s*false\\s*$/.test(rendered)',
      '            ? rendered.replace(/ipv6:\\s*false/, "ipv6: true")',
      '            : rendered);',
    ].join('\n'),
    'ipv6Tunnel && /^\\s*ipv6:\\s*false\\s*$/.test(rendered)'
  );

  /* ---- 4. 生成完整配置 ---- */
  replaceOnce(
    '生成完整配置 签名',
    'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], safeAutoTest = false) {',
    'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, safeAutoTest = false) {',
    'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, exclude = [], safeAutoTest = false) {'
  );
  replaceOnce(
    '生成完整配置 调用 生成proxies',
    '    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6);',
    '    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel);',
    '    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel, exclude);'
  );
  replaceOnce(
    '生成完整配置 调用 renderMihomoConfig',
    [
      '    return renderMihomoConfig(MIHOMO_TEMPLATE, {',
      '        proxies,',
      '        nodeNames,',
      '        vpnGateProxies,',
      '        vpnGateNames,',
      '        chainProxies,',
      '        chainNames,',
      '        customRules,',
      '        safeAutoTest,',
      '    });',
    ].join('\n'),
    [
      '    return renderMihomoConfig(MIHOMO_TEMPLATE, {',
      '        proxies,',
      '        nodeNames,',
      '        vpnGateProxies,',
      '        vpnGateNames,',
      '        chainProxies,',
      '        chainNames,',
      '        customRules,',
      '        ipv6Tunnel,',
      '        safeAutoTest,',
      '    });',
    ].join('\n'),
    '        chainNames,\n        customRules,\n        ipv6Tunnel,\n        safeAutoTest,\n    });'
  );

  /* ---- 6. handleSub 并行读取开关并传入 ---- */
  replaceOnce(
    'handleSub YAML 分支读取开关',
    [
      '            const [vpnGateNodes, endpoints, chainNodes, customRules] = await Promise.all([',
      '                loadVPNGatePool(env),',
      '                resolveEndpoints(env, ua),',
      '                readChainNodes(env),',
      '                loadCustomRules(env),',
      '            ]);',
      '            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, isClashMiIosUa(ua));',
    ].join('\n'),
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
    '            const [vpnGateNodes, endpoints, chainNodes, customRules, tunnelIpv6, nodeOptions] = await Promise.all(['
  );

  /* ---- 7. 校验 ---- */
  const checks = [
    [H_START, 'IPv6 helpers 起始标记'],
    [H_END, 'IPv6 helpers 结束标记'],
    ['const KV_IPV6_TUNNEL = "setting:ipv6:v1";', 'KV_IPV6_TUNNEL 常量'],
    ['async function loadTunnelIpv6(env) {', 'loadTunnelIpv6 函数'],
    ['async function saveTunnelIpv6(env, enabled) {', 'saveTunnelIpv6 函数'],
    ['function GetAmneziaWG(dev, endpoint, name = PROTOCOL_AWG, ipv6Tunnel = false) {', 'GetAmneziaWG 签名'],
    ['function masqueNode(dev, endpoint, name, network, ipv6Tunnel = false) {', 'masqueNode 签名'],
    ['const v6 = (ipv6Tunnel || CFG.enableIpv6) && dev.addressV6', '节点 ipv6 字段判定（AmneziaWG）'],
    ['const ipv6 = (ipv6Tunnel || CFG.enableIpv6) && dev.addressV6', '节点 ipv6 字段判定（MASQUE）'],
    ['function GetMASQUEH3(dev, endpoint, name = PROTOCOL_H3, ipv6Tunnel = false) {', 'GetMASQUEH3 签名'],
    ['function GetMASQUEH2(dev, endpoint, name = PROTOCOL_H2, ipv6Tunnel = false) {', 'GetMASQUEH2 签名'],
    ['function renderProxy(protocol, wg, masque, endpoint, name, ipv6Tunnel = false) {', 'renderProxy 签名'],
    ['function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false', '生成proxies 签名'],
    ['blocks.push(renderProxy(protocol, wg, masque, endpoint, name, ipv6Tunnel));', '生成proxies 调用'],
    ['    chainNames = [],\n    customRules = [],\n    ipv6Tunnel = false,\n    safeAutoTest = false,\n}) {', 'renderMihomoConfig 签名'],
    ['ipv6Tunnel && /^\\s*ipv6:\\s*false\\s*$/.test(rendered)', 'renderMihomoConfig ipv6 翻转'],
    ['function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false', '生成完整配置 签名'],
    ['const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel', '生成完整配置 调用 生成proxies'],
    ['        chainNames,\n        customRules,\n        ipv6Tunnel,\n        safeAutoTest,\n    });', '生成完整配置 调用 renderMihomoConfig'],
    ['const [vpnGateNodes, endpoints, chainNodes, customRules, tunnelIpv6', 'handleSub YAML 读取开关'],
    ['body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6', 'handleSub YAML 传入开关'],
  ];
  const lf = text.replace(/\r\n/g, '\n');
  for (const [needle, label] of checks) {
    if (!lf.includes(needle)) problems.push(`_worker.js 缺少：${label}（${needle}）`);
  }
  // 旧的无参调用不应残留
  if (lf.includes('return GetAmneziaWG(wg, endpoint, name);') || lf.includes('return GetMASQUEH2(masque, endpoint, name);')
    || lf.includes('return GetMASQUEH3(masque, endpoint, name);')) {
    problems.push('_worker.js：renderProxy 仍有未透传 ipv6Tunnel 的分支');
  }

  if (text !== original && !checkOnly && !problems.length) {
    fs.writeFileSync(workerFile, text);
  }
}

/* ============================ hidden-admin-src.js：/api/ipv6 ============================ */
{
  const original = fs.readFileSync(hiddenSrcFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let text = original;

  const ROUTE_ANCHOR = [
    '        if (rel === "/api/subs") {',
    '            return await handleSubs(env, request, url, host, ua, method);',
    '        }',
  ].join(eol);
  const ROUTE_NEW = [
    '        if (rel === "/api/ipv6") {',
    '            if (method === "GET") {',
    '                return json({ ok: true, enabled: await loadTunnelIpv6(env) });',
    '            }',
    '            if (method === "POST") {',
    '                let payload = null;',
    '                try { payload = await request.json(); } catch { payload = null; }',
    '                if (!payload || typeof payload.enabled !== "boolean") {',
    '                    return json({ ok: false, error: "请求体必须是 { enabled: true | false }" }, 400);',
    '                }',
    '                if (!(await saveTunnelIpv6(env, payload.enabled))) {',
    '                    return json({ ok: false, error: "写入 KV 失败" }, 500);',
    '                }',
    '                return json({ ok: true, enabled: payload.enabled });',
    '            }',
    '            return json({ ok: false, error: "请用 GET 或 POST" }, 405);',
    '        }',
    '',
    ROUTE_ANCHOR,
  ].join(eol);

  if (!text.includes('if (rel === "/api/ipv6") {')) {
    if (!text.includes(ROUTE_ANCHOR)) {
      problems.push('hidden-admin-src.js：找不到 /api/subs 路由锚点');
    } else {
      text = text.replace(ROUTE_ANCHOR, ROUTE_NEW);
      notes.push('hidden-admin-src.js：已新增 /api/ipv6 路由');
    }
  }
  if (!text.includes('await loadTunnelIpv6(env)')) problems.push('hidden-admin-src.js：/api/ipv6 GET 未读取开关');
  if (!text.includes('await saveTunnelIpv6(env, payload.enabled)')) problems.push('hidden-admin-src.js：/api/ipv6 POST 未写入开关');

  if (text !== original && !checkOnly && !problems.length) {
    fs.writeFileSync(hiddenSrcFile, text);
  }
}

/* ============================ 结果 ============================ */
if (problems.length) {
  for (const p of problems) console.error('[fail] ' + p);
  process.exit(1);
}

// 关键：让 _worker.js 里的隐藏后台块同步到最新的 hidden-admin-src.js（/api/ipv6 路由）。
try {
  const entryScript = path.join(root, 'scripts', 'apply-admin-entry.mjs');
  if (fs.existsSync(entryScript)) {
    execFileSync(process.execPath, [entryScript, ...(checkOnly ? ['--check'] : [])], {
      cwd: root, stdio: 'pipe', encoding: 'utf8',
    });
  }
} catch (e) {
  const msg = e && e.stdout ? String(e.stdout) : (e && e.message ? e.message : String(e));
  console.error('[fail] apply-admin-entry.mjs 校验/应用未通过：\n' + msg);
  process.exit(1);
}

if (notes.length && !checkOnly) for (const n of notes) console.log('  - ' + n);
if (checkOnly) console.log('IPv6 toggle backend patch check passed.');
else console.log('IPv6 toggle backend patch applied and verified.');
