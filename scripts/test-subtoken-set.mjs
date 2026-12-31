#!/usr/bin/env node
// 固定订阅 token（自定义主订阅 token）测试：
//   A) _worker.js（临时副本 + 内存 KV）：POST /api/subtoken 设置自定义 token、
//      旧 token 立即 404、新 token 可用、校验失败 400、与附加订阅冲突 409、不改 WARP 凭证；
//   B) admin/index.html 与 admin/app.js：输入框 / 按钮 / 逻辑静态检查。
// 用法：node scripts/test-subtoken-set.mjs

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

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) { console.log(`[ok] ${name}`); }
  else { failures += 1; console.error(`[FAIL] ${name} ${extra}`); }
}

/* ============================ A) Worker API ============================ */
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-subtoken-test-'));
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

  const wgPriv = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255)).toString('base64');
  const wgRecord = {
    deviceId: 'wg-dev', privateKey: wgPriv, publicKey: 'pub',
    serverPublicKey: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', addressV4: '172.16.0.2', addressV6: '',
  };
  const masqueRecord = {
    deviceId: 'mq-dev', privateKey: 'MHcCAQEE' + Buffer.alloc(120, 9).toString('base64').replace(/=+$/, ''),
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60),
    addressV4: '172.16.0.2', addressV6: '', serverV4: '162.159.198.2',
  };
  store.set('warp:wg:v1', JSON.stringify(wgRecord));
  store.set('warp:masque:v1', JSON.stringify(masqueRecord));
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

  // 未登录
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', body: { token: 'abcdef123456' } });
    check('A1 未登录 POST /api/subtoken -> 401', r.status === 401, `got ${r.status}`);
  }

  const first = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
  const oldToken = first.token;
  check('A2 GET /api/subtoken 初始 token 为 32 位 hex', /^[0-9a-f]{32}$/.test(oldToken) && first.subUrl.endsWith(`/sub?token=${oldToken}&interval=24`), JSON.stringify(first));

  const CUSTOM = 'my-fixed-warp-2026';
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body: { token: CUSTOM } });
    const b = await r.json();
    check('A3 POST 自定义 token 成功', r.status === 200 && b.ok === true && b.token === CUSTOM && b.changed === true && b.subUrl.endsWith(`/sub?token=${CUSTOM}&interval=24`), JSON.stringify(b));
  }
  {
    const b = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
    check('A4 GET 返回自定义 token', b.token === CUSTOM && b.subUrl.endsWith(`/sub?token=${CUSTOM}&interval=24`), JSON.stringify(b));
  }
  {
    const rec = JSON.parse(store.get('auth:subToken') || '{}');
    check('A5 KV auth:subToken 存为 JSON {token, ts}', rec.token === CUSTOM && typeof rec.ts === 'number' && rec.ts > 0, JSON.stringify(rec));
  }
  {
    const subNew = await call(`/sub?token=${CUSTOM}`);
    const subOld = await call(`/sub?token=${oldToken}`);
    const bodyNew = await subNew.text();
    check('A6 新 token 可拉取订阅（200）', subNew.status === 200 && bodyNew.includes('proxies:'), `got ${subNew.status}`);
    check('A6b 旧 token 立即 404', subOld.status === 404, `got ${subOld.status}`);
  }
  {
    check('A7 自定义 token 不改 WARP 凭证', store.get('warp:wg:v1') === JSON.stringify(wgRecord) && store.get('warp:masque:v1') === JSON.stringify(masqueRecord));
  }
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body: { token: CUSTOM } });
    const b = await r.json();
    check('A8 保存相同 token -> changed:false', r.status === 200 && b.ok === true && b.changed === false && b.token === CUSTOM, JSON.stringify(b));
  }
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body: { token: '  abcdef123  ' } });
    const b = await r.json();
    check('A9 首尾空白被 trim', r.status === 200 && b.ok === true && b.token === 'abcdef123', JSON.stringify(b));
    // 还原
    await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body: { token: CUSTOM } });
  }

  // 非法输入
  const bad = [
    ['空字符串', { token: '' }],
    ['只有空白', { token: '      ' }],
    ['太短（5 位）', { token: 'abcde' }],
    ['太长（65 位）', { token: 'a'.repeat(65) }],
    ['含空格', { token: 'abc def' }],
    ['含斜杠', { token: 'abc/def' }],
    ['含问号等号', { token: 'abc?x=1' }],
    ['含非 ASCII', { token: 'token中文123' }],
    ['非字符串', { token: 12345678 }],
    ['缺少 token 字段', {}],
  ];
  for (const [label, body] of bad) {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body });
    const b = await r.json();
    check(`A10 非法输入 400：${label}`, r.status === 400 && b.ok === false && typeof b.error === 'string' && b.error.length > 0, `got ${r.status} ${JSON.stringify(b)}`);
  }
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, raw: '{not json', headers: { 'content-type': 'application/json' } });
    const b = await r.json();
    check('A11 非法 JSON 请求体 -> 400', r.status === 400 && b.ok === false, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, raw: '[1,2]', headers: { 'content-type': 'application/json' } });
    check('A11b 数组请求体 -> 400', r.status === 400, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/subtoken`, { method: 'PUT', cookie, body: { token: CUSTOM } });
    check('A12 PUT -> 405', r.status === 405, `got ${r.status}`);
  }
  {
    const b = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
    check('A13 非法输入后 token 保持不变', b.token === CUSTOM, b.token);
  }

  // 与附加订阅 token 冲突
  {
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '朋友' } });
    const b = await r.json();
    const extraToken = b.sub && b.sub.token;
    const c = await call(`${BASE}/api/subtoken`, { method: 'POST', cookie, body: { token: extraToken } });
    const cb = await c.json();
    check('A14 与附加订阅 token 冲突 -> 409', c.status === 409 && cb.ok === false && /附加订阅/.test(cb.error || ''), `got ${c.status} ${JSON.stringify(cb)}`);
    const now = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
    check('A14b 冲突后主 token 未变', now.token === CUSTOM, now.token);
    const sub = await call(`/sub?token=${extraToken}`);
    check('A14c 附加订阅仍可拉取', sub.status === 200, `got ${sub.status}`);
  }

  // 隐藏前缀改写：面板静态资源里的 /api/subtoken 被改写到隐藏前缀下
  {
    const js = await call(`${BASE}/admin/app.js`, { cookie });
    const jsBody = await js.text();
    check('A15 app.js 含自定义 token 逻辑且 API 路径被改写', js.status === 200 && jsBody.includes(`"${BASE}/api/subtoken"`) && jsBody.includes('saveSubToken'));
    const idx = await call(`${BASE}/`, { cookie });
    const idxBody = await idx.text();
    check('A15b 面板页面含固定 token 输入框与按钮', idx.status === 200 && idxBody.includes('id="sub-token-input"') && idxBody.includes('id="btn-save-token"'));
  }

  // 自定义 token 后「重新初始化」不动 token（/api/reg 依赖注册服务，这里只验证 token 读写本身）
  {
    const b = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
    check('A16 自定义 token 仍为 CUSTOM', b.token === CUSTOM && b.subUrl.endsWith(`/sub?token=${CUSTOM}&interval=24`), JSON.stringify(b));
  }
}

/* ============================ B) 静态检查 ============================ */
{
  const html = fs.readFileSync(path.join(root, 'admin', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'admin', 'app.js'), 'utf8');
  const iHero = html.indexOf('class="panel panel-hero"');
  const iInput = html.indexOf('id="sub-token-input"');
  const iBtn = html.indexOf('id="btn-save-token"');
  const iDanger = html.indexOf('<div class="danger-zone">');
  check('B1 输入框与按钮位于订阅分发面板内、重置区之前', iHero >= 0 && iInput > iHero && iBtn > iInput && iDanger > iBtn, `${iHero}/${iInput}/${iBtn}/${iDanger}`);
  check('B2 输入框初始 disabled', /id="sub-token-input"[^>]*disabled/.test(html));
  check('B3 app.js 有 saveSubToken 且 POST /api/subtoken 带 token', js.includes('async function saveSubToken()') && js.includes('api("/api/subtoken", { method: "POST", body: { token: value } })'));
  check('B4 app.js 校验长度与字符集', js.includes('value.length < 6 || value.length > 64') && js.includes('/^[A-Za-z0-9_-]+$/'));
  check('B5 app.js 保存成功后更新 state.subUrl 与二维码', /state\.subUrl = \(r\.body && r\.body\.subUrl\) \|\| state\.subUrl;\s*\n\s*renderData\(\);\s*\n\s*renderQr\(true\);/.test(js));
  check('B6 app.js 在 renderData 中同步输入框', js.includes('syncSubTokenUI(subReady);'));
  check('B7 app.js 绑定点击与回车', js.includes('el.btnSaveToken.addEventListener("click", runSafely(saveSubToken))') && js.includes('e.key === "Enter"'));
  check('B8 面板提示说明 WARP 凭证不变', html.includes('WARP 凭证不变'));
}

console.log(failures === 0 ? '\nAll subtoken-set tests passed.' : `\n${failures} test(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
