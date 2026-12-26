#!/usr/bin/env node
// 「重新初始化 / 重置链接」真正让旧配置失效 —— 补丁：
//
//   1) _worker.js
//      - handleReg：覆盖 KV_WG / KV_MASQUE 之前读出旧设备，新设备写入后调用
//        revokeReplacedDevice(env, prev, d, kind) 注销旧设备（注销失败进待注销队列，cron 重试）；
//        响应体加 `revoked: { wg, masque }` 供排障。
//      - handleSubTokenReset：重置订阅链接时同时轮换主订阅的 WARP 凭证
//        （registerSubCredentials 注册新 wg+masque → 写 KV → 注销旧设备 → 换 token）。
//   2) scripts/hidden-admin-src.js（同模块注入的函数，供上面两处调用）：
//      KV_REVOKE_QUEUE、queuePendingRevoke、sweepPendingRevokes、revokeReplacedDevice；
//      sweepExpiredExtraSubs 开头顺带重试待注销队列（scheduled cron 每分钟触发）。
//   3) admin/app.js + admin/index.html：确认框 / 提示文案说明「旧配置立即失效」。
//      admin/ 目录在 sync-upstream 时会被上游重置，所以文案改动必须落在本脚本里。
//
// 用法：
//   node scripts/apply-reinit-revoke.mjs          幂等应用补丁并校验
//   node scripts/apply-reinit-revoke.mjs --check  只校验（CI 用，不写文件）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerFile = path.join(root, '_worker.js');
const hiddenSrcFile = path.join(root, 'scripts', 'hidden-admin-src.js');
const appFile = path.join(root, 'admin', 'app.js');
const indexFile = path.join(root, 'admin', 'index.html');
const checkOnly = process.argv.includes('--check');

const problems = [];
const notes = [];

/* ============================ _worker.js ============================ */
{
  const original = fs.readFileSync(workerFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let text = original;

  function replaceOnce(label, oldStr, newStr, appliedIf) {
    const o = toEol(oldStr);
    const n = toEol(newStr);
    if (text.includes(n)) return; // 已应用
    if (appliedIf && text.includes(toEol(appliedIf))) return; // 已被后续补丁改写（如 subUrl 追加 &interval=24）
    const count = text.split(o).length - 1;
    if (count !== 1) {
      problems.push(`${label}：锚点出现 ${count} 次（期望 1 次）`);
      return;
    }
    text = text.replace(o, n);
    notes.push(`${label}：已应用`);
  }

  // --- handleReg：先读旧设备，写完新设备后注销旧设备 ---
  replaceOnce(
    '_worker.js handleReg 变量声明',
    [
      '    let wgDev = null;',
      '    let masqueDev = null;',
    ].join('\n'),
    [
      '    let wgDev = null;',
      '    let masqueDev = null;',
      '    let revokedWg = true;',
      '    let revokedMasque = true;',
    ].join('\n'),
  );

  replaceOnce(
    '_worker.js handleReg runWg',
    [
      '            const dev = await dedupe("wg", async () => {',
      '                const d = await registerWireguard(stats);',
      '                await kvPutJson(env, KV_WG, d);',
      '                return d;',
      '            });',
    ].join('\n'),
    [
      '            const dev = await dedupe("wg", async () => {',
      '                const prev = await kvReadJsonDirect(env, KV_WG).catch(() => null);',
      '                const d = await registerWireguard(stats);',
      '                await kvPutJson(env, KV_WG, d);',
      '                revokedWg = await revokeReplacedDevice(env, prev, d, "wg");',
      '                return d;',
      '            });',
    ].join('\n'),
  );

  replaceOnce(
    '_worker.js handleReg runMasque',
    [
      '            const dev = await dedupe("masque", async () => {',
      '                const d = await registerMasque(stats);',
      '                await kvPutJson(env, KV_MASQUE, d);',
      '                return d;',
      '            });',
    ].join('\n'),
    [
      '            const dev = await dedupe("masque", async () => {',
      '                const prev = await kvReadJsonDirect(env, KV_MASQUE).catch(() => null);',
      '                const d = await registerMasque(stats);',
      '                await kvPutJson(env, KV_MASQUE, d);',
      '                revokedMasque = await revokeReplacedDevice(env, prev, d, "masque");',
      '                return d;',
      '            });',
    ].join('\n'),
  );

  replaceOnce(
    '_worker.js handleReg 响应体',
    [
      '        masque: masqueSummary(masqueDev || (wantMasque ? await kvJson(env, KV_MASQUE) : null)),',
      '        tried: stats.tries,',
      '        elapsed,',
      '    };',
    ].join('\n'),
    [
      '        masque: masqueSummary(masqueDev || (wantMasque ? await kvJson(env, KV_MASQUE) : null)),',
      '        tried: stats.tries,',
      '        elapsed,',
      '        revoked: { wg: revokedWg, masque: revokedMasque },',
      '    };',
    ].join('\n'),
  );

  // --- handleSubTokenReset：换 token 的同时轮换主订阅凭证并注销旧设备 ---
  replaceOnce(
    '_worker.js handleSubTokenReset',
    [
      'async function handleSubTokenReset(env, url, host, ua) {',
      '    // 先取当前记录，确保新 token 与旧值不同（同一毫秒内连续重置也成立）',
      '    // readSubTokenRecord 直读 KV（token 不在内存缓存白名单），这里的 kvPutJson 也不需要',
      '    // 失效任何缓存：别的 isolate 下一次 /sub 直读 KV 就会拿到新 token，旧 token 立刻失效。',
      '    const previous = await readSubTokenRecord(env);',
      '    const next = uniqueSubToken(env, host, ua, previous);',
      '    await kvPutJson(env, KV_SUB_TOKEN, next);',
      '    const token = next.token;',
      '    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}` });',
      '}',
    ].join('\n'),
    [
      'async function handleSubTokenReset(env, url, host, ua) {',
      '    // 重置链接同时轮换主订阅的 WARP 设备凭证：旧链接立即 404，旧配置（即使不更新订阅）也立即失效',
      '    // 旧设备必须直读 KV（绕过 5 分钟内存缓存），否则别的 isolate 刚换过设备时会注销错对象、漏注销真旧设备',
      '    const oldWg = await kvReadJsonDirect(env, KV_WG).catch(() => null);',
      '    const oldMasque = await kvReadJsonDirect(env, KV_MASQUE).catch(() => null);',
      '    let creds = null;',
      '    try {',
      '        creds = await registerSubCredentials();',
      '    } catch (e) {',
      '        return json({ ok: false, error: `重置失败：新凭证注册失败（${errText(e)}）` }, 502);',
      '    }',
      '    const wroteWg = await kvPutJson(env, KV_WG, creds.wg);',
      '    const wroteMasque = await kvPutJson(env, KV_MASQUE, creds.masque);',
      '    if (!wroteWg || !wroteMasque) {',
      '        try {',
      '            await revokeDeviceCred(creds.wg);',
      '            await revokeDeviceCred(creds.masque);',
      '        } catch { /* 回滚新设备失败不影响报错 */ }',
      '        return json({ ok: false, error: "重置失败：写入 KV 失败" }, 500);',
      '    }',
      '    const revokedWg = await revokeReplacedDevice(env, oldWg, creds.wg, "wg");',
      '    const revokedMasque = await revokeReplacedDevice(env, oldMasque, creds.masque, "masque");',
      '    // 先取当前记录，确保新 token 与旧值不同（同一毫秒内连续重置也成立）',
      '    // readSubTokenRecord 直读 KV（token 不在内存缓存白名单），这里的 kvPutJson 也不需要',
      '    // 失效任何缓存：别的 isolate 下一次 /sub 直读 KV 就会拿到新 token，旧 token 立刻失效。',
      '    const previous = await readSubTokenRecord(env);',
      '    const next = uniqueSubToken(env, host, ua, previous);',
      '    await kvPutJson(env, KV_SUB_TOKEN, next);',
      '    const token = next.token;',
      '    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}`, revoked: { wg: revokedWg, masque: revokedMasque } });',
      '}',
    ].join('\n'),
    '    const revokedWg = await revokeReplacedDevice(env, oldWg, creds.wg, "wg");',
  );

  if (text !== original && !checkOnly) fs.writeFileSync(workerFile, text);
}

/* ============================ 校验：_worker.js（注入完成后调用） ============================ */
function verifyWorker() {
  const lf = fs.readFileSync(workerFile, 'utf8').replace(/\r\n/g, '\n');
  const need = [
    ['handleReg 读旧 wg', 'const prev = await kvReadJsonDirect(env, KV_WG).catch(() => null);'],
    ['handleReg 读旧 masque', 'const prev = await kvReadJsonDirect(env, KV_MASQUE).catch(() => null);'],
    ['handleReg 注销旧 wg', 'revokedWg = await revokeReplacedDevice(env, prev, d, "wg");'],
    ['handleReg 注销旧 masque', 'revokedMasque = await revokeReplacedDevice(env, prev, d, "masque");'],
    ['handleReg 响应 revoked', 'revoked: { wg: revokedWg, masque: revokedMasque },'],
    ['handleSubTokenReset 轮换凭证', 'creds = await registerSubCredentials();'],
    ['handleSubTokenReset 注销旧 wg', 'revokeReplacedDevice(env, oldWg, creds.wg, "wg")'],
    ['handleSubTokenReset 注销旧 masque', 'revokeReplacedDevice(env, oldMasque, creds.masque, "masque")'],
    ['hidden: KV_REVOKE_QUEUE', 'const KV_REVOKE_QUEUE = "warp:revokePending:v1";'],
    ['hidden: queuePendingRevoke', 'async function queuePendingRevoke(env, dev, kind) {'],
    ['hidden: sweepPendingRevokes', 'async function sweepPendingRevokes(env) {'],
    ['hidden: revokeReplacedDevice', 'async function revokeReplacedDevice(env, oldDev, newDev, kind) {'],
    ['hidden: sweep 重试待注销', 'try { await sweepPendingRevokes(env); } catch { /* 待注销队列重试失败：下次再试 */ }'],
  ];
  for (const [label, needle] of need) {
    if (!lf.includes(needle)) problems.push(`缺少：${label}（${needle}）`);
  }
}

/* ============================ admin/app.js 文案 ============================ */
{
  const original = fs.readFileSync(appFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let text = original;

  function swapText(label, oldStr, newStr) {
    const o = toEol(oldStr);
    const n = toEol(newStr);
    if (text.includes(n)) return;
    const count = text.split(o).length - 1;
    if (count !== 1) {
      problems.push(`admin/app.js ${label}：锚点出现 ${count} 次（期望 1 次）`);
      return;
    }
    text = text.replace(o, n);
    notes.push(`admin/app.js ${label}：已更新文案`);
  }

  swapText(
    '重新初始化确认框',
    [
      '                desc: "覆盖当前的 WireGuard 与 MASQUE 凭证。",',
      '                impactTitle: "影响范围",',
      '                impact: [',
      '                    { text: "WireGuard 与 MASQUE 凭证将被覆盖", icon: "i-key", tone: "is-danger" },',
      '                    { text: "已导入的客户端需要重新拉取订阅", icon: "i-refresh", tone: "is-accent" },',
      '                    { text: "流程约需 10–40 秒，取决于注册服务响应速度", icon: "i-clock", tone: "" }',
    ].join('\n'),
    [
      '                desc: "重新注册 WireGuard 与 MASQUE 凭证，并注销当前设备。",',
      '                impactTitle: "影响范围",',
      '                impact: [',
      '                    { text: "旧设备会被注销，已导入客户端的旧配置立即失效（无需更新订阅）", icon: "i-key", tone: "is-danger" },',
      '                    { text: "订阅会自动下发新凭证，已导入的客户端重新拉取订阅即可恢复", icon: "i-refresh", tone: "is-accent" },',
      '                    { text: "流程约需 10–40 秒，取决于注册服务响应速度", icon: "i-clock", tone: "" }',
    ].join('\n'),
  );

  swapText(
    '重置链接确认框',
    [
      '            title: "重置订阅链接？",',
      '            desc: "当前订阅链接会立即失效，已导入的客户端将无法继续拉取配置。",',
      '            impactTitle: "影响范围",',
      '            impact: [',
      '                { text: "旧链接立即失效，无法再拉取配置", icon: "i-alert-triangle", tone: "is-danger" },',
      '                { text: "已导入的客户端需要重新添加新链接", icon: "i-refresh", tone: "is-danger" },',
      '                { text: "新链接会立即生成，可重新复制或扫码", icon: "i-check-circle", tone: "is-accent" }',
      '            ],',
    ].join('\n'),
    [
      '            title: "重置订阅链接？",',
      '            desc: "重新生成订阅链接并轮换 WARP 设备凭证：旧链接、旧配置都会立即失效。",',
      '            impactTitle: "影响范围",',
      '            impact: [',
      '                { text: "旧链接立即失效，无法再拉取配置", icon: "i-alert-triangle", tone: "is-danger" },',
      '                { text: "旧设备会被注销，已导入客户端的旧配置立即失效（无需更新订阅）", icon: "i-alert-triangle", tone: "is-danger" },',
      '                { text: "新链接与新凭证一起生成，重新复制即可导入", icon: "i-check-circle", tone: "is-accent" }',
      '            ],',
    ].join('\n'),
  );

  swapText(
    '重置中提示',
    '        log("正在重置订阅链接…", "info");',
    '        log("正在重置订阅链接并轮换凭证（约需 10–40 秒）…", "info");',
  );
  swapText(
    '重置成功日志',
    '            log("订阅链接已重置，旧链接已失效，新链接已生成", "ok");',
    '            log("订阅链接与凭证已重置，旧链接和旧配置均已失效", "ok");',
  );
  swapText(
    '重置成功 toast',
    '            toast("订阅链接已重置，旧链接已失效", "ok");',
    '            toast("订阅链接已重置，旧链接与旧配置均已失效", "ok");',
  );

  if (text !== original && !checkOnly) fs.writeFileSync(appFile, text);
}

/* ============================ admin/index.html 文案 ============================ */
{
  const original = fs.readFileSync(indexFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let text = original;

  const oldHtml = '                        <span>旧链接会立即失效，所有已导入的客户端都需要重新添加。</span>';
  const newHtml = '                        <span>旧链接立即失效，同时轮换 WARP 凭证：已导入客户端的旧配置也立即失效。</span>';
  if (!text.includes(toEol(newHtml))) {
    const count = text.split(toEol(oldHtml)).length - 1;
    if (count !== 1) problems.push(`admin/index.html 重置说明：锚点出现 ${count} 次（期望 1 次）`);
    else { text = text.replace(toEol(oldHtml), toEol(newHtml)); notes.push('admin/index.html 重置说明：已更新文案'); }
  }
  if (text !== original && !checkOnly) fs.writeFileSync(indexFile, text);
}

// 关键：让 _worker.js 里的隐藏后台块同步到最新的 hidden-admin-src.js（新增的注销辅助函数）。
if (!problems.length) {
  try {
    const entryScript = path.join(root, 'scripts', 'apply-admin-entry.mjs');
    if (fs.existsSync(entryScript)) {
      execFileSync(process.execPath, [entryScript, ...(checkOnly ? ['--check'] : [])], {
        cwd: root, stdio: 'pipe', encoding: 'utf8',
      });
    }
  } catch (e) {
    const msg = e && e.stdout ? String(e.stdout) : (e && e.message ? e.message : String(e));
    console.error('[fail] apply-admin-entry.mjs 校验/应用未通过：\n' + msg);
    process.exit(1);
  }
}
verifyWorker();

/* ============================ 结果 ============================ */
if (problems.length) {
  for (const p of problems) console.error('[fail] ' + p);
  process.exit(1);
}

if (notes.length && !checkOnly) for (const n of notes) console.log('  - ' + n);
if (checkOnly) console.log('Re-init / reset revoke patch check passed.');
else console.log('Re-init / reset revoke patch applied and verified.');
