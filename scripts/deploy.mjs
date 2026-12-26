#!/usr/bin/env node
/**
 * 部署入口（Workers Builds / GitHub Actions 共用）：每次部署前自动把 wrangler.toml 的
 * Worker 名与 KV 命名空间 id 对齐到当前 Cloudflare 账号里实际在用的那个 Worker。
 *
 * 用法（Cloudflare 控制台 → 该 Worker → Settings → Build → Deploy command）：
 *   node scripts/deploy.mjs
 *
 * 流程：
 *   1. 用 CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID 调 API（Workers Builds 自动注入，或 GitHub Actions 的 secrets）；
 *   2. 读「当前已部署的 Worker」的 settings.bindings，找 name=KV 的 kv_namespace 的 namespace_id；
 *      wrangler.toml 里的 worker 名在账号里不存在时，若账号里只有一个 Worker 就自动采用它（例如用
 *      Deploy to Cloudflare 按钮创建的随机名 Worker）；
 *      读不到就退回列出账号里的 KV 命名空间，取标题里带 warp 的那个（或账号里唯一的那个）；
 *   3. 如果 worker 名或 KV id 和 wrangler.toml 不一样，改写 wrangler.toml（不碰别的配置）；
 *   4. 执行 `npx wrangler deploy`。
 *
 * 没有 token（本地没登录 / 手动跑）或 API 权限不足时只打 WARN，沿用 wrangler.toml 现有 id 继续部署。
 *
 * 调试：
 *   node scripts/deploy.mjs --dry-run        只探测、改写 wrangler.toml，不部署
 *   CLOUDFLARE_API_BASE_URL=...              走自定义 API 地址（测试用）
 *   WRANGLER_BIN=...                         换掉 npx，直接执行该命令（不带参数，用来在测试里替身）
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOML_PATH = path.join(ROOT, 'wrangler.toml');
const API_BASE = (process.env.CLOUDFLARE_API_BASE_URL || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
const DRY_RUN = process.argv.includes('--dry-run');

const log = (m) => console.log(`[deploy] ${m}`);
const warn = (m) => console.warn(`[deploy] WARN ${m}`);

function readToml() {
  if (!existsSync(TOML_PATH)) throw new Error(`找不到 ${TOML_PATH}`);
  return readFileSync(TOML_PATH, 'utf8');
}

function findWorkerName(toml) {
  const m = toml.match(/^\s*name\s*=\s*"([^"]+)"/m);
  return m ? m[1] : 'warp-yaml';
}

/** 把 wrangler.toml 顶层 name = "..." 换成 newName，返回新全文；没找到 name 行就原样返回。 */
function setWorkerName(toml, newName) {
  return toml.replace(/^([ \t]*name[ \t]*=[ \t]*")[^"]*(")/m, `$1${newName}$2`);
}

/**
 * 解析 [[kv_namespaces]] 块，返回 binding = "KV" 的那一块：
 *   { start, end, binding, idLine, idValue }
 * 行号是 0 基、end 为开区间；找不到返回 null。
 */
function findKvBlock(lines, binding = 'KV') {
  const blocks = [];
  let cur = null;
  const flush = () => {
    if (cur) {
      blocks.push(cur);
      cur = null;
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '[[kv_namespaces]]') {
      flush();
      cur = { start: i, end: lines.length, binding: '', idLine: -1, idValue: '' };
      continue;
    }
    if (!cur) continue;
    if (t.startsWith('[')) {
      cur.end = i;
      flush();
      continue;
    }
    const bm = t.match(/^binding\s*=\s*"([^"]+)"/);
    if (bm) cur.binding = bm[1];
    const im = t.match(/^id\s*=\s*"([^"]*)"/);
    if (im) {
      cur.idLine = i;
      cur.idValue = im[1];
    }
  }
  flush();
  return blocks.find((b) => b.binding === binding) || null;
}

/** 把 [[kv_namespaces]] 里 binding="KV" 的 id 换成 newId，返回新全文；没找到这块就原样返回。 */
function setKvId(toml, newId) {
  if (!/^[0-9a-f]{32}$/i.test(newId)) throw new Error(`KV id 格式不对：${newId}`);
  const lines = toml.split(/\r?\n/);
  const block = findKvBlock(lines);
  if (!block) throw new Error('wrangler.toml 里没有 binding = "KV" 的 [[kv_namespaces]] 块');
  if (block.idLine >= 0) {
    lines[block.idLine] = lines[block.idLine].replace(/^(\s*id\s*=\s*")[^"]*(")/, `$1${newId}$2`);
  } else {
    lines.splice(block.start + 1, 0, `id = "${newId}"`);
  }
  return lines.join('\n');
}

async function apiGet(pathname, token) {
  const res = await fetch(`${API_BASE}${pathname}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.success === false) {
    const errs =
      body && Array.isArray(body.errors) && body.errors.length
        ? body.errors.map((e) => `${e.code ?? ''} ${e.message ?? ''}`.trim()).join('; ')
        : `HTTP ${res.status}`;
    throw new Error(`${pathname} -> ${errs}`);
  }
  return body.result;
}

/**
 * 探测账号里 name=KV 的 KV 命名空间 id。
 * 返回 { accountId, workerName, kvId, source }。
 */
async function resolveKvId({ token, accountId, workerName }) {
  const accounts = accountId ? [{ id: accountId }] : (await apiGet('/accounts', token)) || [];
  if (!accounts.length) throw new Error('/accounts 为空，拿不到账号 id');
  const problems = [];
  const kvOf = (settings) =>
    (settings?.bindings || []).find(
      (b) => b && b.type === 'kv_namespace' && b.name === 'KV' && typeof b.namespace_id === 'string' && b.namespace_id
    );
  for (const acc of accounts) {
    // 1) 最准确：当前 Worker 已部署的 KV 绑定
    try {
      const settings = await apiGet(
        `/accounts/${acc.id}/workers/scripts/${encodeURIComponent(workerName)}/settings`,
        token
      );
      const hit = kvOf(settings);
      if (hit) return { accountId: acc.id, workerName, kvId: hit.namespace_id, source: 'Worker 现有 KV 绑定' };
    } catch (e) {
      problems.push(e.message);
      // 1b) wrangler.toml 里的 worker 名在账号里不存在：账号里只有一个 Worker 时直接采用它
      try {
        const scripts = (await apiGet(`/accounts/${acc.id}/workers/scripts`, token)) || [];
        if (scripts.length === 1 && scripts[0]?.id && scripts[0].id !== workerName) {
          const adopted = scripts[0].id;
          const settings = await apiGet(
            `/accounts/${acc.id}/workers/scripts/${encodeURIComponent(adopted)}/settings`,
            token
          );
          const hit = kvOf(settings);
          if (hit) {
            return {
              accountId: acc.id,
              workerName: adopted,
              kvId: hit.namespace_id,
              source: `Worker 现有 KV 绑定（自动采用账号里唯一的 Worker ${adopted}）`,
            };
          }
        }
      } catch (e2) {
        problems.push(e2.message);
      }
    }
    // 2) 退回：账号里的 KV 命名空间列表（标题带 warp 的，或唯一的那个）
    try {
      const list = (await apiGet(`/accounts/${acc.id}/storage/kv/namespaces?per_page=100`, token)) || [];
      const hit = list.find((n) => /warp/i.test(n?.title || '')) || (list.length === 1 ? list[0] : null);
      if (hit?.id) return { accountId: acc.id, workerName, kvId: hit.id, source: `KV 命名空间列表（${hit.title}）` };
    } catch (e) {
      problems.push(e.message);
    }
  }
  throw new Error(`没找到 name=KV 的 KV 绑定：${problems.join(' | ')}`);
}

async function main() {
  const toml = readToml();
  const workerName = findWorkerName(toml);
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '';
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const block = findKvBlock(toml.split(/\r?\n/));
  log(`worker=${workerName} wrangler.toml kv_id=${block?.idValue || '(未设置)'}`);

  if (!token) {
    warn('环境里没有 CLOUDFLARE_API_TOKEN，跳过自动对齐 KV id');
  } else {
    try {
      const found = await resolveKvId({ token, accountId, workerName });
      log(`检测到 account=${found.accountId} worker=${found.workerName} kv_id=${found.kvId}（来源：${found.source}）`);
      let nextToml = toml;
      let changed = false;
      if (found.workerName && found.workerName !== workerName) {
        nextToml = setWorkerName(nextToml, found.workerName);
        changed = true;
        log(`已把 wrangler.toml 的 worker 名从 ${workerName} 更新为 ${found.workerName}`);
      }
      if (found.kvId !== block?.idValue) {
        nextToml = setKvId(nextToml, found.kvId);
        changed = true;
        log(`已把 wrangler.toml 的 KV id 从 ${block?.idValue || '(空)'} 更新为 ${found.kvId}`);
      }
      if (changed) {
        writeFileSync(TOML_PATH, nextToml, 'utf8');
      } else {
        log('wrangler.toml 的 worker 名与 KV id 都与账号一致，无需改动');
      }
    } catch (e) {
      warn(`自动对齐 KV id 失败：${e.message}；沿用 wrangler.toml 现有值继续`);
    }
  }

  if (DRY_RUN) {
    log('--dry-run：不执行 wrangler deploy');
    return 0;
  }

  const customBin = process.env.WRANGLER_BIN;
  const cmd = customBin || 'npx';
  const args = customBin ? [] : ['--yes', 'wrangler', 'deploy'];
  log(`执行：${cmd} ${args.join(' ')}`.trim());
  const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.error) {
    console.error(`[deploy] 启动失败：${r.error.message}`);
    return 1;
  }
  return r.status ?? 1;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((e) => {
    console.error(`[deploy] 未处理错误：${e?.stack || e}`);
    process.exitCode = 1;
  });
