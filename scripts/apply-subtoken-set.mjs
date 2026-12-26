#!/usr/bin/env node
// 管理面板「固定订阅 token」补丁：
//
//   1) admin/index.html：在「订阅分发」面板的「重置订阅链接」区之前注入一行
//      「固定订阅 token」（输入框 + 保存按钮 + 状态行，带样式）；
//   2) admin/app.js：
//      - state.savingToken；el 引用 subTokenInput / btnSaveToken / subTokenStatus；
//      - renderData 里调用 syncSubTokenUI(subReady) 回填当前 token 并同步禁用态；
//      - 新增 currentSubToken() / syncSubTokenUI() / setSubTokenStatus() / saveSubToken()；
//      - bind() 绑定按钮点击与输入框回车。
//
// 依赖后端 POST /api/subtoken（scripts/hidden-admin-src.js 提供，apply-admin-entry.mjs 注入）。
//
// 用法：
//   node scripts/apply-subtoken-set.mjs          幂等应用补丁并校验
//   node scripts/apply-subtoken-set.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexFile = path.join(root, 'admin', 'index.html');
const appFile = path.join(root, 'admin', 'app.js');
const checkOnly = process.argv.includes('--check');

const BEGIN = '<!-- SUBTOKEN_SET_BEGIN -->';
const END = '<!-- SUBTOKEN_SET_END -->';

const BLOCK_LINES = [
  BEGIN,
  '<!-- 固定订阅 token（scripts/apply-subtoken-set.mjs 注入） -->',
  '<style>',
  '/* —— 固定订阅 token（scripts/apply-subtoken-set.mjs 注入）—— */',
  '.sub-token-row{margin-top:16px;padding-top:14px;border-top:1px dashed var(--line-strong)}',
  '.sub-token-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 12px;margin-bottom:8px}',
  '.sub-token-title{margin:0;font-size:12.5px;font-weight:650;color:var(--ink-2);line-height:1.45}',
  '.sub-token-desc{margin:0;font-size:11.5px;color:var(--faint);line-height:1.5;flex:1 1 260px;min-width:0}',
  '.sub-token-form{display:flex;flex-wrap:wrap;gap:8px}',
  '.sub-token-input{flex:1 1 260px;min-width:200px;min-height:38px;padding:7px 12px;font-family:var(--font-mono);font-size:12.5px;color:var(--ink);background:var(--surface-2);border:1px solid var(--line);border-radius:10px;transition:border-color .15s ease,box-shadow .15s ease,background .15s ease}',
  '.sub-token-input:focus{outline:none;border-color:var(--accent);background:var(--surface);box-shadow:0 0 0 3px var(--accent-soft)}',
  '.sub-token-input:disabled{opacity:.55}',
  '.sub-token-form .btn{flex:none;min-height:38px}',
  '.sub-token-status{margin:8px 0 0;font-size:12px;color:var(--muted);min-height:1.2em;line-height:1.45}',
  '.sub-token-status.ok{color:var(--ok-text)}',
  '.sub-token-status.err{color:var(--danger-text)}',
  '@media (max-width:640px){',
  '.sub-token-form .btn{flex:1 1 120px}',
  '}',
  '</style>',
  '<div class="sub-token-row" id="sub-token-row">',
  '    <div class="sub-token-head">',
  '        <p class="sub-token-title">固定订阅 token</p>',
  '        <p class="sub-token-desc">保存后链接立即换成 /sub?token=新值，旧链接立即失效；WARP 凭证不变，已导入客户端的节点仍可用（与「重置链接」不同）。</p>',
  '    </div>',
  '    <div class="sub-token-form">',
  '        <input class="sub-token-input" id="sub-token-input" type="text" spellcheck="false" autocomplete="off" autocapitalize="off" maxlength="64" placeholder="6–64 位：字母、数字、- 或 _（例如 warp-my-2026）" aria-label="自定义订阅 token" disabled>',
  '        <button class="btn" id="btn-save-token" type="button" disabled>保存 token</button>',
  '    </div>',
  '    <p class="sub-token-status" id="sub-token-status" role="status" aria-live="polite"></p>',
  '</div>',
  END,
];

const APP_BLOCK = `    /* ------------------------- 固定订阅 token ------------------------- */

    /** 从 state.subUrl 解析当前 token（输入框回填与「未变化」判断用）。 */
    function currentSubToken() {
        if (!state.subUrl) return "";
        var m = /[?&]token=([^&#]+)/.exec(state.subUrl);
        if (!m) return "";
        try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    }

    /** 同步「固定订阅 token」行：回填当前 token、同步禁用态（用户正在输入时不覆盖）。 */
    function syncSubTokenUI(subReady) {
        if (!el.subTokenInput) return;
        var ready = !!subReady && !!state.subUrl;
        el.subTokenInput.disabled = state.running || state.savingToken || !ready;
        el.btnSaveToken.disabled = state.running || state.savingToken || !ready;
        if (document.activeElement !== el.subTokenInput) {
            el.subTokenInput.value = ready ? currentSubToken() : "";
        }
        if (!ready && el.subTokenStatus) el.subTokenStatus.textContent = "";
    }

    function setSubTokenStatus(text, cls) {
        if (!el.subTokenStatus) return;
        el.subTokenStatus.textContent = text || "";
        el.subTokenStatus.className = "sub-token-status" + (cls ? " " + cls : "");
    }

    /** 保存自定义订阅 token：立即换链接（旧 token 失效），WARP 凭证保持不变。 */
    async function saveSubToken() {
        if (state.running || state.savingToken) return;
        if (!allReady() || !state.subUrl) {
            toast("订阅链接尚未就绪，请先完成初始化", "info");
            return;
        }
        var value = (el.subTokenInput.value || "").trim();
        if (!value) {
            toast("请输入想固定的 token", "info");
            el.subTokenInput.focus();
            return;
        }
        if (value.length < 6 || value.length > 64) {
            toast("token 长度需在 6–64 个字符之间", "err");
            el.subTokenInput.focus();
            return;
        }
        if (!/^[A-Za-z0-9_-]+$/.test(value)) {
            toast("token 只能包含字母、数字、- 和 _", "err");
            el.subTokenInput.focus();
            return;
        }
        if (value === currentSubToken()) {
            setSubTokenStatus("token 未变化，无需保存", "ok");
            return;
        }

        var ok = await openConfirm({
            kicker: "Subscription",
            icon: "i-link",
            iconClass: "is-neutral",
            title: "把订阅 token 固定为这个值？",
            desc: "订阅链接会立即变成 /sub?token=" + value + "，旧链接立即失效。",
            impactTitle: "影响范围",
            impact: [
                { text: "旧链接立即 404，无法再拉取配置", icon: "i-alert-triangle", tone: "is-danger" },
                { text: "WARP 凭证不变，已导入客户端的节点仍可继续使用", icon: "i-check-circle", tone: "is-accent" },
                { text: "新链接立即生效，可重新复制或扫码导入", icon: "i-check-circle", tone: "is-accent" }
            ],
            confirmText: "保存 token",
            confirmClass: "btn-dark",
            cancelText: "取消"
        });
        if (!ok) return;

        state.savingToken = true;
        var span = el.btnSaveToken.querySelector("span");
        var label = span || el.btnSaveToken;
        var prevLabel = label.textContent;
        label.textContent = "正在保存…";
        setSubTokenStatus("正在保存…", "");
        renderData();

        try {
            var r = await api("/api/subtoken", { method: "POST", body: { token: value } });
            if (!r.ok) {
                var msg = errOf(r);
                setSubTokenStatus("保存失败：" + msg, "err");
                log("保存订阅 token 失败：" + msg, "err");
                toast("保存订阅 token 失败：" + msg, "err");
                return;
            }
            state.subUrl = (r.body && r.body.subUrl) || state.subUrl;
            renderData();
            renderQr(true);
            setSubTokenStatus("已保存：链接已固定为这个 token，旧链接已失效", "ok");
            log("订阅 token 已固定，旧链接失效（WARP 凭证未变）", "ok");
            toast("订阅 token 已保存，旧链接已失效", "ok");
        } catch (e) {
            var em = (e && e.message) ? e.message : String(e);
            setSubTokenStatus("保存失败：" + em, "err");
            log("保存订阅 token 失败：" + em, "err");
            toast("保存订阅 token 失败，请稍后重试", "err");
        } finally {
            state.savingToken = false;
            label.textContent = prevLabel;
            renderData();
        }
    }

`;

const problems = [];
const notes = [];

function eolOf(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function toEol(s, eol) {
  return eol === '\n' ? s : s.replace(/\n/g, eol);
}

/* ============================ 1) admin/index.html ============================ */
{
  const original = fs.readFileSync(indexFile, 'utf8');
  const eol = eolOf(original);
  const indent = '                ';
  const block = toEol(BLOCK_LINES.map((l) => (l ? indent + l : l)).join('\n'), eol);
  let html = original;

  if (html.includes(BEGIN) && html.includes(END)) {
    const b0 = html.indexOf(BEGIN);
    const a = html.lastIndexOf('\n', b0) + 1;
    const b = html.indexOf(END, b0) + END.length;
    html = html.slice(0, a) + block + html.slice(b);
  } else {
    const anchor = toEol(indent + '<div class="danger-zone">', eol);
    const count = html.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的 danger-zone 锚点（出现 ${count} 次），上游可能改了订阅分发面板结构`);
      process.exit(1);
    }
    html = html.split(anchor).join(block + eol + anchor);
  }

  if (html !== original && !checkOnly) {
    fs.writeFileSync(indexFile, html);
    notes.push('admin/index.html: 已注入「固定订阅 token」行');
  }

  const lf = html.replace(/\r\n/g, '\n');
  for (const needle of [BEGIN, END, 'id="sub-token-input"', 'id="btn-save-token"', 'id="sub-token-status"', 'id="sub-token-row"']) {
    if (!lf.includes(needle)) problems.push(`admin/index.html 缺少 ${needle}`);
  }
  const iHero = lf.indexOf('class="panel panel-hero"');
  const iBlock = lf.indexOf(BEGIN);
  const iDanger = lf.indexOf('<div class="danger-zone">');
  if (!(iHero >= 0 && iBlock > iHero && iDanger > iBlock)) {
    problems.push('admin/index.html 「固定订阅 token」行应在订阅分发面板内、重置订阅链接区之前');
  }
  if (checkOnly && html !== original) {
    problems.push('admin/index.html 未注入「固定订阅 token」行或与脚本不一致（运行 node scripts/apply-subtoken-set.mjs）');
  }
}

/* ============================ 2) admin/app.js ============================ */
{
  const original = fs.readFileSync(appFile, 'utf8');
  const eol = eolOf(original);
  let js = original;

  const APP_BEGIN = '    /* SUBTOKEN_SET_BEGIN */';
  const APP_END = '    /* SUBTOKEN_SET_END */';
  const appBlock = toEol(APP_BEGIN + '\n' + APP_BLOCK + APP_END + '\n', eol);

  // 2a) 函数块：插在 resetSub 之前（已有标记块则原位替换，块后换行保持不动）
  if (js.includes(APP_BEGIN) && js.includes(APP_END)) {
    const b0 = js.indexOf(APP_BEGIN);
    const a = js.lastIndexOf('\n', b0) + 1;
    const b = js.indexOf(APP_END, b0) + APP_END.length;
    js = js.slice(0, a) + appBlock.slice(0, -eol.length) + js.slice(b);
  } else {
    const anchor = toEol('    async function resetSub() {', eol);
    const count = js.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/app.js · 找不到唯一的 resetSub() 锚点（出现 ${count} 次）`);
      process.exit(1);
    }
    js = js.split(anchor).join(appBlock + anchor);
  }

  function patchOnce(label, oldStr, newStr) {
    const o = toEol(oldStr, eol);
    const n = toEol(newStr, eol);
    if (js.includes(n)) return;
    const count = js.split(o).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/app.js · ${label} 锚点出现 ${count} 次（预期 1）`);
      process.exit(1);
    }
    js = js.split(o).join(n);
    notes.push(`admin/app.js: ${label}`);
  }

  // 2b) state 字段
  patchOnce(
    'state.savingToken',
    '        subUrl: "",          // /api/subtoken 返回的真实订阅链接\n',
    '        subUrl: "",          // /api/subtoken 返回的真实订阅链接\n        savingToken: false,  // 保存自定义订阅 token 请求进行中\n'
  );

  // 2c) el 引用
  patchOnce(
    'el.subTokenInput 等引用',
    '        btnResetSub: $("btn-reset-sub"),\n',
    '        btnResetSub: $("btn-reset-sub"),\n        subTokenInput: $("sub-token-input"),\n        btnSaveToken: $("btn-save-token"),\n        subTokenStatus: $("sub-token-status"),\n'
  );

  // 2d) renderData 同步
  patchOnce(
    'renderData 调用 syncSubTokenUI',
    '        el.btnResetSub.disabled = state.running || !subReady;\n',
    '        el.btnResetSub.disabled = state.running || !subReady;\n        syncSubTokenUI(subReady);\n'
  );

  // 2e) bind() 事件绑定
  patchOnce(
    'bind() 绑定保存按钮与回车',
    '        el.btnResetSub.addEventListener("click", runSafely(resetSub));\n',
    '        el.btnResetSub.addEventListener("click", runSafely(resetSub));\n'
      + '        if (el.btnSaveToken) el.btnSaveToken.addEventListener("click", runSafely(saveSubToken));\n'
      + '        if (el.subTokenInput) el.subTokenInput.addEventListener("keydown", function (e) {\n'
      + '            if (e && e.key === "Enter") {\n'
      + '                e.preventDefault();\n'
      + '                runSafely(saveSubToken)();\n'
      + '            }\n'
      + '        });\n'
  );

  if (js !== original && !checkOnly) {
    fs.writeFileSync(appFile, js);
    notes.push('admin/app.js: 已写入「固定订阅 token」逻辑');
  }

  const lf = js.replace(/\r\n/g, '\n');
  for (const needle of [
    'savingToken: false,',
    'subTokenInput: $("sub-token-input")',
    'btnSaveToken: $("btn-save-token")',
    'subTokenStatus: $("sub-token-status")',
    'function currentSubToken()',
    'function syncSubTokenUI(subReady)',
    'function setSubTokenStatus(text, cls)',
    'async function saveSubToken()',
    'syncSubTokenUI(subReady);',
    'el.btnSaveToken.addEventListener("click", runSafely(saveSubToken))',
    'api("/api/subtoken", { method: "POST", body: { token: value } })',
  ]) {
    if (!lf.includes(needle)) problems.push(`admin/app.js 缺少：${needle}`);
  }
  if (checkOnly && js !== original) {
    problems.push('admin/app.js 未写入「固定订阅 token」逻辑或与脚本不一致（运行 node scripts/apply-subtoken-set.mjs）');
  }
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
for (const n of notes) console.log(n);
if (checkOnly) console.log('Subtoken set page patch check passed.');
else console.log('Subtoken set page patch applied.');
