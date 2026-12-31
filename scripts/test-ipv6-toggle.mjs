#!/usr/bin/env node
// 隧道内 IPv6 开关测试：
//   A) _worker.js（导入临时副本 + 内存 KV）验证 /api/ipv6 GET/POST/鉴权/400/405、KV 持久化，
//      以及 /sub 在开关开/关时的 YAML 输出（节点 ipv6 地址、ipv6: true/false）；
//   B) admin/ipv6.js（vm + 迷你假 DOM）验证开关渲染、点击切换、错误提示、401 跳转。
// 用法：node scripts/test-ipv6-toggle.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const adminDir = path.join(root, 'admin');
const RAW_PREFIXES = [
  'https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin',
  'https://raw.githubusercontent.com/ybd156/WARP.yaml/refs/heads/main/admin',
];

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log(`[ok] ${name}`); }
  else { failures += 1; console.error(`[FAIL] ${name} ${extra}`); }
}

/* ============================ A) Worker API + /sub ============================ */
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-ipv6-test-'));
  const tmpWorker = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(tmpWorker, fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/^import\s*\{\s*connect\s*\}\s*from\s*["']cloudflare:sockets["'];?\s*$/m, 'const connect = () => { throw new Error("cloudflare:sockets is unavailable in Node tests"); };'));

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input.url;
    const hit = RAW_PREFIXES.find((p) => u.startsWith(p + '/'));
    if (hit) {
      const rel = u.slice(hit.length + 1).split('?')[0];
      const p = path.join(adminDir, decodeURIComponent(rel));
      if (!p.startsWith(adminDir) || !fs.existsSync(p)) return new Response('nf', { status: 404 });
      const ext = path.extname(p).slice(1).toLowerCase();
      const ct = ext === 'html' ? 'text/html; charset=utf-8'
        : ext === 'js' ? 'application/javascript; charset=utf-8'
        : ext === 'css' ? 'text/css; charset=utf-8'
        : ext === 'json' ? 'application/json; charset=utf-8' : 'application/octet-stream';
      return new Response(fs.readFileSync(p), { status: 200, headers: { 'content-type': ct } });
    }
    return realFetch(input, init);
  };

  const { default: worker } = await import(pathToFileURL(tmpWorker).href);

  const store = new Map();
  const KV = {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
    async list() { return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true }; },
  };

  const V6 = '2606:4700:110:8a36::2';
  const wgPriv = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255)).toString('base64');
  store.set('warp:wg:v1', JSON.stringify({
    deviceId: 'wg-dev', privateKey: wgPriv, publicKey: 'pub',
    serverPublicKey: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=',
    addressV4: '172.16.0.2', addressV6: V6,
  }));
  store.set('warp:masque:v1', JSON.stringify({
    deviceId: 'mq-dev', privateKey: 'MHcCAQEE' + Buffer.alloc(120, 9).toString('base64').replace(/=+$/, ''),
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60),
    addressV4: '172.16.0.2', addressV6: V6, serverV4: '162.159.198.2',
  }));
  store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: [] }));

  const HOST = 'example.com';
  const UA = 'TestAgent/1.0';
  const BASE = '/warp-panel-7f3c9a2e';
  const env = { ADMIN: 's3cret-pass', KV };

  async function call(pathname, { method = 'GET', cookie = '', body, headers = {}, raw } = {}) {
    const h = { 'user-agent': UA, ...headers };
    if (cookie) h.cookie = cookie;
    if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
    const req = new Request(`https://${HOST}${pathname}`, {
      method, headers: h,
      body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body)),
    });
    return await worker.fetch(req, env);
  }

  const good = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 's3cret-pass' } });
  const cookie = (good.headers.get('set-cookie') || '').split(';')[0];
  check('A0 登录拿到 cookie', good.status === 200 && cookie.includes('warp_auth='), `got ${good.status}`);

  // 静态资源改写
  {
    const js = await call(`${BASE}/admin/ipv6.js`, { cookie });
    const body = await js.text();
    check('A0a ipv6.js 200 且 API 路径改写', js.status === 200 && body.includes(`"${BASE}/api/ipv6"`) && !body.includes('"/api/ipv6"'), `got ${js.status}`);
    check('A0b ipv6.js 401 跳转改写', body.includes(`location.replace("${BASE}")`));
    const idx = await call(`${BASE}/`, { cookie });
    const idxBody = await idx.text();
    check('A0c 面板含 IPv6 开关控件与 ipv6.js 引用', idx.status === 200 && idxBody.includes('id="ipv6-switch"') && idxBody.includes(`src="${BASE}/admin/ipv6.js"`));
  }

  // 鉴权
  {
    const r = await call(`${BASE}/api/ipv6`);
    check('A1 未登录 GET /api/ipv6 -> 401', r.status === 401, `got ${r.status}`);
    const r2 = await call(`${BASE}/api/ipv6`, { method: 'POST', body: { enabled: true } });
    check('A1b 未登录 POST /api/ipv6 -> 401', r2.status === 401, `got ${r2.status}`);
  }

  // 默认关闭
  {
    const r = await call(`${BASE}/api/ipv6`, { cookie });
    const b = await r.json().catch(() => ({}));
    check('A2 GET /api/ipv6 默认关闭', r.status === 200 && b.ok === true && b.enabled === false, JSON.stringify(b));
  }

  // 参数校验
  {
    const r = await call(`${BASE}/api/ipv6`, { method: 'POST', cookie, body: { enabled: 'yes' } });
    check('A3 POST 非布尔 enabled -> 400', r.status === 400, `got ${r.status}`);
    const r2 = await call(`${BASE}/api/ipv6`, { method: 'POST', cookie, raw: '{bad json', headers: { 'content-type': 'application/json' } });
    check('A3b POST 非法 JSON -> 400', r2.status === 400, `got ${r2.status}`);
    const r3 = await call(`${BASE}/api/ipv6`, { method: 'DELETE', cookie });
    check('A3c DELETE /api/ipv6 -> 405', r3.status === 405, `got ${r3.status}`);
    const r4 = await call(`${BASE}/api/ipv6`, { method: 'PUT', cookie, body: { enabled: true } });
    check('A3d PUT /api/ipv6 -> 405', r4.status === 405, `got ${r4.status}`);
    check('A3e 非法请求未写 KV', !store.has('setting:ipv6:v1'));
  }

  // 主订阅 token
  const sub = await call(`${BASE}/api/subtoken`, { cookie });
  const subBody = await sub.json().catch(() => ({}));
  const token = subBody.token || (String(subBody.subUrl || '').match(/token=([0-9a-f]+)/) || [])[1] || '';
  check('A4 拿到主订阅 token', /^[0-9a-f]{32}$/.test(token), JSON.stringify(subBody).slice(0, 200));

  const yamlSub = async () => {
    const r = await call(`/sub?token=${token}`, { headers: { 'user-agent': 'clash.meta/1.35' } });
    return { status: r.status, ct: r.headers.get('content-type') || '', text: await r.text() };
  };
  // 关闭时：ipv6: false，节点无 ipv6 地址
  {
    const y = await yamlSub();
    const falseCount = (y.text.match(/^\s*ipv6:\s*false\s*$/gm) || []).length;
    const trueCount = (y.text.match(/^\s*ipv6:\s*true\s*$/gm) || []).length;
    check('A5 关闭时 YAML 有 2 处 ipv6: false', y.status === 200 && falseCount === 2 && trueCount === 0, `false=${falseCount} true=${trueCount} status=${y.status}`);
    check('A5b 关闭时节点不带 IPv6 地址', !y.text.includes(V6), 'found v6 in yaml');
    check('A5c 关闭时节点不带 ::/0 放行', !/::\/0/.test(y.text));

    const legacy = await call(`/sub?token=${token}`, { headers: { 'user-agent': 'v2rayNG/2.4.3' } });
    check('A6 v2rayNG UA 已不再返回链接列表（回落到 mihomo YAML）', legacy.status === 200 && (legacy.headers.get('content-type') || '').includes('yaml'), legacy.headers.get('content-type') || '');
  }

  // 打开
  {
    const r = await call(`${BASE}/api/ipv6`, { method: 'POST', cookie, body: { enabled: true } });
    const b = await r.json().catch(() => ({}));
    check('A7 POST {enabled:true} -> 200 {enabled:true}', r.status === 200 && b.ok === true && b.enabled === true, JSON.stringify(b));
    const raw = store.get('setting:ipv6:v1') || '';
    check('A7b KV 写入 setting:ipv6:v1 {enabled:true}', raw.includes('"enabled":true'), raw);

    const g = await call(`${BASE}/api/ipv6`, { cookie });
    const gb = await g.json().catch(() => ({}));
    check('A7c 再 GET 读回 enabled:true', g.status === 200 && gb.enabled === true, JSON.stringify(gb));
  }

  // 打开时：ipv6: true ×2，节点带 v6/128
  {
    const y = await yamlSub();
    const trueCount = (y.text.match(/^\s*ipv6:\s*true\s*$/gm) || []).length;
    const falseCount = (y.text.match(/^\s*ipv6:\s*false\s*$/gm) || []).length;
    check('A8 开启时 YAML 有 2 处 ipv6: true', y.status === 200 && trueCount === 2 && falseCount === 0, `true=${trueCount} false=${falseCount}`);
    check('A8b 开启时节点带 IPv6 地址（/128）', y.text.includes(`ipv6: ${V6}/128`), 'missing v6 node line');
    check('A8c 开启时放行 ::/0', /::\/0/.test(y.text));
    check('A8d 订阅仍含 AmneziaWG 与 MASQUE 节点', /AmneziaWG/.test(y.text) && /MASQUE_H2/.test(y.text) && /MASQUE_H3/.test(y.text));

  }

  // 关闭回去
  {
    const r = await call(`${BASE}/api/ipv6`, { method: 'POST', cookie, body: { enabled: false } });
    const b = await r.json().catch(() => ({}));
    check('A10 POST {enabled:false} -> 200 {enabled:false}', r.status === 200 && b.enabled === false, JSON.stringify(b));
    const y = await yamlSub();
    check('A10b 关闭后 YAML 恢复 ipv6: false', (y.text.match(/^\s*ipv6:\s*false\s*$/gm) || []).length === 2 && !y.text.includes(V6));
  }

  // KV 损坏容错
  {
    store.set('setting:ipv6:v1', 'not-json');
    const r = await call(`${BASE}/api/ipv6`, { cookie });
    const b = await r.json().catch(() => ({}));
    check('A11 KV 损坏时 GET 回落 false', r.status === 200 && b.ok === true && b.enabled === false, JSON.stringify(b));
  }
}

/* ============================ B) admin/ipv6.js（vm + 迷你假 DOM） ============================ */
{
  const code = fs.readFileSync(path.join(root, 'scripts', 'admin-ipv6.js'), 'utf8');

  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.listeners = {};
      this.attrs = {};
      this.className = '';
      this.id = '';
      this._text = '';
      this.disabled = false;
      this.value = '';
    }
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatch(ev) {
      const event = { type: ev, target: this };
      for (const fn of this.listeners[ev] || []) fn(event);
    }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
  }

  const byId = {};
  for (const id of ['ipv6-switch', 'ipv6-state-text', 'ipv6-status', 'ipv6-badge', 'ipv6-badge-text', 'toast-region']) {
    byId[id] = new El(id === 'ipv6-switch' ? 'button' : (id === 'ipv6-badge' ? 'span' : 'p'));
  }
  byId['ipv6-badge'].className = 'chip is-muted';

  const document = {
    readyState: 'complete',
    body: new El('body'),
    createElement: (tag) => new El(tag),
    createElementNS: (ns, tag) => new El(tag),
    addEventListener: () => {},
    getElementById: (id) => byId[id] || null,
  };

  const calls = [];
  const redirects = [];
  let failNext = null;
  let serverEnabled = false;

  const fetchMock = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (failNext && failNext.method === method) {
      const f = failNext; failNext = null;
      return { status: f.status, ok: false, json: async () => f.body };
    }
    if (method === 'GET') {
      return { status: 200, ok: true, json: async () => ({ ok: true, enabled: serverEnabled }) };
    }
    if (method === 'POST') {
      serverEnabled = body && body.enabled === true;
      return { status: 200, ok: true, json: async () => ({ ok: true, enabled: serverEnabled }) };
    }
    return { status: 405, ok: false, json: async () => ({ ok: false, error: 'method' }) };
  };

  const win = {
    document,
    location: { replace: (u) => { redirects.push(u); } },
    fetch: fetchMock,
    setTimeout: () => 0,
    clearTimeout: () => {},
    JSON, String, Array, Error, Object, Promise, Date, Number, Math,
  };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(code, ctx);

  const flush = () => new Promise((r) => setTimeout(r, 0));
  await flush();

  const sw = byId['ipv6-switch'];
  const stateText = byId['ipv6-state-text'];
  const status = byId['ipv6-status'];
  const badge = byId['ipv6-badge-text'];
  const chip = byId['ipv6-badge'];
  const toastText = () => byId['toast-region'].textContent;

  check('B1 初始化即 GET /api/ipv6', calls.length === 1 && calls[0].method === 'GET' && calls[0].url === '/api/ipv6', JSON.stringify(calls));
  check('B2 读取后开关可用且关闭态', sw.getAttribute('aria-checked') === 'false' && sw.disabled === false, JSON.stringify(sw.attrs));
  check('B3 关闭态文案', stateText.textContent === '已关闭 · 仅 IPv4', stateText.textContent);
  check('B4 关闭态徽标', badge.textContent === '已关闭' && /is-muted/.test(chip.className), badge.textContent + ' | ' + chip.className);
  check('B5 状态栏清空', status.textContent === '', status.textContent);

  // 点击打开
  {
    sw.dispatch('click');
    await flush();
    const post = calls[calls.length - 1];
    check('B6 点击开关 POST {enabled:true}', post.method === 'POST' && post.body.enabled === true, JSON.stringify(post));
    check('B7 开启态渲染', sw.getAttribute('aria-checked') === 'true' && stateText.textContent === '已开启 · 订阅节点带 IPv6 地址', stateText.textContent);
    check('B8 开启态徽标与 chip', badge.textContent === '已开启' && /is-accent/.test(chip.className), badge.textContent + ' | ' + chip.className);
    check('B9 状态栏提示已开启并生效于重新拉取', status.textContent.includes('隧道内 IPv6 已开启'), status.textContent);
    const lastToast = byId['toast-region'].children.slice(-1)[0];
    check('B10 toast 提示 is-ok', !!lastToast && /is-ok/.test(lastToast.className) && lastToast.textContent.includes('隧道内 IPv6 已开启'), lastToast ? lastToast.className + ' | ' + lastToast.textContent : 'no toast');
  }

  // 再点击关闭
  {
    sw.dispatch('click');
    await flush();
    const post = calls[calls.length - 1];
    check('B11 再点击 POST {enabled:false}', post.method === 'POST' && post.body.enabled === false, JSON.stringify(post));
    check('B12 关闭态恢复', sw.getAttribute('aria-checked') === 'false' && stateText.textContent === '已关闭 · 仅 IPv4' && badge.textContent === '已关闭');
    check('B13 状态栏提示已关闭', status.textContent.includes('隧道内 IPv6 已关闭'), status.textContent);
  }

  // 服务端 400
  {
    const before = stateText.textContent;
    failNext = { method: 'POST', status: 400, body: { ok: false, error: '请求体必须是 { enabled: true | false }' } };
    sw.dispatch('click');
    await flush();
    check('B14 服务端报错时状态栏显示错误', status.textContent.includes('请求体必须是') && /err/.test(status.className), status.textContent + ' | ' + status.className);
    check('B15 报错 toast 带 is-err', /is-err/.test(byId['toast-region'].children.slice(-1)[0].className));
    check('B16 报错后开关状态不变', stateText.textContent === before && sw.getAttribute('aria-checked') === 'false' && sw.disabled === false, stateText.textContent);
  }

  // 401 跳转
  {
    failNext = { method: 'POST', status: 401, body: { ok: false, error: '未授权' } };
    sw.dispatch('click');
    await flush();
    check('B17 401 时跳转到 "/"（隐藏前缀改写后为入口）', redirects.length === 1 && redirects[0] === '/', JSON.stringify(redirects));
    check('B18 401 后状态栏提示登录过期', status.textContent.includes('登录已过期'), status.textContent);
    check('B19 401 后开关恢复可用（不卡在 busy）', sw.disabled === false);
  }

  // 源码约定
  check('B20 源码含 API 常量（供隐藏前缀改写）', code.includes('var API = "/api/ipv6";'));
  check('B21 源码含 401 跳转（供隐藏前缀改写）', code.includes('location.replace("/")'));
  check('B22 源码为 ES5（无 let/const/箭头函数）', !/\b(let|const)\s/.test(code) && !/=>/.test(code));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll IPv6 toggle checks passed.');
