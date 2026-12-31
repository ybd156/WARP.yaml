#!/usr/bin/env node
// 给 CMToolbox/WARP.yaml 增加「自定义规则」面板：
//
//   1) _worker.js
//      - 模板 rules 段在 cn-ip 直连之后插入占位行 __CUSTOM_RULES__（位于落地敏感规则之前，
//        自定义规则优先于默认分流，自上而下首次命中生效）；
//      - 新增 KV_CUSTOM_RULES / validateCustomRule / validateCustomRules / normalizeCustomRules /
//        loadCustomRules / renderCustomRules；
//      - renderMihomoConfig 支持 __CUSTOM_RULES__ 占位行（无规则时整行删除，不残留空行）；
//      - 生成完整配置 增加 customRules 参数；handleSub 并行读取自定义规则并传入；
//      - DEFAULT_RAW_BASE 指向本仓库（ybd156/WARP.yaml）的 admin/，让管理面板加载带「规则」页的静态资源。
//   2) admin/index.html：在「运行日志」面板前注入「自定义规则」面板（样式 + 结构），并引入 /admin/rules.js。
//   3) admin/rules.js：由 scripts/admin-rules.js 复制而来（简单模式 ＋/－ 快捷开关 + 自定义添加 + 专家模式）。
//   4) scripts/hidden-admin-src.js 里的 /api/rules 路由由 apply-admin-entry.mjs 注入（本脚本不处理）。
//
// 用法：
//   node scripts/apply-rules-page.mjs          幂等应用补丁并校验
//   node scripts/apply-rules-page.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerFile = path.join(root, '_worker.js');
const indexFile = path.join(root, 'admin', 'index.html');
const rulesSrcFile = path.join(root, 'scripts', 'admin-rules.js');
const rulesOutFile = path.join(root, 'admin', 'rules.js');
const checkOnly = process.argv.includes('--check');

const FORK_ADMIN_RAW = 'https://raw.githubusercontent.com/ybd156/WARP.yaml/refs/heads/main/admin';
const UPSTREAM_ADMIN_RAW = 'https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin';

const HELPERS_BLOCK = [
  '/* ==== CUSTOM_RULES_HELPERS_START ==== */',
  '/* ---------------------------------------------------------------------------',
  ' * 7.x 自定义规则（面板「规则」页维护；KV: custom:rules:v1）',
  ' *',
  ' * 订阅生成时插入 MIHOMO_TEMPLATE 的 __CUSTOM_RULES__ 占位行（位于 cn-ip 直连之后、',
  ' * 落地敏感规则之前），自上而下首次命中即生效，可覆盖后面的默认分流。',
  ' * ------------------------------------------------------------------------- */',
  'const KV_CUSTOM_RULES = "custom:rules:v1";',
  'const CUSTOM_RULES_MAX = 200;',
  'const CUSTOM_RULE_TYPES = new Set([',
  '    "GEOSITE", "GEOIP", "DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "DOMAIN-REGEX",',
  '    "IP-CIDR", "IP-CIDR6", "IP-ASN", "SRC-IP-CIDR", "RULE-SET",',
  '    "DST-PORT", "SRC-PORT", "PROCESS-NAME", "PROCESS-PATH", "NETWORK", "MATCH",',
  ']);',
  '',
  '/** 校验并归一化单条自定义规则；返回 { rule } 或 { error }。注释行（# 开头）原样保留。 */',
  'function validateCustomRule(raw) {',
  '    if (typeof raw !== "string") return { error: "规则必须是字符串" };',
  '    const line = raw.trim();',
  '    if (!line) return { error: "规则为空" };',
  '    if (line.length > 300) return { error: "规则过长（最多 300 字符）" };',
  '    if (line.startsWith("#")) return { rule: line };',
  '    const parts = line.split(",").map((s) => s.trim());',
  '    const type = parts[0].toUpperCase();',
  '    if (!CUSTOM_RULE_TYPES.has(type)) return { error: `不支持的规则类型：${parts[0] || "(空)"}` };',
  '    if (type === "MATCH") {',
  '        if (parts.length !== 2) return { error: "MATCH 需要且仅需要 2 段（MATCH,策略）" };',
  '        const target = parts[1] || "";',
  '        if (!target || /[,\\r\\n]/.test(target) || target.length > 40) return { error: "目标策略不合法" };',
  '        return { rule: `MATCH,${target}` };',
  '    }',
  '    const need = 3;',
  '    if (parts.length < need) return { error: `字段不足：${type} 至少需要 ${need} 段（类型,值,策略）` };',
  '    if (parts.length > need + 1) return { error: "字段过多" };',
  '    const value = parts[1] || "";',
  '    if (!value || /[\\s,]/.test(value)) return { error: "规则值不能为空，也不能包含空格或逗号" };',
  '    const target = parts[2] || "";',
  '    if (!target || /[,\\r\\n]/.test(target) || target.length > 40) return { error: "目标策略不合法" };',
  '    let extra = "";',
  '    if (parts.length === need + 1) {',
  '        if (parts[need].toLowerCase() !== "no-resolve") return { error: "附加参数只支持 no-resolve" };',
  '        extra = ",no-resolve";',
  '    }',
  '    return { rule: `${type},${value},${target}${extra}` };',
  '}',
  '',
  '/** 批量校验：返回 { rules, invalid: [{ index, line, error }] }（index 从 1 开始）。 */',
  'function validateCustomRules(input) {',
  '    const list = Array.isArray(input) ? input : [];',
  '    const rules = [];',
  '    const invalid = [];',
  '    const seen = new Set();',
  '    for (let i = 0; i < list.length; i++) {',
  '        if (rules.length >= CUSTOM_RULES_MAX) {',
  '            invalid.push({ index: i + 1, line: String(list[i]).slice(0, 80), error: `超过上限 ${CUSTOM_RULES_MAX} 条` });',
  '            continue;',
  '        }',
  '        const r = validateCustomRule(list[i]);',
  '        if (r.error) { invalid.push({ index: i + 1, line: String(list[i]).slice(0, 80), error: r.error }); continue; }',
  '        if (seen.has(r.rule)) continue;',
  '        seen.add(r.rule);',
  '        rules.push(r.rule);',
  '    }',
  '    return { rules, invalid };',
  '}',
  '',
  '/** 仅保留合法规则（去重、去非法），供订阅渲染 / 读取 KV 时使用，永不抛错。 */',
  'function normalizeCustomRules(input) {',
  '    return validateCustomRules(input).rules;',
  '}',
  '',
  '/** 读取 KV 里的自定义规则；KV 未绑定 / 读取失败 / 数据损坏都返回 []（订阅照常生成）。 */',
  'async function loadCustomRules(env) {',
  '    try {',
  '        if (!env || !env.KV) return [];',
  '        const raw = await kvJson(env, KV_CUSTOM_RULES);',
  '        return normalizeCustomRules(raw);',
  '    } catch {',
  '        return [];',
  '    }',
  '}',
  '',
  '/** 把自定义规则渲染成 rules 段的缩进行；为空返回空数组（占位行整行删除）。 */',
  'function renderCustomRules(rules) {',
  '    const list = normalizeCustomRules(rules);',
  '    if (!list.length) return [];',
  '    const out = ["  # —— 自定义规则（面板「规则」页维护，自上而下首次命中生效）——"];',
  '    for (const rule of list) {',
  '        out.push(rule.startsWith("#") ? `  ${rule}` : `  - ${rule}`);',
  '    }',
  '    return out;',
  '}',
  '',
  '/* ==== CUSTOM_RULES_HELPERS_END ==== */',
  '',
].join('\n');

const PANEL_CSS = `<style>
/* —— 自定义规则面板（scripts/apply-rules-page.mjs 注入）—— */
.panel-rules .panel-head{align-items:center;flex-wrap:wrap}
.panel-rules .log-actions{flex-wrap:wrap}
.panel-rules .log-actions .btn{min-height:36px;padding:0 12px;border-color:var(--line);background:var(--surface);color:var(--ink-2);font-size:12.5px;border-radius:10px}
.panel-rules .log-actions .btn:hover:not(:disabled){border-color:var(--line-strong);background:var(--surface-2);color:var(--ink)}
.panel-rules .log-actions .btn-primary{border-color:transparent;background:var(--accent);color:var(--on-accent);box-shadow:0 10px 22px -12px var(--accent-glow)}
.panel-rules .log-actions .btn-primary:hover:not(:disabled){border-color:transparent;background:var(--accent-strong);color:var(--on-accent)}
.panel-rules .rules-dirty{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;border-radius:999px;font-size:12px;font-weight:600;line-height:1.2;white-space:nowrap;color:var(--warn-text);background:var(--warn-soft)}
.panel-rules .rules-dirty[hidden]{display:none}
.panel-rules .rules-dirty-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}
.panel-rules .rules-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:10px 12px;margin-bottom:12px;background:var(--surface-2);border:1px solid var(--line);border-radius:12px}
.panel-rules .rules-hint{color:var(--muted);font-size:12.5px;line-height:1.45}
.panel-rules .rules-input{font:inherit;font-size:13px;color:var(--ink);background:var(--surface);border:1px solid var(--line-strong);border-radius:10px;padding:7px 10px;min-height:36px;transition:border-color .15s ease,box-shadow .15s ease}
.panel-rules .rules-input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.panel-rules .rules-toolbar select.rules-input{min-width:154px}
.panel-rules .rules-filter{flex:1 1 210px;min-width:150px;margin-left:auto}
.panel-rules .rules-tabs{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 10px}
.panel-rules .rules-tabs[hidden]{display:none}
.panel-rules .rule-tab{appearance:none;border:1px solid transparent;background:transparent;color:var(--muted);border-radius:999px;padding:5px 11px;font-size:12.5px;font-weight:600;line-height:1.3;font-family:inherit;cursor:pointer;white-space:nowrap;transition:background .15s ease,color .15s ease,border-color .15s ease}
.panel-rules .rule-tab:hover{color:var(--ink);background:var(--surface-2)}
.panel-rules .rule-tab.active{background:var(--ink);border-color:var(--ink);color:var(--surface)}
.panel-rules .rules-quick{max-height:352px;overflow:auto;padding:2px 6px 2px 2px;scrollbar-width:thin;scrollbar-color:var(--line-strong) transparent}
.panel-rules .rules-quick[hidden]{display:none}
.panel-rules .rules-quick::-webkit-scrollbar,.panel-rules .rules-list::-webkit-scrollbar{width:8px}
.panel-rules .rules-quick::-webkit-scrollbar-thumb,.panel-rules .rules-list::-webkit-scrollbar-thumb{background:var(--line-strong);border-radius:999px;border:2px solid var(--surface)}
.panel-rules .rules-group-title{display:flex;align-items:center;gap:8px;font-size:12px;font-weight:700;color:var(--muted);margin:14px 0 8px;letter-spacing:.02em}
.panel-rules .rules-quick > .rules-group-title:first-child{margin-top:0}
.panel-rules .rules-chips{display:flex;flex-wrap:wrap;gap:7px}
.panel-rules .rule-chip{appearance:none;display:inline-flex;align-items:center;border:1px solid var(--line-strong);background:var(--surface);color:var(--ink-2);border-radius:999px;padding:5px 11px;font-size:12.5px;line-height:1.35;font-family:inherit;cursor:pointer;white-space:nowrap;transition:background .15s ease,border-color .15s ease,color .15s ease,transform .1s ease}
.panel-rules .rule-chip:hover{border-color:var(--accent);color:var(--accent-strong);background:var(--accent-softer)}
.panel-rules .rule-chip:active{transform:scale(.97)}
.panel-rules .rule-chip.active{background:var(--accent-soft);border-color:var(--accent);color:var(--accent-strong);font-weight:600}
.panel-rules .rules-add{margin-top:16px;padding:12px;border:1px solid var(--line);border-radius:12px;background:var(--surface-2)}
.panel-rules .rules-add > .rules-group-title{margin-top:0}
.panel-rules .rules-form{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.panel-rules .rules-value{flex:1 1 200px;min-width:150px}
.panel-rules .rules-check{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--ink-2);cursor:pointer;user-select:none}
.panel-rules .rules-check input{width:15px;height:15px;accent-color:var(--accent);cursor:pointer}
.panel-rules .rules-current{margin-top:16px;padding:12px;border:1px solid var(--line);border-radius:12px}
.panel-rules .rules-current > .rules-group-title{margin-top:0}
.panel-rules .rules-list{display:flex;flex-direction:column;gap:6px;max-height:300px;overflow:auto;padding-right:2px}
.panel-rules .rule-row{display:flex;align-items:center;gap:10px;justify-content:space-between;background:var(--surface-2);border:1px solid var(--line);border-radius:10px;padding:8px 10px 8px 12px;transition:border-color .15s ease}
.panel-rules .rule-row:hover{border-color:var(--line-strong)}
.panel-rules .rule-text{font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12.5px;color:var(--ink);word-break:break-all;flex:1 1 auto}
.panel-rules .rule-comment{color:var(--muted)}
.panel-rules .rule-del{appearance:none;border:1px solid var(--line-strong);background:transparent;color:var(--danger-text);border-radius:8px;padding:4px 10px;font-size:12px;font-family:inherit;cursor:pointer;white-space:nowrap;transition:background .15s ease,border-color .15s ease}
.panel-rules .rule-del:hover{border-color:var(--danger);background:var(--danger-soft)}
.panel-rules .rules-empty{color:var(--muted);font-size:13px;line-height:1.55;margin:6px 0 0;padding:14px;border:1px dashed var(--line-strong);border-radius:10px;text-align:center;background:var(--surface-2)}
.panel-rules .rules-expert{margin-top:2px}
.panel-rules .rules-expert[hidden]{display:none}
.panel-rules .rules-textarea{width:100%;box-sizing:border-box;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:13px;line-height:1.6;color:var(--ink);background:var(--surface);border:1px solid var(--line-strong);border-radius:10px;padding:10px 12px;resize:vertical;min-height:240px;transition:border-color .15s ease,box-shadow .15s ease}
.panel-rules .rules-textarea:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.panel-rules .rules-status{margin:12px 0 0;font-size:13px;color:var(--muted);min-height:1.2em}
.panel-rules .rules-status.ok{color:var(--ok-text)}
.panel-rules .rules-status.err{color:var(--danger-text)}
.panel-rules .rules-add[hidden],.panel-rules .rules-current[hidden]{display:none}
@media (max-width:640px){
.panel-rules .rules-filter{margin-left:0;flex-basis:100%}
.panel-rules .rules-toolbar select.rules-input{flex:1 1 140px}
.panel-rules .rules-quick{max-height:300px}
}
</style>`;

const PANEL_HTML = `<section class="panel panel-rules" aria-label="自定义规则">
                <div class="panel-head">
                    <div class="panel-title">
                        <span class="panel-icon" aria-hidden="true"><svg class="icon"><use href="#i-nodes"></use></svg></span>
                        <div>
                            <h2>自定义规则</h2>
                            <p>插入在 cn-ip 直连之后、落地分流之前，自上而下首次命中生效</p>
                        </div>
                    </div>
                    <div class="log-actions">
                        <span class="rules-dirty" id="rules-dirty" hidden><span class="rules-dirty-dot" aria-hidden="true"></span>未保存</span>
                        <button class="btn" id="btn-rules-reload" type="button">重新载入</button>
                        <button class="btn" id="btn-rules-expert" type="button">专家模式</button>
                        <button class="btn btn-primary" id="btn-rules-save" type="button">保存规则</button>
                    </div>
                </div>
                <div id="rules-body"></div>
                <p class="rules-status" id="rules-status" role="status" aria-live="polite"></p>
            </section>`;

const PANEL_BLOCK = [
  '            <!-- CUSTOM_RULES_PANEL_BEGIN -->',
  '            <!-- 自定义规则（scripts/apply-rules-page.mjs 注入） -->',
  ...PANEL_CSS.split('\n').map((l) => '            ' + l),
  '            ' + PANEL_HTML.split('\n')[0],
  ...PANEL_HTML.split('\n').slice(1).map((l) => '            ' + l),
  '            <!-- CUSTOM_RULES_PANEL_END -->',
].join('\n');

const problems = [];
const notes = [];

/* ============================ 1) _worker.js ============================ */
{
  const original = fs.readFileSync(workerFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let text = original;

  function replaceOnce(label, oldStr, newStr, { allowAll = false, appliedIf = null } = {}) {
    const newEol = toEol(newStr);
    const oldEol = toEol(oldStr);
    if (text.includes(newEol)) return; // 已应用
    // 已被后续补丁（如 apply-ipv6-toggle 增加 ipv6Tunnel 参数）改写：视为已应用
    if (appliedIf && (appliedIf instanceof RegExp ? appliedIf.test(text) : text.includes(appliedIf))) return;
    const count = text.split(oldEol).length - 1;
    if (count === 0 || (!allowAll && count !== 1)) {
      console.error(`[fatal] _worker.js · ${label}：锚点出现次数 = ${count}（预期 ${allowAll ? '>=1' : '1'}），上游可能改了模板/注释`);
      process.exit(1);
    }
    text = text.split(oldEol).join(newEol);
    notes.push(`_worker.js: ${label}`);
  }

  // 1) DEFAULT_RAW_BASE -> 本仓库 admin/
  replaceOnce(
    'DEFAULT_RAW_BASE 指向本仓库 admin/',
    `const DEFAULT_RAW_BASE =\n    "${UPSTREAM_ADMIN_RAW}";`,
    `const DEFAULT_RAW_BASE =\n    "${FORK_ADMIN_RAW}";`,
  );

  // 2) 模板 rules 段插入占位行 __CUSTOM_RULES__
  replaceOnce(
    'rules 段插入 __CUSTOM_RULES__ 占位行',
    '  # 国外 AI 服务走「🤖 AI智能体」分组（默认跟随「🏠 落地家宽」，也可在该组单独选落地节点）',
    [
      '  __CUSTOM_RULES__',
      '  # 国外 AI 服务走「🤖 AI智能体」分组（默认跟随「🏠 落地家宽」，也可在该组单独选落地节点）',
    ].join('\n'),
    // 后续补丁（apply-direct-rules）可能在 cn-ip 与占位行之间插入 geodata 兜底规则，
    // 只要占位行已存在即视为已应用。
    { appliedIf: '  __CUSTOM_RULES__' },
  );

  // 3) 自定义规则辅助函数：插在 renderMihomoConfig 文档注释之前（已存在则原位替换）
  {
    const hStart = '/* ==== CUSTOM_RULES_HELPERS_START ==== */';
    const hEnd = '/* ==== CUSTOM_RULES_HELPERS_END ==== */';
    const newBlock = toEol(HELPERS_BLOCK).replace(/\r?\n$/, '');
    if (text.includes(hStart) && text.includes(hEnd)) {
      const a = text.indexOf(hStart);
      const b = text.indexOf(hEnd, a) + hEnd.length;
      if (text.slice(a, b) !== newBlock) {
        text = text.slice(0, a) + newBlock + text.slice(b);
        notes.push('_worker.js: 自定义规则辅助函数块已更新');
      }
    } else {
      replaceOnce(
        '新增自定义规则校验/读取/渲染函数',
        '/**\n * 按 MIHOMO_TEMPLATE 头部注释',
        HELPERS_BLOCK + '/**\n * 按 MIHOMO_TEMPLATE 头部注释',
    );
  }
  }

  // 4) renderMihomoConfig 文档 + 参数 + 占位行处理
  replaceOnce(
    'renderMihomoConfig 文档：占位符补充 __CUSTOM_RULES__',
    [
      ' *   - __LANDING_AUTO_GROUP__  独占行，有落地节点则替换为「🏠 落地自动」分组（url-test），无则整行删除。',
      ' *',
      ' * @param {string} template MIHOMO_TEMPLATE 原文',
      ' * @param {{proxies: string, nodeNames: string[], vpnGateProxies?: string, vpnGateNames?: string[],',
      ' *          chainProxies?: string, chainNames?: string[], safeAutoTest?: boolean}} data',
    ].join('\n'),
    [
      ' *   - __LANDING_AUTO_GROUP__  独占行，有落地节点则替换为「🏠 落地自动」分组（url-test），无则整行删除。',
      ' *   - __CUSTOM_RULES__        独占行，有自定义规则则替换为规则行（面板「规则」页维护），无则整行删除。',
      ' *',
      ' * @param {string} template MIHOMO_TEMPLATE 原文',
      ' * @param {{proxies: string, nodeNames: string[], vpnGateProxies?: string, vpnGateNames?: string[],',
      ' *          chainProxies?: string, chainNames?: string[], customRules?: string[], safeAutoTest?: boolean}} data',
    ].join('\n'),
  );
  replaceOnce(
    'renderMihomoConfig 文档：占位符总数改为九个',
    ' * 八个占位符（缺省参数保证旧调用方行为不变）：',
    ' * 九个占位符（缺省参数保证旧调用方行为不变）：',
    { appliedIf: '九个占位符' },
  );
  replaceOnce(
    '顶部注释：占位符列表补充 __CUSTOM_RULES__',
    '//  __LANDING_PROXIES__ / __AI_PROXIES__ / __LANDING_AUTO_GROUP__\n',
    '//  __LANDING_PROXIES__ / __AI_PROXIES__ / __LANDING_AUTO_GROUP__ / __CUSTOM_RULES__\n',
    { appliedIf: '__LANDING_AUTO_GROUP__ / __CUSTOM_RULES__' },
  );
  replaceOnce(
    'renderMihomoConfig 文档：customRules 参数说明',
    ' *                        两组首项分别为「🏠 落地自动」（无落地节点时为「🚀 节点选择」）与「🏠 落地家宽」；传入数组不会被原地修改\n * @returns',
    ' *                        两组首项分别为「🏠 落地自动」（无落地节点时为「🚀 节点选择」）与「🏠 落地家宽」；传入数组不会被原地修改\n *        customRules: 自定义规则列表（如 "GEOSITE,openai,🏠 落地家宽"），注入 __CUSTOM_RULES__\n * @returns',
  );
  replaceOnce(
    'renderMihomoConfig 签名增加 customRules',
    [
      '    chainProxies = "",',
      '    chainNames = [],',
      '    safeAutoTest = false,',
      '}) {',
    ].join('\n'),
    [
      '    chainProxies = "",',
      '    chainNames = [],',
      '    customRules = [],',
      '    safeAutoTest = false,',
      '}) {',
    ].join('\n'),
    { appliedIf: /chainNames = \[\],\n    customRules = \[\],\n(?:    ipv6Tunnel = false,\n)?(?:    exclude = \[\],\n)?    safeAutoTest = false,\n\}\) \{/ },
  );
  replaceOnce(
    'renderMihomoConfig 处理 __CUSTOM_RULES__ 占位行',
    [
      '        if (line.trim() === "__LANDING_AUTO_GROUP__") {',
      '            // 无落地节点时不输出该行（整行删除，不留下缩进空行）',
      '            const autoGroup = renderLandingAutoGroup(vpnGateNames, chainNames, safeAutoTest);',
      '            if (autoGroup) lines.push(autoGroup);',
      '            continue;',
      '        }',
      '        lines.push(line',
      '            .split("__AUTO_NODE_NAMES__").join(autoNames)',
      '            .split("__NODE_NAMES__").join(names)',
      '            .split("__LANDING_PROXIES__").join(landing)',
      '            .split("__AI_PROXIES__").join(aiLanding));',
    ].join('\n'),
    [
      '        if (line.trim() === "__LANDING_AUTO_GROUP__") {',
      '            // 无落地节点时不输出该行（整行删除，不留下缩进空行）',
      '            const autoGroup = renderLandingAutoGroup(vpnGateNames, chainNames, safeAutoTest);',
      '            if (autoGroup) lines.push(autoGroup);',
      '            continue;',
      '        }',
      '        if (line.trim() === "__CUSTOM_RULES__") {',
      '            // 无自定义规则时整行删除；有则替换为规则行（# 注释行原样缩进）',
      '            for (const r of renderCustomRules(customRules)) lines.push(r);',
      '            continue;',
      '        }',
      '        lines.push(line',
      '            .split("__AUTO_NODE_NAMES__").join(autoNames)',
      '            .split("__NODE_NAMES__").join(names)',
      '            .split("__LANDING_PROXIES__").join(landing)',
      '            .split("__AI_PROXIES__").join(aiLanding));',
    ].join('\n'),
    { appliedIf: /if \(line\.trim\(\) === "__CUSTOM_RULES__"\) \{/ },
  );

  // 5) 生成完整配置 增加 customRules 参数并透传
  replaceOnce(
    '生成完整配置 签名增加 customRules',
    'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], safeAutoTest = false) {',
    'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], safeAutoTest = false) {',
    { appliedIf: /includeIpv6 = false, chainNodes = \[\], customRules = \[\], (?:ipv6Tunnel = false, )?(?:exclude = \[\], )?safeAutoTest = false\) \{/ },
  );
  replaceOnce(
    '生成完整配置 透传 customRules 给 renderMihomoConfig',
    [
      '    return renderMihomoConfig(MIHOMO_TEMPLATE, {',
      '        proxies,',
      '        nodeNames,',
      '        vpnGateProxies,',
      '        vpnGateNames,',
      '        chainProxies,',
      '        chainNames,',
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
      '        safeAutoTest,',
      '    });',
    ].join('\n'),
    { appliedIf: /chainNames,\n        customRules,\n(?:        ipv6Tunnel,\n)?(?:        safeAutoTest,\n)?    \}\);/ },
  );

  // 6) handleSub：并行读取自定义规则并传入
  replaceOnce(
    'handleSub 读取自定义规则并传入生成完整配置',
    [
      '            const [vpnGateNodes, endpoints, chainNodes] = await Promise.all([',
      '                loadVPNGatePool(env),',
      '                resolveEndpoints(env, ua),',
      '                readChainNodes(env),',
      '            ]);',
      '            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, isClashMiIosUa(ua));',
    ].join('\n'),
    [
      '            const [vpnGateNodes, endpoints, chainNodes, customRules] = await Promise.all([',
      '                loadVPNGatePool(env),',
      '                resolveEndpoints(env, ua),',
      '                readChainNodes(env),',
      '                loadCustomRules(env),',
      '            ]);',
      '            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, isClashMiIosUa(ua));',
    ].join('\n'),
    { appliedIf: /const \[vpnGateNodes, endpoints, chainNodes, customRules(?:, tunnelIpv6)?(?:, nodeOptions)?\] = await Promise\.all\(/ },
  );

  // ---- 校验 ----
  const lf = text.replace(/\r\n/g, '\n');
  const mustHave = [
    ['DEFAULT_RAW_BASE 指向本仓库 admin/', `"${FORK_ADMIN_RAW}"`],
    ['模板有 __CUSTOM_RULES__ 占位行', '  __CUSTOM_RULES__'],
    ['KV_CUSTOM_RULES 常量', 'const KV_CUSTOM_RULES = "custom:rules:v1";'],
    ['validateCustomRules 函数', 'function validateCustomRules(input) {'],
    ['loadCustomRules 函数', 'async function loadCustomRules(env) {'],
    ['renderCustomRules 函数', 'function renderCustomRules(rules) {'],
    ['renderMihomoConfig 接受 customRules', '    chainNames = [],\n    customRules = [],'],
    ['renderMihomoConfig 处理 __CUSTOM_RULES__', 'if (line.trim() === "__CUSTOM_RULES__") {'],
    ['生成完整配置 接受 customRules', 'includeIpv6 = false, chainNodes = [], customRules = []'],
    ['生成完整配置 透传 customRules', ['        chainNames,\n        customRules,\n        safeAutoTest,\n    });', '        chainNames,\n        customRules,\n        ipv6Tunnel,\n        safeAutoTest,\n    });']],
    ['handleSub 读取自定义规则', '                loadCustomRules(env),'],
    ['handleSub 传入 customRules', 'body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules'],
  ];
  for (const [label, needle] of mustHave) {
    const hit = Array.isArray(needle) ? needle.some((n) => lf.includes(n)) : lf.includes(needle);
    if (!hit) problems.push(`_worker.js 缺少：${label}`);
  }
  if (lf.includes(UPSTREAM_ADMIN_RAW)) problems.push('_worker.js 仍残留上游 DEFAULT_RAW_BASE');
  const iCn = lf.indexOf('  - RULE-SET,cn-ip,DIRECT,no-resolve');
  const iCustom = lf.indexOf('  __CUSTOM_RULES__');
  const iLanding = lf.indexOf('  - RULE-SET,ai,🤖 AI智能体');
  if (!(iCn >= 0 && iCustom > iCn && iLanding > iCustom)) {
    problems.push('_worker.js 模板里 __CUSTOM_RULES__ 不在 cn-ip 之后、landing-ai 之前');
  }
  const iAuto = lf.indexOf('if (line.trim() === "__LANDING_AUTO_GROUP__")');
  const iCust = lf.indexOf('if (line.trim() === "__CUSTOM_RULES__")');
  const iSplit = lf.indexOf('.split("__NODE_NAMES__").join(names)');
  if (!(iAuto >= 0 && iCust > iAuto && iSplit > iCust)) {
    problems.push('_worker.js renderMihomoConfig 里 __CUSTOM_RULES__ 处理位置不对');
  }

  if (!problems.length && !checkOnly && text !== original) {
    fs.writeFileSync(workerFile, text);
    console.log('_worker.js: 自定义规则补丁已应用');
  }
}

/* ============================ 2) admin/index.html ============================ */
{
  const original = fs.readFileSync(indexFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let html = original;

  const begin = '<!-- CUSTOM_RULES_PANEL_BEGIN -->';
  const end = '<!-- CUSTOM_RULES_PANEL_END -->';
  const block = toEol(PANEL_BLOCK);

  if (html.includes(begin) && html.includes(end)) {
    const b0 = html.indexOf(begin);
    const a = html.lastIndexOf('\n', b0) + 1; // 从行首开始替换，避免缩进叠加
    const b = html.indexOf(end, b0) + end.length;
    html = html.slice(0, a) + block + html.slice(b);
  } else {
    const anchor = toEol('            <!-- 运行日志 -->');
    const count = html.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的「运行日志」面板锚点（出现 ${count} 次），上游可能改了管理页结构`);
      process.exit(1);
    }
    html = html.split(anchor).join(block + eol + anchor);
  }

  const scriptAnchor = toEol('<script src="/admin/app.js"></script>');
  const scriptTag = toEol('<script src="/admin/rules.js"></script>');
  if (!html.includes(scriptTag)) {
    const count = html.split(scriptAnchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的 app.js script 锚点（出现 ${count} 次）`);
      process.exit(1);
    }
    html = html.split(scriptAnchor).join(scriptAnchor + eol + scriptTag);
  }

  // 校验
  const lf = html.replace(/\r\n/g, '\n');
  if (!lf.includes('<!-- CUSTOM_RULES_PANEL_BEGIN -->')) problems.push('admin/index.html 缺少自定义规则面板');
  if (!lf.includes('id="rules-body"')) problems.push('admin/index.html 缺少 #rules-body');
  if (!lf.includes('id="btn-rules-expert"')) problems.push('admin/index.html 缺少专家模式按钮');
  if (!lf.includes('id="btn-rules-save"')) problems.push('admin/index.html 缺少保存按钮');
  if (!lf.includes('<script src="/admin/rules.js"></script>')) problems.push('admin/index.html 缺少 rules.js 引用');
  const iLog = lf.indexOf('<!-- 运行日志 -->');
  const iPanel = lf.indexOf('<!-- CUSTOM_RULES_PANEL_BEGIN -->');
  if (!(iPanel >= 0 && iLog > iPanel)) problems.push('admin/index.html 自定义规则面板不在运行日志之前');
  const iApp = lf.indexOf('<script src="/admin/app.js"></script>');
  const iRules = lf.indexOf('<script src="/admin/rules.js"></script>');
  if (!(iApp >= 0 && iRules > iApp)) problems.push('admin/index.html rules.js 应在 app.js 之后引入');

  if (!problems.length && !checkOnly && html !== original) {
    fs.writeFileSync(indexFile, html);
    console.log('admin/index.html: 自定义规则面板已注入');
  }
  if (checkOnly && html !== original) {
    problems.push('admin/index.html 未注入自定义规则面板或与脚本不一致（运行 node scripts/apply-rules-page.mjs）');
  }
}

/* ============================ 3) admin/rules.js ============================ */
{
  if (!fs.existsSync(rulesSrcFile)) {
    console.error('[fatal] 缺少 scripts/admin-rules.js');
    process.exit(1);
  }
  const src = fs.readFileSync(rulesSrcFile, 'utf8').replace(/\r\n/g, '\n');
  const cur = fs.existsSync(rulesOutFile) ? fs.readFileSync(rulesOutFile, 'utf8').replace(/\r\n/g, '\n') : null;
  if (cur !== src) {
    if (checkOnly) {
      problems.push('admin/rules.js 与 scripts/admin-rules.js 不一致（运行 node scripts/apply-rules-page.mjs）');
    } else {
      fs.writeFileSync(rulesOutFile, src);
      console.log('admin/rules.js: 已从 scripts/admin-rules.js 更新');
    }
  }
  // 基本内容校验
  if (!src.includes('var API = "/api/rules";')) problems.push('scripts/admin-rules.js 缺少 API 常量');
  if (!src.includes('专家模式')) problems.push('scripts/admin-rules.js 缺少专家模式');
  if (!src.includes('＋') || !src.includes('－')) problems.push('scripts/admin-rules.js 缺少 ＋/－ 开关');
  if (!src.includes('location.replace("/")')) problems.push('scripts/admin-rules.js 缺少 401 跳转（隐藏前缀改写依赖它）');
}

/* ============================ 结果 ============================ */
if (problems.length) {
  for (const p of problems) console.error('[fail] ' + p);
  process.exit(1);
}
if (notes.length) for (const n of notes) console.log('  - ' + n);
if (checkOnly) console.log('Rules page patch check passed.');
else console.log('Rules page patch applied and verified.');
