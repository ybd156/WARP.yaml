#!/usr/bin/env node
// 给 fork 的管理面板增加「隧道内 IPv6」开关面板：
//   1) admin/index.html：在「WARP 凭证」面板前注入开关面板（样式 + 结构），
//      在 SVG sprite 里补 i-ipv6 图标，并在 subs.js 之后引入 /admin/ipv6.js；
//   2) admin/ipv6.js：由 scripts/admin-ipv6.js 复制而来（读取 / 切换开关）。
//
// 依赖：隐藏后台的 /api/ipv6（scripts/hidden-admin-src.js 提供，apply-admin-entry.mjs 注入），
//       以及 _worker.js 的 IPv6 开关补丁（scripts/apply-ipv6-toggle.mjs）。
//
// 用法：
//   node scripts/apply-ipv6-page.mjs          幂等应用补丁并校验
//   node scripts/apply-ipv6-page.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexFile = path.join(root, 'admin', 'index.html');
const srcFile = path.join(root, 'scripts', 'admin-ipv6.js');
const outFile = path.join(root, 'admin', 'ipv6.js');
const checkOnly = process.argv.includes('--check');

const PANEL_CSS = `<style>
/* —— 隧道内 IPv6 开关（scripts/apply-ipv6-page.mjs 注入）—— */
.panel-ipv6 .ipv6-row{display:flex;align-items:center;gap:14px;padding:14px;border:1px solid var(--line);border-radius:12px;background:var(--surface-2)}
.panel-ipv6 .ipv6-switch{position:relative;flex:none;width:56px;height:30px;padding:0;border:1px solid var(--line-strong);border-radius:999px;background:var(--surface);cursor:pointer;transition:background .18s ease,border-color .18s ease}
.panel-ipv6 .ipv6-switch:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.panel-ipv6 .ipv6-switch:disabled{opacity:.55;cursor:default}
.panel-ipv6 .ipv6-knob{position:absolute;top:3px;left:3px;width:22px;height:22px;border-radius:50%;background:var(--faint);transition:transform .18s ease,background .18s ease}
.panel-ipv6 .ipv6-switch[aria-checked="true"]{background:var(--accent);border-color:var(--accent)}
.panel-ipv6 .ipv6-switch[aria-checked="true"] .ipv6-knob{transform:translateX(26px);background:var(--on-accent)}
.panel-ipv6 .ipv6-copy{min-width:0}
.panel-ipv6 .ipv6-copy strong{display:block;font-size:13.5px;color:var(--ink);line-height:1.4}
.panel-ipv6 .ipv6-copy span{display:block;margin-top:2px;font-size:12px;color:var(--muted);line-height:1.5}
.panel-ipv6 .ipv6-status{margin:10px 0 0;font-size:12.5px;color:var(--muted);min-height:1.2em}
.panel-ipv6 .ipv6-status.ok{color:var(--ok-text)}
.panel-ipv6 .ipv6-status.err{color:var(--danger-text)}
@media (max-width:640px){
.panel-ipv6 .ipv6-row{align-items:flex-start}
}
</style>`;

const PANEL_HTML = `<section class="panel panel-ipv6" aria-label="隧道内 IPv6">
                <div class="panel-head">
                    <div class="panel-title">
                        <span class="panel-icon" aria-hidden="true"><svg class="icon"><use href="#i-ipv6"></use></svg></span>
                        <div>
                            <h2>隧道内 IPv6</h2>
                            <p>打开后节点追加 IPv6 地址，mihomo 全局 ipv6 / dns.ipv6 同步打开</p>
                        </div>
                    </div>
                    <span class="chip is-muted" id="ipv6-badge"><span class="chip-dot"></span><span id="ipv6-badge-text">读取中</span></span>
                </div>
                <div class="ipv6-row">
                    <button class="ipv6-switch" id="ipv6-switch" type="button" role="switch" aria-checked="false" aria-label="隧道内 IPv6 开关" disabled>
                        <span class="ipv6-knob" aria-hidden="true"></span>
                    </button>
                    <div class="ipv6-copy">
                        <strong id="ipv6-state-text">正在读取开关…</strong>
                        <span>默认关闭（仅 IPv4）；开关立即写入 KV，客户端重新拉取订阅后生效。Shadowrocket 链接格式没有 IPv6 字段，不受影响。</span>
                    </div>
                </div>
                <p class="ipv6-status" id="ipv6-status" role="status" aria-live="polite"></p>
            </section>`;

const PANEL_BLOCK = [
  '            <!-- IPV6_PANEL_BEGIN -->',
  '            <!-- 隧道内 IPv6 开关（scripts/apply-ipv6-page.mjs 注入） -->',
  ...PANEL_CSS.split('\n').map((l) => '            ' + l),
  '            ' + PANEL_HTML.split('\n')[0],
  ...PANEL_HTML.split('\n').slice(1).map((l) => '            ' + l),
  '            <!-- IPV6_PANEL_END -->',
].join('\n');

const IPV6_SYMBOL = '    <symbol id="i-ipv6" viewBox="0 0 24 24"><circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="12" r="2.2"/><path d="M8.2 12h7.6"/><path d="M12 4.5v3.3M12 16.2v3.3"/></symbol>';

const problems = [];

/* ============================ 1) admin/index.html ============================ */
{
  const original = fs.readFileSync(indexFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let html = original;

  // 1a) 面板块：插在「WARP 凭证」锚点之前（若已存在则原位替换）
  const begin = '<!-- IPV6_PANEL_BEGIN -->';
  const end = '<!-- IPV6_PANEL_END -->';
  const block = toEol(PANEL_BLOCK);
  if (html.includes(begin) && html.includes(end)) {
    const b0 = html.indexOf(begin);
    const a = html.lastIndexOf('\n', b0) + 1;
    const b = html.indexOf(end, b0) + end.length;
    html = html.slice(0, a) + block + html.slice(b);
  } else {
    const anchor = toEol('            <!-- WARP 凭证：初始化入口收在此面板底部 -->');
    const count = html.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的「WARP 凭证」面板锚点（出现 ${count} 次），上游可能改了管理页结构`);
      process.exit(1);
    }
    html = html.split(anchor).join(block + eol + anchor);
  }

  // 1b) SVG sprite 补 i-ipv6 图标
  if (!html.includes('id="i-ipv6"')) {
    const spriteEnd = toEol('</svg>\n\n<div class="app-frame">');
    const count = html.split(spriteEnd).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的 SVG sprite 结尾锚点（出现 ${count} 次）`);
      process.exit(1);
    }
    html = html.split(spriteEnd).join(toEol(IPV6_SYMBOL + '\n</svg>\n\n<div class="app-frame">'));
  }

  // 1c) script 标签：放在 subs.js（或 rules.js / app.js）之后
  const ipv6Script = toEol('<script src="/admin/ipv6.js"></script>');
  if (!html.includes(ipv6Script)) {
    const anchors = ['<script src="/admin/subs.js"></script>', '<script src="/admin/rules.js"></script>', '<script src="/admin/app.js"></script>'];
    let anchor = null;
    for (const a of anchors) {
      const e = toEol(a);
      if (html.includes(e)) { anchor = e; break; }
    }
    if (!anchor) {
      console.error('[fatal] admin/index.html · 找不到 subs.js / rules.js / app.js script 锚点');
      process.exit(1);
    }
    const count = html.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · script 锚点出现 ${count} 次（预期 1）`);
      process.exit(1);
    }
    html = html.split(anchor).join(anchor + eol + ipv6Script);
  }

  const lf = html.replace(/\r\n/g, '\n');
  if (!lf.includes('<!-- IPV6_PANEL_BEGIN -->')) problems.push('admin/index.html 缺少隧道内 IPv6 面板');
  if (!lf.includes('id="ipv6-switch"')) problems.push('admin/index.html 缺少 #ipv6-switch');
  if (!lf.includes('id="ipv6-badge"')) problems.push('admin/index.html 缺少 #ipv6-badge');
  if (!lf.includes('id="ipv6-status"')) problems.push('admin/index.html 缺少 #ipv6-status');
  if (!lf.includes('id="i-ipv6"')) problems.push('admin/index.html 缺少 i-ipv6 SVG symbol');
  if (!lf.includes('<script src="/admin/ipv6.js"></script>')) problems.push('admin/index.html 缺少 ipv6.js 引用');

  const iWarp = lf.indexOf('<!-- WARP 凭证：初始化入口收在此面板底部 -->');
  const iPanel = lf.indexOf('<!-- IPV6_PANEL_BEGIN -->');
  if (!(iPanel >= 0 && iWarp > iPanel)) problems.push('admin/index.html 隧道内 IPv6 面板不在 WARP 凭证面板之前');
  const iSubsEnd = lf.indexOf('<!-- MULTI_SUBS_PANEL_END -->');
  if (iSubsEnd >= 0 && !(iPanel > iSubsEnd)) problems.push('admin/index.html 隧道内 IPv6 面板应在多订阅面板之后');
  const iApp = lf.indexOf('<script src="/admin/app.js"></script>');
  const iSubs = lf.indexOf('<script src="/admin/subs.js"></script>');
  const iIpv6 = lf.indexOf('<script src="/admin/ipv6.js"></script>');
  if (!(iApp >= 0 && iIpv6 > iApp)) problems.push('admin/index.html ipv6.js 应在 app.js 之后引入');
  if (iSubs >= 0 && !(iIpv6 > iSubs)) problems.push('admin/index.html ipv6.js 应在 subs.js 之后引入');

  if (!problems.length && !checkOnly && html !== original) {
    fs.writeFileSync(indexFile, html);
    console.log('admin/index.html: 隧道内 IPv6 面板已注入');
  }
  if (checkOnly && html !== original) {
    problems.push('admin/index.html 未注入隧道内 IPv6 面板或与脚本不一致（运行 node scripts/apply-ipv6-page.mjs）');
  }
}

/* ============================ 2) admin/ipv6.js ============================ */
if (!fs.existsSync(srcFile)) {
  console.error('[fatal] 缺少 scripts/admin-ipv6.js');
  process.exit(1);
}
{
  const src = fs.readFileSync(srcFile, 'utf8');
  const current = fs.existsSync(outFile) ? fs.readFileSync(outFile, 'utf8') : null;
  if (current !== src) {
    if (checkOnly) {
      problems.push('admin/ipv6.js 与 scripts/admin-ipv6.js 不一致（运行 node scripts/apply-ipv6-page.mjs）');
    } else {
      fs.writeFileSync(outFile, src);
      console.log('admin/ipv6.js: 已从 scripts/admin-ipv6.js 更新');
    }
  }
  if (!src.includes('var API = "/api/ipv6";')) problems.push('scripts/admin-ipv6.js 缺少 API 常量');
  if (!src.includes('aria-checked')) problems.push('scripts/admin-ipv6.js 缺少开关状态渲染');
  if (!src.includes('location.replace("/")')) problems.push('scripts/admin-ipv6.js 缺少 401 跳转（隐藏前缀改写依赖它）');
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
if (checkOnly) console.log('IPv6 page patch check passed.');
else console.log('IPv6 page patch applied.');
