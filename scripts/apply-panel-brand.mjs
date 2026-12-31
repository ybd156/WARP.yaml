#!/usr/bin/env node
// 管理面板品牌补丁：
//
//   1) admin/index.html：「项目源码」链接（上游新版只在顶栏保留 1 处；页脚改为 TG 群 + 版本按钮）
//      从上游 CMToolbox/Warp.yaml 改指向本 fork（ybd156/WARP.yaml）；
//   2) admin/login.html：「项目源码」链接同样改指向本 fork。
//
// 说明：v2rayNG 订阅支持已整体移除（不再注入「导入 V2ray」按钮与 importV2ray），
// 本脚本额外做负向校验，确认面板里不再残留任何 v2ray 入口。
//
// 用法：
//   node scripts/apply-panel-brand.mjs          幂等应用补丁并校验
//   node scripts/apply-panel-brand.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexFile = path.join(root, 'admin', 'index.html');
const loginFile = path.join(root, 'admin', 'login.html');
const appFile = path.join(root, 'admin', 'app.js');
const checkOnly = process.argv.includes('--check');

const UPSTREAM_REPO = 'https://github.com/CMToolbox/Warp.yaml';
const FORK_REPO = 'https://github.com/ybd156/WARP.yaml';

const problems = [];
const notes = [];

function fail(msg) {
  console.error('[fatal] ' + msg);
  process.exit(1);
}

/* ============================ 1) admin/index.html ============================ */
{
  if (!fs.existsSync(indexFile)) fail('缺少 admin/index.html');
  const original = fs.readFileSync(indexFile, 'utf8');
  let html = original;

  // 1.1 源码链接改指向本 fork（上游新版 index.html 仅顶栏 1 处）
  const repoLinks = html.split(`href="${UPSTREAM_REPO}"`).length - 1;
  if (repoLinks > 0) {
    html = html.split(`href="${UPSTREAM_REPO}"`).join(`href="${FORK_REPO}"`);
    notes.push(`admin/index.html: ${repoLinks} 处「项目源码」链接已改指向 ${FORK_REPO}`);
  }

  if (html !== original && !checkOnly) {
    fs.writeFileSync(indexFile, html);
  }

  // 1.2 校验
  const lf = html.replace(/\r\n/g, '\n');
  if (lf.includes(UPSTREAM_REPO)) problems.push('admin/index.html 仍残留上游源码链接');
  const forkCount = lf.split(`href="${FORK_REPO}"`).length - 1;
  if (forkCount !== 1) problems.push(`admin/index.html 应恰有 1 处源码链接指向本 fork（实际 ${forkCount} 处）`);
  if (!lf.includes('class="topbar-link" href="' + FORK_REPO + '"')) {
    problems.push('admin/index.html 顶栏「项目源码」链接未指向本 fork');
  }
  if (/2ray/i.test(lf)) problems.push('admin/index.html 仍残留 v2ray 入口（v2ray 支持已移除）');
  if (!lf.includes('id="btn-import-clash"') || !lf.includes('id="btn-import-shadowrocket"')) {
    problems.push('admin/index.html 缺少「导入 Clash」/「导入小火箭」按钮');
  }
}

/* ============================ 2) admin/login.html ============================ */
{
  if (fs.existsSync(loginFile)) {
    const original = fs.readFileSync(loginFile, 'utf8');
    const repoLinks = original.split(`href="${UPSTREAM_REPO}"`).length - 1;
    let html = original;
    if (repoLinks > 0) {
      html = html.split(`href="${UPSTREAM_REPO}"`).join(`href="${FORK_REPO}"`);
      notes.push(`admin/login.html: ${repoLinks} 处「项目源码」链接已改指向 ${FORK_REPO}`);
      if (!checkOnly) fs.writeFileSync(loginFile, html);
    }
    if (html.includes(UPSTREAM_REPO)) problems.push('admin/login.html 仍残留上游源码链接');
    const forkCount = html.split(`href="${FORK_REPO}"`).length - 1;
    if (forkCount !== 2) problems.push(`admin/login.html 应恰有 2 处源码链接指向本 fork（实际 ${forkCount} 处）`);
  } else {
    notes.push('admin/login.html 不存在，跳过（登录页源码链接未改）');
  }
}

/* ============================ 3) admin/app.js ============================ */
{
  if (!fs.existsSync(appFile)) fail('缺少 admin/app.js');
  const js = fs.readFileSync(appFile, 'utf8');
  if (/2ray/i.test(js)) problems.push('admin/app.js 仍残留 v2ray 逻辑（v2ray 支持已移除）');
  for (const needle of ['clash://install-config?url=', 'shadowrocket://add/sub://']) {
    if (!js.includes(needle)) problems.push(`admin/app.js 缺少：${needle}`);
  }
}

/* ============================ 结果 ============================ */
if (problems.length) {
  for (const p of problems) console.error('[fail] ' + p);
  process.exit(1);
}
if (notes.length) for (const n of notes) console.log('  - ' + n);
if (checkOnly) console.log('Panel brand patch check passed.');
else console.log('Panel brand patch applied and verified.');
