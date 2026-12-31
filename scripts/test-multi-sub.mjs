#!/usr/bin/env node
// 多订阅功能测试：
//   A) _worker.js（导入临时副本 + 内存 KV）验证 /api/subs CRUD、/sub 接受附加 token、撤销后失效、拉取计数节流、上限；
//   B) admin/subs.js（vm + 迷你假 DOM）验证面板渲染、生成、复制、改名、二次确认撤销、错误提示、401 跳转。
// 用法：node scripts/test-multi-sub.mjs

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
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-multisub-test-'));
  const tmpWorker = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(tmpWorker, fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/^import\s*\{\s*connect\s*\}\s*from\s*["']cloudflare:sockets["'];?\s*$/m, 'const connect = () => { throw new Error("cloudflare:sockets is unavailable in Node tests"); };'));

  const realFetch = globalThis.fetch;

  // WARP 注册入口桩：POST /reg 建设备、PATCH /reg/{id} 改配置、DELETE /reg/{id} 注销
  const REG_HOSTS = [
    'https://api-cloudflareclient-com.cmliussss.net',
    'https://api-cloudflareclient-com.cmliussss.com',
    'https://g-api-cloudflareclient-com.090227.xyz',
    'https://f-api-cloudflareclient-com.090227.xyz',
  ];
  const regCalls = [];
  const regDevices = new Map();
  let regSeq = 0;
  let regFail = 0;      // >0 时接下来的注册 POST /reg 返回 429（模拟注册失败）
  let regFailSkip = 0;  // 先放过 N 次 POST /reg 再开始失败
  let regDeleteFail = 0; // >0 时接下来的 DELETE /reg/{id} 返回 500（模拟注销失败）
  const REG_SPKI = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60);
  function regStub(u, init) {
    if (!REG_HOSTS.some((h) => u.startsWith(h + '/'))) return null;
    const method = String((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    const pathPart = u.replace(/^https:\/\/[^/]+(\/v[0-9a-z]+)?/, '');
    regCalls.push({ method, path: pathPart, body });
    const jsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && pathPart === '/reg') {
      if (regFailSkip > 0) regFailSkip -= 1;
      else if (regFail > 0) { regFail -= 1; return new Response('rate limited', { status: 429 }); }
      regSeq += 1;
      const id = 'dev-' + regSeq;
      const dev = { id, token: 'tok-' + regSeq, deleted: false, kind: 'wg' };
      regDevices.set(id, dev);
      return jsonRes({
        id, token: dev.token, warp_enabled: true, key_type: body.key_type, tunnel_type: body.tunnel_type,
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
          dev.kind = 'masque';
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
      if (method === 'DELETE') {
        if (regDeleteFail > 0) { regDeleteFail -= 1; return new Response('boom', { status: 500 }); }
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

  // 有效凭证，让 /sub 能真的生成订阅正文
  const wgPriv = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 255)).toString('base64');
  store.set('warp:wg:v1', JSON.stringify({
    deviceId: 'wg-dev', privateKey: wgPriv, publicKey: 'pub',
    serverPublicKey: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', addressV4: '172.16.0.2', addressV6: '',
  }));
  store.set('warp:masque:v1', JSON.stringify({
    deviceId: 'mq-dev', privateKey: 'MHcCAQEE' + Buffer.alloc(120, 9).toString('base64').replace(/=+$/, ''),
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60),
    addressV4: '172.16.0.2', addressV6: '', serverV4: '162.159.198.2',
  }));
  store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: [] }));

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

  const good = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 's3cret-pass' } });
  const cookie = (good.headers.get('set-cookie') || '').split(';')[0];
  check('A0 登录拿到 cookie', good.status === 200 && cookie.includes('warp_auth='), `got ${good.status}`);

  // 面板资源 + 隐藏前缀改写
  {
    const js = await call(`${BASE}/admin/subs.js`, { cookie });
    const jsBody = await js.text();
    check('A0a subs.js -> 200 且 API 路径被改写到隐藏前缀', js.status === 200 && jsBody.includes(`"${BASE}/api/subs"`) && !jsBody.includes('"/api/subs"'), `got ${js.status}`);
    check('A0b subs.js 401 跳转被改写', jsBody.includes(`location.replace("${BASE}")`));
    const idx = await call(`${BASE}/`, { cookie });
    const idxBody = await idx.text();
    check('A0c 面板含多订阅容器与 subs.js 引用', idx.status === 200 && idxBody.includes('id="subs-body"') && idxBody.includes(`src="${BASE}/admin/subs.js"`));
  }

  // 未授权
  {
    const r = await call(`${BASE}/api/subs`);
    check('A1 未登录 /api/subs -> 401', r.status === 401, `got ${r.status}`);
  }

  let mainToken = '';
  let mainUrl = '';
  {
    const r = await call(`${BASE}/api/subs`, { cookie });
    const b = await r.json().catch(() => ({}));
    mainToken = b.main && b.main.token;
    mainUrl = b.main && b.main.subUrl;
    check('A2 GET /api/subs 返回主订阅与空列表', r.status === 200 && b.ok === true && /^[0-9a-f]{32}$/.test(mainToken) && mainUrl.includes(`/sub?token=${mainToken}`) && Array.isArray(b.extras) && b.extras.length === 0, JSON.stringify(b));
    check('A2b GET 返回 max/nameMax', b.max === 20 && b.nameMax === 24, JSON.stringify(b));
  }

  let extra1 = null;
  {
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '手机' } });
    const b = await r.json().catch(() => ({}));
    extra1 = b.sub;
    check('A3 POST 生成附加订阅「手机」', r.status === 200 && b.ok === true && extra1 && /^[0-9a-f]{32}$/.test(extra1.token) && extra1.token !== mainToken && extra1.name === '手机' && extra1.pulls === 0 && extra1.subUrl.includes(`/sub?token=${extra1.token}`), JSON.stringify(b));
    check('A3b POST 返回完整 extras 列表', Array.isArray(b.extras) && b.extras.length === 1 && b.extras[0].token === extra1.token);
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: {} });
    const b = await r.json().catch(() => ({}));
    check('A4 空名字回退「未命名订阅」', r.status === 200 && b.sub && b.sub.name === '未命名订阅', JSON.stringify(b));
    check('A4b 两条 token 不同', b.sub && b.sub.token !== extra1.token);
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '  ' + '很长的名字'.repeat(8) } });
    const b = await r.json().catch(() => ({}));
    check('A5 名字超过 24 字被截断', r.status === 200 && b.sub && b.sub.name.length === 24, JSON.stringify(b.sub && b.sub.name));
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, raw: '{not json', headers: { 'content-type': 'application/json' } });
    const b = await r.json().catch(() => ({}));
    check('A6 非法 JSON 请求体按空对象处理', r.status === 200 && b.ok === true && b.sub && b.sub.name === '未命名订阅', JSON.stringify(b));
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: extra1.token, name: '主力机' } });
    const b = await r.json().catch(() => ({}));
    check('A7 PATCH 改名成功', r.status === 200 && b.ok === true && b.sub && b.sub.name === '主力机', JSON.stringify(b));
    const list = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const rec = list.extras.find((x) => x.token === extra1.token);
    check('A7b 改名已持久化', !!rec && rec.name === '主力机', JSON.stringify(list.extras));
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: '0'.repeat(32), name: 'x' } });
    check('A8 PATCH 未知 token -> 404', r.status === 404, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: mainToken } });
    const b = await r.json().catch(() => ({}));
    check('A9 DELETE 主订阅 token -> 400 且不删除', r.status === 400 && b.ok === false, `got ${r.status} ${JSON.stringify(b)}`);
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: 'f'.repeat(32) } });
    check('A10 DELETE 未知 token -> 404', r.status === 404, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'PUT', cookie });
    check('A11 PUT -> 405', r.status === 405, `got ${r.status}`);
  }

  // /sub 行为
  {
    const r = await call(`/sub?token=${extra1.token}`);
    const body = await r.text();
    check('A12 附加 token 可拉取订阅（YAML 200）', r.status === 200 && body.includes('proxies:') && body.includes('proxy-groups:'), `got ${r.status} len=${body.length}`);
    const r2 = await call(`/sub?token=${mainToken}`);
    check('A12b 主 token 仍可拉取', r2.status === 200, `got ${r2.status}`);
    const r3 = await call(`/sub?token=${'a'.repeat(32)}`);
    check('A12c 不存在的 token -> 404', r3.status === 404, `got ${r3.status}`);
    const list = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const rec = list.extras.find((x) => x.token === extra1.token);
    check('A13 拉取后 pulls=1 且记录 lastPullAt', !!rec && rec.pulls === 1 && rec.lastPullAt > 0, JSON.stringify(rec));
    const r4 = await call(`/sub?token=${extra1.token}`);
    check('A13b 60 秒内再次拉取正常返回', r4.status === 200, `got ${r4.status}`);
    const list2 = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const rec2 = list2.extras.find((x) => x.token === extra1.token);
    check('A13c 节流：60 秒内不重复累加 pulls', !!rec2 && rec2.pulls === 1, JSON.stringify(rec2));
    // 把 lastPullAt 调到 61 秒前，再拉取应 +1
    const raw = JSON.parse(store.get('sub:extras:v1'));
    for (const it of raw) if (it.token === extra1.token) it.lastPullAt = Date.now() - 61000;
    store.set('sub:extras:v1', JSON.stringify(raw));
    await call(`/sub?token=${extra1.token}`);
    const list3 = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const rec3 = list3.extras.find((x) => x.token === extra1.token);
    check('A13d 超过 60 秒再拉取 pulls+1', !!rec3 && rec3.pulls === 2, JSON.stringify(rec3));
  }
  {
    const r = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: extra1.token } });
    const b = await r.json().catch(() => ({}));
    check('A14 DELETE 附加订阅成功', r.status === 200 && b.ok === true && b.removed && b.removed.token === extra1.token && Array.isArray(b.extras) && !b.extras.some((x) => x.token === extra1.token), JSON.stringify(b));
    const r2 = await call(`/sub?token=${extra1.token}`);
    check('A14b 撤销后该链接立即 404', r2.status === 404, `got ${r2.status}`);
  }

  // 失效时间
  {
    const day = 86400000;
    const before = Date.now();
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '临时', expiresInDays: 7 } });
    const b = await r.json().catch(() => ({}));
    const sub = b.sub || {};
    check('A17 POST expiresInDays=7 生成 7 天后失效', r.status === 200 && b.ok === true && sub.expiresAt > 0 && Math.abs(sub.expiresAt - (before + 7 * day)) < 5000 && sub.expired === false, JSON.stringify(sub));
    const expToken = sub.token;

    const r2 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '指定', expiresAt: Date.now() + 3 * day } });
    const b2 = await r2.json().catch(() => ({}));
    check('A17b POST expiresAt 直接指定毫秒时间戳', r2.status === 200 && b2.sub && Math.abs(b2.sub.expiresAt - (Date.now() + 3 * day)) < 5000, JSON.stringify(b2.sub));

    const r3 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '过去', expiresAt: Date.now() - 1000 } });
    const b3 = await r3.json().catch(() => ({}));
    check('A17c POST 过去时间 -> 400', r3.status === 400 && b3.ok === false && /晚于当前时间/.test(b3.error || ''), JSON.stringify(b3));

    const r4 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '太长', expiresInDays: 5000 } });
    check('A17d POST 超过 3650 天 -> 400', r4.status === 400, `got ${r4.status}`);

    const r5 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '坏值', expiresAt: 'abc' } });
    check('A17e POST 非法 expiresAt -> 400', r5.status === 400, `got ${r5.status}`);

    const newAt = Date.now() + 10 * day;
    const p1 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: expToken, expiresAt: newAt } });
    const pb1 = await p1.json().catch(() => ({}));
    check('A18 PATCH 改失效时间且不改名', p1.status === 200 && pb1.sub && pb1.sub.name === '临时' && Math.abs(pb1.sub.expiresAt - newAt) < 5, JSON.stringify(pb1.sub));

    const p2 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: expToken, expiresAt: 0 } });
    const pb2 = await p2.json().catch(() => ({}));
    check('A18b PATCH expiresAt=0 改回永久', p2.status === 200 && pb2.sub && pb2.sub.expiresAt === 0 && pb2.sub.expired === false, JSON.stringify(pb2.sub));

    const p3 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: expToken } });
    check('A18c PATCH 无 name/expiresAt -> 400', p3.status === 400, `got ${p3.status}`);

    const p4 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: expToken, expiresAt: Date.now() - 5000 } });
    check('A18d PATCH 过去时间 -> 400', p4.status === 400, `got ${p4.status}`);

    const p5 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: expToken, name: '改名+改期', expiresInDays: 1 } });
    const pb5 = await p5.json().catch(() => ({}));
    check('A18e PATCH 同时改名与改期', p5.status === 200 && pb5.sub && pb5.sub.name === '改名+改期' && pb5.sub.expiresAt > Date.now(), JSON.stringify(pb5.sub));

    const raw = JSON.parse(store.get('sub:extras:v1'));
    for (const it of raw) if (it.token === expToken) { it.expiresAt = Date.now() - 1000; it.pulls = 5; it.lastPullAt = 0; }
    store.set('sub:extras:v1', JSON.stringify(raw));
    const g1 = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const rec = g1.extras.find((x) => x.token === expToken);
    check('A19 GET 返回 expired=true', !!rec && rec.expired === true && rec.expiresAt > 0, JSON.stringify(rec));
    const s1 = await call(`/sub?token=${expToken}`);
    check('A19b 过期附加订阅 /sub -> 404', s1.status === 404, `got ${s1.status}`);
    const g2 = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const rec2 = g2.extras.find((x) => x.token === expToken);
    check('A19c 过期拉取不增加 pulls', !!rec2 && rec2.pulls === 5, JSON.stringify(rec2));
    const p6 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: expToken, expiresInDays: 30 } });
    check('A19d 改期后恢复可用', p6.status === 200 && (await call(`/sub?token=${expToken}`)).status === 200);
    await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: expToken } });
  }

  // 上限 20 条
  {
    store.set('sub:extras:v1', '[]');
    let last = null;
    for (let i = 0; i < 21; i++) {
      const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: `批量-${i}` } });
      const b = await r.json().catch(() => ({}));
      if (i < 20) {
        if (!(r.status === 200 && b.ok === true)) check(`A15 第 ${i + 1} 条创建成功`, false, `got ${r.status} ${JSON.stringify(b)}`);
      } else {
        last = { status: r.status, body: b };
      }
    }
    check('A15 创建到 20 条后第 21 条被拒（400）', !!last && last.status === 400 && last.body.ok === false && /最多/.test(last.body.error || ''), JSON.stringify(last));
  }

  // 损坏的 extras 数据容错
  {
    store.set('sub:extras:v1', '{broken');
    const r = await call(`${BASE}/api/subs`, { cookie });
    const b = await r.json().catch(() => ({}));
    check('A16 KV 里 extras 损坏时按空列表处理', r.status === 200 && Array.isArray(b.extras) && b.extras.length === 0, JSON.stringify(b));
    const c = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '重建' } });
    const cb = await c.json().catch(() => ({}));
    check('A16b 损坏后可重新创建', c.status === 200 && cb.sub && cb.sub.name === '重建', JSON.stringify(cb));
  }

  // 每条附加订阅独立 WARP 设备凭证 + 撤销/到期注销
  {
    store.set('sub:extras:v1', '[]');
    regCalls.length = 0;
    const created = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '独立机' } });
    const cb = await created.json().catch(() => ({}));
    const sub = cb.sub || {};
    const rawList = JSON.parse(store.get('sub:extras:v1'));
    const rec = rawList.find((x) => x.token === sub.token);
    check('A20 POST 为新订阅注册独立 WARP 设备', created.status === 200 && !!rec && !!rec.wg && !!rec.masque && !!rec.wg.deviceId && !!rec.masque.deviceId && rec.wg.deviceId !== rec.masque.deviceId, JSON.stringify(rec && { wg: rec.wg && rec.wg.deviceId, masque: rec.masque && rec.masque.deviceId }));
    check('A20b 注册调用 = 2 次 POST + 1 次 PATCH（masque）', regCalls.filter((c) => c.method === 'POST').length === 2 && regCalls.filter((c) => c.method === 'PATCH').length === 1, JSON.stringify(regCalls.map((c) => c.method + ' ' + c.path)));
    check('A20c API 视图带 ownCreds 且不泄露私钥', sub.ownCreds === true && sub.revoked === false && !JSON.stringify(cb).includes('privateKey') && !JSON.stringify(cb).includes('sec1'), JSON.stringify(cb).slice(0, 300));
    const yaml = await (await call(`/sub?token=${sub.token}`)).text();
    check('A21 附加订阅节点用自己的设备地址（172.16.0.3）', yaml.includes('172.16.0.3'), yaml.slice(0, 200));
    const mainYaml = await (await call(`/sub?token=${mainToken}`)).text();
    check('A21b 主订阅仍用全局设备地址（172.16.0.2）', mainYaml.includes('172.16.0.2'));
    regCalls.length = 0;
    const del = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: sub.token } });
    check('A22 撤销附加订阅成功', del.status === 200);
    const delPaths = regCalls.filter((c) => c.method === 'DELETE').map((c) => c.path);
    check('A22b 撤销时注销 wg 与 masque 两台设备', delPaths.includes(`/reg/${rec.wg.deviceId}`) && delPaths.includes(`/reg/${rec.masque.deviceId}`), JSON.stringify(delPaths));
    check('A22c 被注销的设备在注册服务端标记为 deleted', regDevices.get(rec.wg.deviceId).deleted === true && regDevices.get(rec.masque.deviceId).deleted === true);
  }
  // 到期 → GET 触发清理注销；续期 → 重新注册新凭证；scheduled() 定时清理
  {
    store.set('sub:extras:v1', '[]');
    const created = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '到期机', expiresAt: Date.now() + 60000 } });
    const sub = (await created.json()).sub;
    const raw1 = JSON.parse(store.get('sub:extras:v1'));
    const rec1 = raw1.find((x) => x.token === sub.token);
    raw1.find((x) => x.token === sub.token).expiresAt = Date.now() - 1000;
    store.set('sub:extras:v1', JSON.stringify(raw1));
    regCalls.length = 0;
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const view = g.extras.find((x) => x.token === sub.token);
    check('A23 到期后 GET 返回 expired + revoked', !!view && view.expired === true && view.revoked === true, JSON.stringify(view));
    const delPaths = regCalls.filter((c) => c.method === 'DELETE').map((c) => c.path);
    check('A23b 到期清理注销两台设备', delPaths.includes(`/reg/${rec1.wg.deviceId}`) && delPaths.includes(`/reg/${rec1.masque.deviceId}`), JSON.stringify(delPaths));
    check('A23c 到期后 /sub 404', (await call(`/sub?token=${sub.token}`)).status === 404);
    regCalls.length = 0;
    const p = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: sub.token, expiresInDays: 30 } });
    const pb = await p.json();
    const raw2 = JSON.parse(store.get('sub:extras:v1'));
    const rec2 = raw2.find((x) => x.token === sub.token);
    check('A24 续期后重新注册独立凭证且 revoked 清零', p.status === 200 && pb.sub && pb.sub.revoked === false && rec2.revokedAt === 0 && rec2.wg.deviceId !== rec1.wg.deviceId && rec2.masque.deviceId !== rec1.masque.deviceId, JSON.stringify(pb.sub));
    check('A24b 续期后可重新拉取订阅', (await call(`/sub?token=${sub.token}`)).status === 200);
    raw2.find((x) => x.token === sub.token).expiresAt = Date.now() - 1000;
    store.set('sub:extras:v1', JSON.stringify(raw2));
    regCalls.length = 0;
    await worker.scheduled({}, env, { waitUntil() {} });
    const raw3 = JSON.parse(store.get('sub:extras:v1'));
    const rec3 = raw3.find((x) => x.token === sub.token);
    check('A25 scheduled() 清理到期订阅并注销设备', rec3.revokedAt > 0 && regCalls.some((c) => c.method === 'DELETE' && c.path === `/reg/${rec2.wg.deviceId}`) && regCalls.some((c) => c.method === 'DELETE' && c.path === `/reg/${rec2.masque.deviceId}`), JSON.stringify({ revokedAt: rec3.revokedAt, calls: regCalls.map((c) => c.method + ' ' + c.path) }));
  }
  // 注册失败：POST 502 不落库；masque 失败时回滚已建的 wg 设备
  {
    store.set('sub:extras:v1', '[]');
    regCalls.length = 0;
    regFail = 99;
    const r = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '失败机' } });
    const b = await r.json().catch(() => ({}));
    regFail = 0;
    check('A26 注册失败 -> 502 且错误文案', r.status === 502 && b.ok === false && /独立凭证注册失败/.test(b.error || ''), JSON.stringify(b));
    check('A26b 注册失败不写入记录', JSON.parse(store.get('sub:extras:v1')).length === 0);
    regCalls.length = 0;
    regFailSkip = 1; regFail = 99;
    const r2 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '半路失败' } });
    regFail = 0; regFailSkip = 0;
    const newest = [...regDevices.keys()].pop();
    check('A26c masque 失败时回滚已建的 wg 设备', r2.status === 502 && regDevices.get(newest).deleted === true && regCalls.some((c) => c.method === 'DELETE' && c.path === `/reg/${newest}`) && JSON.parse(store.get('sub:extras:v1')).length === 0, JSON.stringify({ newest, calls: regCalls.map((c) => c.method + ' ' + c.path) }));
  }
  // 老记录（没有独立凭证）退回全局凭证；改期时补注册
  {
    const legacyToken = 'b'.repeat(32);
    store.set('sub:extras:v1', JSON.stringify([{ token: legacyToken, name: '老记录', createdAt: Date.now(), expiresAt: 0, pulls: 0, lastPullAt: 0 }]));
    const r = await call(`/sub?token=${legacyToken}`);
    const yaml = await r.text();
    check('A27 老记录（无独立凭证）退回全局凭证', r.status === 200 && yaml.includes('172.16.0.2'));
    const g = await (await call(`${BASE}/api/subs`, { cookie })).json();
    const view = g.extras.find((x) => x.token === legacyToken);
    check('A27b 老记录 ownCreds=false', !!view && view.ownCreds === false);
    regCalls.length = 0;
    const p = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: legacyToken, expiresInDays: 1 } });
    const raw = JSON.parse(store.get('sub:extras:v1'));
    const rec = raw.find((x) => x.token === legacyToken);
    check('A27c 老记录改期时补注册独立凭证', p.status === 200 && !!rec.wg && !!rec.masque && regCalls.filter((c) => c.method === 'POST').length === 2, JSON.stringify(rec && { wg: rec.wg && rec.wg.deviceId }));
    store.set('sub:extras:v1', '[]');
  }
  // 注销失败：先停用（/sub 404）并保留记录，cron 重试注销成功后清掉 pending
  {
    store.set('sub:extras:v1', '[]');
    const created = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '注销失败机' } });
    const sub = (await created.json()).sub;
    const rec = JSON.parse(store.get('sub:extras:v1')).find((x) => x.token === sub.token);
    regCalls.length = 0;
    regDeleteFail = 99;
    const d = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: sub.token } });
    const db = await d.json().catch(() => ({}));
    regDeleteFail = 0;
    const kept = JSON.parse(store.get('sub:extras:v1')).find((x) => x.token === sub.token);
    check('A28 注销失败 -> 502 且记录保留为已停用', d.status === 502 && /设备注销失败/.test(db.error || '') && !!kept && kept.revokedAt > 0 && kept.revokePending === true, JSON.stringify({ st: d.status, kept: kept && { revokedAt: kept.revokedAt, pending: kept.revokePending } }));
    check('A28b 注销失败后 /sub 立刻 404', (await call(`/sub?token=${sub.token}`)).status === 404);
    regCalls.length = 0;
    await worker.scheduled({}, env, { waitUntil() {} });
    const after = JSON.parse(store.get('sub:extras:v1')).find((x) => x.token === sub.token);
    check('A28c cron 重试注销成功并清掉 pending', !!after && after.revokePending === false && regDevices.get(rec.wg.deviceId).deleted === true && regDevices.get(rec.masque.deviceId).deleted === true && regCalls.some((c) => c.method === 'DELETE' && c.path === `/reg/${rec.wg.deviceId}`), JSON.stringify({ after: after && { pending: after.revokePending, revokedAt: after.revokedAt }, calls: regCalls.map((c) => c.method + ' ' + c.path) }));
    const d2 = await call(`${BASE}/api/subs`, { method: 'DELETE', cookie, body: { token: sub.token } });
    check('A28d 重试成功后再次撤销可删除记录', d2.status === 200);
    store.set('sub:extras:v1', '[]');
  }

  // ---- 附加订阅自定义 token（POST token / PATCH newToken） ----
  {
    store.set('sub:extras:v1', '[]');
    const mainInfo = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
    const mainTok = mainInfo.token;

    const r1 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '固定链接', token: 'my-extra-01' } });
    const b1 = await r1.json();
    const rec1 = JSON.parse(store.get('sub:extras:v1'))[0];
    check('A29 POST 可指定自定义附加订阅 token', r1.status === 200 && b1.ok === true && b1.sub && b1.sub.token === 'my-extra-01' && /\/sub\?token=my-extra-01&interval=24$/.test(b1.sub.subUrl) && rec1.token === 'my-extra-01' && Array.isArray(b1.extras) && b1.extras.some((x) => x.token === 'my-extra-01'), JSON.stringify(b1.sub));
    const s1 = await call(`/sub?token=my-extra-01`);
    check('A29b 自定义 token 的 /sub 可用', s1.status === 200 && (await s1.text()).includes('proxies'), `got ${s1.status}`);

    regCalls.length = 0;
    const beforeList = JSON.parse(store.get('sub:extras:v1')).length;
    let badOk = true;
    for (const bad of ['abc', 'a'.repeat(65), 'has space', 'bad!char', 123]) {
      const rx = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: 'x', token: bad } });
      const bx = await rx.json().catch(() => ({}));
      if (!(rx.status === 400 && bx.ok === false)) badOk = false;
    }
    check('A29c POST 非法自定义 token -> 400（长度/字符集/非字符串）', badOk);
    check('A29d 非法 token 不注册 WARP 设备也不落库', regCalls.length === 0 && JSON.parse(store.get('sub:extras:v1')).length === beforeList, JSON.stringify({ regCalls: regCalls.length }));
    const rcMain = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '冲突主', token: mainTok } });
    check('A29e POST token 与主订阅冲突 -> 409', rcMain.status === 409 && regCalls.length === 0);
    const rcExtra = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '冲突附加', token: 'my-extra-01' } });
    check('A29f POST token 与另一条附加订阅冲突 -> 409', rcExtra.status === 409 && JSON.parse(store.get('sub:extras:v1')).length === 1);

    const r2 = await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '随机' } });
    const b2 = await r2.json();
    check('A30 不传 token 仍生成 32 位随机 token', r2.status === 200 && /^[0-9a-f]{32}$/.test(b2.sub.token), JSON.stringify(b2.sub));
    const randTok = b2.sub.token;

    regCalls.length = 0;
    const listNow = JSON.parse(store.get('sub:extras:v1'));
    const devBefore = { wg: listNow[0].wg.deviceId, masque: listNow[0].masque.deviceId };
    const p1 = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'my-extra-01', newToken: 'my-fixed-02' } });
    const pb1 = await p1.json();
    const rec2 = JSON.parse(store.get('sub:extras:v1'))[0];
    check('A31 PATCH newToken 固定附加订阅 token（只传 newToken 即可）', p1.status === 200 && pb1.ok === true && pb1.sub.token === 'my-fixed-02' && /\/sub\?token=my-fixed-02&interval=24$/.test(pb1.sub.subUrl) && rec2.token === 'my-fixed-02' && pb1.extras.some((x) => x.token === 'my-fixed-02'), JSON.stringify(pb1.sub));
    check('A31b 改 token 不重注册也不注销 WARP 设备', regCalls.length === 0 && rec2.wg.deviceId === devBefore.wg && rec2.masque.deviceId === devBefore.masque, JSON.stringify(regCalls));
    check('A31c 旧 token 立即 404、新 token 可拉取', (await call(`/sub?token=my-extra-01`)).status === 404 && (await call(`/sub?token=my-fixed-02`)).status === 200);

    const pMain = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'my-fixed-02', newToken: mainTok } });
    check('A31d PATCH newToken 与主订阅冲突 -> 409', pMain.status === 409, `got ${pMain.status}`);
    const pOther = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'my-fixed-02', newToken: randTok } });
    check('A31e PATCH newToken 与另一条附加订阅冲突 -> 409', pOther.status === 409, `got ${pOther.status}`);
    const pBad = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'my-fixed-02', newToken: 'x' } });
    check('A31f PATCH 非法 newToken -> 400', pBad.status === 400, `got ${pBad.status}`);
    check('A31g 冲突/非法后 token 未变', JSON.parse(store.get('sub:extras:v1')).find((x) => x.name === '固定链接').token === 'my-fixed-02');
    const pSame = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'my-fixed-02', newToken: 'my-fixed-02' } });
    check('A31h PATCH newToken 与当前相同 -> 200 无变化', pSame.status === 200 && (await pSame.json()).sub.token === 'my-fixed-02');
    const pMix = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'my-fixed-02', newToken: 'combo-03', name: '组合' } });
    const pbMix = await pMix.json();
    check('A31i PATCH 同时改 token 与备注名', pMix.status === 200 && pbMix.sub.token === 'combo-03' && pbMix.sub.name === '组合', JSON.stringify(pbMix.sub));
    const pAfter = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'combo-03', name: '改名后' } });
    check('A31j 用新 token 继续改名成功', pAfter.status === 200 && (await pAfter.json()).sub.name === '改名后');
    const pNone = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: 'combo-03' } });
    const pbNone = await pNone.json();
    check('A31k PATCH 无字段 -> 400 且文案提到 newToken', pNone.status === 400 && /newToken/.test(pbNone.error || ''), JSON.stringify(pbNone));
    store.set('sub:extras:v1', '[]');
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
}

/* ============================ B) admin/subs.js（mini DOM） ============================ */
{
  const code = fs.readFileSync(path.join(root, 'admin', 'subs.js'), 'utf8');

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
      this.spellcheck = false;
      this.disabled = false;
      this.id = '';
    }
    appendChild(c) { this.children.push(c); c.parentNode = this; return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
    setAttribute(k, v) { this[k] = v; }
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); }
    dispatch(ev) {
      const event = { type: ev, target: this };
      for (const fn of this.listeners[ev] || []) fn(event);
    }
    focus() { /* noop */ }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
  }

  const byId = {};
  for (const id of ['subs-body', 'subs-status', 'subs-badge-text']) {
    byId[id] = new El(id === 'subs-status' ? 'p' : (id === 'subs-badge-text' ? 'span' : 'div'));
  }
  const document = {
    readyState: 'complete',
    body: new El('body'),
    createElement: (tag) => new El(tag),
    addEventListener: () => {},
    getElementById(id) {
      if (byId[id]) return byId[id];
      const find = (node) => {
        if (node.id === id) return node;
        for (const c of node.children) { const hit = find(c); if (hit) return hit; }
        return null;
      };
      return find(document.body);
    },
  };

  const calls = [];
  const copied = [];
  const redirects = [];
  let extras = [];
  let failNext = null;
  let seq = 0;

  const fetchMock = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    // 访问日志面板（隐藏后台 /api/logs），不参与订阅 CRUD 断言
    if (String(url).indexOf('/api/logs') !== -1) {
      return { status: 200, ok: true, json: async () => ({ ok: true, logs: [], max: 100 }) };
    }
    if (failNext && failNext.method === method) {
      const f = failNext; failNext = null;
      return { status: f.status, ok: false, json: async () => f.body };
    }
    if (method === 'GET') {
      return { status: 200, ok: true, json: async () => ({ ok: true, main: { token: 'main1234', subUrl: 'https://w.example/sub?token=main1234' }, extras: extras.slice(), max: 20, nameMax: 24 }) };
    }
    if (method === 'POST') {
      seq += 1;
      const customTok = body && body.token;
      const token = customTok || ('e'.repeat(30) + String(seq).padStart(2, '0'));
      const rec = { token: token, name: (body && body.name) || '未命名订阅', subUrl: 'https://w.example/sub?token=' + (customTok || ('x' + seq)), pulls: 0, lastPullAt: 0, createdAt: Date.now(), expiresAt: (body && body.expiresAt) || 0, expired: false };
      extras.push(rec);
      return { status: 200, ok: true, json: async () => ({ ok: true, sub: rec, extras: extras.slice() }) };
    }
    if (method === 'PATCH') {
      const rec = extras.find((x) => x.token === body.token);
      if (!rec) return { status: 404, ok: false, json: async () => ({ ok: false, error: '未找到该订阅' }) };
      if (Object.prototype.hasOwnProperty.call(body, 'newToken') && body.newToken !== rec.token) {
        if (body.newToken === 'main1234' || extras.some((x) => x !== rec && x.token === body.newToken)) {
          return { status: 409, ok: false, json: async () => ({ ok: false, error: '该 token 已被占用，请换一个' }) };
        }
        rec.token = body.newToken;
        rec.subUrl = 'https://w.example/sub?token=' + body.newToken;
      }
      if (Object.prototype.hasOwnProperty.call(body, 'name')) rec.name = body.name || '未命名订阅';
      if (Object.prototype.hasOwnProperty.call(body, 'expiresAt')) {
        rec.expiresAt = body.expiresAt || 0;
        rec.expired = rec.expiresAt > 0 && Date.now() >= rec.expiresAt;
      }
      return { status: 200, ok: true, json: async () => ({ ok: true, sub: rec, extras: extras.slice() }) };
    }
    if (method === 'DELETE') {
      const rec = extras.find((x) => x.token === body.token);
      extras = extras.filter((x) => x.token !== body.token);
      return { status: 200, ok: true, json: async () => ({ ok: true, removed: rec ? { token: rec.token, name: rec.name } : null, extras: extras.slice() }) };
    }
    return { status: 405, ok: false, json: async () => ({ ok: false, error: 'method' }) };
  };

  const win = {
    document,
    location: { replace: (u) => { redirects.push(u); } },
    fetch: fetchMock,
    navigator: { clipboard: { writeText: async (t) => { copied.push(t); } } },
    JSON, String, Array, Error, Object, Promise, Date, Number, Math,
  };
  win.window = win;
  win.globalThis = win;
  const ctx = vm.createContext(win);
  vm.runInContext(code, ctx);

  const flush = () => new Promise((r) => setTimeout(r, 0));
  await flush();

  const all = (rootEl, pred, out = []) => {
    if (pred(rootEl)) out.push(rootEl);
    for (const c of rootEl.children) all(c, pred, out);
    return out;
  };
  const body = byId['subs-body'];
  const status = byId['subs-status'];
  const rows = () => all(body, (e) => /(^|\s)subs-row(\s|$)/.test(e.className));
  const extraRows = () => rows().filter((r) => !/subs-main/.test(r.className));
  const toastText = () => {
    const region = document.getElementById('toast-region');
    return region ? region.textContent : '';
  };

  const subCalls = () => calls.filter((c) => String(c.url).indexOf('/api/logs') === -1);
  check('B1 初始化即 GET /api/subs', subCalls().length === 1 && subCalls()[0].method === 'GET');
  const mainUrlInput = () => all(rows()[0], (e) => e.className === 'subs-url')[0];
  check('B2 渲染主订阅行', rows().length === 1 && rows()[0].textContent.includes('主订阅') && !!mainUrlInput() && mainUrlInput().value === 'https://w.example/sub?token=main1234', body.textContent);
  check('B3 无附加订阅时显示空状态提示', body.textContent.includes('还没有附加订阅'), body.textContent);
  check('B4 状态栏显示数量', status.textContent.includes('共 0 条附加订阅'), status.textContent);
  check('B5 徽标显示 0 条附加订阅', byId['subs-badge-text'].textContent === '0 条附加订阅', byId['subs-badge-text'].textContent);

  // 复制主订阅
  {
    const mainRow = rows()[0];
    const copyBtn = all(mainRow, (e) => e.tagName === 'BUTTON' && e.textContent.includes('复制'))[0];
    copyBtn.dispatch('click');
    await flush();
    check('B6 复制主订阅写入剪贴板', copied[copied.length - 1] === 'https://w.example/sub?token=main1234', JSON.stringify(copied));
  }

  // 生成新订阅
  {
    const input = all(body, (e) => e.className === 'subs-input subs-new-name')[0];
    const addBtn = all(body, (e) => e.tagName === 'BUTTON' && e.textContent.includes('生成新订阅'))[0];
    input.value = '手机';
    addBtn.dispatch('click');
    await flush();
    const post = calls[calls.length - 1];
    check('B7 点「生成新订阅」POST {name:"手机"}（未选失效时间=0 永久）', post.method === 'POST' && post.body.name === '手机' && post.body.expiresAt === 0, JSON.stringify(post));
    const nameInput = all(extraRows()[0], (e) => e.className === 'subs-input subs-name')[0];
    const extraUrlInput = all(extraRows()[0], (e) => e.className === 'subs-url')[0];
    check('B8 列表出现新订阅行且输入框清空', extraRows().length === 1 && !!nameInput && nameInput.value === '手机' && !!extraUrlInput && extraUrlInput.value === 'https://w.example/sub?token=x1' && input.value === '', body.textContent);
    check('B9 状态栏提示已生成', status.textContent.includes('已生成新订阅「手机」'), status.textContent);
    check('B10 右下角 toast 提示已生成（is-ok）', /已生成新订阅「手机」/.test(toastText()), toastText());
  }

  // 复制附加订阅链接
  {
    const row = extraRows()[0];
    const copyBtn = all(row, (e) => e.tagName === 'BUTTON' && e.textContent.includes('复制'))[0];
    copyBtn.dispatch('click');
    await flush();
    check('B11 复制附加订阅链接', copied[copied.length - 1] === 'https://w.example/sub?token=x1', JSON.stringify(copied));
  }

  // 改名
  {
    const row = extraRows()[0];
    const nameInput = all(row, (e) => e.className === 'subs-input subs-name')[0];
    const renameBtn = all(row, (e) => e.tagName === 'BUTTON' && e.textContent === '改名')[0];
    nameInput.value = '主力机';
    renameBtn.dispatch('click');
    await flush();
    const patch = calls[calls.length - 1];
    check('B12 点「改名」PATCH {token,name}', patch.method === 'PATCH' && patch.body.name === '主力机' && /^e{30}/.test(patch.body.token), JSON.stringify(patch));
    const renamedInput = all(extraRows()[0], (e) => e.className === 'subs-input subs-name')[0];
    check('B13 列表刷新为「主力机」', !!renamedInput && renamedInput.value === '主力机', extraRows()[0].textContent);
    check('B14 状态栏提示已改名', status.textContent.includes('已改名为「主力机」'), status.textContent);
  }

  // 二次确认撤销
  {
    let row = extraRows()[0];
    let revokeBtn = all(row, (e) => e.tagName === 'BUTTON' && /撤销/.test(e.textContent))[0];
    const before = calls.length;
    revokeBtn.dispatch('click');
    await flush();
    check('B15 第一次点「撤销」不发送 DELETE', calls.slice(before).every((c) => c.method !== 'DELETE'));
    check('B16 按钮变为「确认撤销」且提示立即失效', extraRows()[0].textContent.includes('确认撤销') && status.textContent.includes('立即失效'), extraRows()[0].textContent + ' | ' + status.textContent);
    revokeBtn = all(extraRows()[0], (e) => e.tagName === 'BUTTON' && /确认撤销/.test(e.textContent))[0];
    revokeBtn.dispatch('click');
    await flush();
    const del = calls[calls.length - 1];
    check('B17 第二次点「确认撤销」发送 DELETE', del.method === 'DELETE' && /^e{30}/.test(del.body.token), JSON.stringify(del));
    check('B18 行被移除并恢复空状态提示', extraRows().length === 0 && body.textContent.includes('还没有附加订阅'), body.textContent);
    check('B19 状态栏提示已撤销', status.textContent.includes('已撤销订阅「主力机」'), status.textContent);
  }

  // 错误提示（服务端 400）
  {
    failNext = { method: 'POST', status: 400, body: { ok: false, error: '最多只能创建 20 条附加订阅' } };
    const addBtn = all(body, (e) => e.tagName === 'BUTTON' && e.textContent.includes('生成新订阅'))[0];
    addBtn.dispatch('click');
    await flush();
    check('B20 服务端报错时状态栏显示错误', status.textContent.includes('最多只能创建 20 条附加订阅') && /err/.test(status.className), status.textContent + ' | ' + status.className);
    check('B21 报错 toast 带 is-err', /最多只能创建 20 条附加订阅/.test(toastText()) && /is-err/.test(document.getElementById('toast-region').children.slice(-1)[0].className), toastText());
    check('B22 报错后列表不变', extraRows().length === 0);
  }

  // 401 跳转
  {
    failNext = { method: 'GET', status: 401, body: { ok: false, error: '未授权' } };
    const reload = async () => {
      // 直接触发一次 GET：通过点击复制？不行——改用一个新 POST 模拟 401 更简单
      failNext = { method: 'POST', status: 401, body: { ok: false, error: '未授权' } };
      const addBtn = all(body, (e) => e.tagName === 'BUTTON' && e.textContent.includes('生成新订阅'))[0];
      addBtn.dispatch('click');
      await flush();
    };
    await reload();
    check('B23 401 时跳转到 "/"（隐藏前缀改写后为入口）', redirects.length === 1 && redirects[0] === '/', JSON.stringify(redirects));
    check('B24 401 后状态栏提示登录过期', status.textContent.includes('登录已过期'), status.textContent);
  }

  // 失效时间 UI
  {
    const day = 86400000;
    const pad = (n) => (n < 10 ? '0' + n : String(n));
    const localOf = (ts) => { const d = new Date(ts); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()); };

    // 创建时带失效时间
    const newExpInput = all(body, (e) => e.className === 'subs-input subs-new-expires')[0];
    check('B27 创建行有失效时间输入框（datetime-local）', !!newExpInput && newExpInput.type === 'datetime-local', newExpInput && newExpInput.type);
    const targetAt = Date.now() + 5 * day;
    newExpInput.value = localOf(targetAt);
    const nameInput = all(body, (e) => e.className === 'subs-input subs-new-name')[0];
    nameInput.value = '限时';
    all(body, (e) => e.tagName === 'BUTTON' && e.textContent.includes('生成新订阅'))[0].dispatch('click');
    await flush();
    const post = calls[calls.length - 1];
    const sentAt = post && post.body && post.body.expiresAt;
    check('B28 创建时 POST 带 expiresAt（毫秒）', post.method === 'POST' && post.body.name === '限时' && sentAt > 0 && Math.abs(sentAt - new Date(localOf(targetAt)).getTime()) < 1000, JSON.stringify(post));
    check('B29 创建成功后失效时间输入框清空', newExpInput.value === '', JSON.stringify(newExpInput.value));
    const row0 = extraRows()[0];
    const note0 = all(row0, (e) => /subs-expiry-note/.test(e.className))[0];
    check('B30 行内显示有效期文案', !!note0 && /有效期至/.test(note0.textContent) && /剩余/.test(note0.textContent), note0 && note0.textContent);

    // 改期
    const expInput = all(row0, (e) => e.className === 'subs-input subs-expires')[0];
    check('B31 行内有失效时间输入框且回填当前值', !!expInput && expInput.type === 'datetime-local' && expInput.value === localOf(extras[extras.length - 1].expiresAt), expInput && expInput.value);
    const laterAt = Date.now() + 20 * day;
    expInput.value = localOf(laterAt);
    all(row0, (e) => e.tagName === 'BUTTON' && e.textContent === '保存失效时间')[0].dispatch('click');
    await flush();
    const patch = calls[calls.length - 1];
    check('B32 点「保存失效时间」PATCH {token, expiresAt}（不带 name）', patch.method === 'PATCH' && patch.body.expiresAt === new Date(localOf(laterAt)).getTime() && !Object.prototype.hasOwnProperty.call(patch.body, 'name'), JSON.stringify(patch));
    const note1 = all(extraRows()[0], (e) => /subs-expiry-note/.test(e.className))[0];
    check('B33 改期后文案刷新为新的有效期', !!note1 && note1.textContent.includes(localOf(laterAt).slice(0, 4)) && !/is-expired/.test(note1.className), note1 && note1.textContent);
    check('B34 改期成功状态栏提示', /已设置失效时间/.test(status.textContent), status.textContent);

    // 清空 = 永久
    const expInput2 = all(extraRows()[0], (e) => e.className === 'subs-input subs-expires')[0];
    expInput2.value = '';
    all(extraRows()[0], (e) => e.tagName === 'BUTTON' && e.textContent === '保存失效时间')[0].dispatch('click');
    await flush();
    const patch2 = calls[calls.length - 1];
    check('B35 清空失效时间 PATCH expiresAt=0', patch2.method === 'PATCH' && patch2.body.expiresAt === 0, JSON.stringify(patch2));
    const note2 = all(extraRows()[0], (e) => /subs-expiry-note/.test(e.className))[0];
    check('B36 永久有效文案', !!note2 && note2.textContent === '永久有效', note2 && note2.textContent);
    check('B37 状态栏提示已设为永久有效', /已设为永久有效/.test(status.textContent), status.textContent);

    // 过期行渲染：直接往 mock extras 里塞一条已过期的，再触发一次 PATCH 返回 extras 刷新列表
    extras.push({ token: 'f'.repeat(32), name: '过期了', subUrl: 'https://w.example/sub?token=exp', pulls: 2, lastPullAt: 0, createdAt: Date.now() - 10 * day, expiresAt: Date.now() - day, expired: true });
    all(extraRows()[0], (e) => e.tagName === 'BUTTON' && e.textContent === '改名')[0].dispatch('click');
    await flush();
    const expRow = extraRows()[1];
    const expNameInput = expRow ? all(expRow, (e) => e.className === 'subs-input subs-name')[0] : null;
    check('B38 过期订阅行标 is-expired 且文案显示已过期', !!expRow && !!expNameInput && expNameInput.value === '过期了' && /(^|\s)is-expired(\s|$)/.test(expRow.className) && expRow.textContent.includes('已过期'), expRow && expRow.textContent);
    const expNote = expRow ? all(expRow, (e) => /subs-expiry-note/.test(e.className))[0] : null;
    check('B39 过期文案带 is-expired', !!expNote && /is-expired/.test(expNote.className), expNote && expNote.className);

    // 服务端拒绝过去时间（400）→ 状态栏/toast 报错，行不变
    failNext = { method: 'PATCH', status: 400, body: { ok: false, error: '失效时间必须晚于当前时间' } };
    const expInput3 = all(extraRows()[0], (e) => e.className === 'subs-input subs-expires')[0];
    expInput3.value = localOf(Date.now() - 2 * day);
    all(extraRows()[0], (e) => e.tagName === 'BUTTON' && e.textContent === '保存失效时间')[0].dispatch('click');
    await flush();
    check('B40 服务端拒绝过去时间时显示错误', /失效时间必须晚于当前时间/.test(status.textContent) && /err/.test(status.className), status.textContent + ' | ' + status.className);
    check('B41 报错后行数不变', extraRows().length === 2, String(extraRows().length));

    // 非法输入（无法解析的字符串）前端直接拦截，不发请求
    const before = calls.length;
    const expInput4 = all(extraRows()[0], (e) => e.className === 'subs-input subs-expires')[0];
    expInput4.value = 'not-a-date';
    all(extraRows()[0], (e) => e.tagName === 'BUTTON' && e.textContent === '保存失效时间')[0].dispatch('click');
    await flush();
    check('B42 非法时间格式前端拦截且提示', calls.length === before && /失效时间格式不正确/.test(status.textContent), status.textContent);
  }

  // 附加订阅自定义 token UI
  {
    const row = extraRows()[0];
    const tokInput = all(row, (e) => e.className === 'subs-input subs-token')[0];
    const tokBtn = all(row, (e) => e.tagName === 'BUTTON' && e.textContent === '保存 token')[0];
    check('B43 每条附加订阅有 token 输入框并回填当前 token', !!tokInput && tokInput.value === extras[0].token, tokInput && tokInput.value);
    check('B44 有「保存 token」按钮与说明', !!tokBtn && row.textContent.includes('WARP 凭证不变'));
    const oldTok = extras[0].token;
    tokInput.value = 'my-extra-2026';
    tokBtn.dispatch('click');
    await flush();
    const patch = calls[calls.length - 1];
    check('B45 点「保存 token」PATCH {token, newToken}', patch.method === 'PATCH' && patch.body.token === oldTok && patch.body.newToken === 'my-extra-2026' && !Object.prototype.hasOwnProperty.call(patch.body, 'name') && !Object.prototype.hasOwnProperty.call(patch.body, 'expiresAt'), JSON.stringify(patch));
    const rowAfter = extraRows()[0];
    const tokAfter = all(rowAfter, (e) => e.className === 'subs-input subs-token')[0];
    const urlAfter = all(rowAfter, (e) => e.className === 'subs-url')[0];
    check('B46 保存后行内 token 与链接刷新', !!tokAfter && tokAfter.value === 'my-extra-2026' && !!urlAfter && urlAfter.value === 'https://w.example/sub?token=my-extra-2026', urlAfter && urlAfter.value);
    check('B47 保存成功状态栏提示', /已固定 token/.test(status.textContent), status.textContent);

    const before = calls.length;
    const row2 = extraRows()[0];
    const tokInput2 = all(row2, (e) => e.className === 'subs-input subs-token')[0];
    tokInput2.value = 'bad token!';
    all(row2, (e) => e.tagName === 'BUTTON' && e.textContent === '保存 token')[0].dispatch('click');
    await flush();
    check('B48 非法 token 前端拦截（字符集）', calls.length === before && /只能包含字母、数字、- 和 _/.test(status.textContent), status.textContent);
    tokInput2.value = 'abc';
    all(row2, (e) => e.tagName === 'BUTTON' && e.textContent === '保存 token')[0].dispatch('click');
    await flush();
    check('B49 过短 token 前端拦截', calls.length === before && /6–64/.test(status.textContent), status.textContent);
    tokInput2.value = 'my-extra-2026';
    all(row2, (e) => e.tagName === 'BUTTON' && e.textContent === '保存 token')[0].dispatch('click');
    await flush();
    check('B50 未修改 token 不发请求并提示未变化', calls.length === before && /未变化/.test(status.textContent), status.textContent);

    failNext = { method: 'PATCH', status: 409, body: { ok: false, error: '该 token 已被主订阅占用，请换一个' } };
    const row3 = extraRows()[0];
    const tokInput3 = all(row3, (e) => e.className === 'subs-input subs-token')[0];
    tokInput3.value = 'main1234';
    all(row3, (e) => e.tagName === 'BUTTON' && e.textContent === '保存 token')[0].dispatch('click');
    await flush();
    check('B51 服务端冲突时显示错误', /已被主订阅占用/.test(status.textContent) && /err/.test(status.className), status.textContent + ' | ' + status.className);
    const row4 = extraRows()[0];
    const tokInput4 = all(row4, (e) => e.className === 'subs-input subs-token')[0];
    tokInput4.value = 'enter-save';
    const kd = (tokInput4.listeners.keydown || [])[0];
    if (kd) kd({ key: 'Enter', keyCode: 13 });
    await flush();
    const ent = calls[calls.length - 1];
    check('B52 token 输入框按回车触发保存', ent.method === 'PATCH' && ent.body.newToken === 'enter-save' && ent.body.token === 'my-extra-2026', JSON.stringify(ent));
  }

  // 创建行自定义 token
  {
    const newTok = all(body, (e) => e.className === 'subs-input subs-new-token')[0];
    check('B53 创建行有自定义 token 输入框', !!newTok && /留空随机/.test(newTok.placeholder || ''), newTok && newTok.placeholder);
    newTok.value = 'created-custom';
    const nameInput = all(body, (e) => e.className === 'subs-input subs-new-name')[0];
    nameInput.value = '自定义创建';
    all(body, (e) => e.tagName === 'BUTTON' && e.textContent.includes('生成新订阅'))[0].dispatch('click');
    await flush();
    const post = calls[calls.length - 1];
    check('B54 创建时 POST 带自定义 token', post.method === 'POST' && post.body.token === 'created-custom' && post.body.name === '自定义创建', JSON.stringify(post));
    check('B55 创建成功后自定义 token 输入框清空', newTok.value === '', JSON.stringify(newTok.value));
    const before2 = calls.length;
    newTok.value = 'bad space';
    all(body, (e) => e.tagName === 'BUTTON' && e.textContent.includes('生成新订阅'))[0].dispatch('click');
    await flush();
    check('B56 创建时非法 token 前端拦截', calls.length === before2 && /只能包含字母、数字、- 和 _/.test(status.textContent), status.textContent);
    newTok.value = '';
  }

  // 源码约定
  check('B25 源码含 API 常量（供隐藏前缀改写）', code.includes('var API = "/api/subs";'));
  check('B26 源码含 401 跳转（供隐藏前缀改写）', code.includes('location.replace("/")'));
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll multi-sub checks passed.');
