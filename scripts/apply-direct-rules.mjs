#!/usr/bin/env node
/**
 * 直连规则增强补丁（幂等，支持 --check）
 *
 * 1) _worker.js 的 mihomo 订阅模板：
 *    - rules 顶部内联「本机 / 局域网 / 私有网段」与「网络探测 / 时间同步」直连规则，
 *      不依赖 rule-provider 下载，断网或规则集拉取失败时依然直连；
 *    - rule-provider 之后补 geodata 兜底：GEOSITE,private / GEOSITE,cn / GEOIP,CN（no-resolve）；
 *    - fake-ip-filter 补 home.arpa / internal，局域网域名不再被分配 fake-ip。
 * 2) scripts/admin-rules.js：规则页新增「直连 · 国内 / 内网」预设组，点击直接写入 DIRECT。
 *
 * 用法：node scripts/apply-direct-rules.mjs [--check]
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKER = path.join(root, "_worker.js");
const RULES_SRC = path.join(root, "scripts", "admin-rules.js");
const checkOnly = process.argv.includes("--check");

let failed = false;
function fatal(msg) {
    console.error(`[fatal] ${msg}`);
    process.exit(1);
}

/* ------------------------------ _worker.js 模板 ------------------------------ */

const RULES_TOP_OLD = [
    "rules:",
    "  # 内网 / RFC1918 网段直连，必须在最前",
    "  - RULE-SET,lan-ip,DIRECT,no-resolve",
    "  # 局域网 / 私有域名直连",
    "  - RULE-SET,private,DIRECT",
].join("\n");

const RULES_TOP_NEW = [
    "rules:",
    "  # —— 内联直连：本机 / 局域网 / 私有网段（不依赖规则集下载，规则集拉取失败也生效）——",
    "  - DOMAIN,localhost,DIRECT",
    "  - DOMAIN-SUFFIX,localhost,DIRECT",
    "  - DOMAIN-SUFFIX,local,DIRECT",
    "  - DOMAIN-SUFFIX,lan,DIRECT",
    "  - DOMAIN-SUFFIX,home.arpa,DIRECT",
    "  - DOMAIN-SUFFIX,internal,DIRECT",
    "  - DOMAIN-SUFFIX,cn,DIRECT",
    "  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve",
    "  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve",
    "  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve",
    "  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve",
    "  - IP-CIDR,169.254.0.0/16,DIRECT,no-resolve",
    "  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
    "  - IP-CIDR,224.0.0.0/4,DIRECT,no-resolve",
    "  - IP-CIDR,255.255.255.255/32,DIRECT,no-resolve",
    "  - IP-CIDR6,::1/128,DIRECT,no-resolve",
    "  - IP-CIDR6,fc00::/7,DIRECT,no-resolve",
    "  - IP-CIDR6,fe80::/10,DIRECT,no-resolve",
    "  # —— 网络探测 / 时间同步直连（避免走代理拖慢或误判断网）——",
    "  - DOMAIN,connectivitycheck.gstatic.com,DIRECT",
    "  - DOMAIN,www.msftconnecttest.com,DIRECT",
    "  - DOMAIN,www.msftncsi.com,DIRECT",
    "  - DOMAIN,captive.apple.com,DIRECT",
    "  - DOMAIN,time.windows.com,DIRECT",
    "  - DOMAIN,time.apple.com,DIRECT",
    "  - DOMAIN,ntp.aliyun.com,DIRECT",
    "  - DOMAIN,ntp.tencent.com,DIRECT",
    "  # 内网 / RFC1918 网段直连，必须在最前",
    "  - RULE-SET,lan-ip,DIRECT,no-resolve",
    "  # 局域网 / 私有域名直连",
    "  - RULE-SET,private,DIRECT",
    "  # geodata 兜底：规则集拉取失败时仍按 geosite:private 直连",
    "  - GEOSITE,private,DIRECT",
].join("\n");

const CN_DOMAIN_OLD = "  - RULE-SET,cn-domain,DIRECT\n";
const CN_DOMAIN_NEW = [
    "  - RULE-SET,cn-domain,DIRECT",
    "  # geodata 兜底：规则集拉取失败时仍按 geosite:cn 直连",
    "  - GEOSITE,cn,DIRECT",
    "",
].join("\n");

const CN_IP_OLD = "  - RULE-SET,cn-ip,DIRECT,no-resolve\n";
const CN_IP_NEW = [
    "  - RULE-SET,cn-ip,DIRECT,no-resolve",
    "  # geodata 兜底：国内 IP 段直连（no-resolve，不触发额外 DNS 解析）",
    "  - GEOIP,CN,DIRECT,no-resolve",
    "",
].join("\n");

const FAKE_IP_OLD = [
    "  fake-ip-filter:",
    '    - "+.lan"',
    '    - "+.local"',
    '    - "+.localhost"',
].join("\n");
const FAKE_IP_NEW = [
    "  fake-ip-filter:",
    '    - "+.lan"',
    '    - "+.local"',
    '    - "+.localhost"',
    '    - "+.home.arpa"',
    '    - "+.internal"',
].join("\n");

function countOf(text, needle) {
    let n = 0;
    let i = 0;
    while (true) {
        const at = text.indexOf(needle, i);
        if (at < 0) return n;
        n += 1;
        i = at + needle.length;
    }
}

function swap(text, label, oldStr, newStr) {
    if (text.includes(newStr)) return { text, changed: false };
    const n = countOf(text, oldStr);
    if (n !== 1) fatal(`${label}：锚点出现 ${n} 次（应为 1 次），_worker.js 结构与预期不符`);
    return { text: text.replace(oldStr, newStr), changed: true };
}

let worker = fs.readFileSync(WORKER, "utf8");
const workerBefore = worker;
const notes = [];

{
    const r = swap(worker, "rules 顶部内联直连", RULES_TOP_OLD, RULES_TOP_NEW);
    worker = r.text;
    if (r.changed) notes.push("_worker.js: 顶部内联直连规则");
}
{
    const r = swap(worker, "cn-domain geodata 兜底", CN_DOMAIN_OLD, CN_DOMAIN_NEW);
    worker = r.text;
    if (r.changed) notes.push("_worker.js: GEOSITE,cn 兜底");
}
{
    const r = swap(worker, "cn-ip geodata 兜底", CN_IP_OLD, CN_IP_NEW);
    worker = r.text;
    if (r.changed) notes.push("_worker.js: GEOIP,CN,no-resolve 兜底");
}
{
    const r = swap(worker, "fake-ip-filter", FAKE_IP_OLD, FAKE_IP_NEW);
    worker = r.text;
    if (r.changed) notes.push("_worker.js: fake-ip-filter 补 home.arpa/internal");
}

/* ------------------------------ admin-rules.js ------------------------------ */

const PRESET_ANCHOR = [
    '                { label: "印尼 ID", type: "GEOIP", value: "ID" }',
    "            ]",
    "        }",
    "    ];",
].join("\n");

const PRESET_NEW = [
    '                { label: "印尼 ID", type: "GEOIP", value: "ID" }',
    "            ]",
    "        },",
    "        {",
    '            title: "直连 · 国内 / 内网",',
    "            items: [",
    '                { label: "国内域名 geosite:cn", type: "GEOSITE", value: "cn", target: "DIRECT" },',
    '                { label: "国内 IP GEOIP CN", type: "GEOIP", value: "CN", target: "DIRECT" },',
    '                { label: "私有 / 局域网域名 geosite:private", type: "GEOSITE", value: "private", target: "DIRECT" },',
    '                { label: "苹果国内 apple-cn", type: "GEOSITE", value: "apple-cn", target: "DIRECT" },',
    '                { label: "苹果 @cn apple@cn", type: "GEOSITE", value: "apple@cn", target: "DIRECT" },',
    '                { label: "国内 AI category-ai-cn", type: "GEOSITE", value: "category-ai-cn", target: "DIRECT" },',
    '                { label: "银行 category-bank-cn", type: "GEOSITE", value: "category-bank-cn", target: "DIRECT" },',
    '                { label: "CDN category-cdn-cn", type: "GEOSITE", value: "category-cdn-cn", target: "DIRECT" },',
    '                { label: "汽车 category-automobile-cn", type: "GEOSITE", value: "category-automobile-cn", target: "DIRECT" },',
    '                { label: "博客 category-blog-cn", type: "GEOSITE", value: "category-blog-cn", target: "DIRECT" }',
    "            ]",
    "        }",
    "    ];",
].join("\n");

const PRESET_RULE_OLD = [
    "    function presetRule(item, target) {",
    '        return item.type + "," + item.value + "," + target + (NO_RESOLVE_TYPES[item.type] ? ",no-resolve" : "");',
    "    }",
].join("\n");
const PRESET_RULE_NEW = [
    "    function presetRule(item, target) {",
    '        return item.type + "," + item.value + "," + (item.target || target) + (NO_RESOLVE_TYPES[item.type] ? ",no-resolve" : "");',
    "    }",
].join("\n");

let rulesSrc = fs.readFileSync(RULES_SRC, "utf8");
{
    const r = swap(rulesSrc, "admin-rules.js 预设组", PRESET_ANCHOR, PRESET_NEW);
    rulesSrc = r.text;
    if (r.changed) notes.push("admin-rules.js: 新增「直连 · 国内 / 内网」预设组");
}
{
    const r = swap(rulesSrc, "admin-rules.js presetRule", PRESET_RULE_OLD, PRESET_RULE_NEW);
    rulesSrc = r.text;
    if (r.changed) notes.push("admin-rules.js: presetRule 支持 item.target");
}

/* ------------------------------ 最终校验 ------------------------------ */

function verify(text, label, needle) {
    if (!text.includes(needle)) fatal(`${label} 校验失败：缺少 ${JSON.stringify(needle.slice(0, 80))}`);
}
verify(worker, "_worker.js", "  - DOMAIN-SUFFIX,cn,DIRECT");
verify(worker, "_worker.js", "  - GEOSITE,private,DIRECT");
verify(worker, "_worker.js", "  - GEOSITE,cn,DIRECT");
verify(worker, "_worker.js", "  - GEOIP,CN,DIRECT,no-resolve");
verify(worker, "_worker.js", '    - "+.home.arpa"');
verify(worker, "_worker.js", '    - "+.internal"');
verify(rulesSrc, "admin-rules.js", 'title: "直连 · 国内 / 内网",');
verify(rulesSrc, "admin-rules.js", "(item.target || target)");
verify(rulesSrc, "admin-rules.js", 'value: "category-ai-cn", target: "DIRECT"');

// admin/rules.js 是 scripts/admin-rules.js 的发布副本（apply-rules-page 复制），
// 本补丁改了 scripts/admin-rules.js 后必须同步，否则 apply-rules-page --check 会失败。
const RULES_ADMIN = path.join(root, "admin", "rules.js");
const adminRulesExists = fs.existsSync(RULES_ADMIN);
const adminRules = adminRulesExists ? fs.readFileSync(RULES_ADMIN, "utf8") : null;

if (checkOnly) {
    if (worker !== workerBefore) {
        console.error("[check] _worker.js 与补丁结果不一致");
        failed = true;
    }
    const rulesSrcBefore = fs.readFileSync(RULES_SRC, "utf8");
    if (rulesSrc !== rulesSrcBefore) {
        console.error("[check] scripts/admin-rules.js 与补丁结果不一致");
        failed = true;
    }
    if (adminRules !== null && adminRules !== rulesSrc) {
        console.error("[check] admin/rules.js 与 scripts/admin-rules.js 不一致（先跑 node scripts/apply-rules-page.mjs）");
        failed = true;
    }
    if (failed) process.exit(1);
    console.log("Direct-rules patch check passed.");
    process.exit(0);
}

if (worker !== workerBefore) {
    fs.writeFileSync(WORKER, worker);
    console.log("applied _worker.js");
}
const rulesBefore = fs.readFileSync(RULES_SRC, "utf8");
if (rulesSrc !== rulesBefore) {
    fs.writeFileSync(RULES_SRC, rulesSrc);
    console.log("applied scripts/admin-rules.js");
}
if (adminRulesExists && adminRules !== rulesSrc) {
    fs.writeFileSync(RULES_ADMIN, rulesSrc);
    console.log("applied admin/rules.js");
}
if (notes.length) console.log("notes:\n- " + notes.join("\n- "));
else console.log("already applied");
