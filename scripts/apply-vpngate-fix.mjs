#!/usr/bin/env node
// 给 CMToolbox/WARP.yaml 的 _worker.js 打「VPN Gate 落地节点拉取加固」补丁（8.2 节）：
//
//   1) VPNGATE_TIMEOUT_MS：6000 -> 15000（多个地址共享总预算）；
//   2) VPNGATE_API_URL（单个 https） -> VPNGATE_API_URLS（有序列表：本仓库 vpngate-data 分支镜像优先，
//      jsDelivr 镜像备用，最后是 vpngate.net 官方 https / http 兜底；Cloudflare 边缘经常连不上 vpngate.net）；
//   3) fetchVpnGateCsv()：逐个地址尝试、共享总预算 VPNGATE_TIMEOUT_MS，任意一个 2xx 且正文非空即返回；
//   4) KV_VPNGATE：vpngate:pool:v2 -> vpngate:pool:v3（换缓存键，让旧代码留下的空池负缓存立即失效）。
//
// 用法：
//   node scripts/apply-vpngate-fix.mjs          幂等应用补丁并校验
//   node scripts/apply-vpngate-fix.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '_worker.js');
const checkOnly = process.argv.includes('--check');

const TIMEOUT_MS = 15000;
const ATTEMPT_MS = 7000;
const OLD_TIMEOUT_COMMENT = '/** 拉取 VPN Gate API 的超时（毫秒）。 */';
const NEW_TIMEOUT_COMMENT = '/** 拉取 VPN Gate API 的总超时预算（毫秒，多个地址共用）。 */';

const URL_BLOCK = `/** VPN Gate 公共 API 拉取地址列表（iphone CSV 接口，第 14 列为 .ovpn 的 base64）；按顺序尝试：
 *  1) 本仓库 \`vpngate-data\` 分支镜像（GitHub Actions 每 15 分钟抓取提交；Cloudflare 边缘与国内网络拉不到 vpngate.net 时的主通道）；
 *  2) jsDelivr 上的同一镜像（备用 CDN）；
 *  3) vpngate.net 官方 https；
 *  4) vpngate.net 官方 http 兜底。 */
const VPNGATE_API_URLS = [
    "https://raw.githubusercontent.com/ybd156/WARP.yaml/vpngate-data/vpngate.csv",
    "https://cdn.jsdelivr.net/gh/ybd156/WARP.yaml@vpngate-data/vpngate.csv",
    "https://www.vpngate.net/api/iphone/",
    "http://www.vpngate.net/api/iphone/",
];`;

const FETCH_FN = `/**
 * 拉取 VPN Gate API 的 CSV 正文：按 VPNGATE_API_URLS 顺序逐个尝试（镜像优先，官方 https/http 兜底），
 * 总预算 VPNGATE_TIMEOUT_MS，单次尝试最多 VPNGATE_ATTEMPT_TIMEOUT_MS；仅 2xx 且正文非空视为成功。
 * 支持流式读取：读取中断（超时 / 网络断开）时保留已完整收到的行（截到最后一个换行符），交给下游解析。
 * 任何失败（超时 / 网络异常 / 非 2xx）都返回空串，不抛错。
 * @returns {Promise<string>} CSV 正文，或空串
 */
async function fetchVpnGateCsv() {
    const deadline = Date.now() + VPNGATE_TIMEOUT_MS;
    for (const apiUrl of VPNGATE_API_URLS) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const attemptMs = Math.min(remaining, VPNGATE_ATTEMPT_TIMEOUT_MS);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            try { controller.abort(); } catch { /* 忽略 */ }
        }, attemptMs);
        try {
            const res = await fetch(apiUrl, {
                method: "GET",
                headers: { "User-Agent": VPNGATE_USER_AGENT },
                signal: controller.signal,
            });
            if (!res || !res.ok) continue;
            // 无流式能力的环境（无 body / getReader）回退到一次性读取
            const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
            let text = "";
            if (!reader) {
                text = await res.text();
            } else {
                const decoder = new TextDecoder();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value) text += decoder.decode(value, { stream: true });
                    }
                    text += decoder.decode();
                } catch {
                    // 超时 / 读取中断：保留已完整收到的行（截到最后一个换行符，丢弃半行）
                    try { Promise.resolve(reader.cancel()).catch(() => { /* 忽略 */ }); } catch { /* 忽略 */ }
                    const cut = text.lastIndexOf("\\n");
                    text = cut >= 0 ? text.slice(0, cut) : "";
                }
            }
            if (text) return text;
        } catch {
            /* 本地址失败：继续尝试下一个 */
        } finally {
            clearTimeout(timer);
        }
    }
    return "";
}`;

const original = fs.readFileSync(file, 'utf8');
const eol = original.includes('\r\n') ? '\r\n' : '\n';
const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
let text = original;
const notes = [];
const problems = [];

// 1) 超时常量 6000 -> 15000
{
  const re = /const VPNGATE_TIMEOUT_MS = (\d+);/;
  const m = text.match(re);
  if (!m) {
    console.error('[fatal] 找不到 `const VPNGATE_TIMEOUT_MS = <数字>;`，上游可能重构了 VPN Gate 拉取逻辑');
    process.exit(1);
  }
  if (Number(m[1]) !== TIMEOUT_MS) {
    text = text.replace(re, `const VPNGATE_TIMEOUT_MS = ${TIMEOUT_MS};`);
    notes.push(`VPNGATE_TIMEOUT_MS ${m[1]} -> ${TIMEOUT_MS}`);
  }
  if (text.includes(OLD_TIMEOUT_COMMENT)) {
    text = text.replace(OLD_TIMEOUT_COMMENT, NEW_TIMEOUT_COMMENT);
    notes.push('更新 VPNGATE_TIMEOUT_MS 注释为“总超时预算”');
  }
  const anchor = `const VPNGATE_TIMEOUT_MS = ${TIMEOUT_MS};${eol}`;
  if (!text.includes(`const VPNGATE_ATTEMPT_TIMEOUT_MS = ${ATTEMPT_MS};`)) {
    if (!text.includes(anchor)) {
      console.error('[fatal] 无法在 VPNGATE_TIMEOUT_MS 后插入单次尝试超时常量');
      process.exit(1);
    }
    text = text.replace(
      anchor,
      anchor +
        `/** 单个 VPN Gate API 地址的单次尝试超时（毫秒）；https 挂住时也要留预算给 http 兜底。 */${eol}` +
        `const VPNGATE_ATTEMPT_TIMEOUT_MS = ${ATTEMPT_MS};${eol}`,
    );
    notes.push(`新增 VPNGATE_ATTEMPT_TIMEOUT_MS = ${ATTEMPT_MS}`);
  }
}

// 2) 单个 API URL -> 有序列表（镜像优先、官方 https/http 兜底）；已有列表则整体重写
{
  const blockStart = text.indexOf('/** VPN Gate 公共 API 拉取地址列表');
  const constStart = text.indexOf('const VPNGATE_API_URLS = [');
  if (constStart >= 0) {
    const close = text.indexOf('];', constStart);
    if (close < 0) {
      console.error('[fatal] VPNGATE_API_URLS 列表没有闭合，放弃打补丁');
      process.exit(1);
    }
    const start = blockStart >= 0 && blockStart < constStart ? blockStart : constStart;
    const currentBlock = text.slice(start, close + 2).replace(/\r\n/g, '\n');
    if (currentBlock !== URL_BLOCK) {
      text = text.slice(0, start) + toEol(URL_BLOCK) + text.slice(close + 2);
      notes.push('重写 VPNGATE_API_URLS：镜像优先 + 官方 https/http 兜底');
    }
  } else {
    const withComment = /\/\*\* VPN Gate 公共 API 地址[^\r\n]*\*\/\r?\nconst VPNGATE_API_URL = "[^"]+";/;
    const onlyLine = /const VPNGATE_API_URL = "[^"]+";/;
    if (withComment.test(text)) {
      text = text.replace(withComment, toEol(URL_BLOCK));
      notes.push('VPNGATE_API_URL -> VPNGATE_API_URLS（镜像 + 官方 https/http 兜底）');
    } else if (onlyLine.test(text)) {
      text = text.replace(onlyLine, toEol(URL_BLOCK));
      notes.push('VPNGATE_API_URL -> VPNGATE_API_URLS（镜像 + 官方 https/http 兜底）');
    } else {
      console.error('[fatal] 找不到 `const VPNGATE_API_URL = "..."` 或 `const VPNGATE_API_URLS = [`，上游可能重构了 VPN Gate 拉取逻辑');
      process.exit(1);
    }
  }
}

// 3) 重写 fetchVpnGateCsv()：逐个地址尝试 + 共享总预算
{
  const fnHead = 'async function fetchVpnGateCsv()';
  const idx = text.indexOf(fnHead);
  if (idx < 0) {
    console.error('[fatal] 找不到 `async function fetchVpnGateCsv()`，上游可能重构了 VPN Gate 拉取逻辑');
    process.exit(1);
  }
  const brace = text.indexOf('{', idx);
  let depth = 0;
  let end = -1;
  for (let i = brace; i < text.length; i += 1) {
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
    console.error('[fatal] fetchVpnGateCsv() 的花括号不配对，放弃打补丁');
    process.exit(1);
  }
  // 往前找紧贴函数的 /** ... */ 文档注释，一起替换
  let start = idx;
  const cStart = text.lastIndexOf('/**', idx);
  if (cStart >= 0) {
    const between = text.slice(cStart, idx);
    if (/^\/\*\*[\s\S]*?\*\/\s*$/.test(between)) start = cStart;
  }
  const current = text.slice(start, end + 1).replace(/\r\n/g, '\n');
  if (current !== FETCH_FN) {
    text = text.slice(0, start) + toEol(FETCH_FN) + text.slice(end + 1);
    notes.push('重写 fetchVpnGateCsv()：按 VPNGATE_API_URLS 逐个尝试（镜像优先），共享 VPNGATE_TIMEOUT_MS 预算');
  }
}

// 4) KV 缓存键 v2 -> v3（旧代码写下的空池负缓存立即失效）
{
  const oldKey = 'const KV_VPNGATE = "vpngate:pool:v2";';
  const newKey = 'const KV_VPNGATE = "vpngate:pool:v3";';
  if (text.includes(oldKey)) {
    text = text.replace(oldKey, newKey);
    notes.push('KV_VPNGATE vpngate:pool:v2 -> vpngate:pool:v3');
  }
}

// 4b) KV 写额度保护：VPN Gate 库存只在「内容变了 且 距上次写入 ≥10 分钟」时写（免费 KV 每天 1000 put）
{
  const writeOld = toEol([
    '    // 3) 上游成功：先把最新版原样写入库存（不设 TTL、不写合并结果），再合并下发',
    '    try {',
    '        await kvPutJson(env, KV_VPNGATE, { at: Date.now(), nodes: fresh });',
    '    } catch {',
    '        // kvPutJson 本身已吞错；这里再兜一层，写失败不影响本次仍然下发合并结果',
    '    }',
  ].join('\n'));
  const writeNew = toEol([
    '    // 3) 上游成功：先把最新版原样写入库存（不设 TTL、不写合并结果），再合并下发',
    '    //    免费 KV 每天只有 1000 次 put：与库存相同、或距上次写入不足 10 分钟时跳过写（最多约 144 次/天）',
    '    const stockAt = cached && Number.isFinite(cached.at) ? cached.at : 0;',
    '    const freshJson = JSON.stringify(fresh);',
    '    const stockJson = JSON.stringify(vpnGateStockNodes(cached));',
    '    if (freshJson !== stockJson && Date.now() - stockAt >= 10 * 60 * 1000) {',
    '        try {',
    '            await kvPutJson(env, KV_VPNGATE, { at: Date.now(), nodes: fresh });',
    '        } catch {',
    '            // kvPutJson 本身已吞错；这里再兜一层，写失败不影响本次仍然下发合并结果',
    '        }',
    '    }',
  ].join('\n'));
  if (text.includes(writeOld)) {
    text = text.replace(writeOld, writeNew);
    notes.push('VPN Gate 库存写入节流：内容未变或 10 分钟内已写过则跳过');
  } else if (!text.includes(writeNew)) {
    problems.push('找不到 VPN Gate 库存写入块（loadVPNGatePool 结构可能已变化）');
  }
}

// 5) 校验最终结果
{
  if (!text.includes(`const VPNGATE_TIMEOUT_MS = ${TIMEOUT_MS};`)) problems.push(`VPNGATE_TIMEOUT_MS 不是 ${TIMEOUT_MS}`);
  if (!text.includes(`const VPNGATE_ATTEMPT_TIMEOUT_MS = ${ATTEMPT_MS};`)) problems.push(`VPNGATE_ATTEMPT_TIMEOUT_MS 不是 ${ATTEMPT_MS}`);
  if (/const VPNGATE_API_URL\s*=/.test(text)) problems.push('仍残留单地址常量 VPNGATE_API_URL');
  if (!text.includes(toEol(URL_BLOCK))) problems.push('VPNGATE_API_URLS 列表与预期不一致');
  if (!text.includes('https://raw.githubusercontent.com/ybd156/WARP.yaml/vpngate-data/vpngate.csv')) problems.push('缺少 GitHub 镜像地址');
  if (!text.includes('https://cdn.jsdelivr.net/gh/ybd156/WARP.yaml@vpngate-data/vpngate.csv')) problems.push('缺少 jsDelivr 镜像地址');
  if (!text.includes('https://www.vpngate.net/api/iphone/')) problems.push('缺少 https 的 VPN Gate API 地址');
  if (!text.includes('http://www.vpngate.net/api/iphone/')) problems.push('缺少 http 的 VPN Gate API 兜底地址');
  const fetchBlock = text.slice(text.indexOf('async function fetchVpnGateCsv()'));
  if (!fetchBlock.includes('for (const apiUrl of VPNGATE_API_URLS)')) problems.push('fetchVpnGateCsv() 未按 VPNGATE_API_URLS 逐个尝试');
  if (!text.includes(toEol(FETCH_FN))) problems.push('fetchVpnGateCsv() 与预期实现不一致');
  if (!text.includes('const KV_VPNGATE = "vpngate:pool:v3";')) problems.push('KV_VPNGATE 不是 vpngate:pool:v3');
  if (!text.includes('freshJson !== stockJson && Date.now() - stockAt >= 10 * 60 * 1000')) problems.push('缺少 VPN Gate 库存写入节流');
}

const changed = text !== original;
if (!checkOnly && changed) fs.writeFileSync(file, text);

for (const n of notes) console.log(`[info] ${n}`);
if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
if (checkOnly && changed) {
  console.error('[fail] VPN Gate 拉取加固补丁未应用或与预期不一致（用 node scripts/apply-vpngate-fix.mjs 重新应用）');
  process.exit(1);
}
console.log(checkOnly ? 'VPN Gate patch check passed.' : 'VPN Gate patch applied and verified.');
