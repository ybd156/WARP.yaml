#!/usr/bin/env node
// 国内 / 局域网直连规则补丁测试：
//   A) _worker.js 的 mihomo 模板：内联直连（本机/局域网/私有网段/探测/NTP）→ rule-set →
//      geodata 兜底（GEOSITE,private / GEOSITE,cn / GEOIP,CN,no-resolve）→ 自定义 → 落地 → MATCH；
//      fake-ip-filter 补 home.arpa / internal；规则行不重复。
//   B) scripts/admin-rules.js 与 admin/rules.js：新增「直连 · 国内 / 内网」预设组，
//      presetRule 支持 item.target（点击即写入 DIRECT），预设 (type,value) 不重复。
// 用法：node scripts/test-direct-rules.mjs

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = fs.readFileSync(path.join(root, "_worker.js"), "utf8").replace(/\r\n/g, "\n");
const rulesSrc = fs.readFileSync(path.join(root, "scripts", "admin-rules.js"), "utf8").replace(/\r\n/g, "\n");
const rulesAdmin = fs.readFileSync(path.join(root, "admin", "rules.js"), "utf8").replace(/\r\n/g, "\n");

let failed = 0;
function check(cond, label) {
  if (cond) console.log(`[ok] ${label}`);
  else {
    console.error(`[FAIL] ${label}`);
    failed += 1;
  }
}

/* ============================ A) _worker.js 模板 ============================ */

const tplStart = src.indexOf("const MIHOMO_TEMPLATE = `");
const tplEnd = src.indexOf("\n`;", tplStart);
if (tplStart < 0 || tplEnd < 0) {
  console.error("[FAIL] 找不到 MIHOMO_TEMPLATE");
  process.exit(1);
}
const tpl = src.slice(tplStart, tplEnd);
const rulesStart = tpl.indexOf("\nrules:\n");
const rulesBlock = rulesStart >= 0 ? tpl.slice(rulesStart) : "";
const idx = (needle) => rulesBlock.indexOf(needle);

{
  check(idx("- DOMAIN-SUFFIX,cn,DIRECT") >= 0, "A1 内联 .cn 域名直连存在");
  const iCnSuffix = idx("- DOMAIN-SUFFIX,cn,DIRECT");
  const iLanSet = idx("- RULE-SET,lan-ip,DIRECT,no-resolve");
  check(iCnSuffix >= 0 && iLanSet > iCnSuffix, "A2 内联直连位于 rule-set 之前（不依赖规则集下载）");

  for (const line of [
    "- DOMAIN,localhost,DIRECT",
    "- DOMAIN-SUFFIX,localhost,DIRECT",
    "- DOMAIN-SUFFIX,local,DIRECT",
    "- DOMAIN-SUFFIX,lan,DIRECT",
    "- DOMAIN-SUFFIX,home.arpa,DIRECT",
    "- DOMAIN-SUFFIX,internal,DIRECT",
  ]) {
    check(rulesBlock.includes("  " + line + "\n"), `A3 本机 / 局域网域名直连：${line}`);
  }

  for (const line of [
    "- IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
    "- IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
    "- IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
    "- IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
    "- IP-CIDR,169.254.0.0/16,DIRECT,no-resolve",
    "- IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
    "- IP-CIDR,224.0.0.0/4,DIRECT,no-resolve",
    "- IP-CIDR,255.255.255.255/32,DIRECT,no-resolve",
    "- IP-CIDR6,::1/128,DIRECT,no-resolve",
    "- IP-CIDR6,fc00::/7,DIRECT,no-resolve",
    "- IP-CIDR6,fe80::/10,DIRECT,no-resolve",
  ]) {
    check(rulesBlock.includes("  " + line + "\n"), `A4 私有 / 保留网段直连：${line}`);
  }

  for (const line of [
    "- DOMAIN,connectivitycheck.gstatic.com,DIRECT",
    "- DOMAIN,www.msftconnecttest.com,DIRECT",
    "- DOMAIN,captive.apple.com,DIRECT",
    "- DOMAIN,time.windows.com,DIRECT",
    "- DOMAIN,ntp.aliyun.com,DIRECT",
    "- DOMAIN,ntp.tencent.com,DIRECT",
  ]) {
    check(rulesBlock.includes("  " + line + "\n"), `A5 探测 / 时间同步直连：${line}`);
  }

  // 顺序：private → GEOSITE,private → ads → cn-domain → GEOSITE,cn → cn-ip → GEOIP,CN,no-resolve → 自定义
  const iPrivSet = idx("- RULE-SET,private,DIRECT");
  const iGeoPriv = idx("- GEOSITE,private,DIRECT");
  const iAds = idx("- RULE-SET,ads,REJECT");
  const iCnDom = idx("- RULE-SET,cn-domain,DIRECT");
  const iGeoCn = idx("- GEOSITE,cn,DIRECT");
  const iCnIp = idx("- RULE-SET,cn-ip,DIRECT,no-resolve");
  const iGeoIpCn = idx("- GEOIP,CN,DIRECT,no-resolve");
  const iCustom = idx("  __CUSTOM_RULES__");
  const iLanding = idx("- RULE-SET,landing-ai,🏠 落地家宽");
  const iMatch = idx("- MATCH,🚀 节点选择");

  check(iPrivSet >= 0 && iGeoPriv > iPrivSet && iGeoPriv < iAds, "A6 GEOSITE,private 紧跟 private 规则集之后、ads 之前");
  check(iCnDom >= 0 && iGeoCn > iCnDom && iGeoCn < iCnIp, "A7 GEOSITE,cn 紧跟 cn-domain 规则集之后、cn-ip 之前");
  check(iCnIp >= 0 && iGeoIpCn > iCnIp && iGeoIpCn < iCustom, "A8 GEOIP,CN,no-resolve 紧跟 cn-ip 之后、自定义规则之前");
  check(iCustom > 0 && iLanding > iCustom && iMatch > iLanding, "A9 自定义规则 → 落地 → MATCH 顺序未破坏");

  // fake-ip-filter
  const ffStart = tpl.indexOf("  fake-ip-filter:");
  const ffBlock = ffStart >= 0 ? tpl.slice(ffStart, tpl.indexOf("\n  # 引导 DNS", ffStart)) : "";
  check(ffBlock.includes('    - "+.home.arpa"'), "A10 fake-ip-filter 含 +.home.arpa");
  check(ffBlock.includes('    - "+.internal"'), "A11 fake-ip-filter 含 +.internal");
  check(ffBlock.includes('    - "+.lan"') && ffBlock.includes('    - "+.local"'), "A12 fake-ip-filter 原有 lan/local 保留");

  // 规则行不重复
  const ruleLines = rulesBlock
    .split("\n")
    .filter((l) => /^\s+- /.test(l))
    .map((l) => l.trim());
  const seen = new Map();
  for (const l of ruleLines) seen.set(l, (seen.get(l) || 0) + 1);
  const dups = [...seen.entries()].filter(([, n]) => n > 1).map(([l]) => l);
  check(dups.length === 0, `A13 模板规则行无重复（重复：${dups.join(" / ") || "无"}）`);
  check(ruleLines.length >= 40, `A14 模板规则行数量合理（${ruleLines.length} 行）`);
}

/* ============================ B) admin-rules.js 预设组 ============================ */

{
  check(rulesSrc === rulesAdmin, "B1 admin/rules.js 与 scripts/admin-rules.js 一致");
  check(rulesSrc.includes('title: "直连 · 国内 / 内网"'), "B2 存在「直连 · 国内 / 内网」预设组");
  check(rulesSrc.includes("(item.target || target)"), "B3 presetRule 支持 item.target 覆盖策略");

  // 抽出 NO_RESOLVE_TYPES / PRESET_GROUPS / presetRule 在 vm 里跑
  const iNoRes = rulesSrc.indexOf("var NO_RESOLVE_TYPES = ");
  const iGroups = rulesSrc.indexOf("var PRESET_GROUPS = [");
  const iGroupsEnd = rulesSrc.indexOf("\n    ];\n", iGroups);
  const iPreset = rulesSrc.indexOf("function presetRule(item, target) {");
  const iPresetEnd = rulesSrc.indexOf("\n    }\n", iPreset) + "\n    }\n".length;
  if (iNoRes < 0 || iGroups < 0 || iGroupsEnd < 0 || iPreset < 0) {
    console.error("[FAIL] 无法从 admin-rules.js 抽出预设数据");
    process.exit(1);
  }
  const noResLine = rulesSrc.slice(iNoRes, rulesSrc.indexOf("\n", iNoRes));
  const groupsBlock = rulesSrc.slice(iGroups, iGroupsEnd + "\n    ];".length);
  const presetFn = rulesSrc.slice(iPreset, iPresetEnd);

  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(
    [noResLine, groupsBlock, presetFn, "globalThis.__api = { NO_RESOLVE_TYPES, PRESET_GROUPS, presetRule };"].join("\n"),
    sandbox,
  );
  const { PRESET_GROUPS, presetRule } = sandbox.__api;

  const directGroup = PRESET_GROUPS.find((g) => g.title === "直连 · 国内 / 内网");
  check(!!directGroup, "B4 vm 解析出直连预设组");
  const items = directGroup ? directGroup.items : [];
  check(items.length === 10, `B5 直连预设组 10 项（实际 ${items.length}）`);
  check(items.every((it) => it.target === "DIRECT"), "B6 直连预设组所有项 target 均为 DIRECT");

  const findItem = (type, value) => items.find((it) => it.type === type && it.value === value);
  check(!!findItem("GEOSITE", "cn"), "B7 含 GEOSITE cn");
  check(!!findItem("GEOIP", "CN"), "B8 含 GEOIP CN");
  check(!!findItem("GEOSITE", "private"), "B9 含 GEOSITE private");
  check(!!findItem("GEOSITE", "apple-cn") && !!findItem("GEOSITE", "category-ai-cn"), "B10 含苹果国内 / 国内 AI 预设");

  const cn = findItem("GEOSITE", "cn");
  check(cn && presetRule(cn, "🚀 节点选择") === "GEOSITE,cn,DIRECT", "B11 点击 GEOSITE cn 写入 DIRECT（忽略当前策略下拉）");
  const cnIp = findItem("GEOIP", "CN");
  check(cnIp && presetRule(cnIp, "🚀 节点选择") === "GEOIP,CN,DIRECT,no-resolve", "B12 点击 GEOIP CN 写入 DIRECT,no-resolve");
  const priv = findItem("GEOSITE", "private");
  check(priv && presetRule(priv, "🚀 节点选择") === "GEOSITE,private,DIRECT", "B13 点击 GEOSITE private 写入 DIRECT");

  // 普通预设仍沿用传入的 target
  const openai = { label: "OpenAI / ChatGPT", type: "GEOSITE", value: "openai" };
  check(presetRule(openai, "🏠 落地家宽") === "GEOSITE,openai,🏠 落地家宽", "B14 无 target 的预设仍用策略下拉的值");
  const us = { label: "美国 US", type: "GEOIP", value: "US" };
  check(presetRule(us, "🚀 节点选择") === "GEOIP,US,🚀 节点选择,no-resolve", "B15 GEOIP 预设仍自动带 no-resolve");

  // (type,value) 全表不重复
  const seen = new Map();
  const dups = [];
  for (const g of PRESET_GROUPS) {
    for (const it of g.items) {
      const k = it.type + "," + it.value;
      if (seen.has(k)) dups.push(`${k}（${seen.get(k)} / ${g.title}）`);
      else seen.set(k, g.title);
    }
  }
  check(dups.length === 0, `B16 预设 (type,value) 不重复（重复：${dups.join("; ") || "无"}）`);
  check(PRESET_GROUPS.length === 10, `B17 预设组共 10 组（实际 ${PRESET_GROUPS.length}）`);
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log("\nAll direct-rules checks passed.");
