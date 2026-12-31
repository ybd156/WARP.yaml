#!/usr/bin/env node
// 订阅统计 + 访问日志 + 主订阅改期修复测试：
//   A) Worker：/sub 拉取计数与来源 IP、/api/logs（鉴权/内容/100 条截断）、登录成功/失败日志、
//      /api/subs PATCH 主订阅 main:true 不再依赖旧 token；
//   B) 面板 admin/subs.js：拉取次数/IP 展示、主订阅改期请求带 main:true、访问日志区渲染与刷新；
//   C) 静态检查：补丁链文件齐全。
// 用法：node scripts/test-sub-stats-log.mjs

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

/* ============================ A) Worker API ============================ */
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-substats-log-test-'));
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

  async function call(pathname, { method = 'GET', cookie = '', body, headers = {} } = {}) {
    const h = Object.assign({ 'user-agent': UA }, headers);
    if (cookie) h.cookie = cookie;
    if (body !== undefined) h['content-type'] = 'application/json';
    const req = new Request(`https://${HOST}${pathname}`, {
      method, headers: h,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return await worker.fetch(req, env);
  }
  const getSubs = async (cookie) => (await call(`${BASE}/api/subs`, { cookie })).json();
  const getLogs = async (cookie) => (await call(`${BASE}/api/logs`, { cookie })).json();

  // 登录成功 / 失败
  const badLogin = await call(`${BASE}/api/login`, { method: 'POST', body: { username: 'admin', password: 'wrong-pass' }, headers: { 'cf-connecting-ip': '10.0.0.9' } });
  check('A1 错误密码登录 401 并记失败日志', badLogin.status === 401, String(badLogin.status));
  const okLogin = await call(`${BASE}/api/login`, { method: 'POST', body: { password: 's3cret-pass' }, headers: { 'cf-connecting-ip': '10.0.0.9' } });
  const cookie = (okLogin.headers.get('set-cookie') || '').split(';')[0];
  check('A2 正确密码登录 200 拿到 cookie', okLogin.status === 200 && cookie.length > 0, String(okLogin.status));

  const noAuth = await call(`${BASE}/api/logs`);
  check('A3 /api/logs 未登录 401', noAuth.status === 401, String(noAuth.status));

  // 主订阅初始视图带统计字段
  const s0 = await getSubs(cookie);
  const mainToken = s0.main && s0.main.token;
  check('A4 主订阅初始 pulls=0 / lastPullIp 为空', s0.ok === true && !!mainToken && s0.main.pulls === 0 && s0.main.lastPullIp === '', JSON.stringify(s0.main));

  // 主订阅拉取：计数 + IP
  const p1 = await call(`/sub?token=${mainToken}`, { headers: { 'cf-connecting-ip': '203.0.113.7' } });
  const s1 = await getSubs(cookie);
  check('A5 主订阅拉取 200 且 pulls=1 / lastPullIp 记录', p1.status === 200 && s1.main.pulls === 1 && s1.main.lastPullIp === '203.0.113.7' && s1.main.lastPullAt > 0, JSON.stringify({ status: p1.status, main: s1.main }));
  await call(`/sub?token=${mainToken}`, { headers: { 'cf-connecting-ip': '203.0.113.7' } });
  const s2 = await getSubs(cookie);
  check('A6 同 IP 一分钟内重复拉取不重复计数', s2.main.pulls === 1, JSON.stringify(s2.main));
  await call(`/sub?token=${mainToken}`, { headers: { 'cf-connecting-ip': '198.51.100.9' } });
  const s3 = await getSubs(cookie);
  check('A7 IP 变化立即更新 lastPullIp', s3.main.lastPullIp === '198.51.100.9' && s3.main.pulls === 1, JSON.stringify(s3.main));

  // 主订阅改期：main:true 不依赖 token（前端缓存旧 token 也能改）
  const before = Date.now();
  const patchMain = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { main: true, token: 'stale-old-token', expiresAt: before + DAY } });
  const patchMainBody = await patchMain.json();
  check('A8 PATCH 主订阅 main:true + 过期 token 仍可改期', patchMain.status === 200 && patchMainBody.ok === true && patchMainBody.main && Math.abs(patchMainBody.main.expiresAt - (before + DAY)) < 5000, JSON.stringify({ status: patchMain.status, body: patchMainBody }));
  const pullAfter = await call(`/sub?token=${mainToken}`);
  check('A9 改期后主订阅仍可拉取', pullAfter.status === 200, String(pullAfter.status));
  const patchBack = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { main: true, expiresAt: 0 } });
  const patchBackBody = await patchBack.json();
  check('A10 main:true 改回永久有效（expiresAt=0）', patchBack.status === 200 && patchBackBody.main.expiresAt === 0, JSON.stringify(patchBackBody));
  const patchCompat = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: mainToken, expiresAt: 0 } });
  check('A11 旧格式 {token} 改主订阅仍兼容', patchCompat.status === 200, String(patchCompat.status));
  const patchMissing = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { main: true, expiresAt: Date.now() - 1000 } });
  check('A12 main:true 过去时间被拒 400', patchMissing.status === 400, String(patchMissing.status));

  // 附加订阅拉取：计数 + IP
  const created = await (await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '手机', token: 'extra-token-001' } })).json();
  check('A13 创建附加订阅成功', created.ok === true && created.sub && created.sub.token === 'extra-token-001', JSON.stringify(created));
  const pe1 = await call('/sub?token=extra-token-001', { headers: { 'cf-connecting-ip': '192.0.2.55' } });
  const s4 = await getSubs(cookie);
  const ex = (s4.extras || []).find((x) => x.token === 'extra-token-001');
  check('A14 附加订阅拉取后 pulls=1 / lastPullIp 记录', pe1.status === 200 && ex && ex.pulls === 1 && ex.lastPullIp === '192.0.2.55', JSON.stringify({ status: pe1.status, ex }));
  await call('/sub?token=extra-token-001', { headers: { 'cf-connecting-ip': '192.0.2.55' } });
  const s5 = await getSubs(cookie);
  const ex2 = (s5.extras || []).find((x) => x.token === 'extra-token-001');
  check('A15 附加订阅同 IP 一分钟内重复拉取不重复计数', ex2 && ex2.pulls === 1, JSON.stringify(ex2));

  // 访问日志内容
  const logsRes = await getLogs(cookie);
  const logs = logsRes.logs || [];
  check('A16 /api/logs 返回 ok/max=100 且有日志', logsRes.ok === true && logsRes.max === 100 && logs.length >= 6, JSON.stringify({ ok: logsRes.ok, max: logsRes.max, n: logs.length }));
  check('A17 最新日志是附加订阅拉取（含名称/IP/脱敏 token/UA）', logs[0] && logs[0].type === 'pull' && logs[0].sub === 'extra' && logs[0].name === '手机' && logs[0].ip === '192.0.2.55' && logs[0].ua === UA && logs[0].token && logs[0].token !== 'extra-token-001', JSON.stringify(logs[0]));
  check('A18 有主订阅拉取日志且记录新 IP', logs.some((l) => l.type === 'pull' && l.sub === 'main' && l.ip === '198.51.100.9'), JSON.stringify(logs.map((l) => [l.type, l.sub, l.ip])));
  check('A19 有登录成功与登录失败日志（含账号/IP/UA）', logs.some((l) => l.type === 'login' && l.ok === true && l.ip === '10.0.0.9' && l.ua === UA) && logs.some((l) => l.type === 'login' && l.ok === false && l.user === 'admin' && l.ip === '10.0.0.9' && l.ua === UA), JSON.stringify(logs.filter((l) => l.type === 'login')));
  check('A20 日志按时间倒序（at 不增）', logs.every((l, i) => i === 0 || l.at <= logs[i - 1].at), JSON.stringify(logs.map((l) => l.at)));

  // 保留期：超过 retainDays（默认 7 天）的旧日志在写入时被清理
  const fake = Array.from({ length: 100 }, (_, i) => ({ type: 'pull', sub: 'main', name: '主订阅', token: 'ma***in', ok: true, ip: '10.0.0.' + (i % 250), ua: 'Old', at: 1000 + i }));
  store.set('warp:accessLog:v1', JSON.stringify(fake));
  await call(`/sub?token=${mainToken}`, { headers: { 'cf-connecting-ip': '198.51.100.77' } });
  const pruned = await getLogs(cookie);
  check('A21 超过保留期的旧日志被清理，仅保留新拉取', Array.isArray(pruned.logs) && pruned.logs.length === 1 && pruned.logs[0].ip === '198.51.100.77', JSON.stringify({ n: pruned.logs && pruned.logs.length, first: pruned.logs && pruned.logs[0] }));

  // 保留期内：100 条上限截断，最新在首位，最旧被挤出
  const tNow = Date.now();
  const maskedMain = mainToken.slice(0, 8) + '...' + mainToken.slice(-4);
  const fake2 = Array.from({ length: 100 }, (_, i) => ({ type: 'pull', sub: 'main', name: '主订阅', token: maskedMain, ok: true, ip: '10.1.0.' + (i % 250), ua: 'Old', at: tNow - 1000 * (i + 1) }));
  store.set('warp:accessLog:v1', JSON.stringify(fake2));
  await call(`/sub?token=${mainToken}`, { headers: { 'cf-connecting-ip': '198.51.100.78' } });
  const capped = await getLogs(cookie);
  check('A22 日志上限 100 条且最新在首位', Array.isArray(capped.logs) && capped.logs.length === 100 && capped.logs[0].ip === '198.51.100.78', JSON.stringify({ n: capped.logs && capped.logs.length, first: capped.logs && capped.logs[0] }));
  check('A23 截断后最旧一条被挤出（末尾为原第 98 条）', capped.logs[99] && capped.logs[99].at === fake2[98].at && !capped.logs.some((l) => l.at === fake2[99].at), JSON.stringify(capped.logs[99]));
  check('A24 同 token 10 分钟内不同 IP 标记 multiIp', capped.logs[0].multiIp === true, JSON.stringify(capped.logs[0]));

  const st = capped.stats || {};
  check('A25 /api/logs 附带统计：今日拉取/独立 IP/7 天趋势/活跃订阅', !!(st.today && st.today.pulls >= 1 && st.today.uniqueIps >= 1 && Array.isArray(st.days) && st.days.length === 7 && st.activeSubs >= 2), JSON.stringify(st));

  // 隐私设置
  const priv0 = await (await call(`${BASE}/api/privacy`, { cookie })).json();
  check('A26 GET /api/privacy 默认不脱敏、保留 7 天', priv0.ok === true && priv0.maskIp === false && priv0.retainDays === 7, JSON.stringify(priv0));
  const privSet = await (await call(`${BASE}/api/privacy`, { method: 'POST', cookie, body: { maskIp: true, retainDays: 14 } })).json();
  check('A27 POST /api/privacy 保存脱敏与保留天数', privSet.ok === true && privSet.maskIp === true && privSet.retainDays === 14, JSON.stringify(privSet));
  const privBad = await call(`${BASE}/api/privacy`, { method: 'POST', cookie, body: { retainDays: 999 } });
  check('A28 POST /api/privacy 非法保留天数被拒 400', privBad.status === 400, String(privBad.status));
  await call(`/sub?token=${mainToken}`, { headers: { 'cf-connecting-ip': '198.51.100.79' } });
  const masked = await getLogs(cookie);
  check('A29 开启脱敏后新日志 IP 打码', masked.logs[0] && masked.logs[0].ip === '198.51.*.*', JSON.stringify(masked.logs[0]));
  const privReset = await (await call(`${BASE}/api/privacy`, { method: 'POST', cookie, body: { maskIp: false, retainDays: 7 } })).json();
  check('A30 关闭脱敏并恢复保留 7 天', privReset.ok === true && privReset.maskIp === false && privReset.retainDays === 7, JSON.stringify(privReset));

  // 操作审计
  const audit = await (await call(`${BASE}/api/audit`, { cookie })).json();
  check('A31 GET /api/audit 记录隐私设置变更', audit.ok === true && Array.isArray(audit.logs) && audit.logs.some((l) => l.action === 'privacy.save'), JSON.stringify((audit.logs || []).map((l) => l.action)));

  // 系统自检
  const diag = await (await call(`${BASE}/api/diag`, { cookie })).json();
  check('A32 GET /api/diag 返回检查项且 kv/admin/token/creds 通过', diag.ok === true && Array.isArray(diag.checks) && ['kv', 'admin', 'token', 'creds'].every((k) => diag.checks.some((c) => c.key === k && c.ok === true)), JSON.stringify(diag.checks));

  // 附加订阅标签与节点类型覆盖
  const tagged = await (await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '平板', tag: '家人', nodeExclude: ['MASQUE_H3'] } })).json();
  const tsub = (tagged.extras || []).find((x) => x.name === '平板');
  check('A33 创建附加订阅可带标签与节点类型覆盖', tagged.ok === true && !!tsub && tsub.tag === '家人' && Array.isArray(tsub.nodeExclude) && tsub.nodeExclude.length === 1 && tsub.nodeExclude[0] === 'MASQUE_H3', JSON.stringify(tsub));
  if (tsub) {
    const pullEx = await call(`/sub?token=${tsub.token}`, { headers: { 'cf-connecting-ip': '203.0.113.50' } });
    const bodyEx = await pullEx.text();
    const h3Node = /- name: "MASQUE_H3-/;
    check('A34 附加订阅覆盖排除 MASQUE_H3 后不下发 H3 节点', pullEx.status === 200 && !h3Node.test(bodyEx), JSON.stringify({ status: pullEx.status, hasH3: h3Node.test(bodyEx), hits: bodyEx.split('\n').filter((l) => /name: "MASQUE_H3/.test(l)).slice(0, 3) }));
    const badPatch = await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: tsub.token, nodeExclude: ['AmneziaWG', 'MASQUE_H2', 'MASQUE_H3'] } });
    check('A35 节点类型覆盖不能排除全部协议（400）', badPatch.status === 400, String(badPatch.status));
    const clearPatch = await (await call(`${BASE}/api/subs`, { method: 'PATCH', cookie, body: { token: tsub.token, nodeExclude: [], tag: '' } })).json();
    const tsub2 = (clearPatch.extras || []).find((x) => x.name === '平板');
    check('A36 PATCH 清空节点类型覆盖与标签后回到跟随全局', clearPatch.ok === true && tsub2 && Array.isArray(tsub2.nodeExclude) && tsub2.nodeExclude.length === 0 && !tsub2.tag, JSON.stringify(tsub2));
    const pullGlobal = await call(`/sub?token=${tsub.token}`, { headers: { 'cf-connecting-ip': '203.0.113.51' } });
    const bodyGlobal = await pullGlobal.text();
    check('A37 清空覆盖后恢复下发全部节点类型', pullGlobal.status === 200 && h3Node.test(bodyGlobal), JSON.stringify({ status: pullGlobal.status, hasH3: h3Node.test(bodyGlobal) }));
  }
}

/* ============================ B) 面板脚本（mini DOM） ============================ */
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
  const now = Date.now();
  let extraTag = '';
  let extraExclude = [];
  const subsView = () => ({
    ok: true,
    main: { token: 'main1234', subUrl: 'https://w.example/sub?token=main1234', expiresAt: mainExpiry, expired: mainExpired, pulls: 3, lastPullAt: now - 60000, lastPullIp: '203.0.113.7' },
    extras: [{ token: 'extra-token-001', name: '手机', tag: extraTag, nodeExclude: extraExclude, subUrl: 'https://w.example/sub?token=extra-token-001&interval=24', pulls: 2, lastPullAt: now - 120000, lastPullIp: '192.0.2.55', createdAt: now - 99999, expiresAt: 0, expired: false }],
    max: 20, nameMax: 24,
  });
  let logsData = [
      { type: 'pull', sub: 'extra', name: '手机', token: 'extra***-001', ok: true, ip: '192.0.2.55', ua: 'Clash/1.0', at: now - 1000 },
      { type: 'login', ok: false, user: 'admin', ip: '10.0.0.9', ua: 'Mozilla/5.0', at: now - 2000 },
      { type: 'login', ok: true, user: 'admin', ip: '10.0.0.9', ua: 'Mozilla/5.0', at: now - 3000 },
  ];
  const logsView = () => ({
    ok: true, max: 100, logs: logsData,
    stats: {
      today: { date: '2026-12-23', pulls: 5, uniqueIps: 2, loginOk: 1, loginFail: 1 },
      days: [
        { date: '2026-12-17', pulls: 2, uniqueIps: 1 }, { date: '2026-12-18', pulls: 0, uniqueIps: 0 },
        { date: '2026-12-19', pulls: 4, uniqueIps: 2 }, { date: '2026-12-20', pulls: 1, uniqueIps: 1 },
        { date: '2026-12-21', pulls: 3, uniqueIps: 1 }, { date: '2026-12-22', pulls: 0, uniqueIps: 0 },
        { date: '2026-12-23', pulls: 5, uniqueIps: 2 },
      ],
      activeSubs: 2, totalExtras: 1, version: '1.1.0',
    },
  });
  let privacy = { maskIp: false, retainDays: 7 };
  let diagCalls = 0;
  const auditView = { ok: true, max: 100, logs: [{ at: now - 500, action: 'sub.create', detail: '新建附加订阅「平板」', ip: '10.0.0.9', ua: 'Mozilla/5.0' }] };
  const fetchMock = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url, method, body });
    if (String(url).indexOf('/api/logs') !== -1) {
      if (method === 'DELETE') { logsData = []; return { status: 200, ok: true, json: async () => ({ ok: true }) }; }
      return { status: 200, ok: true, json: async () => logsView() };
    }
    if (String(url).indexOf('/api/privacy') !== -1) {
      if (method === 'POST') privacy = Object.assign({}, privacy, body);
      return { status: 200, ok: true, json: async () => Object.assign({ ok: true }, privacy) };
    }
    if (String(url).indexOf('/api/audit') !== -1) return { status: 200, ok: true, json: async () => auditView };
    if (String(url).indexOf('/api/diag') !== -1) {
      diagCalls += 1;
      return { status: 200, ok: true, json: async () => ({ ok: true, healthy: false, version: '1.1.0', checks: [{ key: 'kv', name: 'KV 绑定', ok: true, detail: '已绑定' }, { key: 'cron', name: '定时任务', ok: false, detail: '48 小时内未运行' }] }) };
    }
    if (method === 'GET') return { status: 200, ok: true, json: async () => subsView() };
    if (method === 'PATCH') {
      if (body && body.main) {
        mainExpiry = body.expiresAt || 0;
        mainExpired = mainExpiry > 0 && Date.now() >= mainExpiry;
      } else if (body && body.token === 'extra-token-001') {
        if (Object.prototype.hasOwnProperty.call(body, 'tag')) extraTag = body.tag || '';
        if (Object.prototype.hasOwnProperty.call(body, 'nodeExclude')) extraExclude = Array.isArray(body.nodeExclude) ? body.nodeExclude : [];
      }
      return { status: 200, ok: true, json: async () => subsView() };
    }
    return { status: 405, ok: false, json: async () => ({ ok: false, error: 'method' }) };
  };
  let autoTimerId = 0;
  const win = {
    document,
    location: { replace: () => {} },
    fetch: fetchMock,
    navigator: { clipboard: { writeText: async () => {} } },
    setInterval: () => { autoTimerId += 1; return autoTimerId; },
    clearInterval: () => {},
    JSON, String, Array, Error, Object, Promise, Date, Number, Math, isNaN, parseInt, parseFloat, RegExp,
  };
  win.window = win;
  win.globalThis = win;
  vm.runInContext(code, vm.createContext(win));
  const flush = () => new Promise((r) => setTimeout(r, 0));
  await flush();
  const all = (rootEl, pred, out = []) => { if (pred(rootEl)) out.push(rootEl); for (const c of rootEl.children) all(c, pred, out); return out; };
  const body = byId['subs-body'];
  const rows = () => all(body, (e) => /(^|\s)subs-row(\s|$)/.test(e.className));
  const mainRow = () => rows().find((r) => /subs-main/.test(r.className));
  const extraRow = () => rows().find((r) => !/subs-main/.test(r.className));

  check('B1 主订阅行显示拉取次数与来源 IP', !!mainRow() && mainRow().textContent.includes('拉取 3 次') && mainRow().textContent.includes('IP 203.0.113.7'), mainRow() && mainRow().textContent);
  check('B2 附加订阅行显示拉取次数与来源 IP', !!extraRow() && extraRow().textContent.includes('拉取 2 次') && extraRow().textContent.includes('IP 192.0.2.55'), extraRow() && extraRow().textContent);

  check('B3 渲染访问日志区（标题/条数上限/刷新按钮）', body.textContent.includes('访问日志') && body.textContent.includes('最近 100 条') && all(body, (e) => e.tagName === 'BUTTON' && e.textContent === '刷新').length >= 1);
  const logItems = () => all(body, (e) => /(^|\s)subs-log-item(\s|$)/.test(e.className));
  check('B4 日志三条：最新在前为附加订阅拉取（含名称/脱敏 token/IP/UA）', logItems().length === 3 && /附加订阅 · 手机/.test(logItems()[0].textContent) && /拉取/.test(logItems()[0].textContent) && /IP 192\.0\.2\.55/.test(logItems()[0].textContent) && /Clash\/1\.0/.test(logItems()[0].textContent) && !/extra-token-001/.test(logItems()[0].textContent), logItems().map((x) => x.textContent).join(' | '));
  check('B5 登录失败条目标记 is-fail 且显示账号/IP', /is-fail/.test(logItems()[1].className) && /登录失败/.test(logItems()[1].textContent) && /账号 admin/.test(logItems()[1].textContent) && /IP 10\.0\.0\.9/.test(logItems()[1].textContent), logItems()[1].className + ' ' + logItems()[1].textContent);
  check('B6 登录成功条目显示「登录」非失败样式', !/is-fail/.test(logItems()[2].className) && /登录/.test(logItems()[2].textContent) && !/登录失败/.test(logItems()[2].textContent), logItems()[2].textContent);

  const before = calls.filter((c) => c.method === 'GET' && String(c.url).indexOf('/api/logs') !== -1).length;
  const refreshBtn = all(body, (e) => e.tagName === 'BUTTON' && e.textContent === '刷新')[0];
  refreshBtn.dispatch('click');
  await flush(); await flush();
  const after = calls.filter((c) => c.method === 'GET' && String(c.url).indexOf('/api/logs') !== -1).length;
  check('B7 点「刷新」重新请求 /api/logs 并保留渲染', after === before + 1 && logItems().length === 3, JSON.stringify({ before, after }));

  const t0 = Date.now();
  const btn30 = all(mainRow(), (e) => e.tagName === 'BUTTON' && /^\d+ 天$/.test(e.textContent)).find((b) => b.textContent === '30 天');
  btn30.dispatch('click');
  await flush(); await flush();
  const patch = calls[calls.length - 1];
  check('B8 主订阅快捷改期发送 PATCH {main:true, token, expiresAt}', patch.method === 'PATCH' && patch.body.main === true && patch.body.token === 'main1234' && Math.abs(patch.body.expiresAt - (t0 + 30 * DAY)) < 15000, JSON.stringify(patch));
  check('B9 改期成功状态栏提示且日志区仍在', byId['subs-status'].textContent.includes('主订阅已设置失效时间') && all(body, (e) => /subs-log-item/.test(e.className)).length === 3, byId['subs-status'].textContent);

  // 统计卡片与 7 日趋势
  check('B10 渲染统计卡片与 7 日趋势', body.textContent.includes('今日拉取（去重）') && body.textContent.includes('今日独立 IP') && body.textContent.includes('今日登录失败') && body.textContent.includes('活跃订阅') && all(body, (e) => /(^|\s)subs-trend-col(\s|$)/.test(e.className)).length === 7, body.textContent.slice(0, 200));

  // 日志筛选与搜索
  const btnByText = (rootEl, text) => all(rootEl, (e) => e.tagName === 'BUTTON' && e.textContent === text)[0];
  btnByText(body, '登录失败').dispatch('click');
  await flush();
  check('B11 筛选「登录失败」只剩失败条目', logItems().length === 1 && /is-fail/.test(logItems()[0].className), logItems().map((x) => x.textContent).join(' | '));
  const searchInput = all(body, (e) => /(^|\s)subs-log-search(\s|$)/.test(e.className))[0];
  btnByText(body, '全部').dispatch('click');
  await flush();
  searchInput.value = 'Clash';
  searchInput.dispatch('input');
  await flush();
  check('B12 搜索关键字过滤日志（Clash 只命中拉取条目）', logItems().length === 1 && /Clash\/1\.0/.test(logItems()[0].textContent), logItems().map((x) => x.textContent).join(' | '));
  searchInput.value = '';
  searchInput.dispatch('input');
  await flush();
  check('B13 清空搜索恢复全部 3 条', logItems().length === 3, String(logItems().length));

  // 隐私设置
  const maskBtn = btnByText(body, 'IP 脱敏：关');
  check('B14 隐私栏渲染脱敏开关与保留天数按钮', !!maskBtn && !!btnByText(body, '保留 7 天') && !!btnByText(body, '保留 30 天'), '');
  if (maskBtn) {
    maskBtn.dispatch('click');
    await flush(); await flush();
    const privCall = calls.filter((c) => String(c.url).indexOf('/api/privacy') !== -1 && c.method === 'POST').pop();
    check('B15 点「IP 脱敏：关」发送 POST /api/privacy {maskIp:true}', !!privCall && privCall.body && privCall.body.maskIp === true, JSON.stringify(privCall));
    check('B16 脱敏开启后按钮文案变为「IP 脱敏：开」', !!btnByText(body, 'IP 脱敏：开'), '');
  }
  const keep14 = btnByText(body, '保留 14 天');
  if (keep14) {
    keep14.dispatch('click');
    await flush(); await flush();
    const dayCall = calls.filter((c) => String(c.url).indexOf('/api/privacy') !== -1 && c.method === 'POST').pop();
    check('B17 点「保留 14 天」发送 POST /api/privacy {retainDays:14}', !!dayCall && dayCall.body && dayCall.body.retainDays === 14, JSON.stringify(dayCall));
  }

  // 自动刷新
  const autoBtn = btnByText(body, '自动刷新：关');
  if (autoBtn) {
    autoBtn.dispatch('click');
    await flush();
    check('B18 点「自动刷新：关」开启自动刷新并启动定时器', !!btnByText(body, '自动刷新：开') && autoTimerId >= 1, String(autoTimerId));
    btnByText(body, '自动刷新：开').dispatch('click');
    await flush();
    check('B19 再点一次关闭自动刷新', !!btnByText(body, '自动刷新：关'), '');
  }

  // 标签与节点类型覆盖
  const tagInput = all(extraRow(), (e) => /(^|\s)subs-tag-input(\s|$)/.test(e.className))[0];
  if (tagInput) {
    tagInput.value = '家人';
    btnByText(extraRow(), '保存标签').dispatch('click');
    await flush(); await flush();
    const tagCall = calls.filter((c) => c.method === 'PATCH' && c.body && c.body.token === 'extra-token-001' && Object.prototype.hasOwnProperty.call(c.body, 'tag')).pop();
    check('B20 保存标签发送 PATCH {token, tag}', !!tagCall && tagCall.body.tag === '家人', JSON.stringify(tagCall));
    check('B21 保存后附加订阅行显示标签', /subs-tag-label/.test(extraRow().textContent) || extraRow().textContent.includes('家人'), extraRow().textContent.slice(0, 120));
  }
  const h3Btn = btnByText(extraRow(), '含 MASQUE H3');
  if (h3Btn) {
    h3Btn.dispatch('click');
    await flush(); await flush();
    const nodeCall = calls.filter((c) => c.method === 'PATCH' && c.body && c.body.token === 'extra-token-001' && Object.prototype.hasOwnProperty.call(c.body, 'nodeExclude')).pop();
    check('B22 点节点类型按钮发送 PATCH {token, nodeExclude:[MASQUE_H3]}', !!nodeCall && Array.isArray(nodeCall.body.nodeExclude) && nodeCall.body.nodeExclude.length === 1 && nodeCall.body.nodeExclude[0] === 'MASQUE_H3', JSON.stringify(nodeCall));
    const inherit = btnByText(extraRow(), '跟随全局');
    inherit.dispatch('click');
    await flush(); await flush();
    const resetCall = calls.filter((c) => c.method === 'PATCH' && c.body && c.body.token === 'extra-token-001' && Array.isArray(c.body.nodeExclude)).pop();
    check('B23 点「跟随全局」发送 PATCH {token, nodeExclude:[]}', !!resetCall && resetCall.body.nodeExclude.length === 0, JSON.stringify(resetCall));
  }

  // 系统自检
  const diagBtn = btnByText(body, '系统自检');
  if (diagBtn) {
    diagBtn.dispatch('click');
    await flush(); await flush();
    check('B24 点「系统自检」请求 /api/diag 并展示检查项', diagCalls === 1 && body.textContent.includes('KV 绑定') && body.textContent.includes('定时任务') && body.textContent.includes('48 小时内未运行'), body.textContent.slice(-200));
    const closeDiag = btnByText(body, '关闭');
    if (closeDiag) {
      closeDiag.dispatch('click');
      await flush();
      check('B25 关闭自检面板后不再显示检查项', !body.textContent.includes('KV 绑定'), '');
    }
  }

  // 操作审计
  const auditBtn = btnByText(body, '展开');
  if (auditBtn) {
    auditBtn.dispatch('click');
    await flush(); await flush();
    check('B26 展开操作审计请求 /api/audit 并展示记录', calls.some((c) => String(c.url).indexOf('/api/audit') !== -1) && body.textContent.includes('sub.create') && body.textContent.includes('新建附加订阅「平板」'), body.textContent.slice(-200));
  }

  // 清空日志（二次确认）
  const clearBtn = btnByText(body, '清空');
  if (clearBtn) {
    clearBtn.dispatch('click');
    await flush();
    check('B27 第一次点「清空」变为「确认清空」且尚未发送 DELETE', !!btnByText(body, '确认清空') && !calls.some((c) => c.method === 'DELETE' && String(c.url).indexOf('/api/logs') !== -1), '');
    btnByText(body, '确认清空').dispatch('click');
    await flush(); await flush();
    const accessList = all(body, (e) => /(^|\s)subs-log-list(\s|$)/.test(e.className))[0];
    const accessItems = accessList ? all(accessList, (e) => /(^|\s)subs-log-item(\s|$)/.test(e.className)).length : -1;
    check('B28 第二次点「确认清空」发送 DELETE /api/logs 并清空列表', calls.some((c) => c.method === 'DELETE' && String(c.url).indexOf('/api/logs') !== -1) && accessItems === 0 && body.textContent.includes('暂无记录'), String(accessItems));
  }
}

/* ============================ C) 静态检查 ============================ */
{
  const hidden = fs.readFileSync(path.join(root, 'scripts', 'hidden-admin-src.js'), 'utf8');
  const multi = fs.readFileSync(path.join(root, 'scripts', 'apply-multi-sub.mjs'), 'utf8');
  const stats = fs.readFileSync(path.join(root, 'scripts', 'apply-sub-stats.mjs'), 'utf8');
  const worker = fs.readFileSync(path.join(root, '_worker.js'), 'utf8');
  check('C1 hidden-admin-src 提供 recordSubPull / appendAccessLog / handleAccessLogs', hidden.includes('async function recordSubPull(env, subMatch, ip, ua)') && hidden.includes('async function appendAccessLog(env, entry)') && hidden.includes('async function handleAccessLogs(env)'), '');
  check('C2 apply-multi-sub 的 handleSub 改为 recordSubPull（带 ua）', multi.includes('await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua);'), '');
  check('C3 apply-sub-stats 注入 clientIp 与登录日志', stats.includes('appendAccessLog') && stats.includes('clientIp = ""') && stats.includes('type: "login"'), '');
  check('C4 _worker.js 已包含记录调用与登录日志', (worker.includes('await recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua)') || worker.includes('runInBackground(ctx, recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua))')) && worker.includes('type: "login", ok: false, user: username') && worker.includes('type: "login", ok: true, user: username'), '');
  check('C5 面板源码含 /api/logs 与 main:true', fs.readFileSync(path.join(root, 'scripts', 'admin-subs.js'), 'utf8').includes('LOG_API = "/api/logs"') && fs.readFileSync(path.join(root, 'scripts', 'admin-subs.js'), 'utf8').includes('main: true'), '');
  check('C6 隐藏面板提供隐私/审计/诊断接口与定时记录', hidden.includes('async function handlePrivacy(env, request, method)') && hidden.includes('async function handleAuditLogs(env)') && hidden.includes('async function handleDiag(env, url, host, ua, request)') && hidden.includes('async function recordCronRun(env)') && hidden.includes('"/api/privacy"') && hidden.includes('"/api/audit"') && hidden.includes('"/api/diag"'), '');
  check('C7 _worker.js 已包含隐私/审计/诊断路由与定时记录调用', worker.includes('"/api/privacy"') && worker.includes('"/api/audit"') && worker.includes('"/api/diag"') && worker.includes('await recordCronRun(env)') && worker.includes('await appendAuditLog(env, "subtoken.reset"'), '');
  const overrides = fs.readFileSync(path.join(root, 'scripts', 'apply-sub-overrides.mjs'), 'utf8');
  const effCalls = worker.split('\n').filter((l) => /^body = 生成/.test(l.trim()) && l.includes('effectiveNodeExclude(subMatch, nodeOptions)'));
  check('C8 apply-sub-overrides 把两处节点过滤改为 effectiveNodeExclude', overrides.includes('effectiveNodeExclude(subMatch, nodeOptions)') && effCalls.length === 2 && worker.includes('function effectiveNodeExclude(subMatch, nodeOptions) {'), String(effCalls.length));
  const wf = fs.readFileSync(path.join(root, '.github', 'workflows', 'sync-upstream.yml'), 'utf8');
  check('C9 同步工作流在 apply-node-options 之后运行并校验 apply-sub-overrides', wf.includes('node scripts/apply-sub-overrides.mjs') && wf.includes('node scripts/apply-sub-overrides.mjs --check') && wf.indexOf('apply-sub-overrides.mjs') > wf.indexOf('apply-node-options.mjs') && wf.indexOf('apply-sub-overrides.mjs --check') > wf.indexOf('apply-node-options.mjs --check'), '');
  const panel = fs.readFileSync(path.join(root, 'scripts', 'admin-subs.js'), 'utf8');
  check('C10 面板源码含标签/节点覆盖/隐私/审计/自检/导出入口', ['function saveTag(', 'function saveNodeExclude(', 'function exportLogsCsv(', 'function loadPrivacy(', 'function loadAudit(', 'function runDiag(', 'PRIVACY_API', 'AUDIT_API', 'DIAG_API'].every((s) => panel.includes(s)), '');
  check('C11 免费 KV 写额度保护：cron 记录 30 分钟节流、登录失败日志 10 分钟节流', hidden.includes('CRON_RECORD_MIN_INTERVAL_MS') && hidden.includes('LOGIN_FAIL_LOG_THROTTLE_MS') && hidden.includes('if (last > 0 && now - last < CRON_RECORD_MIN_INTERVAL_MS) return true;') && !hidden.includes('return await kvPutJson(env, KV_CRON_LAST, { at: Date.now() });') && worker.includes('CRON_RECORD_MIN_INTERVAL_MS') && worker.includes('LOGIN_FAIL_LOG_THROTTLE_MS'), '');
}

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nAll sub-stats/log checks passed.');
