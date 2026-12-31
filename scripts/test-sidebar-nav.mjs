#!/usr/bin/env node
// 左侧分类标签测试：
//   S) 静态检查：index.html 的 SIDE_NAV 标记/六个标签/脚本引用、app.css 的两栏网格与隐藏规则、admin/nav.js 与源码一致；
//   B) 行为检查：vm + 迷你假 DOM 跑 admin/nav.js（默认激活首个、点击切换、localStorage 记忆、方向键循环、面板分组映射、滚动）。
// 用法：node scripts/test-sidebar-nav.mjs

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(root, 'admin', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const css = fs.readFileSync(path.join(root, 'admin', 'app.css'), 'utf8').replace(/\r\n/g, '\n');
const navSrc = fs.readFileSync(path.join(root, 'scripts', 'admin-nav.js'), 'utf8').replace(/\r\n/g, '\n');
const navDst = fs.readFileSync(path.join(root, 'admin', 'nav.js'), 'utf8').replace(/\r\n/g, '\n');

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log(`[ok] ${name}`); }
  else { failures += 1; console.error(`[FAIL] ${name} ${extra}`); }
}

/* ============================ S) 静态检查 ============================ */
{
  const mainIdx = html.indexOf('<main id="main-content">');
  const navBegin = html.indexOf('<!-- SIDE_NAV_BEGIN -->');
  const navEnd = html.indexOf('<!-- SIDE_NAV_END -->');
  check('S1 SIDE_NAV 标记存在', navBegin > 0 && navEnd > navBegin);
  check('S2 标签在 main 内部且位于页头之前', navBegin > mainIdx && navBegin < html.indexOf('<header class="page-head">'));

  const order = ['hero', 'nodes', 'subs', 'ipv6', 'creds', 'rules', 'logs', 'clients'];
  const found = [...html.matchAll(/data-nav-tab="([a-z0-9]+)"/g)].map((m) => m[1]);
  check('S3 八个分类标签按顺序排列', JSON.stringify(found) === JSON.stringify(order), JSON.stringify(found));
  check('S4 首个标签默认 is-active', /class="side-tab is-active"[^>]*data-nav-tab="hero"/.test(html));
  check('S5 其余标签未激活且 aria-selected="false"', !/class="side-tab is-active"[^>]*data-nav-tab="(?!hero)/.test(html) && (html.match(/<button class="side-tab" type="button" role="tab" aria-selected="false" data-nav-tab="/g) || []).length === 7);

  const scriptTag = '<script src="/admin/nav.js"></script>';
  check('S6 引用 /admin/nav.js', html.includes(scriptTag));
  check('S7 nav.js 在 ipv6.js 之后', html.indexOf(scriptTag) > html.indexOf('<script src="/admin/ipv6.js"></script>'));
  check('S8 nav.js 在 </body> 之前', html.indexOf(scriptTag) < html.indexOf('</body>'));

  check('S9 app.css 有 SIDE_NAV 标记', css.includes('/* ==== SIDE_NAV_START ==== */') && css.includes('/* ==== SIDE_NAV_END ==== */'));
  check('S10 两栏网格规则存在', css.includes('grid-template-columns: 196px minmax(0, 1fr);'));
  check('S11 面板跨到第二列', css.includes('#main-content > section.panel { grid-column: 2; margin: 16px 0 0; }'));
  check('S12 隐藏面板规则存在', css.includes('#main-content > section.panel[hidden] { display: none; }'));
  check('S12b 侧栏与右侧面板顶部同距（margin-top: 16px）', /\.side-nav \{[^}]*margin-top: 16px;/.test(css));
  check('S13 窄屏回落规则存在', css.includes('@media (max-width: 980px)'));
  check('S14 admin/nav.js 与 scripts/admin-nav.js 一致', navDst === navSrc);

  // 面板锚点在 index.html 中都存在（nav.js 的分组依赖这些类/结构）
  for (const [name, re] of [
    ['panel-hero', /<section class="panel panel-hero"/],
    ['panel-nodes', /<section class="panel panel-nodes"/],
    ['chain-panel', /<section class="panel" aria-label="链式管理" id="chain-panel"/],
    ['panel-subs', /<section class="panel panel-subs"/],
    ['panel-ipv6', /<section class="panel panel-ipv6"/],
    ['cred-list', /class="cred-list"/],
    ['panel-rules', /<section class="panel panel-rules"/],
    ['panel-logs', /<section class="panel panel-logs"/],
    ['panel-clients', /<section class="panel panel-clients"/],
  ]) {
    check(`S15 index.html 含 ${name} 面板锚点`, re.test(html));
  }
  check('S16 nav.js 源码含分组映射与记忆键', navSrc.includes('warp.nav.tab') && navSrc.includes('data-nav-group') && navSrc.includes('panel-ipv6'));
  check('S17 nav.js 将链式管理归入节点下发并保留版本门控', navSrc.includes('panel.id === "chain-panel"') && navSrc.includes('data-nav-gated') && navSrc.includes('data-nav-ready'));
}

/* ============================ B) 行为检查（vm） ============================ */
{
  class ClassList {
    constructor(el) { this.el = el; }
    _list() { return this.el.className.split(/\s+/).filter(Boolean); }
    contains(c) { return this._list().includes(c); }
    add(c) { if (!this.contains(c)) this.el.className = (this.el.className + ' ' + c).trim(); }
    remove(c) { this.el.className = this._list().filter((x) => x !== c).join(' '); }
    toggle(c, force) {
      const on = force === undefined ? !this.contains(c) : !!force;
      if (on) this.add(c); else this.remove(c);
      return on;
    }
  }

  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.attrs = {};
      this.className = '';
      this.hidden = false;
      this.id = '';
      this.tabIndex = 0;
      this.listeners = {};
      this.classList = new ClassList(this);
    }
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = String(v); if (k === 'class') this.className = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatch(ev, extra = {}) {
      let prevented = false;
      const event = { type: ev, target: this, key: extra.key, preventDefault() { prevented = true; } };
      for (const fn of this.listeners[ev] || []) fn(event);
      return prevented;
    }
    focus() { document.activeElement = this; }
    querySelectorAll(sel) {
      if (sel === '[data-nav-tab]') return this.children.filter((c) => c.getAttribute('data-nav-tab'));
      if (sel === '.cred-list') return this._find((e) => e.classList.contains('cred-list'));
      return [];
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    _find(pred, out = []) {
      for (const c of this.children) { if (pred(c)) out.push(c); c._find(pred, out); }
      return out;
    }
  }

  const main = new El('main'); main.id = 'main-content';
  const nav = new El('nav'); nav.className = 'side-nav';
  const tabNames = ['hero', 'nodes', 'subs', 'ipv6', 'creds', 'rules', 'logs', 'clients'];
  const tabs = tabNames.map((n) => { const b = new El('button'); b.className = 'side-tab'; b.setAttribute('data-nav-tab', n); b.setAttribute('aria-selected', 'false'); return b; });
  tabs.forEach((t) => nav.appendChild(t));
  main.appendChild(nav);

  function mkPanel(cls, extra) {
    const p = new El('section'); p.className = 'panel ' + cls;
    if (extra) extra(p);
    main.appendChild(p);
    return p;
  }
  const pHero = mkPanel('panel-hero');
  const pNodes = mkPanel('panel-nodes');
  const pChain = mkPanel('', (p) => { p.id = 'chain-panel'; p.hidden = true; });
  const pSubs = mkPanel('panel-subs');
  const pIpv6 = mkPanel('panel-ipv6');
  const pCreds = mkPanel('panel', (p) => { const c = new El('div'); c.className = 'cred-list'; p.appendChild(c); });
  const pRules = mkPanel('panel-rules');
  const pLogs = mkPanel('panel-logs');
  const pClients = mkPanel('panel-clients');
  const pOther = mkPanel('panel-other'); // 未分组，应保持可见

  const observers = [];
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.targets = []; observers.push(this); }
    observe(el) { this.targets.push(el); }
    disconnect() { this.targets = []; }
  }
  function fireMutation(el) {
    for (const o of observers) {
      if (o.targets.includes(el)) o.cb([{ type: 'attributes', attributeName: 'hidden', target: el }]);
    }
  }

  const store = new Map();
  const scrolled = [];
  const document = {
    querySelector(sel) {
      if (sel === '.side-nav') return nav;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '#main-content > section.panel') return main.children.filter((c) => c.tagName === 'SECTION' && c.classList.contains('panel'));
      return [];
    },
  };
  const win = {
    document,
    MutationObserver: FakeMutationObserver,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
    scrollY: 0,
    scrollTo: (arg) => { scrolled.push(arg); },
    matchMedia: () => ({ matches: false }),
    Array, String, Object, JSON, console,
  };
  win.window = win;
  const ctx = vm.createContext(win);
  vm.runInContext(navSrc, ctx);

  check('B1 初始化默认激活首个标签 hero', tabs[0].classList.contains('is-active') && tabs[0].getAttribute('aria-selected') === 'true' && tabs[0].tabIndex === 0);
  check('B2 初始化时其余标签未激活', tabs.slice(1).every((t) => !t.classList.contains('is-active') && t.getAttribute('aria-selected') === 'false' && t.tabIndex === -1));
  check('B3 初始化只显示 hero 面板', pHero.hidden === false && pNodes.hidden === true && pChain.hidden === true && pSubs.hidden === true && pIpv6.hidden === true && pCreds.hidden === true && pRules.hidden === true && pLogs.hidden === true && pClients.hidden === true);
  check('B4 未分组面板保持可见', pOther.hidden === false);
  check('B5 面板被标记 data-nav-group', pHero.getAttribute('data-nav-group') === 'hero' && pNodes.getAttribute('data-nav-group') === 'nodes' && pChain.getAttribute('data-nav-group') === 'nodes' && pCreds.getAttribute('data-nav-group') === 'creds' && pIpv6.getAttribute('data-nav-group') === 'ipv6' && pClients.getAttribute('data-nav-group') === 'clients');
  check('B6 面板补齐 id', pHero.id === 'nav-panel-hero' && pCreds.id === 'nav-panel-creds');
  check('B7 初始化写入 localStorage', store.get('warp.nav.tab') === 'hero', String(store.get('warp.nav.tab')));

  // 点击「隧道 IPv6」
  tabs[3].dispatch('click');
  check('B8 点击 ipv6 标签后只显示 IPv6 面板', tabs[3].classList.contains('is-active') && tabs[0].classList.contains('is-active') === false && pIpv6.hidden === false && pHero.hidden === true && pSubs.hidden === true);
  check('B9 aria-selected 同步', tabs[3].getAttribute('aria-selected') === 'true' && tabs[0].getAttribute('aria-selected') === 'false');
  check('B10 localStorage 记住 ipv6', store.get('warp.nav.tab') === 'ipv6');
  check('B11 scrollY<=120 时不滚动', scrolled.length === 0, JSON.stringify(scrolled));

  // 滚动后切换会回顶
  win.scrollY = 400;
  tabs[2].dispatch('click');
  check('B12 滚动后切换会回顶', scrolled.length === 1 && scrolled[0] && scrolled[0].top === 0, JSON.stringify(scrolled));
  check('B13 点击 subs 后只显示多订阅面板', pSubs.hidden === false && pIpv6.hidden === true && pCreds.hidden === true);

  // 键盘方向键：从 subs(1) 按 ArrowDown → ipv6(2)
  const prevented = tabs[2].dispatch('keydown', { key: 'ArrowDown' });
  check('B14 ArrowDown 切换到下一个标签', prevented === true && pIpv6.hidden === false && tabs[3].classList.contains('is-active') && document.activeElement === tabs[3]);
  check('B15 ArrowDown 阻止默认滚动', prevented === true);

  // ArrowUp 从 ipv6(2) 回到 subs(1)
  tabs[3].dispatch('keydown', { key: 'ArrowUp' });
  check('B16 ArrowUp 回到上一个标签', pSubs.hidden === false && tabs[2].classList.contains('is-active'));

  // 循环：从 hero(0) ArrowUp → logs(5)
  tabs[0].dispatch('keydown', { key: 'ArrowUp' });
  check('B17 首标签 ArrowUp 循环到末尾 clients', pClients.hidden === false && tabs[7].classList.contains('is-active') && pSubs.hidden === true);

  // 循环：从 logs(5) ArrowRight → hero(0)
  tabs[7].dispatch('keydown', { key: 'ArrowRight' });
  check('B18 末标签 ArrowRight 循环回 hero', pHero.hidden === false && tabs[0].classList.contains('is-active'));

  // 非方向键不处理
  const prevented2 = tabs[0].dispatch('keydown', { key: 'Enter' });
  check('B19 非方向键不拦截', prevented2 === false && pHero.hidden === false);

  // 点击「节点下发」与「客户端下载」标签
  tabs[1].dispatch('click');
  check('B22 点击 nodes 标签只显示节点下发面板', pNodes.hidden === false && pChain.hidden === true && pHero.hidden === true && pClients.hidden === true && tabs[1].classList.contains('is-active'));

  // 链式管理面板：版本未达标时即使选中「节点下发」也保持 hidden；app.js 启用后只在该分类显示
  check('B24 版本未达标时链式面板保持隐藏', pChain.hidden === true && pChain.getAttribute('data-nav-gated') === '1');
  pChain.hidden = false; // 模拟 app.js enableChainPanel() 移除 hidden
  fireMutation(pChain);
  check('B25 链式面板启用后出现在节点下发分类', pChain.hidden === false && pNodes.hidden === false && pHero.hidden === true && pChain.getAttribute('data-nav-ready') === '1');
  tabs[0].dispatch('click');
  check('B26 切回订阅分发后链式面板隐藏', pHero.hidden === false && pChain.hidden === true && pNodes.hidden === true);
  tabs[1].dispatch('click');
  check('B27 再切回节点下发后链式面板恢复显示', pChain.hidden === false && pNodes.hidden === false && pHero.hidden === true);
  tabs[7].dispatch('click');
  check('B23 点击 clients 标签只显示客户端下载面板', pClients.hidden === false && pNodes.hidden === true && pLogs.hidden === true && tabs[7].classList.contains('is-active'));

  // 重新执行（模拟刷新）应恢复上次记忆的标签
  store.set('warp.nav.tab', 'rules');
  const ctx2 = vm.createContext(win);
  vm.runInContext(navSrc, ctx2);
  check('B20 刷新后恢复上次记忆的 rules 标签', pRules.hidden === false && pHero.hidden === true && tabs[5].classList.contains('is-active'));

  // 记忆值非法时回落首个标签
  store.set('warp.nav.tab', 'nope');
  const ctx3 = vm.createContext(win);
  vm.runInContext(navSrc, ctx3);
  check('B21 记忆值非法时回落 hero', pHero.hidden === false && pRules.hidden === true && tabs[0].classList.contains('is-active'));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll sidebar-nav checks passed.');
