#!/usr/bin/env node
// 落地分流 + Clash Mi 启动测速保护补丁（适配上游 AI 分组模板）：
//   1) 模板新增 8 个落地敏感规则集（landing-netflix / landing-disney / landing-hbo / landing-primevideo /
//      landing-spotify / landing-tiktok / landing-paypal / landing-finance），命中后走「🏠 落地家宽」；
//      上游已有的 AI 规则（RULE-SET,ai,🤖 AI智能体）保留不动；
//   2) 「🏠 落地选择」重命名为「🏠 落地家宽」，新增「🏠 落地自动」url-test 分组与占位行
//      __LANDING_AUTO_GROUP__（无落地节点时整行删除）；
//   3) 「🤖 AI智能体」默认跟随「🏠 落地家宽」，其余成员与落地家宽一致；
//   4) 普通境外流量（proxy-domain / MATCH）改走「🚀 节点选择」（WARP 直出，不套落地）；
//   5) Clash Mi iOS 启动保护：safeAutoTest 时「⚡ 自动选择」每协议只取 1 个节点（__AUTO_NODE_NAMES__），
//      「🏠 落地自动」最多纳入 2 个 VPN Gate 节点；isClashMiIosUa 识别显式 iOS UA 与默认
//      `ClashMeta/<core>; mihomo/<core>` UA。
//
// 用法：
//   node scripts/apply-landing-split.mjs          幂等应用补丁并校验
//   node scripts/apply-landing-split.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '_worker.js');
const checkOnly = process.argv.includes('--check');

const SENSITIVE_PROVIDERS = [
  ['landing-netflix', 'netflix', 'Netflix（流媒体解锁对 IP 敏感）'],
  ['landing-disney', 'disney', 'Disney+'],
  ['landing-hbo', 'hbo', 'HBO Max'],
  ['landing-primevideo', 'primevideo', 'Prime Video'],
  ['landing-spotify', 'spotify', 'Spotify'],
  ['landing-tiktok', 'tiktok', 'TikTok（账号风控对 IP 极敏感）'],
  ['landing-paypal', 'paypal', 'PayPal（支付风控对 IP 敏感）'],
  ['landing-finance', 'category-finance', '金融 / 支付（Stripe 等，风控对 IP 敏感）'],
];

const PROVIDERS_BLOCK = [
  '',
  '  # —— 落地敏感规则集（命中后走「🏠 落地家宽」，默认 🏠 落地自动；需要干净 / 住宅 IP 的服务）——',
  ...SENSITIVE_PROVIDERS.flatMap(([key, geosite, note]) => [
    `  # ${note}`,
    `  ${key}:`,
    '    type: http',
    '    behavior: domain',
    '    format: yaml',
    '    interval: 86400',
    '    proxy: DIRECT',
    `    path: ./ruleset/${key}.yaml`,
    `    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/${geosite}.yaml"`,
  ]),
].join('\n');

const SENSITIVE_RULES = [
  '  # —— 落地敏感（需要干净 / 住宅 IP）：走「🏠 落地家宽」（默认 🏠 落地自动）——',
  '  # 流媒体解锁（Netflix / Disney+ / HBO / Prime Video / Spotify）',
  '  - RULE-SET,landing-netflix,🏠 落地家宽',
  '  - RULE-SET,landing-disney,🏠 落地家宽',
  '  - RULE-SET,landing-hbo,🏠 落地家宽',
  '  - RULE-SET,landing-primevideo,🏠 落地家宽',
  '  - RULE-SET,landing-spotify,🏠 落地家宽',
  '  # TikTok（账号风控对 IP 极敏感）',
  '  - RULE-SET,landing-tiktok,🏠 落地家宽',
  '  # 支付 / 金融（PayPal、Stripe 等，风控对 IP 敏感）',
  '  - RULE-SET,landing-paypal,🏠 落地家宽',
  '  - RULE-SET,landing-finance,🏠 落地家宽',
  '  # 其余境外域名走 WARP 节点直出（不套落地）',
  '  - RULE-SET,proxy-domain,🚀 节点选择',
  '  # geodata 兜底：国内 IP 仍直连',
  '  - GEOIP,CN,DIRECT',
  '  # 其余全部走 WARP 节点直出',
  '  - MATCH,🚀 节点选择',
].join('\n');

const NEW_JS_BLOCK = "/** 「🏠 落地自动」分组名（url-test，自动挑当前延迟最低的落地节点）。 */\nconst LANDING_AUTO_GROUP_NAME = \"🏠 落地自动\";\n/** 「🏠 落地家宽」分组名（select，落地敏感流量专用；默认首项 🏠 落地自动）。 */\nconst LANDING_HOME_GROUP_NAME = \"🏠 落地家宽\";\n\n/**\n * 过滤出有效的落地节点名（去掉 null / undefined / 空串）。\n * @param {string[]} vpnGateNames 落地节点名列表\n * @returns {string[]} 非空节点名列表；非数组按空列表处理\n */\nfunction 有效落地节点名(vpnGateNames) {\n    return (Array.isArray(vpnGateNames) ? vpnGateNames : [])\n        .map((name) => (name === null || name === undefined ? \"\" : String(name)))\n        .filter(Boolean);\n}\n\n/**\n * Clash Mi iOS 的 Network Extension 内存上限很紧：mihomo 启动时会对每个 url-test 组\n * 的全部成员做首轮健康检查，而每个 AmneziaWG / MASQUE 节点首次拨号都会创建独立的\n * 用户态协议栈。订阅里有上百个节点时，首轮测速会同时实例化几十个协议栈，扩展会被\n * iOS 以内存超限直接终止（表现为“一启动就自动关闭”）。\n *\n * 因此仅对 Clash Mi iOS 缩小「⚡ 自动选择」的测速候选：每类协议保留前 N 个代表节点。\n * 所有节点仍完整保留在 proxies 与「🚀 节点选择」手选列表中，只是不参与启动自动测速。\n */\nconst CLASHMI_IOS_AUTO_TEST_PER_PROTOCOL = 1;\n/** Clash Mi iOS 的「🏠 落地自动」最多纳入的 VPN Gate OpenVPN 节点数（链式节点不受限）。 */\nconst CLASHMI_IOS_AUTO_TEST_LANDING_MAX = 2;\n/** 「🤖 AI智能体」分组名（select，默认首项跟随「🏠 落地家宽」）。 */\nconst AI_AGENT_GROUP_NAME = \"🤖 AI智能体\";\n\n/**\n * 从 WARP 节点名列表中按协议前缀各取前 limit 个，用于生成 Clash Mi iOS 的自动测速候选。\n * 节点名形如 AmneziaWG-1 / MASQUE_H2-14 / MASQUE_H3-28（重名时可能有 -2 后缀）。\n * 非数组或空列表原样返回空数组。\n * @param {string[]} nodeNames 全部 WARP 节点名\n * @param {number} [limit] 每类协议保留数量\n * @returns {string[]} 缩减后的自动测速候选名\n */\nfunction selectAutoTestNodeNames(nodeNames, limit = CLASHMI_IOS_AUTO_TEST_PER_PROTOCOL) {\n    const counts = new Map();\n    const out = [];\n    for (const raw of Array.isArray(nodeNames) ? nodeNames : []) {\n        const name = raw === null || raw === undefined ? \"\" : String(raw);\n        if (!name) continue;\n        const proto = name.replace(/-\\d+(?:-\\d+)*$/, \"\");\n        const used = counts.get(proto) || 0;\n        if (used >= limit) continue;\n        counts.set(proto, used + 1);\n        out.push(name);\n    }\n    return out;\n}\n\n/**\n * 「🏠 落地家宽」与「🤖 AI智能体」两组共享的落地成员名数组（不含任何组首项）：\n * 依次是链式落地节点名（保持传入顺序 = KV 数组顺序，默认添加顺序、可在面板拖拽调整，不排序）与\n * VPN Gate 落地节点名（先排序再添加：国家代码升序 → 住宅优先于机房 → 序号数值升序，见 compareVpnGateNames），\n * 避免多国节点交错、序号跳跃；空名（null / undefined / \"\"）跳过；重复名只保留第一个；\n * 「🚀 节点选择」被排除（避免 AI 组绕过落地家宽直连 WARP，也避免落地组首项重复）；不修改传入数组。\n * @param {string[]} vpnGateNames VPN Gate 落地节点名列表（按 proxies 里的定义顺序传入，此处排序只影响分组）\n * @param {string[]} [chainNames] 链式落地节点名列表（按当前节点顺序传入，保持原顺序）\n * @returns {string[]} 去重后的落地节点名数组（顺序：链式传入顺序 → 排序后 VPN Gate）\n */\nfunction buildLandingMemberNames(vpnGateNames, chainNames = []) {\n    const names = Array.isArray(vpnGateNames) ? vpnGateNames : [];\n    const sorted = names\n        .map(normalizeVpnGateName)\n        .filter((text) => text !== \"\")\n        .sort(compareVpnGateNames);\n    const chain = Array.isArray(chainNames) ? chainNames : [];\n    const members = [];\n    const seen = new Set([\"🚀 节点选择\"]);\n    for (const raw of chain) {\n        const text = normalizeVpnGateName(raw);\n        if (text === \"\" || seen.has(text)) continue;\n        seen.add(text);\n        members.push(text);\n    }\n    for (const text of sorted) {\n        if (seen.has(text)) continue;\n        seen.add(text);\n        members.push(text);\n    }\n    return members;\n}\n\n/**\n * 把「🏠 落地家宽」分组（落地敏感流量专用）的成员列表渲染成流式列表。\n * 无落地节点时返回 [\"🚀 节点选择\"]：敏感流量回退 WARP 直连（不套落地）。\n * 有落地节点（链式落地节点或 VPN Gate 节点）时：首项固定为「🏠 落地自动」（url-test，自动挑延迟最低的落地），\n * 第二项固定为「🚀 节点选择」（手动回退 WARP 直连），其后是链式节点（保持传入顺序）与全部 VPN Gate 节点\n * （先排序再添加，可手动固定某个出口）。\n * 所有项统一 JSON.stringify：组名含 emoji 与空格，带双引号才能被 YAML 正确解析。\n * @param {string[]} vpnGateNames VPN Gate 落地节点名列表\n * @param {string[]} [chainNames] 链式落地节点名列表（保持传入顺序）\n * @returns {string} 带方括号的流式列表文本\n */\nfunction renderLandingProxies(vpnGateNames, chainNames = []) {\n    const members = buildLandingMemberNames(vpnGateNames, chainNames);\n    const items = [];\n    if (members.length) items.push(JSON.stringify(LANDING_AUTO_GROUP_NAME));\n    items.push(JSON.stringify(\"🚀 节点选择\"));\n    for (const text of members) items.push(JSON.stringify(text));\n    return `[${items.join(\", \")}]`;\n}\n\n/**\n * 把「🤖 AI智能体」分组的成员列表渲染成流式列表（`[\"🏠 落地家宽\"]` 或\n * `[\"🏠 落地家宽\", \"我的落地-1\", \"🇦🇺 澳大利亚-住宅-1\", ...]`）。\n * 首项固定为「🏠 落地家宽」（select 默认选索引 0，即默认跟随「🏠 落地家宽」组的选择结果），\n * 其余成员与 renderLandingProxies 去掉首项后一致（共用 buildLandingMemberNames 防止排序/过滤规则漂移；\n * 仅在本函数内防御性过滤与组名相同/首项引用的脏数据项，保证 AI 组永不直接自引用）。\n * @param {string[]} vpnGateNames VPN Gate 落地节点名列表（按 proxies 里的定义顺序传入）\n * @param {string[]} [chainNames] 链式落地节点名列表（按当前节点顺序传入，保持原顺序）\n * @returns {string} 带方括号的流式列表文本；非数组/空数组时返回 `[\"🏠 落地家宽\"]`\n */\nfunction renderAiProxies(vpnGateNames, chainNames = []) {\n    const items = [JSON.stringify(LANDING_HOME_GROUP_NAME)];\n    for (const text of buildLandingMemberNames(vpnGateNames, chainNames)) {\n        if (text === AI_AGENT_GROUP_NAME || text === LANDING_HOME_GROUP_NAME) continue;\n        items.push(JSON.stringify(text));\n    }\n    return `[${items.join(\", \")}]`;\n}\n\n/**\n * 渲染「🏠 落地自动」分组（type: url-test，仅在有落地节点时输出，无落地节点返回空串）。\n * 成员只含落地节点（链式落地节点 + VPN Gate 节点），不含「🚀 节点选择」：\n * WARP 直连测速通常更快，混进去会让自动组永远不选落地出口。\n * 每 300 秒在落地节点之间测速一次，自动切到延迟最低的节点；全部落地节点不可用时不会自动回退到直连，\n * 需要在「🏠 落地家宽」里改选「🚀 节点选择」。\n * @param {string[]} vpnGateNames VPN Gate 落地节点名列表\n * @param {string[]} [chainNames] 链式落地节点名列表\n * @param {boolean} [safeAutoTest] 是否启用 Clash Mi iOS 启动测速保护（限制 OpenVPN 落地候选数）\n * @returns {string} 两空格缩进的 YAML 分组文本；无落地节点时为空串\n */\nfunction renderLandingAutoGroup(vpnGateNames, chainNames = [], safeAutoTest = false) {\n    const names = 有效落地节点名(chainNames);\n    const seen = new Set(names);\n    const gateNames = 有效落地节点名(vpnGateNames).sort(compareVpnGateNames);\n    // Clash Mi iOS：只让少量 OpenVPN 落地节点参与启动自动测速，避免同时初始化过多协议栈；\n    // 未被纳入自动组的节点仍保留在「🏠 落地家宽」手选列表里。\n    const autoGateNames = safeAutoTest ? gateNames.slice(0, CLASHMI_IOS_AUTO_TEST_LANDING_MAX) : gateNames;\n    for (const name of autoGateNames) {\n        if (seen.has(name)) continue;\n        seen.add(name);\n        names.push(name);\n    }\n    if (!names.length) return \"\";\n    const list = names.map((name) => JSON.stringify(name)).join(\", \");\n    return [\n        \"  # 自动选优落地：只在落地节点之间测速，自动切到延迟最低的那个（链式：🚀 节点选择（WARP 载体）→ 链式落地节点 / VPN Gate OpenVPN 出口）\",\n        `  - name: ${JSON.stringify(LANDING_AUTO_GROUP_NAME)}`,\n        \"    type: url-test\",\n        '    url: \"https://www.gstatic.com/generate_204\"',\n        \"    interval: 300\",\n        \"    tolerance: 50\",\n        `    proxies: [${list}]`,\n    ].join(\"\\n\");\n}";

const UA_HELPER_BLOCK = "/**\n * 按请求 UA 判断是否应启用 Clash Mi 启动测速保护（缩小 url-test 自动组候选集）。\n * 两种形态需要识别：\n *   1) 显式 UA：`ClashMi/<version> platform/ios ClashMeta/<core>; mihomo/<core>`；\n *   2) Clash Mi 实际拉取/更新订阅时使用的默认 UA（源码 SettingConfig.userAgent()）：\n *      `ClashMeta/<core>; mihomo/<core>`。它不带 ClashMi 与 platform 字样，早期只匹配形态 1\n *      会漏判，导致 iOS 仍拿到全量自动测速组。\n * 桌面版 Clash Mi 默认也用形态 2，因此会一并进入保护模式；保护只缩小自动组，全部节点仍在\n * proxies 与手选组里，不影响可用性。显式 platform/macos、platform/android 等其它 UA 不启用。\n * @param {string} ua 请求 User-Agent 原文（可为空串）\n * @returns {boolean} true 表示启用启动测速保护\n */\nfunction isClashMiIosUa(ua) {\n    const text = String(ua === null || ua === undefined ? \"\" : ua).trim().toLowerCase();\n    if (text.includes(\"clashmi/\") && text.includes(\"platform/ios\")) return true;\n    return /^clashmeta\\/[^\\s;]+;\\s*mihomo\\/[^\\s;]+$/.test(text);\n}";

const HEADER_PLACEHOLDER_BLOCK = "# 占位符（只有这六个，名字固定，请勿新增第七个；按行替换，注释行不参与替换）：\n#   __PROXIES__     位于 proxies: 之下，独占一行（保留 2 空格缩进）。\n#                   生成时被替换为节点列表项，每项以 \"- \" 开头、整体缩进 2 空格。\n#   __NODE_NAMES__  位于 proxy-groups 各分组的 proxies: 流式列表内（🚀 节点选择 / ⚡ 自动选择 各出现一次）。\n#                   生成时被替换为 \"节点A\", \"节点B\" 形式的逗号分隔带引号列表。\n#   __CHAIN_PROXIES__    位于 proxies: 之下（__PROXIES__ 行之后），独占一行（保留 2 空格缩进）。\n#                   生成时被替换为链式落地节点（socks5 / http / https）列表项；无节点时整行删除。\n#   __VPNGATE_PROXIES__  位于 proxies: 之下（__CHAIN_PROXIES__ 行之后），独占一行（保留 2 空格缩进）。\n#                   生成时被替换为 VPN Gate OpenVPN 落地节点列表项；无可用节点时整行删除。\n#   __LANDING_PROXIES__  位于「🏠 落地家宽」分组的 proxies: 行（独占该行的值位置）。\n#                   生成时被替换为 [\"🚀 节点选择\"] 或 [\"🏠 落地自动\", \"🚀 节点选择\", 链式节点..., \"🇦🇺 澳大利亚-住宅-1\", ...]。\n#                   无落地节点时退化为 [\"🚀 节点选择\"]；有落地节点时首项为「🏠 落地自动」，第二项为「🚀 节点选择」（不套落地）。\n#                   链式节点按 KV 数组顺序（默认添加顺序，可在管理面板拖拽调整）排在 VPN Gate 节点之前；\n#                   VPN Gate 成员先排序再添加：国家代码 ASCII 升序 → 住宅优先于机房 → 序号数值升序\n#                   （故 🇯🇵 日本-住宅-2 排在 🇯🇵 日本-住宅-10 前、🇯🇵 日本-住宅-* 全部排在 🇯🇵 日本-机房-* 前）。\n#                   排序只作用于 VPN Gate 部分，proxies: 里的节点定义顺序不变。\n#   __AI_PROXIES__      位于「🤖 AI智能体」分组的 proxies: 行（独占该行的值位置）。\n#                   生成时被替换为 [\"🏠 落地家宽\"] 或 [\"🏠 落地家宽\", 链式节点..., \"🇦🇺 澳大利亚-住宅-1\", ...]：\n#                   首项固定为「🏠 落地家宽」= 默认跟随「🏠 落地家宽」组的选择结果（该组有落地节点时默认走 🏠 落地自动，否则落到 🚀 节点选择 → WARP）；\n#                   其余成员（链式 + VPN Gate 节点及排序、去重规则）与 __LANDING_PROXIES__ 完全一致；\n#                   列表不直接包含「🚀 节点选择」。无链式且无 VPN Gate 节点时退化为 [\"🏠 落地家宽\"]。";

const HEADER_GROUP_LINE = "#   分组依次为「🚀 节点选择」（select，普通流量 WARP 直出）、「⚡ 自动选择」（url-test）、「🤖 AI智能体」（select，默认跟随 🏠 落地家宽）、「🏠 落地家宽」（select，落地敏感流量）、「🏠 落地自动」（url-test，仅当有落地节点时渲染），定义见下方 proxy-groups。";

const GROUPS_BLOCK = "proxy-groups:\n  # 主选择器：默认跟随「⚡ 自动选择」，也可手选具体节点或 DIRECT\n  - name: \"🚀 节点选择\"\n    type: select\n    proxies: [\"⚡ 自动选择\", __NODE_NAMES__, DIRECT]\n  # 延迟自动测速：全部节点里挑当前最快的\n  - name: \"⚡ 自动选择\"\n    type: url-test\n    url: \"https://www.gstatic.com/generate_204\"\n    interval: 150\n    tolerance: 50\n    proxies: [__AUTO_NODE_NAMES__]\n  # 落地家宽：落地敏感流量（流媒体 / 支付金融 / TikTok 等需要干净住宅 IP 的服务）专用。\n  # 默认首项「🏠 落地自动」= 自动挑延迟最低的住宅落地；选「🚀 节点选择」= 回退 WARP 直连（不套落地）；\n  # 其余落地节点先按「国家代码升序 → 住宅优先于机房 → 序号数值升序」排序再添加；\n  # 选中任一具体落地节点即固定走该节点（链式：🚀 节点选择（WARP 载体，见节点块的 dialer-proxy）→ VPN Gate OpenVPN 出口）\n  # 统一分流国外 AI 服务：默认首项「🏠 落地家宽」（自动跟随「🏠 落地家宽」组的出口结果），\n  # 其余成员为全部链式代理与 VPN Gate 落地节点（与「🏠 落地家宽」去掉首项后完全一致，不直接列 🚀 节点选择）。\n  # 场景 A（全局住宅）：只在「🏠 落地家宽」选住宅落地节点，本组保持默认「🏠 落地家宽」即自动走同一住宅出口。\n  # 场景 B（仅 AI 单独分流）：「🏠 落地家宽」保持默认「🏠 落地自动」，只在本组直接选住宅/链式落地节点。\n  - name: \"🤖 AI智能体\"\n    type: select\n    proxies: __AI_PROXIES__\n  # 注意：mihomo 的 openvpn 出站只支持 TCP，VPN Gate 侧也只发 IPv4（节点块里 udp: true 仅为内核 outbound 宣告）\n  - name: \"🏠 落地家宽\"\n    type: select\n    proxies: __LANDING_PROXIES__\n  __LANDING_AUTO_GROUP__";

const RENDER_DOCS = "/**\n * 按 MIHOMO_TEMPLATE 头部注释的占位符约定，把模板 + 节点数据渲染成最终订阅。\n * 按行处理并跳过注释行：模板头注释里写着占位符名本身，全局 replaceAll 会污染注释。\n *\n * 八个占位符（缺省参数保证旧调用方行为不变）：\n *   - __PROXIES__          独占行，整体替换为 proxies 块；\n *   - __CHAIN_PROXIES__    独占行，有链式落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块\n *                          的分块风格一致），无则整行删除（不留空行）；\n *   - __VPNGATE_PROXIES__  独占行，有落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块\n *                          的分块风格一致），无则整行删除（不留空行）；\n *   - __NODE_NAMES__       行内替换为全部 WARP 节点名（🚀 节点选择 手选列表）；\n *   - __AUTO_NODE_NAMES__  行内替换为「⚡ 自动选择」的测速候选；默认全部节点，safeAutoTest=true 时\n *                          每类协议只保留前几个代表节点（Clash Mi iOS 启动内存保护）；\n *   - __LANDING_PROXIES__  行内替换为 [\"🚀 节点选择\"]（无落地）或 [\"🏠 落地自动\", \"🚀 节点选择\", 链式节点..., \"🇦🇺 澳大利亚-住宅-1\", ...]；\n *                          有落地节点时首项固定「🏠 落地自动」，次项固定「🚀 节点选择」，其后是链式节点（保持传入顺序）\n *                          与 VPN Gate 节点（先按国家代码升序 → 住宅优先于机房 → 序号数值升序排序，见 compareVpnGateNames）；\n *   - __AI_PROXIES__       只注入「🤖 AI智能体」组的 proxies 行，渲染为 [\"🏠 落地家宽\", ...] 或 [\"🏠 落地家宽\"]；\n *                          首项固定「🏠 落地家宽」（默认跟随「🏠 落地家宽」组出口），其余成员与 __LANDING_PROXIES__\n *                          去掉首项后完全一致（两组共享链式 + VPN Gate 部分，但首项不同）；\n *   - __LANDING_AUTO_GROUP__  独占行，有落地节点则替换为「🏠 落地自动」分组（url-test），无则整行删除。\n *\n * @param {string} template MIHOMO_TEMPLATE 原文\n * @param {{proxies: string, nodeNames: string[], vpnGateProxies?: string, vpnGateNames?: string[],\n *          chainProxies?: string, chainNames?: string[], safeAutoTest?: boolean}} data\n *        proxies: 节点块文本，首字符为 \"\\n\"（\"\\n  - name: ...\"）；\n *        nodeNames: 平铺的节点名列表，注入 __NODE_NAMES__；\n *        chainProxies: 链式落地节点块文本（首字符为 \"\\n\"，相邻节点块之间以 1 个空行分隔），\n *                      省略/空串时删除占位行；\n *        chainNames: 链式落地节点名列表（按当前节点顺序），注入 __LANDING_PROXIES__ 与 __AI_PROXIES__；\n *        vpnGateProxies: VPN Gate 节点块文本（首字符为 \"\\n\"，相邻节点块之间以 1 个空行分隔），\n *                        省略/空串时删除占位行；\n *        vpnGateNames: VPN Gate 节点名列表（按 proxies 定义顺序传入），注入 __LANDING_PROXIES__ 与 __AI_PROXIES__；\n *                        渲染时先排序再添加（国家代码升序 → 住宅优先于机房 → 序号数值升序），\n *                        两组首项分别为「🏠 落地自动」（无落地节点时为「🚀 节点选择」）与「🏠 落地家宽」；传入数组不会被原地修改\n * @returns {string} 可被 mihomo 直接加载的完整 YAML\n */";


const original = fs.readFileSync(file, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
let text = original;
const notes = [];
const problems = [];

function replaceOnce(label, oldStr, newStr, { allowAll = false, doneIf = null } = {}) {
  const newEol = toEol(newStr);
  const oldEol = toEol(oldStr);
  const lf = text.replace(/\r\n/g, '\n');
  if (doneIf && (doneIf instanceof RegExp ? doneIf.test(lf) : lf.includes(doneIf))) return;
  if (text.includes(newEol)) return;
  const count = text.split(oldEol).length - 1;
  if (count === 0 || (!allowAll && count !== 1)) {
    console.error(`[fatal] ${label}：锚点出现次数 = ${count}（预期 ${allowAll ? '>=1' : '1'}），上游可能改了模板/注释`);
    process.exit(1);
  }
  text = text.split(oldEol).join(newEol);
  notes.push(label);
}

function replaceBetween(label, startMarker, endMarker, replacement, alreadyMarker) {
  const lf = text.replace(/\r\n/g, '\n');
  if (alreadyMarker && lf.includes(alreadyMarker)) return;
  const s = lf.indexOf(startMarker);
  const e = lf.indexOf(endMarker, s + startMarker.length);
  if (s < 0 || e < 0) {
    console.error(`[fatal] ${label}：找不到区间锚点（start=${s}, end=${e}）`);
    process.exit(1);
  }
  text = lf.slice(0, s) + replacement + lf.slice(e);
  notes.push(label);
}

// 1) 顶部 JS 注释：占位符列表补 __AUTO_NODE_NAMES__ / __LANDING_AUTO_GROUP__
replaceOnce(
  '顶部注释：占位符列表补 __AUTO_NODE_NAMES__ / __LANDING_AUTO_GROUP__',
  [
    '//（__PROXIES__ / __CHAIN_PROXIES__ / __NODE_NAMES__ / __VPNGATE_PROXIES__ / __LANDING_PROXIES__ / __AI_PROXIES__',
    '//  由 renderMihomoConfig 按行替换，注释行不参与替换）。',
  ].join('\n'),
  [
    '//（__PROXIES__ / __CHAIN_PROXIES__ / __NODE_NAMES__ / __AUTO_NODE_NAMES__ / __VPNGATE_PROXIES__ /',
    '//  __LANDING_PROXIES__ / __AI_PROXIES__ / __LANDING_AUTO_GROUP__',
    '//  由 renderMihomoConfig 按行替换，注释行不参与替换）。',
  ].join('\n'),
  { doneIf: '//  __LANDING_PROXIES__ / __AI_PROXIES__ / __LANDING_AUTO_GROUP__' },
);

// 2) 模板头注释：分组清单 / 占位符说明
replaceOnce(
  '模板头注释：分组清单加入落地家宽 / 落地自动 / AI 默认跟随',
  '#   分组依次为「🚀 节点选择」（select）、「⚡ 自动选择」（url-test）、「🤖 AI智能体」（select）、「🏠 落地选择」（select），定义见下方 proxy-groups。',
  HEADER_GROUP_LINE,
);
replaceOnce(
  '模板头注释：组名说明',
  '#   组名均以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，YAML 里一律双引号（JSON.stringify 风格）。',
  '#   组名以 emoji 开头便于在客户端里一眼区分用途（组名含 emoji 与空格，YAML 里一律双引号）。',
);
replaceBetween(
  '模板头注释：占位符说明改为落地家宽 / 落地自动 / AI 跟随版',
  '# 占位符（只有这六个，名字固定，请勿新增第七个；按行替换，注释行不参与替换）：',
  '#\n# 校验（生成后必做，替换后的成品文件）：',
  HEADER_PLACEHOLDER_BLOCK + '\n',
  '生成时被替换为 ["🚀 节点选择"] 或 ["🏠 落地自动", "🚀 节点选择"',
);

// 3) 模板 proxy-groups 段整体替换（上游已含 AI 组；这里改成落地家宽 / 落地自动 / AI 默认跟随）
replaceBetween(
  '模板 proxy-groups：AI 默认跟随落地家宽 + 落地自动占位',
  'proxy-groups:\n',
  '\n# ---------------------------------------------------------------------------\n# 8. rule-providers',
  GROUPS_BLOCK + '\n',
  '  - name: "🏠 落地家宽"\n    type: select\n    proxies: __LANDING_PROXIES__\n  __LANDING_AUTO_GROUP__',
);

// 4) rule-providers：在 ai 规则集之后追加 8 个落地敏感规则集
replaceOnce(
  'rule-providers：ai 之后追加 8 个落地敏感规则集',
  [
    '    path: ./ruleset/ai.yaml',
    '    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ai-!cn.yaml"',
  ].join('\n'),
  [
    '    path: ./ruleset/ai.yaml',
    '    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ai-!cn.yaml"',
    PROVIDERS_BLOCK,
  ].join('\n'),
  { doneIf: '  landing-finance:\n    type: http' },
);

// 5) rules：保留上游 AI 规则，敏感规则走落地家宽，其余境外走节点选择
replaceOnce(
  'rules：插入落地敏感规则并把 proxy-domain / MATCH 改为 🚀 节点选择',
  [
    '  # 国外 AI 服务走「🤖 AI智能体」分组（默认 🏠 落地选择，自动跟随落地选择组出口；也可在该组单独选落地节点）',
    '  - RULE-SET,ai,🤖 AI智能体',
    '  # 其余境外域名走代理（先经「🏠 落地选择」：默认首项 🚀 节点选择 = 不套落地；AI 流量已在上方分流）',
    '  - RULE-SET,proxy-domain,🏠 落地选择',
    '  # geodata 兜底：国内 IP 仍直连',
    '  - GEOIP,CN,DIRECT',
    '  # 其余全部走代理（经「🏠 落地选择」出网）',
    '  - MATCH,🏠 落地选择',
  ].join('\n'),
  [
    '  # 国外 AI 服务走「🤖 AI智能体」分组（默认跟随「🏠 落地家宽」，也可在该组单独选落地节点）',
    '  - RULE-SET,ai,🤖 AI智能体',
    SENSITIVE_RULES,
  ].join('\n'),
  { doneIf: '  - RULE-SET,landing-finance,🏠 落地家宽' },
);

// 6) 重写 landing/AI 渲染块（含落地自动 + Clash Mi 启动保护）
replaceBetween(
  '重写 landing/AI 渲染函数并加入落地自动与 safeAutoTest 保护',
  '/**\n * 「🏠 落地选择」与「🤖 AI智能体」两组共享的落地成员名数组（不含任何组首项）：',
  '/**\n * 把占位行对应的节点块归一化成可直接插入 lines 的文本：',
  NEW_JS_BLOCK + '\n\n',
  'function renderLandingAutoGroup(vpnGateNames, chainNames = [], safeAutoTest = false) {',
);

// 7) renderMihomoConfig：文档 / 签名 / autoNames / 占位行处理
replaceOnce(
  'renderMihomoConfig 文档更新（八个占位符 + safeAutoTest）',
  "/**\n * 按 MIHOMO_TEMPLATE 头部注释的占位符约定，把模板 + 节点数据渲染成最终订阅。\n * 按行处理并跳过注释行：模板头注释里写着占位符名本身，全局 replaceAll 会污染注释。\n *\n * 六个占位符（缺省参数保证旧调用方行为不变）：\n *   - __PROXIES__          独占行，整体替换为 proxies 块；\n *   - __CHAIN_PROXIES__    独占行，有链式落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块\n *                          的分块风格一致），无则整行删除（不留空行）；\n *   - __VPNGATE_PROXIES__  独占行，有落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块\n *                          的分块风格一致），无则整行删除（不留空行）；\n *   - __NODE_NAMES__       行内替换为全部 WARP 节点名（🚀 节点选择 / ⚡ 自动选择 两组各一次）；\n *   - __LANDING_PROXIES__  行内替换为 [\"🚀 节点选择\"] 或 [\"🚀 节点选择\", 链式节点..., \"🇦🇺 澳大利亚-住宅-1\", ...]；\n *                          只注入「🏠 落地选择」组的 proxies 行；首项固定「🚀 节点选择」，\n *                          其后是链式节点（保持传入顺序）与 VPN Gate 节点\n *                          （先按国家代码升序 → 住宅优先于机房 → 序号数值升序排序，见 compareVpnGateNames）；\n *   - __AI_PROXIES__       只注入「🤖 AI智能体」组的 proxies 行，渲染为 [\"🏠 落地选择\", ...] 或 [\"🏠 落地选择\"]；\n *                          首项固定「🏠 落地选择」（默认跟随「🏠 落地选择」组出口），其余成员与 __LANDING_PROXIES__\n *                          去掉首项后完全一致（两组共享链式 + VPN Gate 部分，但首项不同）。\n *\n * @param {string} template MIHOMO_TEMPLATE 原文\n * @param {{proxies: string, nodeNames: string[], vpnGateProxies?: string, vpnGateNames?: string[],\n *          chainProxies?: string, chainNames?: string[]}} data\n *        proxies: 节点块文本，首字符为 \"\\n\"（\"\\n  - name: ...\"）；\n *        nodeNames: 平铺的节点名列表，注入 __NODE_NAMES__；\n *        chainProxies: 链式落地节点块文本（首字符为 \"\\n\"，相邻节点块之间以 1 个空行分隔），\n *                      省略/空串时删除占位行；\n *        chainNames: 链式落地节点名列表（按当前节点顺序），注入 __LANDING_PROXIES__ 与 __AI_PROXIES__；\n *        vpnGateProxies: VPN Gate 节点块文本（首字符为 \"\\n\"，相邻节点块之间以 1 个空行分隔），\n *                        省略/空串时删除占位行；\n *        vpnGateNames: VPN Gate 节点名列表（按 proxies 定义顺序传入），注入 __LANDING_PROXIES__ 与 __AI_PROXIES__；\n *                        渲染时先排序再添加（国家代码升序 → 住宅优先于机房 → 序号数值升序），\n *                        两组首项分别为「🚀 节点选择」与「🏠 落地选择」；传入数组不会被原地修改\n * @returns {string} 可被 mihomo 直接加载的完整 YAML\n */",
  RENDER_DOCS,
  { doneIf: /\*   - __CUSTOM_RULES__/ },
);
replaceOnce(
  'renderMihomoConfig 签名追加 safeAutoTest',
  '    chainProxies = "",\n    chainNames = [],\n}) {',
  '    chainProxies = "",\n    chainNames = [],\n    safeAutoTest = false,\n}) {',
  { doneIf: /function renderMihomoConfig\(template, \{[\s\S]*?safeAutoTest = false,[\s\S]*?\}\) \{/ },
);
replaceOnce(
  'renderMihomoConfig 计算 autoNames',
  '    const names = renderNodeNames(nodeNames);\n    const landing = renderLandingProxies(vpnGateNames, chainNames);',
  '    const names = renderNodeNames(nodeNames);\n    const autoNames = renderNodeNames(safeAutoTest ? selectAutoTestNodeNames(nodeNames) : nodeNames);\n    const landing = renderLandingProxies(vpnGateNames, chainNames);',
  { doneIf: 'const autoNames = renderNodeNames(safeAutoTest ? selectAutoTestNodeNames(nodeNames) : nodeNames);' },
);
replaceOnce(
  'renderMihomoConfig：处理 __LANDING_AUTO_GROUP__ 与 __AUTO_NODE_NAMES__',
  '        lines.push(line.split("__NODE_NAMES__").join(names).split("__LANDING_PROXIES__").join(landing).split("__AI_PROXIES__").join(aiLanding));',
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
  { doneIf: 'if (line.trim() === "__LANDING_AUTO_GROUP__") {' },
);

// 8) 生成完整配置：safeAutoTest 尾参透传
replaceOnce(
  '生成完整配置 签名追加 safeAutoTest',
  'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = []) {',
  'function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], safeAutoTest = false) {',
  { doneIf: /function 生成完整配置\([^\n]*safeAutoTest = false\) \{/ },
);
replaceOnce(
  '生成完整配置 透传 safeAutoTest',
  '        chainProxies,\n        chainNames,\n    });\n}',
  '        chainProxies,\n        chainNames,\n        safeAutoTest,\n    });\n}',
  { doneIf: /return renderMihomoConfig\(MIHOMO_TEMPLATE, \{[\s\S]*?safeAutoTest,\s*\n\s*\}\);/ },
);

// 9) handleSub YAML 分支：传入 isClashMiIosUa(ua)
replaceOnce(
  'handleSub YAML 调用传入 isClashMiIosUa(ua)',
  'body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes);',
  'body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, isClashMiIosUa(ua));',
  { doneIf: /body = 生成完整配置\(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, [^\n]*isClashMiIosUa\(ua\)\);/ },
);

// 10) 插入 isClashMiIosUa 辅助函数
replaceOnce(
  '插入 isClashMiIosUa UA 判定',
  [
    'function isShadowrocketUa(ua) {',
    '    return String(ua === null || ua === undefined ? "" : ua).toLowerCase().includes("shadowrocket");',
    '}',
  ].join('\n'),
  [
    'function isShadowrocketUa(ua) {',
    '    return String(ua === null || ua === undefined ? "" : ua).toLowerCase().includes("shadowrocket");',
    '}',
    '',
    UA_HELPER_BLOCK,
  ].join('\n'),
  { doneIf: 'function isClashMiIosUa(ua) {' },
);

// 10b) 链式节点保留名：禁止与「🏠 落地自动」重名
replaceOnce(
  'CHAIN_RESERVED_NAMES 加入落地自动组名',
  '    "🏠 落地选择",\n    "DIRECT",\n',
  '    "🏠 落地选择",\n    "🏠 落地自动",\n    "DIRECT",\n',
  { doneIf: '    "🏠 落地家宽",\n    "🏠 落地自动",\n    "DIRECT",' },
);

// 10c) 模板与生成函数注释：同步为落地家宽 / 落地自动 / safeAutoTest 版
replaceOnce(
  '模板 7. proxy-groups 注释更新',
  [
    '# 7. proxy-groups（分组名被 rules 与生成器引用，改名需同步改 rules）',
    '#    🚀 节点选择（手选）→ ⚡ 自动选择（测速）；两者均引用全部 WARP 节点，节点名自带协议 / 序号，便于手选与排障',
    '#    🤖 AI智能体（select，默认首项「🏠 落地选择」自动跟随其出口，其余成员同「🏠 落地选择」去掉首项后的列表）→ 统一承接国外 AI 服务流量',
    '#    🏠 落地选择（默认首项「🚀 节点选择」= 不套落地）→ 🚀 节点选择（沿用其结果）/ 某个落地节点（链式出口）',
    '#    组名均以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，YAML 里一律双引号（JSON.stringify 风格）。',
  ].join('\n'),
  [
    '# 7. proxy-groups（分组名被 rules 与生成器引用，改名需同步改 rules）',
    '#    🚀 节点选择（手选）引用全部 WARP 节点；⚡ 自动选择（测速）默认引用全部，Clash Mi iOS 仅引用少量代表节点（见 __AUTO_NODE_NAMES__）',
    '#    🚀 节点选择 / ⚡ 自动选择 = 普通境外流量直出（不套落地，出口是 WARP 节点）',
    '#    🤖 AI智能体（select，默认首项「🏠 落地家宽」自动跟随其出口，其余成员同「🏠 落地家宽」去掉首项后的列表）→ 统一承接国外 AI 服务流量',
    '#    🏠 落地家宽（默认首项「🏠 落地自动」= 自动挑最快住宅落地）→ 落地敏感流量（流媒体 / 支付金融 / TikTok 等需要干净住宅 IP 的服务）',
    '#    🏠 落地自动（url-test，仅当有落地节点时渲染；成员只含落地节点，不含 🚀 节点选择）→ 当前延迟最低的落地节点',
    '#    __LANDING_AUTO_GROUP__ 行 = 「🏠 落地自动」分组（无落地节点时整行删除）',
    '#    组名以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，必须双引号（JSON.stringify 风格）。',
  ].join('\n'),
  { doneIf: 'Clash Mi iOS 仅引用少量代表节点（见 __AUTO_NODE_NAMES__）' },
);
replaceOnce(
  'rule-providers 注释：MATCH 改指 🚀 节点选择',
  [
    '#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「🏠 落地选择」；',
    '#    节点全不可用时规则集永远拉不下来（ruleCount 恒为 0），分流形同失效。',
    '#    jsDelivr 国内可直连，故显式 proxy: DIRECT：没有可用节点也能拉到规则集。',
    '#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 🏠 落地选择。',
  ].join('\n'),
  [
    '#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「🚀 节点选择」；',
    '#    节点全不可用时规则集永远拉不下来（ruleCount 恒为 0），分流形同失效。',
    '#    jsDelivr 国内可直连，故显式 proxy: DIRECT：没有可用节点也能拉到规则集。',
    '#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 🚀 节点选择。',
  ].join('\n'),
  { doneIf: '会命中 MATCH 落到「🚀 节点选择」' },
);
replaceOnce(
  '生成完整配置 文档更新为落地自动版',
  [
    ' * 拼进 proxies、「🏠 落地选择」与「🤖 AI智能体」分组（两组共享同一批链式 + VPN Gate 成员，首项分别为',
    ' * 「🚀 节点选择」与「🏠 落地选择」，即 AI 组默认跟随落地选择组的出口）。',
    ' * 节点块排版：WARP 块之间、链式块之间、落地节点块之间，以及相邻两类节点块之间，',
    ' * 均以恰好 1 个空行分隔（空行对 YAML 合法，便于人眼分辨相邻节点块）。',
    ' * @param {object} wg AmneziaWG 设备记录',
    ' * @param {object} masque MASQUE 设备记录',
    ' * @param {object[]} [vpnGateNodes] 已选点的 VPN Gate 节点数组（元素含 name 与渲染所需字段）；',
    ' *        省略/空数组时「🏠 落地选择」与「🤖 AI智能体」不含 VPN Gate 成员，输出为 WARP 节点 + 4 个分组；',
    ' *        数组顺序 = proxies: 里的落地节点定义顺序（库存 + 上游合并顺序），此处不做排序；',
    ' *        两组内的 VPN Gate 成员列表另由 renderLandingProxies / renderAiProxies 排序（国家代码升序 →',
    ' *        住宅优先于机房 → 序号数值升序，首项分别固定为「🚀 节点选择」「🏠 落地选择」），与定义顺序可以不同',
  ].join('\n'),
  [
    ' * 拼进 proxies、「🏠 落地家宽」与「🤖 AI智能体」分组（两组共享同一批链式 + VPN Gate 成员，首项分别为',
    ' * 「🏠 落地自动」（有落地节点时）/「🚀 节点选择」与「🏠 落地家宽」，即 AI 组默认跟随落地家宽组的出口）。',
    ' * 节点块排版：WARP 块之间、链式块之间、落地节点块之间，以及相邻两类节点块之间，',
    ' * 均以恰好 1 个空行分隔（空行对 YAML 合法，便于人眼分辨相邻节点块）。',
    ' * @param {object} wg AmneziaWG 设备记录',
    ' * @param {object} masque MASQUE 设备记录',
    ' * @param {object[]} [vpnGateNodes] 已选点的 VPN Gate 节点数组（元素含 name 与渲染所需字段）；',
    ' *        省略/空数组时「🏠 落地家宽」不含 VPN Gate 成员（敏感流量回退 WARP 直连），「🤖 AI智能体」仍跟随「🏠 落地家宽」，',
    ' *        输出为 WARP 节点 + 4 个分组；有链式或 VPN Gate 落地节点时额外多一个「🏠 落地自动」分组（url-test），共 5 个分组；',
    ' *        数组顺序 = proxies: 里的落地节点定义顺序（库存 + 上游合并顺序），此处不做排序；',
    ' *        各组成员列表另由 renderLandingProxies / renderAiProxies 生成（有落地节点时落地家宽首项固定「🏠 落地自动」、',
    ' *        次项固定「🚀 节点选择」，AI 组首项固定「🏠 落地家宽」，其后是链式节点与排序后的 VPN Gate 节点），两者顺序可以不同',
  ].join('\n'),
  { doneIf: '「🏠 落地自动」（有落地节点时）/「🚀 节点选择」与「🏠 落地家宽」' },
);

// 11) 兜底改名
{
  const dnsOld = '"https://cloudflare-dns.com/dns-query#🏠 落地选择"';
  if (text.includes(dnsOld)) {
    text = text.split(dnsOld).join('"https://cloudflare-dns.com/dns-query#🚀 节点选择"');
    notes.push('DNS 里 cloudflare DoH 的代理组后缀：落地选择 -> 🚀 节点选择');
  }
  if (text.includes('🏠 落地选择')) {
    text = text.split('🏠 落地选择').join('🏠 落地家宽');
    notes.push('其余注释里的「🏠 落地选择」统一改名为「🏠 落地家宽」');
  }
}

// 12) 校验
{
  const lf = text.replace(/\r\n/g, '\n');
  if (!lf.includes('const LANDING_AUTO_GROUP_NAME = "🏠 落地自动";')) problems.push('缺少 LANDING_AUTO_GROUP_NAME');
  if (!lf.includes('const LANDING_HOME_GROUP_NAME = "🏠 落地家宽";')) problems.push('缺少 LANDING_HOME_GROUP_NAME');
  if (!lf.includes('const CLASHMI_IOS_AUTO_TEST_PER_PROTOCOL = 1;')) problems.push('缺少 Clash Mi 自动测速保护常量');
  if (!lf.includes('function selectAutoTestNodeNames(nodeNames, limit = CLASHMI_IOS_AUTO_TEST_PER_PROTOCOL) {')) problems.push('缺少 selectAutoTestNodeNames()');
  if (!lf.includes('function renderLandingProxies(vpnGateNames, chainNames = []) {')) problems.push('缺少 renderLandingProxies()');
  if (!lf.includes('function renderAiProxies(vpnGateNames, chainNames = []) {')) problems.push('缺少 renderAiProxies()');
  if (!lf.includes('function renderLandingAutoGroup(vpnGateNames, chainNames = [], safeAutoTest = false) {')) problems.push('缺少 renderLandingAutoGroup(..., safeAutoTest)');
  if (!lf.includes('function isClashMiIosUa(ua) {')) problems.push('缺少 isClashMiIosUa()');
  if (!lf.includes('  - name: "🏠 落地家宽"')) problems.push('模板缺少「🏠 落地家宽」分组');
  if (!lf.includes('    proxies: __LANDING_PROXIES__\n  __LANDING_AUTO_GROUP__')) problems.push('模板缺少 __LANDING_AUTO_GROUP__ 占位行');
  if (!lf.includes('if (line.trim() === "__LANDING_AUTO_GROUP__") {')) problems.push('renderMihomoConfig() 未处理 __LANDING_AUTO_GROUP__');
  if (!lf.includes('const autoGroup = renderLandingAutoGroup(vpnGateNames, chainNames, safeAutoTest);')) problems.push('renderLandingAutoGroup 调用未传 safeAutoTest');
  if (!lf.includes('.split("__AUTO_NODE_NAMES__").join(autoNames)')) problems.push('renderMihomoConfig() 未处理 __AUTO_NODE_NAMES__');
  if (!lf.includes('safeAutoTest = false,') || !lf.includes('safeAutoTest,\n    });')) problems.push('safeAutoTest 未透传');
  if (!/生成完整配置\(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, [^\n]*isClashMiIosUa\(ua\)\);/.test(lf)) problems.push('handleSub 未传入 isClashMiIosUa(ua)');
  if (lf.includes('🏠 落地选择')) problems.push('仍残留「🏠 落地选择」旧组名');
  if (!lf.includes('  - RULE-SET,proxy-domain,🚀 节点选择')) problems.push('rules 未把 proxy-domain 指向 🚀 节点选择');
  if (!lf.includes('  - MATCH,🚀 节点选择')) problems.push('rules 未把 MATCH 指向 🚀 节点选择');
  if (!lf.includes('  - RULE-SET,ai,🤖 AI智能体')) problems.push('rules 缺少上游 AI 规则');
  for (const [key] of SENSITIVE_PROVIDERS) {
    if (!lf.includes(`  ${key}:\n    type: http`)) problems.push(`rule-providers 缺少 ${key}`);
    if (!lf.includes(`  - RULE-SET,${key},🏠 落地家宽`)) problems.push(`rules 缺少 ${key}`);
  }
  if (lf.includes('landing-ai')) problems.push('不应再有 landing-ai 规则集（AI 已由上游 ai 规则承接）');
}

const changed = text !== original;
if (!checkOnly && changed) fs.writeFileSync(file, text);

for (const n of notes) console.log(`[info] ${n}`);
if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
if (checkOnly && changed) {
  console.error('[fail] 落地分流补丁未应用或与预期不一致（用 node scripts/apply-landing-split.mjs 重新应用）');
  process.exit(1);
}
console.log(checkOnly ? 'Landing split patch check passed.' : 'Landing split patch applied and verified.');
