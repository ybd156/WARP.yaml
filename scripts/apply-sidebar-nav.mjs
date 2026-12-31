#!/usr/bin/env node
// 管理面板左侧分类标签：把 main#main-content 里的面板切成左侧分类切换（保持原有视觉风格）。
//
// 改动（幂等）：
//   1) admin/index.html：在 <main id="main-content"> 之后插入 .side-nav（六个分类标签）；
//      在脚本区追加 /admin/nav.js；
//   2) admin/app.css：末尾追加带标记的布局样式（#main-content 改为两栏网格，窄屏回落为顶部横滑标签）；
//   3) scripts/admin-nav.js → admin/nav.js。
//
// 用法：
//   node scripts/apply-sidebar-nav.mjs          应用
//   node scripts/apply-sidebar-nav.mjs --check  只校验

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlFile = path.join(root, 'admin', 'index.html');
const cssFile = path.join(root, 'admin', 'app.css');
const navSrc = path.join(root, 'scripts', 'admin-nav.js');
const navDst = path.join(root, 'admin', 'nav.js');
const checkOnly = process.argv.includes('--check');

const NAV_BEGIN = '            <!-- SIDE_NAV_BEGIN -->';
const NAV_END = '            <!-- SIDE_NAV_END -->';
const CSS_START = '/* ==== SIDE_NAV_START ==== */';
const CSS_END = '/* ==== SIDE_NAV_END ==== */';
const SCRIPT_TAG = '<script src="/admin/nav.js"></script>';

const TABS = [
  { key: 'hero', icon: 'i-link', label: '订阅分发' },
  { key: 'nodes', icon: 'i-nodes', label: '节点下发' },
  { key: 'subs', icon: 'i-nodes', label: '多订阅' },
  { key: 'ipv6', icon: 'i-ipv6', label: '隧道 IPv6' },
  { key: 'creds', icon: 'i-key', label: 'WARP 凭证' },
  { key: 'rules', icon: 'i-nodes', label: '自定义规则' },
  { key: 'logs', icon: 'i-terminal', label: '运行日志' },
  { key: 'clients', icon: 'i-arrow-up-right', label: '客户端下载' }
];

const NAV_HTML = [
  NAV_BEGIN,
  '            <nav class="side-nav" aria-label="面板分类">',
  '                <p class="side-nav-title">分类</p>',
  '                <div class="side-nav-list" role="tablist" aria-orientation="vertical">',
  ...TABS.map((t, i) =>
    `                    <button class="side-tab${i === 0 ? ' is-active' : ''}" type="button" role="tab" aria-selected="${i === 0 ? 'true' : 'false'}" data-nav-tab="${t.key}"><svg class="icon" aria-hidden="true"><use href="#${t.icon}"></use></svg><span>${t.label}</span></button>`
  ),
  '                </div>',
  '            </nav>',
  NAV_END
].join('\n');

const NAV_CSS = `${CSS_START}
/* 管理面板左侧分类标签（scripts/apply-sidebar-nav.mjs 注入） */
#main-content {
    display: grid;
    grid-template-columns: 196px minmax(0, 1fr);
    column-gap: 20px;
    align-items: start;
}
#main-content > .page-head { grid-column: 1 / -1; grid-row: 1; }
#main-content > .stats-grid { grid-column: 1 / -1; grid-row: 2; margin-bottom: 0; }
#main-content > section.panel { grid-column: 2; margin: 16px 0 0; }
#main-content > section.panel[hidden] { display: none; }

.side-nav {
    grid-column: 1;
    grid-row: 3 / span 40;
    position: sticky;
    top: 84px;
    align-self: start;
    margin-top: 16px;
    padding: 12px 10px 10px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: var(--surface);
    box-shadow: var(--shadow-sm);
}
.side-nav-title {
    margin: 0 0 6px;
    padding: 2px 10px;
    font-family: var(--font-mono);
    font-size: 10.5px;
    letter-spacing: .14em;
    color: var(--muted);
    text-transform: uppercase;
}
.side-nav-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
}
.side-tab {
    display: flex;
    align-items: center;
    gap: 9px;
    width: 100%;
    min-height: 38px;
    padding: 7px 10px;
    border: 1px solid transparent;
    border-radius: 10px;
    background: transparent;
    color: var(--ink-2);
    font-family: inherit;
    font-size: 13px;
    font-weight: 600;
    line-height: 1.3;
    text-align: left;
    cursor: pointer;
    transition: background .15s ease, color .15s ease, border-color .15s ease;
}
.side-tab .icon { width: 16px; height: 16px; flex: none; color: var(--muted); }
.side-tab:hover { background: var(--surface-2); color: var(--ink); }
.side-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.side-tab.is-active {
    background: var(--accent-soft);
    border-color: var(--line-strong);
    color: var(--accent-strong);
}
.side-tab.is-active .icon { color: var(--accent); }
.side-tab span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

@media (max-width: 980px) {
    #main-content { display: block; }
    #main-content > .stats-grid { margin-bottom: 0; }
    .side-nav {
        position: sticky;
        top: 72px;
        z-index: 5;
        margin-bottom: 2px;
        padding: 6px;
        border-radius: 12px;
    }
    .side-nav-title { display: none; }
    .side-nav-list {
        flex-direction: row;
        gap: 4px;
        overflow-x: auto;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: none;
    }
    .side-nav-list::-webkit-scrollbar { display: none; }
    .side-tab { width: auto; flex: none; min-height: 34px; padding: 6px 12px; white-space: nowrap; }
}
@media (max-width: 640px) {
    .side-tab { font-size: 12.5px; }
    .side-tab .icon { width: 15px; height: 15px; }
}
${CSS_END}`;

const problems = [];

// ---------- index.html ----------
let html = fs.readFileSync(htmlFile, 'utf8');
const htmlEol = html.includes('\r\n') ? '\r\n' : '\n';
const lfHtml = html.replace(/\r\n/g, '\n');

if (lfHtml.includes('<!-- SIDE_NAV_BEGIN -->')) {
  const a = lfHtml.indexOf('            <!-- SIDE_NAV_BEGIN -->');
  const b = lfHtml.indexOf('<!-- SIDE_NAV_END -->');
  if (a < 0 || b < 0) {
    problems.push('admin/index.html 的 SIDE_NAV 标记不完整');
  } else {
    const endLine = lfHtml.indexOf('\n', b);
    const cutEnd = endLine < 0 ? lfHtml.length : endLine;
    html = (lfHtml.slice(0, a) + NAV_HTML + lfHtml.slice(cutEnd)).replace(/\n/g, htmlEol);
  }
} else if (lfHtml.includes('<main id="main-content">')) {
  const anchor = '<main id="main-content">\n';
  const idx = lfHtml.indexOf(anchor);
  if (lfHtml.indexOf(anchor) !== lfHtml.lastIndexOf(anchor)) {
    problems.push('admin/index.html 中 <main id="main-content"> 出现多次');
  } else {
    html = (lfHtml.slice(0, idx + anchor.length) + '\n' + NAV_HTML + '\n' + lfHtml.slice(idx + anchor.length)).replace(/\n/g, htmlEol);
  }
} else {
  problems.push('admin/index.html 缺少 <main id="main-content">');
}

if (!html.includes(SCRIPT_TAG)) {
  const anchor = '<script src="/admin/ipv6.js"></script>';
  const alt = ['<script src="/admin/subs.js"></script>', '<script src="/admin/rules.js"></script>', '<script src="/admin/app.js"></script>'];
  const found = [anchor, ...alt].find((s) => html.includes(s));
  if (found) {
    html = html.replace(found, found + htmlEol + SCRIPT_TAG);
  } else {
    problems.push('admin/index.html 找不到可插入 nav.js 的脚本锚点');
  }
}

// ---------- app.css ----------
let css = fs.readFileSync(cssFile, 'utf8');
const cssEol = css.includes('\r\n') ? '\r\n' : '\n';
const lfCss = css.replace(/\r\n/g, '\n');
let nextCss;
if (lfCss.includes(CSS_START) && lfCss.includes(CSS_END)) {
  const a = lfCss.indexOf(CSS_START);
  const b = lfCss.indexOf(CSS_END, a) + CSS_END.length;
  nextCss = lfCss.slice(0, a) + NAV_CSS + lfCss.slice(b);
} else {
  nextCss = lfCss.replace(/\n*$/, '\n\n') + NAV_CSS + '\n';
}

// ---------- nav.js ----------
const navSource = fs.readFileSync(navSrc, 'utf8').replace(/\r\n/g, '\n');
let navDstNow = '';
try { navDstNow = fs.readFileSync(navDst, 'utf8').replace(/\r\n/g, '\n'); } catch (e) { /* 尚未复制 */ }

if (!checkOnly) {
  if (html !== fs.readFileSync(htmlFile, 'utf8')) {
    fs.writeFileSync(htmlFile, html);
    console.log('admin/index.html: 已注入左侧分类标签');
  }
  if (nextCss !== lfCss) {
    fs.writeFileSync(cssFile, cssEol === '\n' ? nextCss : nextCss.replace(/\n/g, cssEol));
    console.log('admin/app.css: 已注入左侧分类标签样式');
  }
  if (navDstNow !== navSource) {
    fs.writeFileSync(navDst, navSource);
    console.log('admin/nav.js: 已从 scripts/admin-nav.js 复制');
  }
}

// ---------- 校验 ----------
const outHtml = fs.readFileSync(htmlFile, 'utf8').replace(/\r\n/g, '\n');
const outCss = fs.readFileSync(cssFile, 'utf8').replace(/\r\n/g, '\n');
let outNav = '';
try { outNav = fs.readFileSync(navDst, 'utf8').replace(/\r\n/g, '\n'); } catch (e) { problems.push('缺少 admin/nav.js'); }

if (!outHtml.includes(NAV_BEGIN) || !outHtml.includes(NAV_END)) problems.push('admin/index.html 缺少 SIDE_NAV 标记');
for (const t of TABS) {
  if (!outHtml.includes(`data-nav-tab="${t.key}"`)) problems.push(`admin/index.html 缺少分类标签 ${t.key}`);
}
if (!outHtml.includes(SCRIPT_TAG)) problems.push('admin/index.html 缺少 /admin/nav.js 脚本引用');
if (outHtml.indexOf(SCRIPT_TAG) < outHtml.indexOf('<script src="/admin/qr.js"></script>')) problems.push('nav.js 脚本位置异常（应在 qr.js 之后）');
if (!outCss.includes(CSS_START) || !outCss.includes(CSS_END)) problems.push('admin/app.css 缺少 SIDE_NAV 标记');
if (!outCss.includes('grid-template-columns: 196px minmax(0, 1fr);')) problems.push('admin/app.css 缺少两栏网格规则');
if (!outCss.includes('#main-content > section.panel[hidden] { display: none; }')) problems.push('admin/app.css 缺少 panel[hidden] 隐藏规则');
if (outNav !== navSource) problems.push('admin/nav.js 与 scripts/admin-nav.js 不一致（重新运行 apply-sidebar-nav.mjs）');
if (!outNav.includes('data-nav-tab')) problems.push('admin/nav.js 未引用 data-nav-tab');
if (!outNav.includes('warp.nav.tab')) problems.push('admin/nav.js 缺少本地记忆键 warp.nav.tab');
if (outHtml.indexOf(NAV_BEGIN) < outHtml.indexOf('<main id="main-content">')) problems.push('SIDE_NAV 未插入 main 内部');

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
console.log(checkOnly ? 'Sidebar nav patch check passed.' : 'Sidebar nav patch applied.');
