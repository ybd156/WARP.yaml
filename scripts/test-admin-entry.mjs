#!/usr/bin/env node
// 隐藏后台入口的行为测试：用本地 admin/ 静态资源模拟上游 raw，导入 _worker.js 跑路由断言。
// 用法：node scripts/test-admin-entry.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const adminDir = path.join(root, 'admin');
// 上游 raw 与本仓库 raw 都映射到本地 admin/（DEFAULT_RAW_BASE 已指向本仓库）
const RAW_PREFIXES = [
  'https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin',
  'https://raw.githubusercontent.com/ybd156/WARP.yaml/refs/heads/main/admin',
];

// 1) 准备临时 .mjs 副本（_worker.js 是 ESM，但仓库没有 package.json type=module）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-admin-test-'));
const tmpWorker = path.join(tmpDir, 'worker.mjs');
fs.writeFileSync(tmpWorker, fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/^import\s*\{\s*connect\s*\}\s*from\s*["']cloudflare:sockets["'];?\s*$/m, 'const connect = () => { throw new Error("cloudflare:sockets is unavailable in Node tests"); };'));

// 2) 模拟 raw：命中 raw 前缀就从本地 admin/ 读文件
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

// 3) 内存 KV 桩
const store = new Map();
const KV = {
  async get(k) { return store.has(k) ? store.get(k) : null; },
  async put(k, v) { store.set(k, String(v)); },
  async delete(k) { store.delete(k); },
  async list() { return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true }; },
};

const HOST = 'example.com';
const UA = 'TestAgent/1.0';
const BASE = '/warp-panel-7f3c9a2e';
const env = { ADMIN: 's3cret-pass', KV };

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log(`[ok] ${name}`); }
  else { failures += 1; console.error(`[FAIL] ${name} ${extra}`); }
}

async function call(pathname, { method = 'GET', cookie = '', body, headers = {}, e = env } = {}) {
  const h = { 'user-agent': UA, ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  const req = new Request(`https://${HOST}${pathname}`, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return await worker.fetch(req, e);
}

// ---- 旧入口必须 404 ----
for (const p of ['/', '/index.html', '/admin', '/admin/', '/admin/app.js', '/admin/login.html', '/api', '/api/status', '/api/stats', '/api/login']) {
  const r = await call(p);
  check(`legacy ${p} -> 404`, r.status === 404, `got ${r.status}`);
}

// ---- 隐藏入口：未登录是登录页，且页面内路径已改写 ----
{
  const r = await call(BASE);
  const body = await r.text();
  check(`hidden ${BASE} -> 200`, r.status === 200, `got ${r.status}`);
  check('login page rewrites /api/login', body.includes(`"${BASE}/api/login"`) && !body.includes('fetch("/api/login"'));
  check('login page rewrites /admin/ redirect', body.includes(`location.replace("${BASE}/admin/")`));
  check('login page brand href rewritten', body.includes(`href="${BASE}"`));
}

// ---- 未登录访问隐藏 API / 资源 ----
{
  const r1 = await call(`${BASE}/api/status`);
  check('hidden api without auth -> 401', r1.status === 401, `got ${r1.status}`);
  const r2 = await call(`${BASE}/admin/app.js`);
  check('hidden asset without auth -> 401', r2.status === 401, `got ${r2.status}`);
  const r3 = await call(`${BASE}/admin/`, { headers: { accept: 'text/html' } });
  check('hidden panel without auth redirects to login', r3.status === 302 && r3.headers.get('location') === BASE, `got ${r3.status} ${r3.headers.get('location')}`);
}

// ---- 登录 ----
let cookie = '';
{
  const bad = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 'wrong' } });
  check('wrong password -> 401', bad.status === 401, `got ${bad.status}`);
  const good = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 's3cret-pass' } });
  const sc = good.headers.get('set-cookie') || '';
  check('login -> 200 + cookie', good.status === 200 && sc.includes('warp_auth='), `got ${good.status} sc=${sc}`);
  cookie = sc.split(';')[0];
}

// ---- 登录后：面板 + 静态资源 + API 全部在隐藏前缀下工作，旧前缀依旧 404 ----
{
  const idx = await call(`${BASE}/`, { cookie });
  const idxBody = await idx.text();
  check('panel index -> 200', idx.status === 200, `got ${idx.status}`);
  check('index references hidden css/js', idxBody.includes(`href="${BASE}/admin/app.css"`) && idxBody.includes(`src="${BASE}/admin/app.js"`));

  const js = await call(`${BASE}/admin/app.js`, { cookie });
  const jsBody = await js.text();
  check('app.js -> 200', js.status === 200, `got ${js.status}`);
  check('app.js api paths rewritten', jsBody.includes(`"${BASE}/api/keys"`) && jsBody.includes(`"${BASE}/api/status"`));
  check('app.js logout redirect rewritten', jsBody.includes(`location.replace("${BASE}")`));

  const css = await call(`${BASE}/admin/app.css`, { cookie });
  check('app.css -> 200', css.status === 200, `got ${css.status}`);

  const rulesJs = await call(`${BASE}/admin/rules.js`, { cookie });
  const rulesJsBody = await rulesJs.text();
  check('rules.js -> 200', rulesJs.status === 200, `got ${rulesJs.status}`);
  check('rules.js api path rewritten', rulesJsBody.includes(`"${BASE}/api/rules"`) && !rulesJsBody.includes('"/api/rules"'));
  check('rules.js 401 redirect rewritten', rulesJsBody.includes(`location.replace("${BASE}")`));

  const idxPanel = await call(`${BASE}/`, { cookie });
  const idxPanelBody = await idxPanel.text();
  check('panel index includes rules panel + script', idxPanelBody.includes('id="rules-body"') && idxPanelBody.includes(`src="${BASE}/admin/rules.js"`));

  const st = await call(`${BASE}/api/status`, { cookie });
  const stBody = await st.json().catch(() => ({}));
  check('hidden api/status with auth -> 200 ok', st.status === 200 && stBody.ok === true, `got ${st.status}`);

  const keys = await call(`${BASE}/api/keys`, { cookie });
  const keysBody = await keys.json().catch(() => ({}));
  check('hidden api/keys with auth -> 200 ok', keys.status === 200 && keysBody.ok === true, `got ${keys.status}`);

  // ---- 链式节点 API（上游已有处理器，必须挂到隐藏前缀路由下）----
  {
    const unauth = await call(`${BASE}/api/chain`);
    check('api/chain without auth -> 401', unauth.status === 401, `got ${unauth.status}`);

    const list = await call(`${BASE}/api/chain`, { cookie });
    const listBody = await list.json().catch(() => ({}));
    check('hidden api/chain GET -> 200 ok []', list.status === 200 && listBody.ok === true && Array.isArray(listBody.nodes) && listBody.nodes.length === 0, `got ${list.status} ${JSON.stringify(listBody)}`);

    const badMethod = await call(`${BASE}/api/chain`, { method: 'PUT', cookie });
    check('hidden api/chain PUT -> 405', badMethod.status === 405, `got ${badMethod.status}`);

    const badCheckMethod = await call(`${BASE}/api/check`, { cookie });
    check('hidden api/check GET -> 405', badCheckMethod.status === 405, `got ${badCheckMethod.status}`);

    const badCheck = await call(`${BASE}/api/check`, { method: 'POST', cookie, body: { protocol: 'socks5' } });
    const badCheckBody = await badCheck.json().catch(() => ({}));
    check('hidden api/check invalid -> 400', badCheck.status === 400 && badCheckBody.ok === false, `got ${badCheck.status} ${JSON.stringify(badCheckBody)}`);
  }

  // ---- 自定义规则 API ----
  {
    const g0 = await call(`${BASE}/api/rules`, { cookie });
    const g0Body = await g0.json().catch(() => ({}));
    check('api/rules GET empty -> 200 []', g0.status === 200 && g0Body.ok === true && Array.isArray(g0Body.rules) && g0Body.rules.length === 0, `got ${g0.status}`);

    const unauth = await call(`${BASE}/api/rules`);
    check('api/rules without auth -> 401', unauth.status === 401, `got ${unauth.status}`);

    const bad1 = await call(`${BASE}/api/rules`, { method: 'POST', cookie, body: { rules: 'nope' } });
    check('api/rules POST non-array -> 400', bad1.status === 400, `got ${bad1.status}`);

    const bad2 = await call(`${BASE}/api/rules`, { method: 'POST', cookie, body: { rules: ['GEOSITE,openai,🏠 落地家宽', 'BADTYPE,x,DIRECT', 'DOMAIN,example.com'] } });
    const bad2Body = await bad2.json().catch(() => ({}));
    check('api/rules POST invalid -> 400 with detail', bad2.status === 400 && bad2Body.ok === false && Array.isArray(bad2Body.invalid) && bad2Body.invalid.length === 2 && bad2Body.invalid[0].index === 2, `got ${bad2.status} ${JSON.stringify(bad2Body)}`);

    const good = await call(`${BASE}/api/rules`, { method: 'POST', cookie, body: { rules: [
      'geosite,openai,🏠 落地家宽',
      'GEOSITE,openai,🏠 落地家宽',
      'GEOIP,US,🚀 节点选择,no-resolve',
      'IP-CIDR,1.2.3.0/24,DIRECT',
      'MATCH,🚀 节点选择',
      '# 这是一条注释',
    ] } });
    const goodBody = await good.json().catch(() => ({}));
    check('api/rules POST valid -> 200 normalized+deduped', good.status === 200 && goodBody.ok === true && Array.isArray(goodBody.rules) && goodBody.rules.length === 5 && goodBody.rules[0] === 'GEOSITE,openai,🏠 落地家宽' && goodBody.rules[1] === 'GEOIP,US,🚀 节点选择,no-resolve', `got ${good.status} ${JSON.stringify(goodBody)}`);

    const g1 = await call(`${BASE}/api/rules`, { cookie });
    const g1Body = await g1.json().catch(() => ({}));
    check('api/rules GET persisted', g1.status === 200 && JSON.stringify(g1Body.rules) === JSON.stringify(goodBody.rules), JSON.stringify(g1Body));

    const put = await call(`${BASE}/api/rules`, { method: 'PUT', cookie });
    check('api/rules PUT -> 405', put.status === 405, `got ${put.status}`);

    const clr = await call(`${BASE}/api/rules`, { method: 'POST', cookie, body: { rules: [] } });
    const clrBody = await clr.json().catch(() => ({}));
    check('api/rules POST empty -> 200 []', clr.status === 200 && clrBody.ok === true && clrBody.rules.length === 0, `got ${clr.status}`);
  }

  const stats = await call(`${BASE}/api/stats`, { cookie });
  const statsBody = await stats.json().catch(() => ({}));
  check('hidden api/stats -> 200 ok', stats.status === 200 && statsBody.ok === true, `got ${stats.status}`);

  // 旧前缀在已登录状态下也不能用
  for (const p of ['/', '/admin/', '/admin/app.js', '/api/status', '/api/keys']) {
    const r = await call(p, { cookie });
    check(`legacy ${p} with auth still 404`, r.status === 404, `got ${r.status}`);
  }

  const out = await call(`${BASE}/api/logout`, { method: 'POST', cookie });
  check('hidden logout -> 200', out.status === 200, `got ${out.status}`);
}

// ---- 公开路由保留：/sub（无 token 时 404）与 /stats ----
{
  const sub = await call('/sub');
  check('/sub still reachable (no token -> 404)', sub.status === 404, `got ${sub.status}`);
  const stats = await call('/stats');
  const b = await stats.json().catch(() => ({}));
  check('/stats still public 200', stats.status === 200 && b.ok === true, `got ${stats.status}`);
}

// ---- ADMIN_PATH 环境变量可自定义入口 ----
{
  const e2 = { ...env, ADMIN_PATH: '/my-secret-xyz' };
  const r1 = await call(BASE, { e: e2 });
  check('ADMIN_PATH override: default hidden path -> 404', r1.status === 404, `got ${r1.status}`);
  const r2 = await call('/my-secret-xyz', { e: e2 });
  check('ADMIN_PATH override: /my-secret-xyz -> 200', r2.status === 200, `got ${r2.status}`);
  const r3 = await call('/my-secret-xyz/api/status', { e: e2 });
  check('ADMIN_PATH override: api without auth -> 401', r3.status === 401, `got ${r3.status}`);
}

fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll hidden-admin checks passed.');
