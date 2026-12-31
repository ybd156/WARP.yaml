#!/usr/bin/env node
// 节点下发过滤 + 订阅自动更新间隔 + 客户端下载面板测试：
//   A) _worker.js（临时副本 + 内存 KV）：/api/nodes GET/POST、/sub 三种格式过滤、interval 头、
//      VPN Gate 落地节点开关、KV 损坏回退；
//   B) admin/index.html + admin/app.js + admin/nav.js：面板勾选、保存按钮、客户端下载行、脚本逻辑静态检查。
// 用法：node scripts/test-node-options.mjs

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

const html = fs.readFileSync(path.join(adminDir, 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(adminDir, 'app.js'), 'utf8');
const navJs = fs.readFileSync(path.join(adminDir, 'nav.js'), 'utf8');

function countNodes(yaml, proto) {
  const re = new RegExp(`^\\s*- name: "${proto}-\\d+"`, 'gm');
  return (yaml.match(re) || []).length;
}

function groupProxies(yaml, groupName) {
  const lines = yaml.split('\n').filter((l) => !/^\s*#/.test(l));
  const i = lines.findIndex((l) => l.trim() === `- name: ${JSON.stringify(groupName)}`);
  if (i < 0) return null;
  const line = lines.slice(i + 1).find((l) => l.trim().startsWith('proxies:'));
  if (!line) return null;
  const inner = line.trim().replace(/^proxies:\s*\[/, '').replace(/\]$/, '');
  return inner ? inner.split(/,\s*/).map((s) => (s.startsWith('"') ? JSON.parse(s) : s)) : [];
}

/* ============================ A) Worker API ============================ */
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'warp-nodeopts-test-'));
  const tmpWorker = path.join(tmpDir, 'worker.mjs');
  fs.writeFileSync(tmpWorker, fs.readFileSync(path.join(root, '_worker.js'), 'utf8').replace(/^import\s*\{\s*connect\s*\}\s*from\s*["']cloudflare:sockets["'];?\s*$/m, 'const connect = () => { throw new Error("cloudflare:sockets is unavailable in Node tests"); };'));

  const realFetch = globalThis.fetch;
  const REG_HOSTS = [
    'https://api-cloudflareclient-com.cmliussss.net',
    'https://api-cloudflareclient-com.cmliussss.com',
    'https://g-api-cloudflareclient-com.090227.xyz',
    'https://f-api-cloudflareclient-com.090227.xyz',
  ];
  const REG_SPKI = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE' + 'A'.repeat(60);
  let regSeq = 0;
  function regStub(u, init) {
    if (!REG_HOSTS.some((h) => u.startsWith(h + '/'))) return null;
    const method = String((init && init.method) || 'GET').toUpperCase();
    const body = init && init.body ? JSON.parse(String(init.body)) : null;
    const pathPart = u.replace(/^https:\/\/[^/]+(\/v[0-9a-z]+)?/, '');
    const jsonRes = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
    if (method === 'POST' && pathPart === '/reg') {
      regSeq += 1;
      return jsonRes({
        id: 'dev-' + regSeq, token: 'tok-' + regSeq, warp_enabled: true, key_type: body.key_type, tunnel_type: body.tunnel_type,
        config: {
          peers: [{ public_key: 'bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=', endpoint: { v4: '162.159.198.2:443', ports: [443, 500] } }],
          interface: { addresses: { v4: '172.16.0.3', v6: '' } },
        },
      });
    }
    if (pathPart.startsWith('/reg/')) {
      if (method === 'DELETE') return new Response(null, { status: 204 });
      return jsonRes({
        id: pathPart.slice(5), key_type: body && body.key_type, tunnel_type: body && body.tunnel_type,
        config: {
          peers: [{ public_key: REG_SPKI, endpoint: { v4: '162.159.198.2:443', ports: [443, 500] } }],
          interface: { addresses: { v4: '172.16.0.3', v6: '' } },
        },
      });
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
  const gateNode = { name: 'JP住宅-1', host: '203.0.113.7', port: 1194, ca: 'CA', cert: 'CERT', key: 'KEY' };
  const GATE_DISPLAY = '🇯🇵 日本-住宅-1'; // 上游新版展示名：旧名 JP住宅-1 读入时自动迁移
  store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: [gateNode] }));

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

  // ---- /api/nodes 鉴权与默认值 ----
  {
    const r = await call(`${BASE}/api/nodes`);
    check('A1 未登录 GET /api/nodes -> 401', r.status === 401, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/nodes`, { cookie });
    const b = await r.json();
    check('A2 GET /api/nodes 默认 exclude=[] 且返回 4 类与 interval=24',
      r.status === 200 && b.ok === true && Array.isArray(b.exclude) && b.exclude.length === 0
      && JSON.stringify(b.categories) === JSON.stringify(['AmneziaWG', 'MASQUE_H2', 'MASQUE_H3', 'VPNGate'])
      && b.interval === 24, JSON.stringify(b));
  }

  // ---- 默认全部下发 ----
  {
    const r = await call('/sub?token=placeholder');
    check('A3 无 token 时 /sub -> 404', r.status === 404, `got ${r.status}`);
  }
  const tokRes = await (await call(`${BASE}/api/subtoken`, { cookie })).json();
  const token = tokRes.token;
  check('A4 /api/subtoken 返回带 &interval=24 的订阅链接', typeof token === 'string' && tokRes.subUrl.endsWith(`/sub?token=${token}&interval=24`), JSON.stringify(tokRes));

  {
    const r = await call(`/sub?token=${token}`);
    const yaml = await r.text();
    check('A5 默认 /sub YAML 200 且带全部三类节点与落地节点',
      r.status === 200 && countNodes(yaml, 'AmneziaWG') > 0 && countNodes(yaml, 'MASQUE_H2') > 0
      && countNodes(yaml, 'MASQUE_H3') > 0 && yaml.includes(GATE_DISPLAY), `counts ${countNodes(yaml, 'AmneziaWG')}/${countNodes(yaml, 'MASQUE_H2')}/${countNodes(yaml, 'MASQUE_H3')}`);
    check('A6 默认 /sub 响应头 profile-update-interval=24', r.headers.get('profile-update-interval') === '24', String(r.headers.get('profile-update-interval')));
  }

  // ---- 排除单类 ----
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['MASQUE_H3'] } });
    const b = await r.json();
    check('A7 POST exclude=["MASQUE_H3"] -> 200 并回显', r.status === 200 && b.ok === true && JSON.stringify(b.exclude) === JSON.stringify(['MASQUE_H3']), JSON.stringify(b));
    const saved = JSON.parse(store.get('setting:nodes:v1') || '{}');
    check('A8 KV setting:nodes:v1 已写入', JSON.stringify(saved.exclude) === JSON.stringify(['MASQUE_H3']), JSON.stringify(saved));
  }
  {
    const r = await call(`/sub?token=${token}`);
    const yaml = await r.text();
    check('A9 排除 MASQUE_H3 后 YAML 不含 MASQUE_H3 节点，其它两类仍在',
      countNodes(yaml, 'MASQUE_H3') === 0 && countNodes(yaml, 'AmneziaWG') > 0 && countNodes(yaml, 'MASQUE_H2') > 0,
      `counts ${countNodes(yaml, 'AmneziaWG')}/${countNodes(yaml, 'MASQUE_H2')}/${countNodes(yaml, 'MASQUE_H3')}`);
    check('A10 排除后策略组节点名同步减少（不含 MASQUE_H3-1）', !yaml.includes('"MASQUE_H3-1"'));
  }
  {
    const r = await call(`/sub?token=${token}`, { headers: { 'user-agent': 'Shadowrocket/2.2.60' } });
    const txt = Buffer.from((await r.text()).trim(), 'base64').toString('utf8');
    check('A11 Shadowrocket 订阅同样过滤 MASQUE_H3', r.status === 200 && !txt.includes('MASQUE_H3-1') && txt.includes('MASQUE_H2-1') && txt.includes('AmneziaWG-1'), txt.slice(0, 200));
  }
  {
    const r = await call(`/sub?token=${token}`, { headers: { 'user-agent': 'v2rayNG/1.9.0' } });
    const yaml = await r.text();
    check('A12 非小火箭 UA 一律返回 mihomo YAML 且已过滤', r.status === 200 && yaml.includes('proxy-groups:') && countNodes(yaml, 'MASQUE_H3') === 0);
  }

  // ---- interval 参数 ----
  {
    const r6 = await call(`/sub?token=${token}&interval=6`);
    const r999 = await call(`/sub?token=${token}&interval=999`);
    const r0 = await call(`/sub?token=${token}&interval=0`);
    const rabc = await call(`/sub?token=${token}&interval=abc`);
    const rempty = await call(`/sub?token=${token}&interval=`);
    const rfrac = await call(`/sub?token=${token}&interval=12.5`);
    check('A13 interval=6 -> 6', r6.headers.get('profile-update-interval') === '6', String(r6.headers.get('profile-update-interval')));
    check('A14 interval=999 上限钳到 168', r999.headers.get('profile-update-interval') === '168', String(r999.headers.get('profile-update-interval')));
    check('A15 interval=0 下限钳到 1', r0.headers.get('profile-update-interval') === '1', String(r0.headers.get('profile-update-interval')));
    check('A16 interval=abc 回退 24', rabc.headers.get('profile-update-interval') === '24', String(rabc.headers.get('profile-update-interval')));
    check('A17 interval 为空回退 24', rempty.headers.get('profile-update-interval') === '24', String(rempty.headers.get('profile-update-interval')));
    check('A18 interval=12.5 非整数回退 24', rfrac.headers.get('profile-update-interval') === '24', String(rfrac.headers.get('profile-update-interval')));
    const rwg = await call(`/sub?token=${token}`, { headers: { 'user-agent': 'Shadowrocket/2.2.60' } });
    check('A19 Shadowrocket 订阅不带 profile-update-interval 头', rwg.headers.get('profile-update-interval') === null, String(rwg.headers.get('profile-update-interval')));
  }

  // ---- VPN Gate 开关 ----
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['VPNGate'] } });
    check('A20 POST exclude=["VPNGate"] -> 200', r.status === 200, `got ${r.status}`);
    const yaml = await (await call(`/sub?token=${token}`)).text();
    const data = yaml.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    check('A21 排除 VPNGate 后 YAML 不含落地节点与落地自动分组', !data.includes('日本-住宅-1') && !data.includes('JP住宅-1') && !data.includes('落地自动'), data.slice(0, 200));
    const r2 = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: [] } });
    check('A22 POST exclude=[] 恢复全部下发', r2.status === 200);
    const yaml2 = await (await call(`/sub?token=${token}`)).text();
    check('A23 恢复后落地节点与三类节点都回来', yaml2.includes(GATE_DISPLAY) && countNodes(yaml2, 'MASQUE_H3') > 0);
  }

  // ---- Clash Mi iOS 启动测速保护（自动组只放少量候选，手选组仍全量） ----
  {
    const savedPool = store.get('vpngate:pool:v3');
    const manyGate = [
      ['🇯🇵 日本-住宅-1', '203.0.113.7'],
      ['🇹🇭 泰国-住宅-1', '203.0.113.8'],
      ['🇦🇺 澳大利亚-住宅-1', '203.0.113.9'],
      ['🇺🇸 美国-住宅-1', '203.0.113.10'],
      ['🇬🇧 英国-住宅-1', '203.0.113.11'],
      ['🇸🇬 新加坡-住宅-1', '203.0.113.12'],
    ].map(([name, host]) => ({ name, host, port: 1194, ca: 'CA', cert: 'CERT', key: 'KEY' }));
    store.set('vpngate:pool:v3', JSON.stringify({ at: Date.now(), nodes: manyGate }));
    const IOS_UA = 'ClashMi/1.0.9 platform/ios ClashMeta/1.19.36; mihomo/1.19.36';
    const MAC_UA = 'ClashMi/1.0.9 platform/macos ClashMeta/1.19.36; mihomo/1.19.36';
    // Clash Mi 新建/更新订阅时实际发送的默认 UA（SettingConfig.userAgent()）
    const DEFAULT_UA = 'ClashMeta/1.19.35; mihomo/1.19.35';
    const iosYaml = await (await call(`/sub?token=${token}`, { headers: { 'user-agent': IOS_UA } })).text();
    const totalWarp = countNodes(iosYaml, 'AmneziaWG') + countNodes(iosYaml, 'MASQUE_H2') + countNodes(iosYaml, 'MASQUE_H3');
    const iosAuto = groupProxies(iosYaml, '⚡ 自动选择') || [];
    const protoTally = {};
    for (const n of iosAuto) {
      const proto = n.replace(/-\d+(?:-\d+)*$/, '');
      protoTally[proto] = (protoTally[proto] || 0) + 1;
    }
    check('A38 Clash Mi iOS 自动组每类协议仅 1 个候选（共 3 个）',
      iosAuto.length === 3 && protoTally.AmneziaWG === 1 && protoTally.MASQUE_H2 === 1 && protoTally.MASQUE_H3 === 1, JSON.stringify(iosAuto));
    const iosSelect = groupProxies(iosYaml, '🚀 节点选择') || [];
    check('A39 Clash Mi iOS 手选组仍保留全部 WARP 节点 + DIRECT', totalWarp > 6 && iosSelect.length === totalWarp + 2 && iosSelect.includes('AmneziaWG-60') && iosSelect.includes('MASQUE_H3-28'), `${totalWarp}/${iosSelect.length}`);
    const iosLandingAuto = groupProxies(iosYaml, '🏠 落地自动') || [];
    check('A40 Clash Mi iOS 落地自动组最多 2 个 OpenVPN 候选', iosLandingAuto.length >= 1 && iosLandingAuto.length <= 2, JSON.stringify(iosLandingAuto));
    const iosLandingHome = groupProxies(iosYaml, '🏠 落地家宽') || [];
    check('A41 Clash Mi iOS 落地手选组仍含全部 6 个落地节点', manyGate.every((n) => iosLandingHome.includes(n.name)) && iosLandingAuto.every((n) => iosLandingHome.includes(n)), JSON.stringify(iosLandingHome));
    const macYaml = await (await call(`/sub?token=${token}`, { headers: { 'user-agent': MAC_UA } })).text();
    const macAuto = groupProxies(macYaml, '⚡ 自动选择') || [];
    const macLandingAuto = groupProxies(macYaml, '🏠 落地自动') || [];
    check('A42 显式 platform/macos UA 不启用保护：自动组仍含全部 WARP 与全部落地节点',
      macAuto.length === totalWarp && manyGate.every((n) => macLandingAuto.includes(n.name)), `${macAuto.length}/${totalWarp} landing=${macLandingAuto.length}`);
    check('A43 Clash Mi iOS 输出无占位符残留', !iosYaml.split('\n').filter((l) => !/^\s*#/.test(l)).some((l) => /__[A-Z0-9_]+__/.test(l)));
    const defaultYaml = await (await call(`/sub?token=${token}`, { headers: { 'user-agent': DEFAULT_UA } })).text();
    const defaultAuto = groupProxies(defaultYaml, '⚡ 自动选择') || [];
    const defaultLandingAuto = groupProxies(defaultYaml, '🏠 落地自动') || [];
    const defaultSelect = groupProxies(defaultYaml, '🚀 节点选择') || [];
    check('A44 Clash Mi 实际默认 UA（ClashMeta/…; mihomo/…）也启用保护：自动组 3 个、落地自动≤2、手选仍全量',
      defaultAuto.length === 3 && defaultLandingAuto.length >= 1 && defaultLandingAuto.length <= 2 && defaultSelect.length === totalWarp + 2,
      `${DEFAULT_UA} auto=${JSON.stringify(defaultAuto)} landing=${defaultLandingAuto.length} select=${defaultSelect.length}`);
    store.set('vpngate:pool:v3', savedPool);
  }

  // ---- 校验与错误 ----
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['AmneziaWG', 'MASQUE_H2', 'MASQUE_H3'] } });
    const b = await r.json();
    check('A24 三类 WARP 全勾掉 -> 400 至少保留一类', r.status === 400 && b.ok === false && /至少保留一类/.test(b.error), JSON.stringify(b));
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['AmneziaWG', 'MASQUE_H2', 'MASQUE_H3', 'VPNGate'] } });
    check('A25 四类全勾掉 -> 400', r.status === 400, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['Nope'] } });
    const b = await r.json();
    check('A26 未知类型 -> 400 未知的节点类型', r.status === 400 && b.ok === false && /未知的节点类型/.test(b.error), JSON.stringify(b));
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: {} });
    check('A27 请求体缺 exclude -> 400', r.status === 400, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, raw: 'not-json', headers: { 'content-type': 'application/json' } });
    check('A28 非法 JSON -> 400', r.status === 400, `got ${r.status}`);
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'PUT', cookie });
    const b = await r.json();
    check('A29 PUT /api/nodes -> 405', r.status === 405 && /GET 或 POST/.test(b.error || ''), JSON.stringify(b));
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['VPNGate', 'MASQUE_H3', 'MASQUE_H3'] } });
    const b = await r.json();
    check('A30 重复项去重并按固定顺序归一化', r.status === 200 && JSON.stringify(b.exclude) === JSON.stringify(['MASQUE_H3', 'VPNGate']), JSON.stringify(b));
  }
  {
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['AmneziaWG', 'MASQUE_H2'] } });
    const yaml = await (await call(`/sub?token=${token}`)).text();
    check('A31 只保留 MASQUE_H3 时 YAML 仅含该类节点',
      r.status === 200 && countNodes(yaml, 'AmneziaWG') === 0 && countNodes(yaml, 'MASQUE_H2') === 0 && countNodes(yaml, 'MASQUE_H3') > 0,
      `counts ${countNodes(yaml, 'AmneziaWG')}/${countNodes(yaml, 'MASQUE_H2')}/${countNodes(yaml, 'MASQUE_H3')}`);
  }

  // ---- KV 损坏回退 ----
  {
    store.set('setting:nodes:v1', 'not-json');
    const b = await (await call(`${BASE}/api/nodes`, { cookie })).json();
    const yaml = await (await call(`/sub?token=${token}`)).text();
    check('A32 KV 损坏时回退全部下发', JSON.stringify(b.exclude) === JSON.stringify([]) && countNodes(yaml, 'AmneziaWG') > 0 && countNodes(yaml, 'MASQUE_H2') > 0 && countNodes(yaml, 'MASQUE_H3') > 0, JSON.stringify(b));
  }
  {
    store.set('setting:nodes:v1', JSON.stringify({ exclude: ['Bogus', 'MASQUE_H2'] }));
    const b = await (await call(`${BASE}/api/nodes`, { cookie })).json();
    check('A33 KV 含未知类型时归一化丢弃', JSON.stringify(b.exclude) === JSON.stringify(['MASQUE_H2']), JSON.stringify(b));
  }

  // ---- /stats 不受过滤影响 ----
  {
    await call(`${BASE}/api/nodes`, { method: 'POST', cookie, body: { exclude: ['MASQUE_H2', 'MASQUE_H3'] } });
    const st = await (await call('/stats')).json();
    check('A34 /stats 仍统计全部协议节点数', st.ok === true && st.MASQUE_H2 > 0 && st.MASQUE_H3 > 0 && st.AmneziaWG > 0, JSON.stringify(st));
  }

  // ---- 附加订阅同样生效 ----
  {
    const created = await (await call(`${BASE}/api/subs`, { method: 'POST', cookie, body: { name: '用户1' } })).json();
    const extraTok = created.sub && created.sub.token;
    const yaml = await (await call(`/sub?token=${extraTok}`)).text();
    check('A35 附加订阅 /sub 也按同一过滤设置下发（仅 AmneziaWG）',
      typeof extraTok === 'string' && countNodes(yaml, 'AmneziaWG') > 0 && countNodes(yaml, 'MASQUE_H2') === 0 && countNodes(yaml, 'MASQUE_H3') === 0,
      `counts ${countNodes(yaml, 'AmneziaWG')}/${countNodes(yaml, 'MASQUE_H2')}/${countNodes(yaml, 'MASQUE_H3')}`);
    const extView = (created.sub && created.sub.subUrl) || '';
    check('A36 附加订阅 subUrl 同样带 &interval=24', extView.endsWith(`/sub?token=${extraTok}&interval=24`), extView);
  }

  // ---- 密码校验：未登录 POST 不落库 ----
  {
    store.delete('setting:nodes:v1');
    const r = await call(`${BASE}/api/nodes`, { method: 'POST', body: { exclude: ['MASQUE_H3'] } });
    check('A37 未登录 POST 不写 KV', r.status === 401 && !store.has('setting:nodes:v1'), `got ${r.status}`);
  }
}

/* ============================ B) 面板静态检查 ============================ */
{
  check('B1 面板含 panel-nodes 区块', /<section class="panel panel-nodes"/.test(html));
  const cats = [...html.matchAll(/data-node-cat="([A-Za-z0-9_]+)"/g)].map((m) => m[1]);
  check('B2 四个勾选框按顺序 AmneziaWG/MASQUE_H2/MASQUE_H3/VPNGate', JSON.stringify(cats) === JSON.stringify(['AmneziaWG', 'MASQUE_H2', 'MASQUE_H3', 'VPNGate']), JSON.stringify(cats));
  check('B3 保存按钮 #btn-save-nodes 存在', /id="btn-save-nodes"/.test(html) && /保存下发设置/.test(html));
  check('B4 状态提示 #nodes-status 存在', /id="nodes-status"/.test(html));
  check('B5 面板说明写明勾选=不下发', /勾选/.test(html) && /不下发/.test(html));
  check('B6 面板含 panel-clients 区块', /<section class="panel panel-clients"/.test(html));
  const rows = [...html.matchAll(/<a class="clients-row" href="([^"]+)"/g)].map((m) => m[1]);
  check('B7 客户端下载 6 行且每系统一个推荐', rows.length === 6, JSON.stringify(rows));
  check('B8 推荐链接正确（Clash Verge Rev / FlClash / CMFA / Clash Mi / OpenClash）',
    rows.filter((u) => u === 'https://github.com/clash-verge-rev/clash-verge-rev/releases').length === 2
    && rows.includes('https://github.com/chen08209/FlClash/releases')
    && rows.includes('https://github.com/MetaCubeX/ClashMetaForAndroid/releases')
    && rows.includes('https://apps.apple.com/app/clash-mi/id6744321968')
    && rows.includes('https://github.com/vernesong/OpenClash/releases'), JSON.stringify(rows));
  check('B9 外链带 target=_blank 与 rel=noopener', (html.match(/class="clients-row"[^>]*target="_blank" rel="noopener noreferrer"/g) || []).length === 6);
  check('B10 客户端面板含系统名（Windows/macOS/Linux/Android/iOS/OpenWrt）',
    ['Windows', 'macOS', 'Linux', 'Android', 'iOS', 'OpenWrt'].every((s) => html.includes(s)));

  check('B11 app.js 调用 /api/nodes', appJs.includes('/api/nodes'));
  check('B12 app.js 含 loadNodeOptions 与 syncNodeOptionsUI', /function loadNodeOptions\b/.test(appJs) && /function syncNodeOptionsUI\b/.test(appJs));
  check('B13 app.js 含 saveNodeOptions', /function saveNodeOptions\b/.test(appJs));
  check('B14 app.js 的 el 引用节点勾选框与按钮', /nodeChecks/.test(appJs) && /btnSaveNodes/.test(appJs) && /nodesStatus/.test(appJs));
  check('B15 app.js 绑定保存按钮点击', /btnSaveNodes\.addEventListener\("click"/.test(appJs));
  check('B16 app.js loadInitial 调 loadNodeOptions', /await loadNodeOptions\(\)/.test(appJs));
  check('B17 nav.js 把 panel-nodes 归到 nodes、panel-clients 归到 clients', /panel-nodes/.test(navJs) && /panel-clients/.test(navJs) && /"nodes"/.test(navJs) && /"clients"/.test(navJs));
  check('B18 保存时提交的是未勾选项（exclude）', /api\("\/api\/nodes",\s*\{\s*method:\s*"POST",\s*body:\s*\{\s*exclude:\s*next\s*\}\s*\}\)/.test(appJs));
}

console.log(failures ? `\n${failures} node-options check(s) failed.` : '\nAll node-options checks passed.');
process.exit(failures ? 1 : 0);
