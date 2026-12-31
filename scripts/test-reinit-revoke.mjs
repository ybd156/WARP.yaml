#!/usr/bin/env node
// 「重新初始化 / 重置链接」注销旧设备测试：
//   A) _worker.js（临时副本 + 内存 KV + 注册入口桩）：
//      /api/reg 覆盖前读旧设备、写入新设备后注销旧设备；注销失败进待注销队列、cron 重试；
//      注册失败时不注销旧设备；/api/subtoken/reset 轮换主订阅凭证并注销旧设备、旧 token 404。
//   B) admin/app.js + admin/index.html 文案：确认框/提示说明「旧配置立即失效」。
// 用法：node scripts/test-reinit-revoke.mjs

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

/* ============================ A) Worker ============================ */
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-reinit-revoke-test-'));
  const tmpWorker = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(tmpWorker, fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/^import\s*\{\s*connect\s*\}\s*from\s*["']cloudflare:sockets["'];?\s*$/m, 'const connect = () => { throw new Error("cloudflare:sockets is unavailable in Node tests"); };'));

  const realFetch = globalThis.fetch;

  const REG_HOSTS = [
    'https://api-cloudflareclient-com.cmliussss.net',
    'https://api-cloudflareclient-com.cmliussss.com',
    'https://g-api-cloudflareclient-com.090227.xyz',
    'https://f-api-cloudflareclient-com.090227.xyz',
  ];
  const regCalls = [];
  const regDevices = new Map();
  let regSeq = 0;
  let regFailOn = false;       // true：所有 POST /reg 返回 429（模拟注册服务不可用）
  let regDeleteFailOn = false; // true：所有 DELETE /reg/{id} 返回 500（模拟注销服务不可用）
  const REG_SPKI = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60);

  function regStub(u, init) {
    if (!REG_HOSTS.some((h) => u.startsWith(h + '/'))) return null;
    const method = String((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    const pathPart = u.replace(/^https:\/\/[^/]+(\/v[0-9a-z]+)?/, '');
    regCalls.push({ method, path: pathPart, body });
    const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && pathPart === '/reg') {
      if (regFailOn) return new Response('rate limited', { status: 429 });
      regSeq += 1;
      const id = 'dev-' + regSeq;
      const dev = { id, token: 'tok-' + regSeq, deleted: false, kind: 'wg' };
      regDevices.set(id, dev);
      return jsonRes({
        id, token: dev.token, warp_enabled: true, key_type: body.key_type, tunnel_type: body.tunnel_type,
        config: {
          peers: [{ public_key: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', endpoint: { v4: '162.159.198.2:443', ports: [443, 500] } }],
          interface: { addresses: { v4: '172.16.0.4', v6: '' } },
        },
      });
    }
    const pm = pathPart.match(/^\/reg\/([^/?#]+)$/);
    if (pm) {
      const dev = regDevices.get(pm[1]);
      if (!dev || dev.deleted) return new Response('not found', { status: 404 });
      if (method === 'PATCH') {
        if (body && body.key_type === 'secp256r1') {
          dev.kind = 'masque';
          return jsonRes({
            id: dev.id, key_type: body.key_type, tunnel_type: body.tunnel_type,
            config: {
              peers: [{ public_key: REG_SPKI, endpoint: { v4: '162.159.198.2:443', ports: [443, 500] } }],
              interface: { addresses: { v4: '172.16.0.4', v6: '' } },
            },
          });
        }
        return jsonRes({ id: dev.id, warp_enabled: true });
      }
      if (method === 'DELETE') {
        if (regDeleteFailOn) return new Response('boom', { status: 500 });
        dev.deleted = true; return new Response(null, { status: 204 });
      }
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

  const wgPrivOld = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255)).toString('base64');
  const mqPrivOld = 'MHcCAQEE' + Buffer.alloc(120, 9).toString('base64').replace(/=+$/, '');
  store.set('warp:wg:v1', JSON.stringify({
    deviceId: 'wg-old', token: 'tok-wg-old', privateKey: wgPrivOld, publicKey: 'pub-old',
    serverPublicKey: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', addressV4: '172.16.0.2', addressV6: '',
  }));
  store.set('warp:masque:v1', JSON.stringify({
    deviceId: 'mq-old', token: 'tok-mq-old', privateKey: mqPrivOld,
    publicKey: REG_SPKI, addressV4: '172.16.0.2', addressV6: '', serverV4: '162.159.198.2',
  }));
  store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: [] }));
  regDevices.set('wg-old', { id: 'wg-old', token: 'tok-wg-old', deleted: false, kind: 'wg' });
  regDevices.set('mq-old', { id: 'mq-old', token: 'tok-mq-old', deleted: false, kind: 'masque' });

  const HOST = 'example.com';
  const UA = 'TestAgent/1.0';
  const BASE = '/warp-panel-7f3c9a2e';
  const env = { ADMIN: 's3cret-pass', KV };

  async function call(pathname, { method = 'GET', cookie = '', body, headers = {}, e = env, raw } = {}) {
    const h = { 'user-agent': UA, ...headers };
    if (cookie) h.cookie = cookie;
    if (body !== undefined && !h['content-type']) h['content-type'] = 'application/json';
    const req = new Request(`https://${HOST}${pathname}`, {
      method, headers: h,
      body: raw !== undefined ? raw : (body === undefined ? undefined : JSON.stringify(body)),
    });
    return await worker.fetch(req, e);
  }
  const kvOf = (key) => { try { return JSON.parse(store.get(key) || 'null'); } catch { return null; } };
  const deleteCalls = (id) => regCalls.filter((c) => c.method === 'DELETE' && c.path === `/reg/${id}`);

  const good = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 's3cret-pass' } });
  const cookie = (good.headers.get('set-cookie') || '').split(';')[0];
  check('A0 登录拿到 cookie', good.status === 200 && cookie.includes('warp_auth='), `got ${good.status}`);

  // A1：/api/reg stage=wg → 注销旧 wg 设备，masque 不动
  {
    const r = await call(`${BASE}/api/reg`, { method: 'POST', cookie, body: { stage: 'wg' } });
    const b = await r.json().catch(() => ({}));
    const wgNow = kvOf('warp:wg:v1');
    check('A1 /api/reg wg 成功且返回 revoked.wg=true', r.status === 200 && b.ok === true && b.revoked && b.revoked.wg === true && b.revoked.masque === true, JSON.stringify(b));
    check('A1b 旧 wg 设备被 DELETE 注销', regDevices.get('wg-old').deleted === true && deleteCalls('wg-old').length === 1, `calls=${JSON.stringify(regCalls.filter((c) => c.method === 'DELETE'))}`);
    check('A1c 新 wg 设备已写入 KV', wgNow && wgNow.deviceId && wgNow.deviceId !== 'wg-old' && wgNow.deviceId.startsWith('dev-'), JSON.stringify(wgNow && wgNow.deviceId));
    check('A1d masque 旧设备未被注销', regDevices.get('mq-old').deleted === false && deleteCalls('mq-old').length === 0);
    check('A1e 没有遗留待注销队列', kvOf('warp:revokePending:v1') === null);
  }

  // A2：/api/reg stage=all → 两台旧设备都注销
  let wgBeforeAll = '';
  {
    wgBeforeAll = kvOf('warp:wg:v1').deviceId;
    const r = await call(`${BASE}/api/reg`, { method: 'POST', cookie, body: { stage: 'all' } });
    const b = await r.json().catch(() => ({}));
    check('A2 /api/reg all 成功且两台都注销', r.status === 200 && b.ok === true && b.revoked && b.revoked.wg === true && b.revoked.masque === true, JSON.stringify(b));
    check('A2b 上一轮 wg 设备被注销', regDevices.get(wgBeforeAll).deleted === true && deleteCalls(wgBeforeAll).length === 1);
    check('A2c 旧 masque 设备被注销', regDevices.get('mq-old').deleted === true && deleteCalls('mq-old').length === 1);
    check('A2d 新 wg 与 masque 都写入且设备号不同', kvOf('warp:wg:v1').deviceId !== wgBeforeAll && kvOf('warp:masque:v1').deviceId !== 'mq-old' && kvOf('warp:wg:v1').deviceId !== kvOf('warp:masque:v1').deviceId);
  }

  // A3：注销失败 → 仍返回 ok，进待注销队列；cron 重试成功后清空
  let failedDev = '';
  {
    failedDev = kvOf('warp:wg:v1').deviceId;
    regDeleteFailOn = true;
    const r = await call(`${BASE}/api/reg`, { method: 'POST', cookie, body: { stage: 'wg' } });
    const b = await r.json().catch(() => ({}));
    const q = kvOf('warp:revokePending:v1');
    check('A3 注销失败时 /api/reg 仍成功，revoked.wg=false', r.status === 200 && b.ok === true && b.revoked && b.revoked.wg === false, JSON.stringify(b));
    check('A3b 失败设备进入待注销队列', Array.isArray(q) && q.length === 1 && q[0].deviceId === failedDev && q[0].token.startsWith('tok-') && q[0].kind === 'wg', JSON.stringify(q));
    check('A3c 失败设备仍未被注销，新设备已生效', regDevices.get(failedDev).deleted === false && kvOf('warp:wg:v1').deviceId !== failedDev);

    regDeleteFailOn = false;
    // cron 触发一次
    let threw = false;
    try { await worker.scheduled({ cron: '* * * * *' }, env, {}); } catch { threw = true; }
    check('A4 scheduled 不抛异常', threw === false);
    check('A4b cron 重试后旧设备被注销', regDevices.get(failedDev).deleted === true);
    check('A4c 待注销队列清空', (kvOf('warp:revokePending:v1') || []).length === 0, JSON.stringify(kvOf('warp:revokePending:v1')));
  }

  // A5：注销失败 + 又失败一次 → cron 仍保留在队列
  {
    const devA = kvOf('warp:wg:v1').deviceId;
    regDeleteFailOn = true;
    await call(`${BASE}/api/reg`, { method: 'POST', cookie, body: { stage: 'wg' } });
    regDeleteFailOn = true;
    await worker.scheduled({ cron: '* * * * *' }, env, {});
    const q = kvOf('warp:revokePending:v1');
    check('A5 cron 重试再失败时保留队列条目', Array.isArray(q) && q.length === 1 && q[0].deviceId === devA && regDevices.get(devA).deleted === false, JSON.stringify(q));
    regDeleteFailOn = false;
    await worker.scheduled({ cron: '* * * * *' }, env, {});
    check('A5b 下一次 cron 成功后清空队列', regDevices.get(devA).deleted === true && (kvOf('warp:revokePending:v1') || []).length === 0);
  }

  // A6：注册失败时不注销旧设备
  {
    const wgDev = kvOf('warp:wg:v1').deviceId;
    regFailOn = true;
    const r = await call(`${BASE}/api/reg`, { method: 'POST', cookie, body: { stage: 'wg' } });
    regFailOn = false;
    const b = await r.json().catch(() => ({}));
    check('A6 注册失败返回 ok:false', r.status >= 400 && b.ok === false, `status=${r.status}`);
    check('A6b 注册失败时旧设备未被注销', regDevices.get(wgDev).deleted === false && kvOf('warp:wg:v1').deviceId === wgDev);
  }

  // A7：/api/subtoken/reset 轮换凭证 + 换 token，旧 token 404，旧设备注销
  let tokenBefore = '';
  let wgBefore = '';
  let mqBefore = '';
  let privWgBefore = '';
  {
    const t = await call(`${BASE}/api/subtoken`, { cookie });
    const tb = await t.json();
    tokenBefore = tb.token;
    wgBefore = kvOf('warp:wg:v1').deviceId;
    mqBefore = kvOf('warp:masque:v1').deviceId;
    privWgBefore = kvOf('warp:wg:v1').privateKey;
    const r = await call(`${BASE}/api/subtoken/reset`, { method: 'POST', cookie });
    const b = await r.json().catch(() => ({}));
    check('A7 /api/subtoken/reset 成功，token 换新', r.status === 200 && b.ok === true && b.token && b.token !== tokenBefore && b.subUrl.includes(`/sub?token=${b.token}`), JSON.stringify(b));
    check('A7b 返回 revoked 两台均为 true', b.revoked && b.revoked.wg === true && b.revoked.masque === true, JSON.stringify(b.revoked));
    check('A7c 旧 wg / 旧 masque 设备都被注销', regDevices.get(wgBefore).deleted === true && regDevices.get(mqBefore).deleted === true);
    check('A7d 主订阅凭证已轮换（私钥与设备号都变）', kvOf('warp:wg:v1').privateKey !== privWgBefore && kvOf('warp:wg:v1').deviceId !== wgBefore && kvOf('warp:masque:v1').deviceId !== mqBefore);
    const oldSub = await call(`/sub?token=${tokenBefore}`);
    check('A7e 旧 token 拉订阅 404', oldSub.status === 404, `got ${oldSub.status}`);
    const newSub = await call(`/sub?token=${b.token}`);
    const subText = await newSub.text();
    check('A7f 新 token 拉订阅 200 且含新 wg 私钥', newSub.status === 200 && subText.includes(kvOf('warp:wg:v1').privateKey) && !subText.includes(privWgBefore), `status=${newSub.status}`);
  }

  // A8：重置时注册失败 → 502，token / 凭证 / 旧设备都不动
  {
    const tokenNow = (await (await call(`${BASE}/api/subtoken`, { cookie })).json()).token;
    const wgDev = kvOf('warp:wg:v1').deviceId;
    const priv = kvOf('warp:wg:v1').privateKey;
    regFailOn = true;
    const r = await call(`${BASE}/api/subtoken/reset`, { method: 'POST', cookie });
    regFailOn = false;
    const b = await r.json().catch(() => ({}));
    const tokenAfter = (await (await call(`${BASE}/api/subtoken`, { cookie })).json()).token;
    check('A8 注册失败时重置返回 502 带错误文案', r.status === 502 && b.ok === false && typeof b.error === 'string' && b.error.includes('新凭证注册失败'), JSON.stringify(b));
    check('A8b 失败时 token 与凭证保持不变', tokenAfter === tokenNow && kvOf('warp:wg:v1').deviceId === wgDev && kvOf('warp:wg:v1').privateKey === priv);
    check('A8c 失败时旧设备未被注销', regDevices.get(wgDev).deleted === false);
    const sub = await call(`/sub?token=${tokenAfter}`);
    check('A8d 失败后原订阅仍可拉取', sub.status === 200, `got ${sub.status}`);
  }

  globalThis.fetch = realFetch;
}

/* ============================ B) 面板文案 ============================ */
{
  const app = fs.readFileSync(path.join(root, 'admin', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'admin', 'index.html'), 'utf8');
  check('B1 重新初始化确认框说明旧配置立即失效', app.includes('重新注册 WireGuard 与 MASQUE 凭证，并注销当前设备。') && app.includes('旧设备会被注销，已导入客户端的旧配置立即失效（无需更新订阅）'));
  check('B2 重置链接确认框说明轮换凭证', app.includes('重新生成订阅链接并轮换 WARP 设备凭证：旧链接、旧配置都会立即失效。'));
  check('B3 重置成功提示提到旧配置失效', app.includes('订阅链接与凭证已重置，旧链接和旧配置均已失效') && app.includes('toast("订阅链接已重置，旧链接与旧配置均已失效", "ok")'));
  check('B4 旧文案已移除', !app.includes('覆盖当前的 WireGuard 与 MASQUE 凭证。') && !app.includes('当前订阅链接会立即失效，已导入的客户端将无法继续拉取配置。'));
  check('B5 面板重置说明提到轮换凭证', html.includes('旧链接立即失效，同时轮换 WARP 凭证：已导入客户端的旧配置也立即失效。'));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll reinit/revoke checks passed.');
