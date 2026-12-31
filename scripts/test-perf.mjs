#!/usr/bin/env node
// /sub 热路径性能补丁测试：
//   A) 静态检查：ctx 传递、waitUntil 后台化、matchSubscription 并行 KV 读、凭证并行读均在位
//   B) Worker 行为：
//      T1 传入 ctx 时拉取记录走 ctx.waitUntil（响应返回时后台任务已登记，等待后统计落 KV）
//      T2 不传 ctx 时仍同步等待（响应返回即已落 KV，测试确定性不变）
//      T3 无效 token 不调度后台任务
//      T4 matchSubscription 的多次 KV 读确实并发（max in-flight >= 2）
// 用法：node scripts/test-perf.mjs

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

/* ============================ A) 静态检查 ============================ */
{
  const worker = fs.readFileSync(path.join(root, '_worker.js'), 'utf8');
  const hidden = fs.readFileSync(path.join(root, 'scripts', 'hidden-admin-src.js'), 'utf8');
  const perf = fs.readFileSync(path.join(root, 'scripts', 'apply-perf.mjs'), 'utf8');
  check('A1 fetch 入口接住 ctx', worker.includes('async fetch(request, env, ctx) {'), '');
  check('A2 handleSub 签名带 ctx 且收到 ctx', worker.includes('includeIpv6 = false, clientIp = "", ctx = null) {')
    && worker.includes('requestClientIp(request), ctx);'), '');
  check('A3 拉取记录经 runInBackground 后台执行', worker.includes('await runInBackground(ctx, recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua));'), '');
  check('A4 runInBackground 实现在隐藏后台片段', hidden.includes('function runInBackground(ctx, promise) {')
    && hidden.includes('ctx.waitUntil(Promise.resolve(promise).catch(() => {}));'), '');
  check('A5 matchSubscription 并行读 token/到期/附加列表', hidden.includes('const [main, list, mainExpiresAt] = await Promise.all(['), '');
  check('A6 handleSub 主订阅凭证并行读', worker.includes('const [wg, masque] = ownCreds')
    && worker.includes(': await Promise.all([kvJson(env, KV_WG), kvJson(env, KV_MASQUE)]);'), '');
  check('A7 apply-perf 注明必须最后应用', perf.includes('必须在 apply-sub-stats.mjs 之后运行'), '');
  check('A8 隐藏后台片段与 _worker.js 内嵌块保持一致', (() => {
    const m = worker.replace(/\r\n/g, '\n').match(/\/\* ==== HIDDEN_ADMIN_START ==== \*\/\n([\s\S]*?)\n\/\* ==== HIDDEN_ADMIN_END ==== \*\//);
    if (!m) return false;
    const a = m[1].trim();
    const b = hidden.replace(/\r\n/g, '\n')
      .replace(/^\/\* ==== HIDDEN_ADMIN_START ==== \*\/\n/, '')
      .replace(/\n\/\* ==== HIDDEN_ADMIN_END ==== \*\/\s*$/, '')
      .trim();
    return a === b;
  })(), '');
}

/* ============================ B) Worker 行为 ============================ */
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-perf-test-'));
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
        : ext === 'css' ? 'text/css; charset=utf-8' : 'application/octet-stream';
      return new Response(fs.readFileSync(p), { status: 200, headers: { 'content-type': ct } });
    }
    return realFetch(input, init);
  };

  const { default: worker } = await import(pathToFileURL(tmpWorker).href);

  const store = new Map();
  let inflight = 0;
  let maxInflight = 0;
  const KV = {
    async get(k) {
      inflight += 1;
      if (inflight > maxInflight) maxInflight = inflight;
      try {
        await Promise.resolve();
        return store.has(k) ? store.get(k) : null;
      } finally {
        inflight -= 1;
      }
    },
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
    publicKey: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60), addressV4: '172.16.0.2', addressV6: '',
    serverV4: '162.159.198.2',
  }));
  store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: [] }));
  const TOKEN = 'perfmain1234';
  store.set('auth:subToken', JSON.stringify({ token: TOKEN, ts: 1 }));

  const HOST = 'example.com';
  const env = { ADMIN: 's3cret-pass', KV };
  const mkReq = (p, ip) => new Request(`https://${HOST}${p}`, { headers: { 'user-agent': 'TestAgent/1.0', 'cf-connecting-ip': ip } });
  const stats = () => JSON.parse(store.get('sub:mainStats:v1') || '{}');

  // T1：带 ctx → 拉取记录挂到 waitUntil，响应不等它
  const pending = [];
  const ctx = { waitUntil(p) { pending.push(p); } };
  const r1 = await worker.fetch(mkReq(`/sub?token=${TOKEN}`, '203.0.113.7'), env, ctx);
  check('T1a 带 ctx 的 /sub 返回 200', r1.status === 200, String(r1.status));
  check('T1b 拉取记录已登记到 ctx.waitUntil', pending.length >= 1, `pending=${pending.length}`);
  await Promise.all(pending);
  check('T1c 等待后台任务后主订阅拉取计数/Ip 已写入 KV', stats().pulls === 1 && stats().lastPullIp === '203.0.113.7', JSON.stringify(stats()));

  // T2：不带 ctx → 保持同步等待（单测两参调用下响应返回即已落 KV）
  const r2 = await worker.fetch(mkReq(`/sub?token=${TOKEN}`, '198.51.100.9'), env);
  check('T2a 不带 ctx 的 /sub 返回 200 且响应返回时统计已更新', r2.status === 200 && stats().lastPullIp === '198.51.100.9', JSON.stringify(stats()));

  // T3：无效 token 不登记后台任务
  const before = pending.length;
  const r3 = await worker.fetch(mkReq('/sub?token=wrong-token-xyz', '203.0.113.7'), env, ctx);
  check('T3 无效 token 404 且不调度后台任务', r3.status === 404 && pending.length === before, `status=${r3.status} pending=${pending.length}`);

  // T4：matchSubscription 并行读（首轮 KV 读同时发起多个 get）
  maxInflight = 0;
  const pending2 = [];
  const r4 = await worker.fetch(mkReq(`/sub?token=${TOKEN}`, '192.0.2.77'), env, { waitUntil(p) { pending2.push(p); } });
  check('T4 主订阅匹配阶段并发 KV 读（max in-flight >= 2）', r4.status === 200 && maxInflight >= 2, `maxInflight=${maxInflight} status=${r4.status}`);
  await Promise.all(pending2);

  globalThis.fetch = realFetch;
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} perf check(s) failed.`);
  process.exit(1);
}
console.log('\nAll perf checks passed.');
