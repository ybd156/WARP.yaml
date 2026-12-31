#!/usr/bin/env node
/**
 * scripts/deploy.mjs 的桩测试（不联网）：
 * 起一个本地假 Cloudflare API，把 deploy.mjs 与 wrangler.toml 复制到临时目录后跑 `--dry-run`，
 * 断言它按预期探测 worker 名 / KV id 并改写 wrangler.toml。
 *
 * 覆盖：
 *   T1 已部署 Worker 的 KV 绑定命中，且 id 与 wrangler.toml 一致 → 不改写
 *   T2 已部署 Worker 的 KV 绑定命中，id 不一致 → 只改 KV id
 *   T3 wrangler.toml 的 worker 名在账号里不存在、账号只有一个 Worker → 自动采用它的名字与 KV id
 *   T4 worker 名不存在、账号有多个 Worker → 退回 KV 命名空间列表（取标题带 warp 的）
 *   T5 没有 token → 只打 WARN，不改写
 *   T6 API 全部 403 → 只打 WARN，不改写，退出码 0
 */

import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DEPLOY = path.join(ROOT, 'scripts', 'deploy.mjs');
const SRC_TOML = path.join(ROOT, 'wrangler.toml');

let failures = 0;
let total = 0;
function check(name, cond, extra = '') {
  total++;
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.error(`  FAIL ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

const TOML = `name = "warp-yaml"
main = "_worker.js"
compatibility_date = "2026-12-19"

[[kv_namespaces]]
binding = "KV"
id = "6fd732ecb8be4133abcfaa849367cefe"
`;
const NEW_KV = 'c57603e036ec4ba19c2a3a95b9d15733';
const ACC = '87b2fe1ae6271686ea878baf7b7cf029';

function makeServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const body = handler(req.url, req.headers);
      if (body === undefined) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ success: true, errors: [], result: body }));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

// 注意：必须异步 spawn —— 假 API 服务器跑在本进程里，spawnSync 会阻塞事件循环导致子进程请求永远等不到响应
function runDeploy({ apiBase, token, accountId = ACC }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-test-'));
  mkdirSync(path.join(dir, 'scripts'));
  copyFileSync(SRC_DEPLOY, path.join(dir, 'scripts', 'deploy.mjs'));
  writeFileSync(path.join(dir, 'wrangler.toml'), TOML, 'utf8');
  const env = { ...process.env, CLOUDFLARE_API_BASE_URL: apiBase };
  delete env.CLOUDFLARE_API_TOKEN;
  delete env.CF_API_TOKEN;
  delete env.CLOUDFLARE_ACCOUNT_ID;
  if (token) env.CLOUDFLARE_API_TOKEN = token;
  if (accountId) env.CLOUDFLARE_ACCOUNT_ID = accountId;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(dir, 'scripts', 'deploy.mjs'), '--dry-run'], {
      cwd: dir,
      env,
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => {
      const toml = readFileSync(path.join(dir, 'wrangler.toml'), 'utf8');
      rmSync(dir, { recursive: true, force: true });
      resolve({ status, out, toml });
    });
  });
}

const settingsHit = (kvId) => ({
  bindings: [
    { type: 'plain_text', name: 'ADMIN', text: 'x' },
    { type: 'kv_namespace', name: 'KV', namespace_id: kvId },
  ],
});

async function main() {
  // T1
  {
    const { srv, port } = await makeServer((url) => {
      if (url === `/accounts/${ACC}/workers/scripts/warp-yaml/settings`) {
        return settingsHit('6fd732ecb8be4133abcfaa849367cefe');
      }
      return undefined;
    });
    const r = await runDeploy({ apiBase: `http://127.0.0.1:${port}`, token: 't' });
    srv.close();
    check('T1 exit 0', r.status === 0, r.out);
    check('T1 toml unchanged', r.toml === TOML, r.toml);
    check('T1 log 无需改动', r.out.includes('无需改动'), r.out);
  }

  // T2
  {
    const { srv, port } = await makeServer((url) => {
      if (url === `/accounts/${ACC}/workers/scripts/warp-yaml/settings`) return settingsHit(NEW_KV);
      return undefined;
    });
    const r = await runDeploy({ apiBase: `http://127.0.0.1:${port}`, token: 't' });
    srv.close();
    check('T2 exit 0', r.status === 0, r.out);
    check('T2 kv id updated', r.toml.includes(`id = "${NEW_KV}"`), r.toml);
    check('T2 name kept', r.toml.includes('name = "warp-yaml"'), r.toml);
  }

  // T3
  {
    const { srv, port } = await makeServer((url) => {
      if (url === `/accounts/${ACC}/workers/scripts/warp-yaml/settings`) return undefined;
      if (url === `/accounts/${ACC}/workers/scripts`) return [{ id: 'small-scene-2dcd' }];
      if (url === `/accounts/${ACC}/workers/scripts/small-scene-2dcd/settings`) return settingsHit(NEW_KV);
      return undefined;
    });
    const r = await runDeploy({ apiBase: `http://127.0.0.1:${port}`, token: 't' });
    srv.close();
    check('T3 exit 0', r.status === 0, r.out);
    check('T3 name adopted', r.toml.includes('name = "small-scene-2dcd"'), r.toml);
    check('T3 kv id adopted', r.toml.includes(`id = "${NEW_KV}"`), r.toml);
  }

  // T4
  {
    const { srv, port } = await makeServer((url) => {
      if (url === `/accounts/${ACC}/workers/scripts/warp-yaml/settings`) return undefined;
      if (url === `/accounts/${ACC}/workers/scripts`) return [{ id: 'a' }, { id: 'b' }];
      if (url.startsWith(`/accounts/${ACC}/storage/kv/namespaces`)) {
        return [
          { id: '11111111111111111111111111111111', title: 'other' },
          { id: NEW_KV, title: 'warp-yaml-KV' },
        ];
      }
      return undefined;
    });
    const r = await runDeploy({ apiBase: `http://127.0.0.1:${port}`, token: 't' });
    srv.close();
    check('T4 exit 0', r.status === 0, r.out);
    check('T4 kv id from list', r.toml.includes(`id = "${NEW_KV}"`), r.toml);
    check('T4 name kept', r.toml.includes('name = "warp-yaml"'), r.toml);
  }

  // T5
  {
    const r = await runDeploy({ apiBase: 'http://127.0.0.1:1', token: '' });
    check('T5 exit 0', r.status === 0, r.out);
    check('T5 toml unchanged', r.toml === TOML, r.toml);
    check('T5 warns', r.out.includes('WARN'), r.out);
  }

  // T6
  {
    const { srv, port } = await makeServer(() => undefined);
    const r = await runDeploy({ apiBase: `http://127.0.0.1:${port}`, token: 't' });
    srv.close();
    check('T6 exit 0', r.status === 0, r.out);
    check('T6 toml unchanged', r.toml === TOML, r.toml);
    check('T6 warns', r.out.includes('WARN'), r.out);
  }

  console.log(`\n${total - failures}/${total} checks passed`);
  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('All deploy.mjs checks passed.');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
