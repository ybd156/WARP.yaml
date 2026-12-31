#!/usr/bin/env node
// 主订阅有效期测试：/api/subs 主订阅 expiresAt 读写、/sub 到期 404、续期恢复、重置链接保留有效期、
// 面板 admin/subs.js 的快捷有效期按钮（30 / 180 / 360 天）。
// 用法：node scripts/test-main-expiry.mjs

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-mainsub-expiry-test-'));
  const tmpWorker = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(tmpWorker, fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/^import\s*\{\s*connect\s*\}\s*from\s*["']cloudflare:sockets["'];?\s*$/m, 'const connect = () => { throw new Error("cloudflare:sockets is unavailable in Node tests"); };'));

  const realFetch = globalThis.fetch;
  const REG_HOSTS = [
    'https://api-cloudflareclient-com.cmliussss.net',
    'https://api-cloudflareclient-com.cmliussss.com',
    'https://g-api-cloudflareclient-com.090227.xyz',
    'https://f-api-cloudflareclient-com.090227.xyz',
  ];
  const regDevices = new Map();
  let regSeq = 0;
  const REG_SPKI = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60);
  function regStub(u, init) {
    if (!REG_HOSTS.some((h) => u.startsWith(h + '/'))) return null;
    const method = String((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    const pathPart = u.replace(/^https:\/\/[^/]+(\/v[0-9a-z]+)?/, '');
    const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && pathPart === '/reg') {
      regSeq += 1;
      const id = 'dev-' + regSeq;
      const dev = { id, token: 'tok-' + regSeq, deleted: false };
      regDevices.set(id, dev);
      return jsonRes({
        id, token: dev.token, warp_enabled: true, key_type: body && body.key_type, tunnel_type: body && body.tunnel_type,
        config: {
          peers: [{ public_key: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', endpoint: { v4: '162.159.198.2:443', ports: [443, 500] } }],
          interface: { addresses: { v4: '172.16.0.3', v6: '' } },
        },
      });
    }
    const pm = pathPart.match(/^\/reg\/([^/?#]+)$/);
    if (pm) {
      const dev = regDevices.get(pm[1]);
      if (!dev || dev.deleted) return new Response('not found', { status: 404 });
      if (method === 'PATCH') {
        if (body && body.key_type === 'secp256r1') {
          return jsonRes({
            id: dev.id, key_type: body.key_type, tunnel_type: body.tunnel_type,
            config: {
              peers: [{ public_key: REG_SPKI, endpoint: { v4: '162.159.198.2:443', ports: [443, 500] } }],
              interface: { addresses: { v4: '172.16.0.3', v6: '' } },
            },
          });
        }
        return jsonRes({ id: dev.id, warp_enabled: true });
      }
      if (method === 'DELETE') { dev.deleted = true; return new Response(null, { status: 204 }); }
    }
    return new Response('bad', { status: 400 });
  }
  globalThis.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : input.url;
    if (u === 'https://raw.githubusercontent.com/cmliu/cmliu/refs/heads/main/json/warp-reg-proxies.json') return new Response('offline', { status: 503 }); // 强制使用本地 REG_PROXIES，走下方测试桩
    const regRes = regStub(u, init);
    if (regRes) return regRes;
    const hit = RAW_PREFIXES.find((p) => u.startsWith(p + '/'));
    if (hit) {
      const rel = u.slice(hit.length + 1).split('?')[0];
      const p = path.join(adminDir, decodeURIComponent(rel));
      if (!p.startsWith(adminDir) || !fs.existsSync(p)) return new Response('nf', { status: 404 });
      const ext = path.extname(p).slice(1).toLowerCase();
      const ct = ext === 'html' ? 'text/html; charset=utf-8'
        : ext === 'js' ? 'application/javascript; charset=utf-8'
        : ext === 'css' ? 'text/css; charset=utf-8' : 'application/octet-stream';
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
  const wgPriv = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255)).toString('base64');
  store.set('warp:wg:v1', JSON.stringify({
    deviceId: 'wg-dev', privateKey: wgPriv, publicKey: 'pub',
    serverPublicKey: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', addressV4: '172.16.0.2', addressV6: '',
  }));
  store.set('warp:masque:v1', JSON.stringify({
    deviceId: 'mq-dev', privateKey: 'MHcCAQEE' + Buffer.alloc(120, 9).toString('base64').replace(/=+$/, ''),
    publicKey: REG_SPKI, addressV4: '172.16.0.2', addressV6: '', serverV4: '162.159.198.2',
  }));
  store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: [] }));

  const HOST = 'example.com';
  const UA = 'TestAgent/1.0';
  const BASE = '/warp-panel-7f3c9a2e';
  const env = { ADMIN: 's3cret-pass', KV };
  const DAY = 86400000;

  async function call(pathname, { method = 'GET', cookie = '', body } = {}) {
    const h = { 'user-agent': UA };
    if (cookie) h.cookie = cookie;
    if (body !== undefined) h['content-type'] = 'application/json';
    const req = new Request(`https://${HOST}${pathname}`, {
      method, headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return await worker.fetch(req, env);
  }
  const cookie = ((await call(`${BASE}/api/login`, { method: 'POST', body: { password: 's3cret-pass' } })).headers.get('set-cookie') || '').split(';')[0];

  let mainToken = '';
  {
    const b = await (await call(`${BASE}/api/subs`, { cookie })).json();
    mainToken = b.main && b.main.token;
    check('M1 GET /api/subs 主订阅默认永久有效', b.ok === true && !!mainToken && b.main.expiresAt === 0 && b.main.expired === false, JSON.stringify(b.main));
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresInDays: 30 } });
    const b = await r.json().catch(() => ({}));
    const at = b.main && b.main.expiresAt;
    const delta = at - Date.now();
    check('M2 PATCH 主订阅 expiresInDays=30', r.status === 200 && b.ok === true && b.main.expired === false && Math.abs(delta - 30 * DAY) < 5000, JSON.stringify(b));
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    check('M2b 有效期已持久化到 GET', g.main.expiresAt === at, JSON.stringify(g.main));
    const raw = JSON.parse(store.get('sub:mainExpiry:v1') || '{}');
    check('M2c KV sub:mainExpiry:v1 写入 expiresAt', raw.expiresAt === at, store.get('sub:mainExpiry:v1'));
  }
  {
    const r = await call(`/sub?token=${mainToken}`);
    check('M3 有效期内 /sub 正常 200', r.status === 200, `got ${r.status}`);
  }
  {
    const at = Date.now() + 180 * DAY;
    const r = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: at } });
    const b = await r.json().catch(() => ({}));
    check('M4 PATCH 主订阅 expiresAt 毫秒时间戳', r.status === 200 && b.ok === true && b.main.expiresAt === at, JSON.stringify(b));
  }
  {
    const r1 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, name: 'x' } });
    const r2 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, newToken: 'abcdef123456' } });
    const r3 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken } });
    check('M5 主订阅 PATCH 拒绝 name / newToken / 空修改', r1.status === 400 && r2.status === 400 && r3.status === 400, `got ${r1.status}/${r2.status}/${r3.status}`);
  }
  {
    const r1 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: Date.now() - 1000 } });
    const r2 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresInDays: 4000 } });
    const r3 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: -1 } });
    check('M6 主订阅非法有效期 -> 400', r1.status === 400 && r2.status === 400 && r3.status === 400, `got ${r1.status}/${r2.status}/${r3.status}`);
  }
  {
    const extra = (await (await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '附加' } })).json()).sub;
    store.set('sub:mainExpiry:v1', JSON.stringify({ expiresAt: Date.now() - 1000, updatedAt: Date.now() }));
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    check('M7 过期后 GET 标 expired=true', g.main.expired === true && g.main.expiresAt > 0, JSON.stringify(g.main));
    const r1 = await call(`/sub?token=${mainToken}`);
    check('M7b 主订阅过期后 /sub -> 404', r1.status === 404, `got ${r1.status}`);
    const r2 = await call(`/sub?token=${extra.token}`);
    check('M7c 主订阅过期不影响附加订阅', r2.status === 200, `got ${r2.status}`);
    const renewAt = Date.now() + 360 * DAY;
    const r3 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: renewAt } });
    const b3 = await r3.json().catch(() => ({}));
    check('M7d 续期成功且 expired 复位', r3.status === 200 && b3.main && b3.main.expired === false && b3.main.expiresAt === renewAt, JSON.stringify(b3));
    const r4 = await call(`/sub?token=${mainToken}`);
    check('M7e 续期后 /sub 恢复 200', r4.status === 200, `got ${r4.status}`);
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: 0 } });
    const b = await r.json().catch(() => ({}));
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    check('M8 expiresAt=0 恢复永久有效', r.status === 200 && b.main.expiresAt === 0 && g.main.expiresAt === 0 && g.main.expired === false, JSON.stringify(b));
  }
  {
    const at = Date.now() + 90 * DAY;
    await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: at } });
    const reset = await call(`${BASE}/api/subtoken/reset`, { method: 'POST', cookie, body: {} });
    const rb = await reset.json().catch(() => ({}));
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    check('M9 重置主订阅链接保留有效期', reset.status === 200 && !!rb.token && rb.token !== mainToken && g.main.token === rb.token && g.main.expiresAt === at, JSON.stringify({ status: reset.status, g: g.main }));
    const r = await call(`/sub?token=${rb.token}`);
    check('M9b 重置后的新 token 仍可拉取', r.status === 200, `got ${r.status}`);
    mainToken = rb.token;
  }
  {
    const fixed = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body: { token: 'my-fixed-token-01' } });
    const fb = await fixed.json().catch(() => ({}));
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    check('M10 固定主订阅 token 保留有效期', fixed.status === 200 && fb.ok === true && g.main.token === 'my-fixed-token-01' && g.main.expiresAt > 0, JSON.stringify({ status: fixed.status, fb, g: g.main }));
  }
  {
    const d = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: 'my-fixed-token-01' } });
    check('M11 DELETE 主订阅仍拒绝', d.status === 400, `got ${d.status}`);
  }
}

/* ============================ B) 面板脚本 ============================ */
{
  const src = fs.readFileSync(path.join(root, 'scripts', 'admin-subs.js'), 'utf8');
  check('B1 面板含 30/180/360 天快捷选项', /EXPIRY_QUICK_DAYS\s*=\s*\[30,\s*180,\s*360\]/.test(src));
  check('B2 面板含主订阅有效期保存函数', src.includes('function saveMainExpiry(') && src.includes('function setMainExpiry('));
  check('B3 主订阅渲染含有效期输入与快捷按钮', /function renderMain\(\)[\s\S]*?subs-expires[\s\S]*?quickExpiryRow\(expInput/.test(src));
  check('B4 附加订阅渲染含快捷按钮', /function renderExtra\(rec\)[\s\S]*?quickExpiryRow\(expInput/.test(src));
  check('B5 新建订阅表单含快捷按钮', /function buildSkeleton\(\)[\s\S]*?quickExpiryRow\(expires, null\)/.test(src));
  check('B6 admin/subs.js 与源文件一致', fs.readFileSync(path.join(root, 'admin', 'subs.js'), 'utf8') === src);
  const html = fs.readFileSync(path.join(root, 'admin', 'index.html'), 'utf8');
  check('B7 面板样式含快捷按钮样式', html.includes('.panel-subs .subs-quick-row'));
  check('B8 多订阅说明提到主订阅可设失效时间', html.includes('可设置失效时间'));
}

/* ============================ C) 面板脚本行为（mini DOM） ============================ */
{
  const code = fs.readFileSync(path.join(root, 'scripts', 'admin-subs.js'), 'utf8');
  const DAY = 86400000;
  class El {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.listeners = {};
      this._text = '';
      this.className = '';
      this.hidden = false;
      this.style = {};
      this.value = '';
      this.type = '';
      this.title = '';
      this.placeholder = '';
      this.maxLength = 0;
      this.readOnly = false;
      this.disabled = false;
      this.id = '';
    }
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
    setAttribute(k, v) { this[k] = v; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatch(ev) { const event = { type: ev, target: this }; for (const fn of this.listeners[ev] || []) fn(event); }
    focus() {}
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
  }
  const byId = {};
  for (const id of ['subs-body', 'subs-status', 'subs-badge-text']) byId[id] = new El(id === 'subs-body' ? 'div' : 'span');
  const document = {
    readyState: 'complete',
    body: new El('body'),
    createElement: (tag) => new El(tag),
    addEventListener: () => {},
    getElementById(id) {
      if (byId[id]) return byId[id];
      const find = (n) => { if (n.id === id) return n; for (const c of n.children) { const h = find(c); if (h) return h; } return null; };
      return find(document.body);
    },
  };
  const calls = [];
  let mainExpiry = 0;
  let mainExpired = false;
  const fetchMock = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (method === 'GET') return { status: 200, ok: true, json: async () => ({ ok: true, main: { token: 'main1234', subUrl: 'https://w.example/sub?token=main1234', expiresAt: mainExpiry, expired: mainExpired }, extras: [], max: 20, nameMax: 24 }) };
    if (method === 'PATCH') {
      mainExpiry = body.expiresAt || 0;
      mainExpired = mainExpiry > 0 && Date.now() >= mainExpiry;
      return { status: 200, ok: true, json: async () => ({ ok: true, main: { token: 'main1234', subUrl: 'https://w.example/sub?token=main1234', expiresAt: mainExpiry, expired: mainExpired }, extras: [] }) };
    }
    return { status: 405, ok: false, json: async () => ({ ok: false, error: 'method' }) };
  };
  const win = {
    document,
    location: { replace: () => {} },
    fetch: fetchMock,
    navigator: { clipboard: { writeText: async () => {} } },
    JSON, String, Array, Error, Object, Promise, Date, Number, Math, isNaN, parseInt, parseFloat, RegExp,
  };
  win.window = win;
  win.globalThis = win;
  vm.runInContext(code, vm.createContext(win));
  const flush = () => new Promise((r) => setTimeout(r, 0));
  await flush();
  const all = (rootEl, pred, out = []) => { if (pred(rootEl)) out.push(rootEl); for (const c of rootEl.children) all(c, pred, out); return out; };
  const body = byId['subs-body'];
  const mainRow = () => all(body, (e) => /(^|\s)subs-row(\s|$)/.test(e.className) && /subs-main/.test(e.className))[0];
  const quickBtns = () => all(mainRow(), (e) => e.tagName === 'BUTTON' && /^\d+ 天$/.test(e.textContent));
  const clickDays = async (days) => {
    const btn = quickBtns().find((b) => b.textContent === `${days} 天`);
    btn.dispatch('click');
    await flush();
    await flush();
  };

  check('C1 主订阅行渲染 30/180/360 天快捷按钮', quickBtns().map((b) => b.textContent).join(',') === '30 天,180 天,360 天', quickBtns().map((b) => b.textContent).join(','));
  {
    const before = Date.now();
    await clickDays(30);
    const patch = calls[calls.length - 1];
    const expect = before + 30 * DAY;
    check('C2 点主订阅「30 天」发送 PATCH {token,expiresAt≈now+30d}', patch.method === 'PATCH' && patch.body.token === 'main1234' && Math.abs(patch.body.expiresAt - expect) < 15000, JSON.stringify(patch));
    check('C3 状态栏提示主订阅已设置失效时间', byId['subs-status'].textContent.includes('主订阅已设置失效时间'), byId['subs-status'].textContent);
    const expInput = all(mainRow(), (e) => /subs-expires/.test(e.className))[0];
    check('C4 主订阅失效输入框回填本地时间且行内显示有效期', !!expInput && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(expInput.value) && mainRow().textContent.includes('有效期至'), expInput && expInput.value);
    check('C5 主订阅行未标已过期且快捷按钮保留', !mainRow().textContent.includes('已过期') && quickBtns().length === 3 && mainRow().textContent.includes('续期后原链接恢复可用'), mainRow().textContent);
  }
  {
    const before = Date.now();
    await clickDays(360);
    const patch = calls[calls.length - 1];
    const expect = before + 360 * DAY;
    check('C6 点主订阅「360 天」发送 PATCH expiresAt≈now+360d', patch.method === 'PATCH' && Math.abs(patch.body.expiresAt - expect) < 15000, JSON.stringify(patch));
  }
  {
    mainExpired = true;
    mainExpiry = Date.now() - 1000;
    await clickDays(180);
    check('C7 已过期主订阅点「180 天」续期并复位 expired', calls[calls.length - 1].method === 'PATCH' && mainExpired === false && mainExpiry > Date.now(), JSON.stringify({ mainExpiry, mainExpired }));
    check('C8 续期后行内不再显示已过期', !mainRow().textContent.includes('已过期'), mainRow().textContent);
  }
  {
    const expInput = all(mainRow(), (e) => /subs-expires/.test(e.className))[0];
    expInput.value = '';
    const saveBtn = all(mainRow(), (e) => e.tagName === 'BUTTON' && e.textContent.includes('保存失效时间'))[0];
    saveBtn.dispatch('click');
    await flush();
    await flush();
    const patch = calls[calls.length - 1];
    check('C9 清空输入点「保存失效时间」发送 expiresAt=0（永久）', patch.method === 'PATCH' && patch.body.expiresAt === 0 && patch.body.token === 'main1234', JSON.stringify(patch));
    check('C10 永久有效后状态栏提示', byId['subs-status'].textContent.includes('永久有效'), byId['subs-status'].textContent);
  }
}

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll main-sub expiry checks passed.');
