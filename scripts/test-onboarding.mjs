#!/usr/bin/env node
// 首次部署引导（onboarding）行为测试：用本地 admin/ 模拟上游 raw，导入 _worker.js 跑路由断言。
// 用法：node scripts/test-onboarding.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const adminDir = path.join(root, 'admin');
const RAW_PREFIXES = [
  'https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin',
  'https://raw.githubusercontent.com/ybd156/WARP.yaml/refs/heads/main/admin',
];

// 1) 临时 .mjs 副本（_worker.js 是 ESM，仓库没有 package.json type=module）
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-onboarding-test-'));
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

// 3) 内存 KV 桩（每个场景独立一份）
function makeKV() {
  const store = new Map();
  return {
    store,
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async put(k, v) { store.set(k, String(v)); },
    async delete(k) { store.delete(k); },
    async list() { return { keys: [...store.keys()].map((name) => ({ name })), list_complete: true }; },
  };
}

const HOST = 'example.com';
const UA = 'TestAgent/1.0';
const BASE = '/warp-panel-7f3c9a2e';

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log(`[ok] ${name}`); }
  else { failures += 1; console.error(`[FAIL] ${name} ${extra}`); }
}

async function call(pathname, { method = 'GET', cookie = '', body, headers = {}, e } = {}) {
  const h = { 'user-agent': UA, ...headers };
  if (cookie) h.cookie = cookie;
  if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
  const req = new Request(`https://${HOST}${pathname}`, {
    method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return await worker.fetch(req, e);
}

/* ============================ 场景 A：首次部署（无 ADMIN、空 KV） ============================ */
{
  const KV = makeKV();
  const env = { KV };

  const home = await call('/', { e: env });
  const homeBody = await home.text();
  check('first run GET / -> 200 setup page', home.status === 200 && homeBody.includes('setup-form') && homeBody.includes('初始化'), `got ${home.status}`);
  check('setup page has username/password/path fields', homeBody.includes('id="setup-user"') && homeBody.includes('id="setup-pass"') && homeBody.includes('id="setup-path"') && homeBody.includes('id="setup-random"'));
  check('setup page prefills random entry path', /value="warp-panel-[0-9a-f]{16}"/.test(homeBody), 'no prefilled path');
  check('setup page is noindex', homeBody.includes('noindex'));

  const setupPage = await call('/setup', { e: env });
  check('first run GET /setup -> 200 setup page', setupPage.status === 200);

  for (const p of ['/admin', '/admin/', '/api/status', '/api/login']) {
    const r = await call(p, { e: env });
    check(`first run ${p} -> 404`, r.status === 404, `got ${r.status}`);
  }
  const idx = await call('/index.html', { e: env });
  const idxBody = await idx.text();
  check('first run /index.html -> 200 setup page', idx.status === 200 && idxBody.includes('setup-form'), `got ${idx.status}`);

  const sub = await call('/sub', { e: env });
  check('first run /sub no token -> 404', sub.status === 404, `got ${sub.status}`);
  const stats = await call('/stats', { e: env });
  const statsBody = await stats.json().catch(() => ({}));
  check('first run /stats still public 200', stats.status === 200 && statsBody.ok === true, `got ${stats.status}`);

  // 校验失败路径
  const bads = [
    [{ username: '', password: 'Passw0rd!x', path: 'good-path' }, 'empty username'],
    [{ username: 'a', password: 'Passw0rd!x', path: 'good-path' }, 'short username'],
    [{ username: 'admin', password: 'short', path: 'good-path' }, 'short password'],
    [{ username: 'admin', password: 'Passw0rd!x', path: 'api' }, 'reserved path api'],
    [{ username: 'admin', password: 'Passw0rd!x', path: 'sub' }, 'reserved path sub'],
    [{ username: 'admin', password: 'Passw0rd!x', path: 'a b' }, 'path with space'],
    [{ username: 'admin', password: 'Passw0rd!x', path: 'ab' }, 'path too short'],
  ];
  for (const [payload, label] of bads) {
    const r = await call('/setup', { method: 'POST', body: payload, e: env });
    const b = await r.json().catch(() => ({}));
    check(`setup rejects ${label} -> 400`, r.status === 400 && b.ok === false && typeof b.error === 'string', `got ${r.status} ${JSON.stringify(b)}`);
  }
  check('KV still empty after invalid setups', KV.store.size === 0, `keys=${[...KV.store.keys()]}`);

  // 正常初始化（空 path -> 随机生成）
  const ok = await call('/setup', { method: 'POST', body: { username: 'admin', password: 'Passw0rd!x', path: '' }, e: env });
  const okBody = await ok.json().catch(() => ({}));
  const sc = ok.headers.get('set-cookie') || '';
  check('setup success -> 200 ok + entry + cookie', ok.status === 200 && okBody.ok === true && typeof okBody.entry === 'string' && sc.includes('warp_auth='), `got ${ok.status} ${JSON.stringify(okBody)} sc=${sc}`);
  const entryPath = okBody.path || '';
  check('random entry path format', /^warp-panel-[0-9a-f]{16}$/.test(entryPath), `path=${entryPath}`);
  check('entry url uses request origin', okBody.entry === `https://${HOST}/${entryPath}`, `entry=${okBody.entry}`);
  const cookie = sc.split(';')[0];
  check('setup key equals session cookie', okBody.key && cookie === `warp_auth=${okBody.key}`, `key=${okBody.key} cookie=${cookie}`);

  // KV 里存的是加盐哈希，不是明文密码
  const rawCfg = KV.store.get('auth:admin:v1') || '';
  const cfg = JSON.parse(rawCfg || '{}');
  check('KV auth:admin:v1 saved', cfg.v === 1 && cfg.user === 'admin' && cfg.path === entryPath && typeof cfg.salt === 'string' && cfg.salt.length === 32 && typeof cfg.secret === 'string' && cfg.secret.length === 64, rawCfg);
  check('KV does not store plaintext password', !rawCfg.includes('Passw0rd!x'));

  // 初始化完成后：/ 与 /setup 一律 404，隐藏入口可进入
  for (const p of ['/', '/index.html', '/setup', '/admin', '/api/status']) {
    const r = await call(p, { e: env });
    check(`after setup ${p} -> 404`, r.status === 404, `got ${r.status}`);
  }
  const again = await call('/setup', { method: 'POST', body: { username: 'hacker', password: 'Hacker12345', path: 'hacked' }, e: env });
  check('after setup POST /setup -> 404 (cannot overwrite)', again.status === 404, `got ${again.status}`);
  check('KV config unchanged after re-setup attempt', JSON.parse(KV.store.get('auth:admin:v1') || '{}').user === 'admin');

  const entryLogin = await call(`/${entryPath}`, { e: env });
  const entryLoginBody = await entryLogin.text();
  check('entry without cookie -> login page 200', entryLogin.status === 200 && entryLoginBody.includes('login-form'), `got ${entryLogin.status}`);
  check('login page has username field', entryLoginBody.includes('id="username"') && entryLoginBody.includes(`"${'/' + entryPath}/api/login"`), 'missing username or rewritten api');

  const panel = await call(`/${entryPath}`, { cookie, e: env });
  const panelBody = await panel.text();
  check('entry with setup cookie -> panel 200', panel.status === 200 && panelBody.includes('main-content'), `got ${panel.status}`);

  const st = await call(`/${entryPath}/api/status`, { cookie, e: env });
  const stBody = await st.json().catch(() => ({}));
  check('status with cookie -> 200 admin true', st.status === 200 && stBody.ok === true && stBody.admin === true, `got ${st.status} ${JSON.stringify(stBody)}`);

  const subToken = await call(`/${entryPath}/api/subtoken`, { cookie, e: env });
  const subTokenBody = await subToken.json().catch(() => ({}));
  check('subtoken with cookie -> 200 token', subToken.status === 200 && subTokenBody.ok === true && typeof subTokenBody.token === 'string' && subTokenBody.token.length > 0, `got ${subToken.status} ${JSON.stringify(subTokenBody)}`);

  // 退出后：错误账号 / 错误密码 / 正确账号密码
  await call(`/${entryPath}/api/logout`, { method: 'POST', cookie, e: env });
  const badUser = await call(`/${entryPath}/api/login`, { method: 'POST', body: { username: 'root', password: 'Passw0rd!x' }, e: env });
  check('login wrong username -> 401', badUser.status === 401, `got ${badUser.status}`);
  const badPass = await call(`/${entryPath}/api/login`, { method: 'POST', body: { username: 'admin', password: 'WrongPass123' }, e: env });
  check('login wrong password -> 401', badPass.status === 401, `got ${badPass.status}`);
  const noUser = await call(`/${entryPath}/api/login`, { method: 'POST', body: { password: 'Passw0rd!x' }, e: env });
  check('login missing username -> 401', noUser.status === 401, `got ${noUser.status}`);
  const good = await call(`/${entryPath}/api/login`, { method: 'POST', body: { username: 'admin', password: 'Passw0rd!x' }, e: env });
  const goodCookie = (good.headers.get('set-cookie') || '').split(';')[0];
  check('login right creds -> 200 + cookie', good.status === 200 && goodCookie.startsWith('warp_auth='), `got ${good.status}`);
  const panel2 = await call(`/${entryPath}`, { cookie: goodCookie, e: env });
  check('panel with login cookie -> 200', panel2.status === 200, `got ${panel2.status}`);
}

/* ============================ 场景 B：自定义入口路径 ============================ */
{
  const KV = makeKV();
  const env = { KV };
  const ok = await call('/setup', { method: 'POST', body: { username: '张三', password: 'Another#Pass9', path: '/my-secret-panel/' }, e: env });
  const okBody = await ok.json().catch(() => ({}));
  check('custom path setup -> 200', ok.status === 200 && okBody.path === 'my-secret-panel' && okBody.entry === `https://${HOST}/my-secret-panel`, `got ${ok.status} ${JSON.stringify(okBody)}`);
  const r1 = await call('/my-secret-panel', { e: env });
  check('custom path entry -> 200 login page', r1.status === 200, `got ${r1.status}`);
  const r2 = await call(BASE, { e: env });
  check('default hidden path after custom setup -> 404', r2.status === 404, `got ${r2.status}`);
  const cookie = (ok.headers.get('set-cookie') || '').split(';')[0];
  const st = await call('/my-secret-panel/api/status', { cookie, e: env });
  const stBody = await st.json().catch(() => ({}));
  check('custom path status with cookie -> 200', st.status === 200 && stBody.ok === true, `got ${st.status}`);
  const login = await call('/my-secret-panel/api/login', { method: 'POST', body: { username: '张三', password: 'Another#Pass9' }, e: env });
  check('custom path login with CJK username -> 200', login.status === 200, `got ${login.status}`);
}

/* ============================ 场景 C：旧部署（env.ADMIN）行为保持不变 ============================ */
{
  const KV = makeKV();
  const env = { ADMIN: 'legacy-pass', KV };
  const r0 = await call('/', { e: env });
  check('legacy: / -> 404 (no setup page)', r0.status === 404, `got ${r0.status}`);
  const r1 = await call(BASE, { e: env });
  check('legacy: default hidden entry -> 200 login page', r1.status === 200, `got ${r1.status}`);
  const loginNoUser = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 'legacy-pass' }, e: env });
  check('legacy: login with password only -> 200', loginNoUser.status === 200, `got ${loginNoUser.status}`);
  const loginWithUser = await call(`${BASE}/api/login`, { method: 'POST', body: { username: 'whatever', password: 'legacy-pass' }, e: env });
  check('legacy: login ignores username -> 200', loginWithUser.status === 200, `got ${loginWithUser.status}`);
  const wrong = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 'nope' }, e: env });
  check('legacy: wrong password -> 401', wrong.status === 401, `got ${wrong.status}`);
  const kvEmpty = KV.store.get('auth:admin:v1');
  check('legacy: KV onboarding config not created', kvEmpty === undefined);
}

/* ============================ 场景 D：KV 引导配置优先于 env.ADMIN ============================ */
{
  const KV = makeKV();
  const setupEnv = { KV };
  const ok = await call('/setup', { method: 'POST', body: { username: 'admin', password: 'Passw0rd!x', path: 'kv-panel-123' }, e: setupEnv });
  check('precedence: setup ok', ok.status === 200, `got ${ok.status}`);
  const bothEnv = { KV, ADMIN: 'env-admin-pass' };
  const r0 = await call('/', { e: bothEnv });
  check('precedence: / -> 404', r0.status === 404, `got ${r0.status}`);
  const rOld = await call(BASE, { e: bothEnv });
  check('precedence: env default hidden path -> 404', rOld.status === 404, `got ${rOld.status}`);
  const rEntry = await call('/kv-panel-123', { e: bothEnv });
  check('precedence: KV entry -> 200 login page', rEntry.status === 200, `got ${rEntry.status}`);
  const kvLogin = await call('/kv-panel-123/api/login', { method: 'POST', body: { username: 'admin', password: 'Passw0rd!x' }, e: bothEnv });
  check('precedence: KV creds login -> 200', kvLogin.status === 200, `got ${kvLogin.status}`);
  const envLogin = await call('/kv-panel-123/api/login', { method: 'POST', body: { password: 'env-admin-pass' }, e: bothEnv });
  check('precedence: env password no longer works -> 401', envLogin.status === 401, `got ${envLogin.status}`);
}

/* ============================ 场景 E：未绑定 KV ============================ */
{
  const env = {};
  const r = await call('/', { e: env });
  const body = await r.text();
  check('no KV: GET / -> 200 page with KV warning', r.status === 200 && body.includes('未绑定 KV'), `got ${r.status}`);
  const p = await call('/setup', { method: 'POST', body: { username: 'admin', password: 'Passw0rd!x', path: 'good-path' }, e: env });
  check('no KV: POST /setup -> 500', p.status === 500, `got ${p.status}`);
}

fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll onboarding checks passed.');
