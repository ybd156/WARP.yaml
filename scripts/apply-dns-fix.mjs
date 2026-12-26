#!/usr/bin/env node
// 给 CMToolbox/WARP.yaml 的 _worker.js 内置 mihomo 订阅模板打「DNS 防泄露」补丁。
// 补丁只改模板的 dns: 段，规则按块重写而不是整文件字符串替换，
// 因此上游小幅改动（改端口、换 DoH、加新海外 DoH）时会自动跟着改好。
//
// 用法：
//   node scripts/apply-dns-fix.mjs          幂等应用补丁并校验
//   node scripts/apply-dns-fix.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const file = path.join(root, '_worker.js');
const checkOnly = process.argv.includes('--check');

const original = fs.readFileSync(file, 'utf8');
let eol = original.includes('\r\n') ? '\r\n' : '\n';
let lines = original.split(/\r?\n/);

const LISTEN = '  listen: 127.0.0.1:53';
const LISTEN_COMMENT = '  # 防 DNS 泄露：Windows TUN 下把物理网卡 DNS 设为 127.0.0.1，mihomo 必须在 53 端口接住';
const PROXIED_NS = [
  '    - "https://cloudflare-dns.com/dns-query#🚀 节点选择"',
  '    - "https://dns.google/dns-query#🚀 节点选择"',
];
const PROXIED_POLICY = [
  '      - "https://cloudflare-dns.com/dns-query#🚀 节点选择"',
  '      - "https://dns.google/dns-query#🚀 节点选择"',
];
// 允许直连的国内 DoH（geosite:cn 策略里用）；其余 DoH 一律要求带 #代理组 后缀
const CN_DOH_HOSTS = ['dns.alidns.com', 'doh.pub', 'dns.pub', 'doh.360.cn'];

const notes = [];
let changed = false;
const log = (msg) => notes.push(msg);

// 1) 找到模板里的 dns: 顶层段
const dnsStart = lines.findIndex((l) => /^dns:\s*$/.test(l));
if (dnsStart < 0) {
  console.error('[fatal] 找不到模板的顶层 `dns:` 段，上游可能重构了订阅模板');
  process.exit(1);
}
let dnsEnd = lines.findIndex((l, i) => i > dnsStart && /^[A-Za-z][A-Za-z0-9_-]*:\s*$/.test(l));
if (dnsEnd < 0) dnsEnd = lines.length;

// 2) dns.listen -> 127.0.0.1:53（不是 53 就改成 53；注释缺了就补）
{
  const i = lines.findIndex((l, k) => k > dnsStart && k < dnsEnd && /^\s+listen:\s*127\.0\.0\.1:\d+\s*$/.test(l));
  if (i < 0) {
    console.error('[fatal] dns 段里找不到 `listen: 127.0.0.1:<port>` 行');
    process.exit(1);
  }
  if (lines[i] !== LISTEN) {
    lines[i] = LISTEN;
    changed = true;
    log('dns.listen -> 127.0.0.1:53');
  }
  if (lines[i - 1] !== LISTEN_COMMENT) {
    lines.splice(i, 0, LISTEN_COMMENT);
    dnsEnd += 1;
    changed = true;
    log('补上 dns.listen 说明注释');
  }
}

// 3) 默认 nameserver 列表整体重写为走代理组的海外 DoH
{
  const i = lines.findIndex((l, k) => k > dnsStart && k < dnsEnd && /^  nameserver:\s*$/.test(l));
  if (i < 0) {
    console.error('[fatal] dns 段里找不到默认 `  nameserver:` 块');
    process.exit(1);
  }
  let j = i + 1;
  while (j < dnsEnd && /^    - /.test(lines[j])) j += 1;
  const current = lines.slice(i + 1, j);
  if (JSON.stringify(current) !== JSON.stringify(PROXIED_NS)) {
    lines.splice(i + 1, j - (i + 1), ...PROXIED_NS);
    dnsEnd += PROXIED_NS.length - current.length;
    changed = true;
    log('默认 nameserver -> 走代理组的海外 DoH');
  }
}

// 4) 海外域名策略（geosite:geolocation-!cn）整体重写为带代理后缀的 DoH
{
  const i = lines.findIndex(
    (l, k) => k > dnsStart && k < dnsEnd && /^    ["']?geosite:geolocation-!cn["']?:\s*$/.test(l),
  );
  if (i < 0) {
    log('提示：没找到 geosite:geolocation-!cn 策略块（跳过，由后面的通用规则兜底）');
  } else {
    let j = i + 1;
    while (j < dnsEnd && /^      - /.test(lines[j])) j += 1;
    const current = lines.slice(i + 1, j);
    if (JSON.stringify(current) !== JSON.stringify(PROXIED_POLICY)) {
      lines.splice(i + 1, j - (i + 1), ...PROXIED_POLICY);
      dnsEnd += PROXIED_POLICY.length - current.length;
      changed = true;
      log('geosite:geolocation-!cn 的 DoH -> 带代理后缀');
    }
  }
}

// 5) 通用兜底：dns 段里任何未带 # 的海外 DoH 行，自动加 #代理组 后缀
{
  const dohRe = /^(\s+- )"?(https:\/\/[^"#\s]+\/dns-query)"?\s*$/;
  for (let k = dnsStart; k < dnsEnd; k += 1) {
    const m = lines[k].match(dohRe);
    if (!m) continue;
    const url = m[2];
    const host = new URL(url).hostname;
    if (CN_DOH_HOSTS.includes(host)) continue;
    lines[k] = `${m[1]}"${url}#🚀 节点选择"`;
    changed = true;
    log(`海外 DoH 补代理后缀: ${host}`);
  }
}

// 6) 校验：dns 段内不应残留未带代理后缀的海外 DoH
const problems = [];
{
  const dohRe = /^\s+- "?(https:\/\/[^"#\s]+\/dns-query)"?\s*$/;
  for (let k = dnsStart; k < dnsEnd; k += 1) {
    const m = lines[k].match(dohRe);
    if (!m) continue;
    const host = new URL(m[1]).hostname;
    if (!CN_DOH_HOSTS.includes(host)) problems.push(`未带代理后缀的海外 DoH: ${lines[k].trim()}`);
  }
  if (!lines.slice(dnsStart, dnsEnd).includes(LISTEN)) problems.push('dns.listen 不是 127.0.0.1:53');
  const ns = lines.findIndex((l, k) => k > dnsStart && k < dnsEnd && /^  nameserver:\s*$/.test(l));
  const nsBlock = ns >= 0 ? lines.slice(ns + 1, ns + 1 + PROXIED_NS.length) : [];
  if (JSON.stringify(nsBlock) !== JSON.stringify(PROXIED_NS)) problems.push('默认 nameserver 不是走代理组的海外 DoH');
}

const next = lines.join(eol);
if (!checkOnly && changed) fs.writeFileSync(file, next);

for (const n of notes) console.log(`[info] ${n}`);
if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
if (checkOnly && changed) {
  console.error('[fail] 补丁未应用或与预期不一致（用 node scripts/apply-dns-fix.mjs 重新应用）');
  process.exit(1);
}
console.log(checkOnly ? 'DNS patch check passed.' : 'DNS patch applied and verified.');
