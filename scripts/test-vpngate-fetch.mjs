#!/usr/bin/env node
// fetchVpnGateCsv() 拉取加固的桩测试：不联网，用 vm 抽出 _worker.js 里的 VPN Gate 常量 + fetchVpnGateCsv，
// 替换全局 fetch，验证「本仓库镜像优先、jsDelivr 备用、官方 https/http 兜底、共享总预算、全部失败返回空串」。
// 用法：node scripts/test-vpngate-fetch.mjs

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = fs.readFileSync(path.join(root, '_worker.js'), 'utf8');

function grab(startMarker, endMarker) {
  const i = src.indexOf(startMarker);
  if (i < 0) throw new Error(`_worker.js 缺少锚点: ${startMarker}`);
  const j = src.indexOf(endMarker, i);
  if (j < 0) throw new Error(`_worker.js 缺少锚点: ${endMarker}`);
  return src.slice(i, j);
}

const urlsBlock = grab('const VPNGATE_API_URLS = [', 'const VPNGATE_MAX_NODES');
const timeoutBlock = grab('const VPNGATE_TIMEOUT_MS =', 'const VPNGATE_DIALER_PROXY');
const fnBlock = grab('async function fetchVpnGateCsv()', 'async function loadVPNGatePool');
const uaMatch = src.match(/const VPNGATE_USER_AGENT = "[^"]+";/);
if (!uaMatch) throw new Error('_worker.js 缺少 VPNGATE_USER_AGENT');
if (!src.includes('http://www.vpngate.net/api/iphone/')) throw new Error('缺少 http 兜底地址');

const RAW_HOST = 'https://raw.githubusercontent.com/ybd156/WARP.yaml/vpngate-data/vpngate.csv';
const JSD_HOST = 'https://cdn.jsdelivr.net/gh/ybd156/WARP.yaml@vpngate-data/vpngate.csv';
const HTTPS_HOST = 'https://www.vpngate.net/api/iphone/';
const HTTP_HOST = 'http://www.vpngate.net/api/iphone/';
const ORDER = [RAW_HOST, JSD_HOST, HTTPS_HOST, HTTP_HOST];
const ALL_HOSTS = new Set(ORDER);

let failed = 0;
function check(cond, label) {
  if (cond) console.log(`[ok] ${label}`);
  else {
    console.error(`[FAIL] ${label}`);
    failed += 1;
  }
}

function hang(init) {
  return new Promise((_resolve, reject) => {
    if (init && init.signal) {
      if (init.signal.aborted) reject(new Error('aborted'));
      else init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    }
  });
}

async function runCase({ overrides = {}, fetchImpl }) {
  let code = [urlsBlock, timeoutBlock, uaMatch[0], fnBlock, 'globalThis.__fn = fetchVpnGateCsv;'].join('\n');
  for (const [k, v] of Object.entries(overrides)) code = code.split(k).join(String(v));
  const calls = [];
  const sandbox = {
    fetch: (url, init) => {
      calls.push(String(url));
      return fetchImpl(String(url), init);
    },
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox);
  const t0 = Date.now();
  const out = await sandbox.__fn();
  return { out, calls, ms: Date.now() - t0 };
}

const CSV = '*vpn_servers\r\n#HostName,IP\r\npublic-vpn-1,1.2.3.4\r\n*';
const okRes = (text) => Promise.resolve({ ok: true, text: async () => text });

async function main() {
  // 0) 地址顺序：GitHub 镜像 -> jsDelivr 镜像 -> 官方 https -> 官方 http
  {
    const pos = ORDER.map((u) => urlsBlock.indexOf(u));
    check(pos.every((p) => p >= 0) && pos.every((p, i) => i === 0 || p > pos[i - 1]),
      'case0 VPNGATE_API_URLS 顺序：GitHub 镜像 -> jsDelivr 镜像 -> 官方 https -> 官方 http');
  }
  // 1) GitHub 镜像抛网络异常 -> jsDelivr 镜像兜底成功
  {
    const r = await runCase({
      fetchImpl: (u) => (u === RAW_HOST ? Promise.reject(new Error('network')) : okRes(CSV)),
    });
    check(r.out === CSV && r.calls.length === 2 && r.calls[0] === RAW_HOST && r.calls[1] === JSD_HOST,
      'case1 GitHub 镜像异常 -> jsDelivr 镜像兜底成功');
  }
  // 2) 所有地址都非 2xx -> 空串
  {
    const r = await runCase({
      fetchImpl: () => Promise.resolve({ ok: false, status: 403, text: async () => CSV }),
    });
    check(r.out === '' && r.calls.length === 4 && r.calls.every((u) => ALL_HOSTS.has(u)),
      'case2 四个地址都非 2xx -> 返回空串');
  }
  // 3) GitHub 镜像直接成功 -> 不再请求后面的地址
  {
    const r = await runCase({ fetchImpl: () => okRes(CSV) });
    check(r.out === CSV && r.calls.length === 1 && r.calls[0] === RAW_HOST, 'case3 GitHub 镜像成功即停，不再请求后续地址');
  }
  // 4) GitHub 镜像卡住不返回 -> 单地址超时后 abort，剩余预算给 jsDelivr 并成功
  {
    const r = await runCase({
      overrides: {
        'const VPNGATE_TIMEOUT_MS = 15000;': 'const VPNGATE_TIMEOUT_MS = 400;',
        'const VPNGATE_ATTEMPT_TIMEOUT_MS = 7000;': 'const VPNGATE_ATTEMPT_TIMEOUT_MS = 120;',
      },
      fetchImpl: (u, init) => (u === RAW_HOST ? hang(init) : okRes(CSV)),
    });
    check(r.out === CSV && r.calls.length === 2 && r.calls[1] === JSD_HOST && r.ms < 350,
      `case4 GitHub 镜像挂住 -> abort 后 jsDelivr 成功 (ms=${r.ms})`);
  }
  // 5) 四个地址都卡住 -> 总预算内返回空串
  {
    const r = await runCase({
      overrides: {
        'const VPNGATE_TIMEOUT_MS = 15000;': 'const VPNGATE_TIMEOUT_MS = 400;',
        'const VPNGATE_ATTEMPT_TIMEOUT_MS = 7000;': 'const VPNGATE_ATTEMPT_TIMEOUT_MS = 120;',
      },
      fetchImpl: (_u, init) => hang(init),
    });
    check(r.out === '' && r.calls.length === 4 && r.ms < 450, `case5 四个地址都挂住 -> 返回空串 (ms=${r.ms})`);
  }
  // 6) GitHub 镜像 200 但正文为空 -> 继续兜底
  {
    const r = await runCase({
      fetchImpl: (u) => (u === RAW_HOST ? okRes('') : okRes(CSV)),
    });
    check(r.out === CSV && r.calls.length === 2 && r.calls[1] === JSD_HOST, 'case6 GitHub 镜像正文为空 -> jsDelivr 兜底成功');
  }
  // 7) GitHub 镜像 200 但读正文抛错 -> 继续兜底
  {
    const r = await runCase({
      fetchImpl: (u) => (u === RAW_HOST
        ? Promise.resolve({ ok: true, text: async () => { throw new Error('stream reset'); } })
        : okRes(CSV)),
    });
    check(r.out === CSV && r.calls.length === 2 && r.calls[1] === JSD_HOST, 'case7 GitHub 镜像读正文抛错 -> jsDelivr 兜底成功');
  }
  // 7b) 镜像都失败 -> 回落到官方 https
  {
    const r = await runCase({
      fetchImpl: (u) => (u === HTTPS_HOST ? okRes(CSV) : Promise.reject(new Error('down'))),
    });
    check(r.out === CSV && r.calls.length === 3 && r.calls[2] === HTTPS_HOST,
      'case7b 两个镜像都失败 -> 官方 https 兜底成功');
  }
  // 8) 请求头带 User-Agent: Warp.yaml
  {
    let seenUa = '';
    await runCase({
      fetchImpl: (_u, init) => {
        seenUa = init && init.headers ? init.headers['User-Agent'] || '' : '';
        return okRes(CSV);
      },
    });
    check(seenUa === 'Warp.yaml', 'case8 请求头 User-Agent = Warp.yaml');
  }
  // 9) 流式读取：超时中断时保留已完整收到的行（丢弃半行），不丢已解析的节点
  {
    const enc = new TextEncoder();
    const r = await runCase({
      overrides: {
        'const VPNGATE_TIMEOUT_MS = 15000;': 'const VPNGATE_TIMEOUT_MS = 400;',
        'const VPNGATE_ATTEMPT_TIMEOUT_MS = 7000;': 'const VPNGATE_ATTEMPT_TIMEOUT_MS = 120;',
      },
      fetchImpl: (u, init) => {
        if (u !== RAW_HOST) return okRes(CSV);
        let step = 0;
        return Promise.resolve({
          ok: true,
          body: {
            getReader() {
              return {
                read() {
                  step += 1;
                  if (step === 1) {
                    return Promise.resolve({
                      done: false,
                      value: enc.encode('*vpn_servers\r\n#HostName,IP\r\npublic-vpn-1,1.2.3.4\r\npartial-half'),
                    });
                  }
                  return new Promise((_resolve, reject) => {
                    if (init.signal.aborted) reject(new Error('aborted'));
                    else init.signal.addEventListener('abort', () => reject(new Error('aborted')));
                  });
                },
                cancel() { return Promise.resolve(); },
              };
            },
          },
        });
      },
    });
    check(
      r.out.includes('public-vpn-1,1.2.3.4') && !r.out.includes('partial-half') && r.calls.length === 1 && r.ms < 350,
      `case9 流式读取超时：保留已完整收到的行、丢弃半行，直接返回不再兜底 (ms=${r.ms})`,
    );
  }
  // 10) 流式读取正常结束：分块拼接出完整正文
  {
    const enc = new TextEncoder();
    const chunks = ['*vpn_servers\r\n', '#HostName,IP\r\npublic-vpn-1,1.2.3.4\r\n', '*'];
    const r = await runCase({
      fetchImpl: () => {
        let i = 0;
        return Promise.resolve({
          ok: true,
          body: {
            getReader() {
              return {
                read() {
                  if (i >= chunks.length) return Promise.resolve({ done: true });
                  const value = enc.encode(chunks[i]);
                  i += 1;
                  return Promise.resolve({ done: false, value });
                },
                cancel() { return Promise.resolve(); },
              };
            },
          },
        });
      },
    });
    check(r.out === CSV && r.calls.length === 1, 'case10 流式读取正常结束：分块拼接为完整 CSV');
  }
  // 11) 静态检查：VPN Gate 库存写入有节流（免费 KV 每日 1000 次 put）
  {
    const workerSrc = src;
    check(
      workerSrc.includes('freshJson !== stockJson && Date.now() - stockAt >= 10 * 60 * 1000') &&
        workerSrc.includes('const stockAt = cached && Number.isFinite(cached.at) ? cached.at : 0;'),
      'case11 VPN Gate 库存写入节流：内容未变或 10 分钟内已写过则跳过',
    );
  }

  if (failed) {
    console.error(`${failed} 项失败`);
    process.exit(1);
  }
  console.log('All VPN Gate fetch checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
