#!/usr/bin/env node
// 给 _worker.js / admin/login.html 注入「首次部署引导」：
// 首次部署（未配置 env.ADMIN 且 KV 里没有 auth:admin:v1）时，访问 / 或 /setup 显示引导页，
// 设置管理员账号、密码与后台入口路径（可随机生成），配置写入 KV 后以加盐哈希作为 env.ADMIN 的有效值。
// 初始化完成后 / 与 /setup 返回 404，只保留隐藏入口路径可进入后台。
// 注入内容来自 scripts/onboarding-src.js，重复运行幂等。
// 注意：必须在 apply-admin-entry.mjs 之后运行（依赖其 /* HIDDEN_ADMIN_HOOK */ 锚点）。
//
// 用法：
//   node scripts/apply-onboarding.mjs          应用并校验
//   node scripts/apply-onboarding.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerPath = path.join(root, '_worker.js');
const loginPath = path.join(root, 'admin', 'login.html');
const fragmentPath = path.join(root, 'scripts', 'onboarding-src.js');
const checkOnly = process.argv.includes('--check');

const fragment = fs.readFileSync(fragmentPath, 'utf8').replace(/\r\n/g, '\n').trim();
if (!fragment.includes('/* ==== ONBOARDING_START ==== */') ||
    !fragment.includes('/* ==== ONBOARDING_END ==== */')) {
  console.error('[fatal] onboarding-src.js 缺少 ONBOARDING 标记');
  process.exit(1);
}

const problems = [];

function swapIn(text, label, oldStr, newStr) {
  if (text.includes(newStr)) return text;
  const count = text.split(oldStr).length - 1;
  if (count !== 1) {
    problems.push(`${label} 锚点应恰好出现 1 次，实际 ${count} 次`);
    return text;
  }
  return text.replace(oldStr, newStr);
}

/* ============================ 1) _worker.js ============================ */

const BLOCK_RE = /\/\* ==== ONBOARDING_START ==== \*\/[\s\S]*?\/\* ==== ONBOARDING_END ==== \*\/\n?/;
const HOOK_RE = /\n[ \t]*\/\* ONBOARDING_HOOK \*\/\n[\s\S]*?if \(__onboardCfg\) env = withOnboardingAdmin\(env, __onboardCfg\);/;

const HOOK = [
  '            /* ONBOARDING_HOOK */',
  '            const __skipOnboard = pathname === "/sub" || pathname === "/stats";',
  '            const __onboardCfg = __skipOnboard ? null : await readOnboardingConfig(env);',
  '            if (!__skipOnboard && !__onboardCfg && !(env && env.ADMIN)) {',
  '                const __onboard = await handleOnboarding(request, env, url, host, ua, method);',
  '                if (__onboard) return __onboard;',
  '            }',
  '            if (__onboardCfg) env = withOnboardingAdmin(env, __onboardCfg);',
  '',
].join('\n');

// —— handleLogin：账号 + 加盐哈希换算 ——
const LOGIN_OLD = [
  '    const password = payload && typeof payload.password === "string" ? payload.password : "";',
  '',
  '    const expect = authKey(env, host, ua);',
  '    const candidate = md5(password + host + ua);',
  '    if (!password || !safeEqual(candidate, expect)) {',
].join('\n');

const LOGIN_NEW = [
  '    const password = payload && typeof payload.password === "string" ? payload.password : "";',
  '    const username = payload && typeof payload.username === "string" ? payload.username.trim() : "";',
  '',
  '    const expect = authKey(env, host, ua);',
  '    const __login = await onboardingLoginSecret(env, username, password);',
  '    const candidate = md5(__login.secret + host + ua);',
  '    if (!password || !__login.okUser || !safeEqual(candidate, expect)) {',
].join('\n');

const LOGIN_ERR_OLD = '        return json({ ok: false, error: "密码错误" }, 401);';
const LOGIN_ERR_NEW = '        return json({ ok: false, error: "账号或密码不正确" }, 401);';

// —— 内置回退登录页（fallbackLoginHtml）：加账号输入框并提交 username ——
const FALLBACK_LABEL_OLD = '            <label class="field-label" for="password">管理员密码</label>';
const FALLBACK_LABEL_NEW = [
  '            <label class="field-label" for="username">管理员账号</label>',
  '            <div class="input-shell">',
  '                <input id="username" name="username" type="text" autocomplete="username"',
  '                       placeholder="请输入管理员账号">',
  '            </div>',
  '',
  FALLBACK_LABEL_OLD,
].join('\n');

const FALLBACK_PASS_OLD = '            var password = input.value;';
const FALLBACK_PASS_NEW = [
  '            var usernameInput = document.getElementById("username");',
  '            var username = usernameInput ? usernameInput.value.trim() : "";',
  FALLBACK_PASS_OLD,
].join('\n');

const PAYLOAD_OLD = 'body: JSON.stringify({ password: password })';
const PAYLOAD_NEW = 'body: JSON.stringify({ username: username, password: password })';

const FALLBACK_ERR_OLD = 'if (r.status === 401) showError("密码错误");';
const FALLBACK_ERR_NEW = 'if (r.status === 401) showError("账号或密码不正确");';

function buildWorker(original) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let out = original.replace(/\r\n/g, '\n');

  // 先移除旧注入块与旧 hook，再统一重算（保证幂等）
  out = out.replace(BLOCK_RE, '').replace(HOOK_RE, '');
  out = out.replace(/\n{3,}(\/\* ==== HIDDEN_ADMIN_START ==== \*\/)/, '\n\n$1');
  out = out.replace(/\n{2,}(export default \{)/, '\n\n$1');

  out = swapIn(out, 'handleLogin 口令换算', LOGIN_OLD, LOGIN_NEW);
  out = swapIn(out, 'handleLogin 错误提示', LOGIN_ERR_OLD, LOGIN_ERR_NEW);
  out = swapIn(out, '回退登录页账号输入框', FALLBACK_LABEL_OLD, FALLBACK_LABEL_NEW);
  out = swapIn(out, '回退登录页读取账号', FALLBACK_PASS_OLD, FALLBACK_PASS_NEW);
  out = swapIn(out, '回退登录页提交 username', PAYLOAD_OLD, PAYLOAD_NEW);
  out = swapIn(out, '回退登录页 401 提示', FALLBACK_ERR_OLD, FALLBACK_ERR_NEW);

  // 注入引导片段：放在隐藏后台块之前，让隐藏后台块始终紧贴 export default，
  // 这样 apply-admin-entry.mjs --check 重建时块位置不变、逐字节一致。
  const hiddenBlockIdx = out.indexOf('/* ==== HIDDEN_ADMIN_START ==== */');
  if (hiddenBlockIdx < 0) {
    problems.push('找不到 /* ==== HIDDEN_ADMIN_START ==== */ 块');
    return out;
  }
  // 末尾多留一个空行：apply-admin-entry.mjs 重建时会在块前固定插入 "\n\n"，
  // 保持两侧一致，逐字节通过它的 --check。
  out = out.slice(0, hiddenBlockIdx) + fragment + '\n\n\n' + out.slice(hiddenBlockIdx);

  // 注入 fetch hook（放在隐藏后台 hook 之前，保证首次引导先接管 / 与 /setup）
  const hiddenHookIdx = out.indexOf('/* HIDDEN_ADMIN_HOOK */');
  if (hiddenHookIdx < 0) {
    problems.push('找不到 /* HIDDEN_ADMIN_HOOK */（先运行 node scripts/apply-admin-entry.mjs）');
    return out;
  }
  const lineStart = out.lastIndexOf('\n', hiddenHookIdx) + 1;
  out = out.slice(0, lineStart) + HOOK + out.slice(lineStart);

  return eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
}

/* ============================ 2) admin/login.html ============================ */

const LOGIN_HTML_LABEL_OLD = '                    <label class="field-label" for="password">管理员密码</label>';
const LOGIN_HTML_LABEL_NEW = [
  '                    <label class="field-label" for="username">管理员账号</label>',
  '                    <div class="input-shell">',
  '                        <input id="username" name="username" type="text" autocomplete="username"',
  '                               placeholder="请输入管理员账号" aria-describedby="login-error">',
  '                    </div>',
  '',
  LOGIN_HTML_LABEL_OLD,
].join('\n');

const LOGIN_HTML_INPUT_OLD = '        var input = document.getElementById("password");';
const LOGIN_HTML_INPUT_NEW = [
  LOGIN_HTML_INPUT_OLD,
  '        var userInput = document.getElementById("username");',
].join('\n');

const LOGIN_HTML_PASS_OLD = '            var password = input.value;';
const LOGIN_HTML_PASS_NEW = [
  '            var username = userInput ? userInput.value.trim() : "";',
  LOGIN_HTML_PASS_OLD,
].join('\n');

const LOGIN_HTML_ERR_OLD = '                        showError("密码错误");';
const LOGIN_HTML_ERR_NEW = '                        showError("账号或密码不正确");';

function buildLoginHtml(original) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  let out = original.replace(/\r\n/g, '\n');
  out = swapIn(out, 'admin/login.html 账号输入框', LOGIN_HTML_LABEL_OLD, LOGIN_HTML_LABEL_NEW);
  out = swapIn(out, 'admin/login.html 读取账号元素', LOGIN_HTML_INPUT_OLD, LOGIN_HTML_INPUT_NEW);
  out = swapIn(out, 'admin/login.html 读取账号值', LOGIN_HTML_PASS_OLD, LOGIN_HTML_PASS_NEW);
  out = swapIn(out, 'admin/login.html 提交 username', PAYLOAD_OLD, PAYLOAD_NEW);
  out = swapIn(out, 'admin/login.html 401 提示', LOGIN_HTML_ERR_OLD, LOGIN_HTML_ERR_NEW);
  return eol === '\r\n' ? out.replace(/\n/g, '\r\n') : out;
}

/* ============================ 3) 生成并落盘 ============================ */

const workerOriginal = fs.readFileSync(workerPath, 'utf8');
const workerBuilt = buildWorker(workerOriginal);
const loginOriginal = fs.readFileSync(loginPath, 'utf8');
const loginBuilt = buildLoginHtml(loginOriginal);

if (problems.length) {
  for (const p of problems) console.error(`[fatal] ${p}`);
  process.exit(1);
}

if (checkOnly) {
  if (workerBuilt !== workerOriginal) {
    console.error('[fail] _worker.js 未应用首次引导补丁或与 scripts/onboarding-src.js 不一致（运行 node scripts/apply-onboarding.mjs 重新应用）');
    process.exit(1);
  }
  if (loginBuilt !== loginOriginal) {
    console.error('[fail] admin/login.html 未应用首次引导补丁（运行 node scripts/apply-onboarding.mjs 重新应用）');
    process.exit(1);
  }
  console.log('Onboarding patch check passed.');
  process.exit(0);
}

let changed = false;
if (workerBuilt !== workerOriginal) {
  fs.writeFileSync(workerPath, workerBuilt);
  changed = true;
  console.log('Onboarding patch applied to _worker.js.');
}
if (loginBuilt !== loginOriginal) {
  fs.writeFileSync(loginPath, loginBuilt);
  changed = true;
  console.log('Onboarding patch applied to admin/login.html.');
}
if (!changed) console.log('Onboarding patch already up to date.');
