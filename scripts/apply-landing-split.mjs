#!/usr/bin/env node
// 给 CMToolbox/WARP.yaml 的 _worker.js 打「落地分流」补丁：
//
//   目标：对落地 IP 敏感的服务（AI / 流媒体解锁 / 支付金融 / TikTok 等需要干净住宅 IP 的流量）
//         走住宅家宽落地；不敏感的普通境外流量直接走 WARP 节点（不套落地）。
//
//   1) 模板新增 9 个落地敏感规则集（rule-providers：landing-ai / landing-netflix / landing-disney /
//      landing-hbo / landing-primevideo / landing-spotify / landing-tiktok / landing-paypal / landing-finance），
//      rules 里排在 cn 直连之后、proxy-domain 之前，命中后指向「🏠 落地家宽」；
//   2) proxy-domain 与 MATCH 改指向「🚀 节点选择」（WARP 直出，不套落地）；
//   3) 「🏠 落地选择」重命名为「🏠 落地家宽」（select，落地敏感流量专用）：
//        无落地节点 -> ["🚀 节点选择"]（回退 WARP 直连）；
//        有落地节点 -> ["🏠 落地自动", "🚀 节点选择", "JP住宅-1", ...]（默认自动挑最快的住宅落地）；
//   4) 新增「🏠 落地自动」分组（type: url-test，url gstatic 204，interval 300，tolerance 50，
//      成员只含落地节点、不含 🚀 节点选择，避免 WARP 直连测速更快导致自动组永远不选落地）；
//   5) 模板新增占位行 __LANDING_AUTO_GROUP__：有落地节点时渲染该分组，无落地节点时整行删除
//      （url-test 组 proxies 为空会被 mihomo 判非法，所以无节点时必须整组不输出）；
//   6) DNS 里指向代理组的 DoH 统一用「🚀 节点选择」（保持走 WARP 的原有行为，不拖慢解析）。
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

// 落地敏感规则集：[provider key, geosite 名称, 注释]
const SENSITIVE_PROVIDERS = [
  ['landing-ai', 'category-ai-!cn', 'AI 服务（ChatGPT / OpenAI / Claude / Gemini / Copilot / Perplexity 等）'],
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
  '  # AI 服务（ChatGPT / Claude / Gemini / Copilot 等）',
  '  - RULE-SET,landing-ai,🏠 落地家宽',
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

const NEW_JS_BLOCK = [
  '/** 「🏠 落地自动」分组名（url-test，自动挑当前延迟最低的落地节点）。 */',
  'const LANDING_AUTO_GROUP_NAME = "🏠 落地自动";',
  '/** 「🏠 落地家宽」分组名（select，落地敏感流量专用；默认首项 🏠 落地自动）。 */',
  'const LANDING_HOME_GROUP_NAME = "🏠 落地家宽";',
  '',
  '/**',
  ' * 过滤出有效的落地节点名（去掉 null / undefined / 空串）。',
  ' * @param {string[]} vpnGateNames 落地节点名列表',
  ' * @returns {string[]} 非空节点名列表；非数组按空列表处理',
  ' */',
  'function 有效落地节点名(vpnGateNames) {',
  '    return (Array.isArray(vpnGateNames) ? vpnGateNames : [])',
  '        .map((name) => (name === null || name === undefined ? "" : String(name)))',
  '        .filter(Boolean);',
  '}',
  '',
  '/**',
  ' * 把「🏠 落地家宽」分组（落地敏感流量专用）的成员列表渲染成流式列表。',
  ' * 无落地节点时返回 ["🚀 节点选择"]：敏感流量回退 WARP 直连（不套落地）。',
  ' * 有落地节点时：首项固定为「🏠 落地自动」（url-test，自动挑延迟最低的住宅落地），',
  ' * 第二项固定为「🚀 节点选择」（手动回退 WARP 直连），其后是全部落地节点（可手动固定某个出口）。',
  ' * 所有项统一 JSON.stringify：组名含 emoji 与空格，带双引号才能被 YAML 正确解析。',
  ' * @param {string[]} vpnGateNames 落地节点名列表',
  ' * @returns {string} 带方括号的流式列表文本',
  ' */',
  'function renderLandingProxies(vpnGateNames) {',
  '    const names = 有效落地节点名(vpnGateNames).sort(compareVpnGateNames);',
  '    const items = [];',
  '    if (names.length) items.push(JSON.stringify(LANDING_AUTO_GROUP_NAME));',
  '    items.push(JSON.stringify("🚀 节点选择"));',
  '    for (const name of names) items.push(JSON.stringify(name));',
  '    return `[${items.join(", ")}]`;',
  '}',
  '',
  '/**',
  ' * 渲染「🏠 落地自动」分组（type: url-test，仅在有落地节点时输出，无落地节点返回空串）。',
  ' * 成员只含落地节点、不含「🚀 节点选择」：WARP 直连测速通常更快，混进去会让自动组永远不选落地出口。',
  ' * 每 300 秒在落地节点之间测速一次，自动切到延迟最低的节点；全部落地节点不可用时不会自动回退到直连，',
  ' * 需要在「🏠 落地家宽」里改选「🚀 节点选择」。',
  ' * @param {string[]} vpnGateNames 落地节点名列表',
  ' * @returns {string} 两空格缩进的 YAML 分组文本；无落地节点时为空串',
  ' */',
  'function renderLandingAutoGroup(vpnGateNames) {',
  '    const names = 有效落地节点名(vpnGateNames);',
  '    if (!names.length) return "";',
  '    const list = names.map((name) => JSON.stringify(name)).join(", ");',
  '    return [',
  '        "  # 自动选优落地：只在落地节点之间测速，自动切到延迟最低的那个（链式：🚀 节点选择（WARP 载体）→ VPN Gate OpenVPN 出口）",',
  '        `  - name: ${JSON.stringify(LANDING_AUTO_GROUP_NAME)}`,',
  '        "    type: url-test",',
  '        \'    url: "https://www.gstatic.com/generate_204"\',',
  '        "    interval: 300",',
  '        "    tolerance: 50",',
  '        `    proxies: [${list}]`,',
  '    ].join("\\n");',
  '}',
].join('\n');

const original = fs.readFileSync(file, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
let text = original;
const notes = [];
const problems = [];

function replaceOnce(label, oldStr, newStr, { allowAll = false, doneIf = null } = {}) {
  const newEol = toEol(newStr);
  const oldEol = toEol(oldStr);
  if (doneIf && text.replace(/\r\n/g, '\n').includes(doneIf)) return; // 已应用（周边上下文可能已被其它补丁改写）
  if (text.includes(newEol)) return; // 已应用
  const count = text.split(oldEol).length - 1;
  if (count === 0 || (!allowAll && count !== 1)) {
    console.error(`[fatal] ${label}：锚点出现次数 = ${count}（预期 ${allowAll ? '>=1' : '1'}），上游可能改了模板/注释`);
    process.exit(1);
  }
  text = text.split(oldEol).join(newEol);
  notes.push(label);
}

// 1) 顶部 JS 注释：占位符列表加 __LANDING_AUTO_GROUP__
replaceOnce(
  '顶部注释：占位符列表补充 __LANDING_AUTO_GROUP__',
  '//（__PROXIES__ / __NODE_NAMES__ / __VPNGATE_PROXIES__ / __LANDING_PROXIES__',
  '//（__PROXIES__ / __NODE_NAMES__ / __VPNGATE_PROXIES__ / __LANDING_PROXIES__ / __LANDING_AUTO_GROUP__',
);

// 2) 模板头注释：分组清单 / 占位符数量 / 占位符说明
replaceOnce(
  '模板头注释：分组清单加入「🏠 落地家宽」与「🏠 落地自动」',
  '#   分组为「🚀 节点选择」（select）、「⚡ 自动选择」（url-test）、「🏠 落地选择」（select），定义见下方 proxy-groups。',
  '#   分组为「🚀 节点选择」（select，普通流量 WARP 直出）、「⚡ 自动选择」（url-test）、「🏠 落地家宽」（select，落地敏感流量）、「🏠 落地自动」（url-test，仅当有落地节点时渲染），定义见下方 proxy-groups。',
);
replaceOnce(
  '模板头注释：占位符数量 四 -> 五',
  '# 占位符（只有这四个，名字固定，请勿新增第五个；按行替换，注释行不参与替换）：',
  '# 占位符（只有这五个，名字固定，请勿新增第六个；按行替换，注释行不参与替换）：',
);
replaceOnce(
  '模板头注释：__LANDING_PROXIES__ 说明 + 新增 __LANDING_AUTO_GROUP__ 说明',
  [
    '#   __LANDING_PROXIES__  位于「🏠 落地选择」分组的 proxies: 行（独占该行的值位置）。',
    '#                   生成时被替换为 ["🚀 节点选择"] 或 ["🚀 节点选择", "🇦🇺 澳大利亚-住宅-1", "🇯🇵 日本-住宅-1", ...]。',
    '#                   首项固定为「🚀 节点选择」= 不套落地（沿用 🚀 节点选择 的结果）。',
    '#                   其余成员先排序再添加：国家代码 ASCII 升序 → 住宅优先于机房 → 序号数值升序',
    '#                   （故 🇯🇵 日本-住宅-2 排在 🇯🇵 日本-住宅-10 前、🇯🇵 日本-住宅-* 全部排在 🇯🇵 日本-机房-* 前）。',
    '#                   排序只作用于本分组，proxies: 里的落地节点定义顺序（库存 + 上游合并顺序）不变。',
  ].join('\n'),
  [
    '#   __LANDING_PROXIES__  位于「🏠 落地家宽」分组的 proxies: 行（独占该行的值位置）。',
    '#                   生成时被替换为 ["🚀 节点选择"]（无落地节点，回退 WARP 直连）',
    '#                   或 ["🏠 落地自动", "🚀 节点选择", "JP住宅-1", ...]。',
    '#                   有落地节点时首项固定为「🏠 落地自动」（落地敏感流量默认自动选最快住宅落地）；',
    '#                   次项固定为「🚀 节点选择」（手动回退 WARP 直连）；其后是全部落地节点。',
    '#   __LANDING_AUTO_GROUP__  独占一行（位于「🏠 落地家宽」分组之后），生成时替换为「🏠 落地自动」分组',
    '#                   （type: url-test，成员只含落地节点）；无落地节点时整行删除。',
  ].join('\n'),
);

// 3) 模板 proxy-groups 段注释 + 分组重命名 + 占位行
replaceOnce(
  '模板 proxy-groups 注释：加入落地家宽 / 落地自动说明',
  [
    '#    🏠 落地选择（默认首项「🚀 节点选择」= 不套落地）→ 🚀 节点选择（沿用其结果）/ 某个落地节点（链式出口）',
    '#    组名以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，必须双引号（JSON.stringify 风格）。',
  ].join('\n'),
  [
    '#    🚀 节点选择 / ⚡ 自动选择 = 普通境外流量直出（不套落地，出口是 WARP 节点）',
    '#    🏠 落地家宽（默认首项「🏠 落地自动」= 自动挑最快住宅落地）→ 落地敏感流量（AI / 流媒体 / 支付金融 / TikTok 等需要干净住宅 IP 的服务）',
    '#    🏠 落地自动（url-test，仅当有落地节点时渲染；成员只含落地节点，不含 🚀 节点选择）→ 当前延迟最低的落地节点',
    '#    __LANDING_AUTO_GROUP__ 行 = 「🏠 落地自动」分组（无落地节点时整行删除）',
    '#    组名以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，必须双引号（JSON.stringify 风格）。',
  ].join('\n'),
);
replaceOnce(
  '模板「落地选择」分组注释改为「落地家宽」',
  [
    '  # 住宅落地出口：默认首项（0 号）固定「🚀 节点选择」= 不追加落地（沿用 🚀 节点选择 的结果，保持原行为）；',
    '  # 其余成员按「国家代码升序 → 住宅优先于机房 → 序号数值升序」排序后再添加（避免多国节点交错）；',
    '  # 选中任一落地节点即链式：🚀 节点选择（WARP 载体，见节点块的 dialer-proxy）→ VPN Gate OpenVPN 出口',
  ].join('\n'),
  [
    '  # 落地家宽：落地敏感流量（AI / 流媒体 / 支付金融 / TikTok 等需要干净住宅 IP 的服务）专用。',
    '  # 默认首项「🏠 落地自动」= 自动挑延迟最低的住宅落地；选「🚀 节点选择」= 回退 WARP 直连（不套落地）；',
    '  # 其余落地节点先按「国家代码升序 → 住宅优先于机房 → 序号数值升序」排序再添加；',
    '  # 选中任一具体落地节点即固定走该节点（链式：🚀 节点选择（WARP 载体，见节点块的 dialer-proxy）→ VPN Gate OpenVPN 出口）',
  ].join('\n'),
);
replaceOnce(
  '模板分组重命名 + 插入 __LANDING_AUTO_GROUP__ 占位行',
  [
    '  - name: "🏠 落地选择"',
    '    type: select',
    '    proxies: __LANDING_PROXIES__',
  ].join('\n'),
  [
    '  - name: "🏠 落地家宽"',
    '    type: select',
    '    proxies: __LANDING_PROXIES__',
    '  __LANDING_AUTO_GROUP__',
  ].join('\n'),
);

// 4) rule-providers 注释 + 追加落地敏感规则集
replaceOnce(
  'rule-providers 注释：proxy: DIRECT 说明里的落地选择 -> 节点选择',
  '#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「🏠 落地选择」；',
  '#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「🚀 节点选择」；',
);
replaceOnce(
  'rule-providers 注释：回退说明里的落地选择 -> 节点选择',
  '#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 🏠 落地选择。',
  '#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 🚀 节点选择。',
);
replaceOnce(
  'rule-providers：在 proxy-domain 之后追加 9 个落地敏感规则集',
  [
    '  proxy-domain:',
    '    type: http',
    '    behavior: domain',
    '    format: yaml',
    '    interval: 86400',
    '    proxy: DIRECT',
    '    path: ./ruleset/proxy-domain.yaml',
    '    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.yaml"',
  ].join('\n'),
  [
    '  proxy-domain:',
    '    type: http',
    '    behavior: domain',
    '    format: yaml',
    '    interval: 86400',
    '    proxy: DIRECT',
    '    path: ./ruleset/proxy-domain.yaml',
    '    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.yaml"',
    PROVIDERS_BLOCK,
  ].join('\n'),
);

// 5) rules：敏感规则走落地家宽，其余境外走节点选择
replaceOnce(
  'rules：插入落地敏感规则并把 proxy-domain / MATCH 改为 🚀 节点选择',
  [
    '  # 境外域名走代理（先经「🏠 落地选择」：默认首项 🚀 节点选择 = 不套落地）',
    '  - RULE-SET,proxy-domain,🏠 落地选择',
    '  # geodata 兜底：国内 IP 仍直连',
    '  - GEOIP,CN,DIRECT',
    '  # 其余全部走代理（经「🏠 落地选择」出网）',
    '  - MATCH,🏠 落地选择',
  ].join('\n'),
  SENSITIVE_RULES,
);

// 6) 重写 renderLandingProxies() 所在块（前置常量 + 有效落地节点名 + 两个渲染函数）
{
  const oldRenderFn = 'function renderLandingProxies(vpnGateNames) {';
  const newMarker = 'function renderLandingAutoGroup(vpnGateNames) {';
  const alreadyNew = text.includes(newMarker)
    && text.includes('const LANDING_HOME_GROUP_NAME = "🏠 落地家宽";')
    && text.includes('    if (names.length) items.push(JSON.stringify(LANDING_AUTO_GROUP_NAME));');
  if (!alreadyNew) {
    const idx = text.indexOf(oldRenderFn);
    if (idx < 0) {
      console.error('[fatal] 找不到 `function renderLandingProxies(vpnGateNames) {`，上游可能重构了订阅渲染');
      process.exit(1);
    }
    const braceStart = text.indexOf('{', idx);
    let depth = 0;
    let end = -1;
    for (let i = braceStart; i < text.length; i += 1) {
      const c = text[i];
      if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) {
      console.error('[fatal] renderLandingProxies() 的花括号不配对，放弃打补丁');
      process.exit(1);
    }
    let start = idx;
    const cStart = text.lastIndexOf('/**', idx);
    if (cStart >= 0) {
      const between = text.slice(cStart, idx);
      if (/^\/\*\*[\s\S]*?\*\/\s*$/.test(between)) start = cStart;
    }
    text = text.slice(0, start) + toEol(NEW_JS_BLOCK) + text.slice(end + 1);
    notes.push('重写 renderLandingProxies() 并新增 renderLandingAutoGroup() / 有效落地节点名 / LANDING_AUTO_GROUP_NAME / LANDING_HOME_GROUP_NAME');
  }
}

// 7) renderMihomoConfig：文档 + 占位行处理
replaceOnce(
  'renderMihomoConfig 文档：四个占位符 -> 五个',
  [
    ' * 四个占位符（缺省参数保证旧调用方行为不变）：',
    ' *   - __PROXIES__          独占行，整体替换为 proxies 块；',
    ' *   - __VPNGATE_PROXIES__  独占行，有落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块',
    ' *                          的分块风格一致），无则整行删除（不留空行）；',
    ' *   - __NODE_NAMES__       行内替换为全部 WARP 节点名（🚀 节点选择 / ⚡ 自动选择 两组各一次）；',
    ' *   - __LANDING_PROXIES__  行内替换为 ["🚀 节点选择"] 或 ["🚀 节点选择", "🇦🇺 澳大利亚-住宅-1", "🇯🇵 日本-住宅-1", ...]；',
    ' *                          首项固定「🚀 节点选择」，其余节点先排序再添加',
    ' *                          （国家代码升序 → 住宅优先于机房 → 序号数值升序，见 compareVpnGateNames）。',
  ].join('\n'),
  [
    ' * 五个占位符（缺省参数保证旧调用方行为不变）：',
    ' *   - __PROXIES__          独占行，整体替换为 proxies 块；',
    ' *   - __VPNGATE_PROXIES__  独占行，有落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块',
    ' *                          的分块风格一致），无则整行删除（不留空行）；',
    ' *   - __NODE_NAMES__       行内替换为全部 WARP 节点名（🚀 节点选择 / ⚡ 自动选择 两组各一次）；',
    ' *   - __LANDING_PROXIES__  行内替换为 ["🚀 节点选择"]（无落地）或 ["🏠 落地自动", "🚀 节点选择", "JP住宅-1", ...]；',
    ' *                          其余落地节点先按「国家代码升序 → 住宅优先于机房 → 序号数值升序」排序再添加；',
    ' *   - __LANDING_AUTO_GROUP__  独占行，有落地节点则替换为「🏠 落地自动」分组（url-test），无则整行删除。',
  ].join('\n'),
);
replaceOnce(
  'renderMihomoConfig：处理 __LANDING_AUTO_GROUP__ 占位行',
  '        lines.push(line.split("__NODE_NAMES__").join(names).split("__LANDING_PROXIES__").join(landing));',
  [
    '        if (line.trim() === "__LANDING_AUTO_GROUP__") {',
    '            // 无落地节点时不输出该行（整行删除，不留下缩进空行）',
    '            const autoGroup = renderLandingAutoGroup(vpnGateNames);',
    '            if (autoGroup) lines.push(autoGroup);',
    '            continue;',
    '        }',
    '        lines.push(line.split("__NODE_NAMES__").join(names).split("__LANDING_PROXIES__").join(landing));',
  ].join('\n'),
  { doneIf: 'if (line.trim() === "__LANDING_AUTO_GROUP__") {' },
);

// 8) 生成完整配置 文档
replaceOnce(
  '生成完整配置 文档：分组说明',
  [
    ' * 并把已选点的 VPN Gate OpenVPN 落地节点（带 name）拼进 proxies 与「🏠 落地选择」分组。',
  ].join('\n'),
  [
    ' * 并把已选点的 VPN Gate OpenVPN 落地节点（带 name）拼进 proxies 与「🏠 落地家宽」分组。',
  ].join('\n'),
);
replaceOnce(
  '生成完整配置 文档：补充落地自动分组说明',
  ' *        省略/空数组时「🏠 落地选择」只有 ["🚀 节点选择"]（不套落地），输出为 WARP 节点 + 3 个分组',
  [
    ' *        省略/空数组时「🏠 落地家宽」只有 ["🚀 节点选择"]（敏感流量回退 WARP 直连），输出为 WARP 节点 + 3 个分组；',
    ' *        有落地节点时额外多一个「🏠 落地自动」分组（url-test），共 4 个分组',
  ].join('\n'),
);

// 9) 兜底：注释里残留的「🏠 落地选择」统一改名为「🏠 落地家宽」（DNS 里的 #🏠 落地选择 先单独改成 #🚀 节点选择）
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

// 10) 校验（统一按 LF 比对，避免 CRLF 工作区误报）
{
  const lf = text.replace(/\r\n/g, '\n');
  if (!lf.includes('const LANDING_AUTO_GROUP_NAME = "🏠 落地自动";')) problems.push('缺少 LANDING_AUTO_GROUP_NAME');
  if (!lf.includes('const LANDING_HOME_GROUP_NAME = "🏠 落地家宽";')) problems.push('缺少 LANDING_HOME_GROUP_NAME');
  if (!lf.includes('function renderLandingAutoGroup(vpnGateNames) {')) problems.push('缺少 renderLandingAutoGroup()');
  if (!lf.includes('function 有效落地节点名(vpnGateNames) {')) problems.push('缺少 有效落地节点名()');
  if (!lf.includes('  - name: "🏠 落地家宽"')) problems.push('模板缺少「🏠 落地家宽」分组');
  if (!lf.includes('`  - name: ${JSON.stringify(LANDING_AUTO_GROUP_NAME)}`,')) problems.push('缺少「🏠 落地自动」分组渲染');
  if (!lf.includes('if (names.length) items.push(JSON.stringify(LANDING_AUTO_GROUP_NAME));')) problems.push('renderLandingProxies() 未把「🏠 落地自动」列为首项');
  if (!lf.includes('if (line.trim() === "__LANDING_AUTO_GROUP__") {')) problems.push('renderMihomoConfig() 未处理 __LANDING_AUTO_GROUP__');
  if (!lf.includes('  __LANDING_AUTO_GROUP__\n')) problems.push('模板缺少 __LANDING_AUTO_GROUP__ 占位行');
  if (!lf.includes('type: url-test') || !lf.includes('"    interval: 300",')) problems.push('renderLandingAutoGroup() 定义不完整');
  if (!lf.includes('    return `[${items.join(", ")}]`;')) problems.push('renderLandingProxies() 实现与预期不一致');
  if (lf.includes('🏠 落地选择')) problems.push('仍残留「🏠 落地选择」旧组名');
  if (!lf.includes('  - RULE-SET,landing-ai,🏠 落地家宽')) problems.push('rules 缺少 landing-ai -> 🏠 落地家宽');
  if (!lf.includes('  - RULE-SET,proxy-domain,🚀 节点选择')) problems.push('rules 未把 proxy-domain 指向 🚀 节点选择');
  if (!lf.includes('  - MATCH,🚀 节点选择')) problems.push('rules 未把 MATCH 指向 🚀 节点选择');
  if (!lf.includes('  - RULE-SET,landing-finance,🏠 落地家宽')) problems.push('rules 缺少 landing-finance -> 🏠 落地家宽');
  for (const [key] of SENSITIVE_PROVIDERS) {
    if (!lf.includes(`  ${key}:\n    type: http`)) problems.push(`rule-providers 缺少 ${key}`);
  }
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
