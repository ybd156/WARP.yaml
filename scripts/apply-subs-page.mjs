#!/usr/bin/env node
// 给 fork 的管理面板增加「多订阅」面板：
//   1) admin/index.html：在「WARP 凭证」面板前注入「多订阅」面板（样式 + 结构），并在 rules.js 之后引入 /admin/subs.js；
//   2) admin/subs.js：由 scripts/admin-subs.js 复制而来（主订阅 + 附加订阅列表、生成、改名、撤销、复制链接）。
//
// 依赖：隐藏后台的 /api/subs（scripts/hidden-admin-src.js 提供，apply-admin-entry.mjs 注入），
//       以及 _worker.js 的 handleSub 多订阅补丁（scripts/apply-multi-sub.mjs）。
//
// 用法：
//   node scripts/apply-subs-page.mjs          幂等应用补丁并校验
//   node scripts/apply-subs-page.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexFile = path.join(root, 'admin', 'index.html');
const subsSrcFile = path.join(root, 'scripts', 'admin-subs.js');
const subsOutFile = path.join(root, 'admin', 'subs.js');
const checkOnly = process.argv.includes('--check');

const PANEL_CSS = `<style>
/* —— 多订阅面板（scripts/apply-subs-page.mjs 注入）—— */
.panel-subs .subs-add{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}
.panel-subs .subs-input{font:inherit;font-size:13px;color:var(--ink);background:var(--surface);border:1px solid var(--line-strong);border-radius:10px;padding:7px 10px;min-height:36px;transition:border-color .15s ease,box-shadow .15s ease}
.panel-subs .subs-input:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
.panel-subs .subs-new-name{flex:1 1 220px;min-width:160px}
.panel-subs .subs-list{display:flex;flex-direction:column;gap:10px}
.panel-subs .subs-row{border:1px solid var(--line);border-radius:12px;background:var(--surface-2);padding:10px 12px}
.panel-subs .subs-main{border-color:var(--line-strong)}
.panel-subs .subs-row-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:8px}
.panel-subs .subs-tag{display:inline-flex;align-items:center;padding:3px 8px;border-radius:999px;font-size:11.5px;font-weight:700;line-height:1.3;color:var(--accent-strong);background:var(--accent-soft)}
.panel-subs .subs-title{font-size:13.5px;color:var(--ink)}
.panel-subs .subs-name{flex:0 1 200px;min-width:120px;min-height:32px;padding:5px 9px}
.panel-subs .subs-meta{color:var(--muted);font-size:12px;line-height:1.4}
.panel-subs .subs-row .url-box{background:var(--surface)}
.panel-subs .subs-row .url-box input{font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12px}
.panel-subs .subs-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:8px}
.panel-subs .subs-actions .mini-btn.danger{color:var(--danger-text);border-color:var(--line-strong)}
.panel-subs .subs-actions .mini-btn.danger:hover{border-color:var(--danger);background:var(--danger-soft)}
.panel-subs .subs-actions .mini-btn.armed{border-color:var(--danger);background:var(--danger-soft);color:var(--danger-text);font-weight:700}
.panel-subs .subs-expiry-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px}
.panel-subs .subs-quick-row{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:6px}
.panel-subs .subs-quick-label{color:var(--muted);font-size:11.5px}
.panel-subs .subs-quick-row .mini-btn{min-height:28px;padding:3px 9px;font-size:12px}
.panel-subs .subs-expires{min-height:32px;padding:5px 9px;font-size:12.5px}
.panel-subs .subs-new-expires{flex:0 1 210px;min-width:170px}
.panel-subs .subs-token-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:8px}
.panel-subs .subs-token{flex:1 1 220px;min-width:160px;min-height:32px;padding:5px 9px;font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:12.5px}
.panel-subs .subs-new-token{flex:1 1 200px;min-width:160px}
.panel-subs .subs-token-note{color:var(--muted);font-size:11.5px;line-height:1.4}
.panel-subs .subs-expiry-note{color:var(--muted);font-size:12px;line-height:1.4}
.panel-subs .subs-expiry-note.is-expired{color:var(--danger-text);font-weight:600}
.panel-subs .subs-cred-note{margin:6px 0 0;color:var(--muted);font-size:11.5px;line-height:1.45}
.panel-subs .subs-row.is-expired{border-style:dashed}
.panel-subs .subs-row.is-expired .subs-name{opacity:.75}
.panel-subs .subs-empty{color:var(--muted);font-size:13px;line-height:1.55;margin:0;padding:14px;border:1px dashed var(--line-strong);border-radius:10px;text-align:center;background:var(--surface-2)}
.panel-subs .subs-status{margin:12px 0 0;font-size:13px;color:var(--muted);min-height:1.2em}
.panel-subs .subs-status.ok{color:var(--ok-text)}
.panel-subs .subs-status.err{color:var(--danger-text)}
.panel-subs .subs-logs{margin-top:14px}
.panel-subs .subs-log-panel{border:1px solid var(--line);border-radius:12px;background:var(--surface-2);padding:10px 12px}
.panel-subs .subs-log-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;margin-bottom:8px}
.panel-subs .subs-log-title{font-size:13px;color:var(--ink)}
.panel-subs .subs-log-head .mini-btn:first-of-type{margin-left:auto}
.panel-subs .subs-log-head .mini-btn{min-height:28px;padding:3px 9px;font-size:12px}
.panel-subs .subs-actions .mini-btn.is-active,.panel-subs .subs-token-row .mini-btn.is-active{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-strong)}
.panel-subs .subs-token-row .mini-btn.is-off{opacity:.55;text-decoration:line-through}
.panel-subs .subs-row.is-soon{border-color:var(--warn,#b7791f)}
.panel-subs .subs-row.is-soon .subs-expiry-note{color:var(--warn-text,#8a5a00);font-weight:600}
.panel-subs .subs-row.is-urgent{border-color:var(--danger);box-shadow:0 0 0 2px var(--danger-soft)}
.panel-subs .subs-row.is-urgent .subs-expiry-note{color:var(--danger-text);font-weight:700}
.panel-subs .subs-tag-label{max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.panel-subs .subs-tag-input{flex:1 1 180px;min-width:140px;min-height:32px;padding:5px 9px;font-size:12.5px}
.panel-subs .subs-stats{margin:4px 0 10px}
.panel-subs .subs-stat-cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px;margin-bottom:8px}
.panel-subs .subs-stat-card{display:flex;flex-direction:column;gap:2px;padding:8px 10px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
.panel-subs .subs-stat-num{font-size:20px;font-weight:800;color:var(--ink);line-height:1.2}
.panel-subs .subs-stat-label{font-size:11.5px;color:var(--muted)}
.panel-subs .subs-trend{display:flex;align-items:flex-end;gap:6px;padding:8px 10px 4px;border:1px solid var(--line);border-radius:10px;background:var(--surface);min-height:86px}
.panel-subs .subs-trend-col{flex:1 1 0;display:flex;flex-direction:column;align-items:center;gap:2px;min-width:28px}
.panel-subs .subs-trend-bar{display:block;width:70%;max-width:26px;border-radius:5px 5px 0 0;background:var(--accent)}
.panel-subs .subs-trend-bar.is-zero{background:var(--line-strong)}
.panel-subs .subs-trend-val{font-size:10.5px;color:var(--ink-2);line-height:1.1}
.panel-subs .subs-trend-day{font-size:10px;color:var(--muted);line-height:1.1;white-space:nowrap}
.panel-subs .subs-privacy-row,.panel-subs .subs-log-filters{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:0 0 8px}
.panel-subs .subs-privacy-row .mini-btn,.panel-subs .subs-log-filters .mini-btn{min-height:28px;padding:3px 9px;font-size:12px}
.panel-subs .subs-log-filters .mini-btn.is-active{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-strong);font-weight:700}
.panel-subs .subs-log-search{flex:1 1 200px;min-width:150px;min-height:30px;padding:4px 9px;font-size:12px}
.panel-subs .subs-log-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:11px;font-weight:700;color:var(--accent-strong);background:var(--accent-soft)}
.panel-subs .subs-log-client{color:var(--ink-2);font-size:11.5px;padding:1px 6px;border-radius:999px;border:1px solid var(--line-strong)}
.panel-subs .subs-log-flag{color:var(--danger-text);font-size:11.5px;font-weight:700}
.panel-subs .subs-log-item.is-multi-ip{border-color:var(--warn,#b7791f)}
.panel-subs .subs-audit-head{margin-top:12px;padding-top:10px;border-top:1px dashed var(--line-strong)}
.panel-subs .subs-audit-list{display:flex;flex-direction:column;gap:6px;max-height:240px;overflow:auto}
.panel-subs .subs-audit-item{background:var(--surface)}
.panel-subs .subs-diag{margin-top:10px;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--surface)}
.panel-subs .subs-diag-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;margin-bottom:6px}
.panel-subs .subs-diag-head .mini-btn{margin-left:auto;min-height:28px;padding:3px 9px;font-size:12px}
.panel-subs .subs-diag-item{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:4px 2px;font-size:12px;line-height:1.45;border-top:1px solid var(--line)}
.panel-subs .subs-diag-item:first-of-type{border-top:none}
.panel-subs .subs-diag-mark{font-weight:800;width:1.2em}
.panel-subs .subs-diag-item.is-ok .subs-diag-mark{color:var(--ok-text)}
.panel-subs .subs-diag-item.is-bad .subs-diag-mark{color:var(--danger-text)}
.panel-subs .subs-diag-item.is-bad .subs-log-what{color:var(--danger-text)}
.panel-subs .subs-log-list{display:flex;flex-direction:column;gap:6px;max-height:340px;overflow:auto}
.panel-subs .subs-log-item{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px;padding:6px 8px;border:1px solid var(--line);border-radius:9px;background:var(--surface);font-size:12px;line-height:1.45}
.panel-subs .subs-log-item.is-fail{border-color:var(--danger)}
.panel-subs .subs-log-time{color:var(--muted);font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;white-space:nowrap}
.panel-subs .subs-log-kind{display:inline-flex;align-items:center;padding:2px 7px;border-radius:999px;font-size:11px;font-weight:700;line-height:1.3;color:var(--accent-strong);background:var(--accent-soft);white-space:nowrap}
.panel-subs .subs-log-kind.is-login{color:var(--ok-text)}
.panel-subs .subs-log-what{color:var(--ink);font-weight:600}
.panel-subs .subs-log-ip{color:var(--ink-2);font-family:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px}
.panel-subs .subs-log-ua{flex:1 1 100%;color:var(--faint);font-size:11px;word-break:break-all}
.panel-subs .subs-log-empty{margin:0;color:var(--muted);font-size:12px;line-height:1.5;padding:8px 2px}
.panel-subs .subs-log-empty.is-err{color:var(--danger-text)}
@media (max-width:640px){
.panel-subs .subs-row-head{align-items:flex-start}
.panel-subs .subs-name{flex:1 1 100%}
.panel-subs .subs-new-expires{flex:1 1 100%}
.panel-subs .subs-expires{flex:1 1 100%}
.panel-subs .subs-token{flex:1 1 100%}
.panel-subs .subs-new-token{flex:1 1 100%}
}
</style>`;

const PANEL_HTML = `<section class="panel panel-subs" aria-label="多订阅">
                <div class="panel-head">
                    <div class="panel-title">
                        <span class="panel-icon" aria-hidden="true"><svg class="icon"><use href="#i-nodes"></use></svg></span>
                        <div>
                            <h2>多订阅</h2>
                            <p>主订阅与每条附加订阅都可设置失效时间（支持 30 / 180 / 360 天快捷选项）；附加订阅到期或撤销会注销其独立设备，主订阅到期仅停止下发、续期即恢复</p>
                        </div>
                    </div>
                    <span class="chip is-muted" id="subs-badge"><span class="chip-dot"></span><span id="subs-badge-text">读取中</span></span>
                </div>
                <div id="subs-body"></div>
                <p class="subs-status" id="subs-status" role="status" aria-live="polite"></p>
            </section>`;

const PANEL_BLOCK = [
  '            <!-- MULTI_SUBS_PANEL_BEGIN -->',
  '            <!-- 多订阅（scripts/apply-subs-page.mjs 注入） -->',
  ...PANEL_CSS.split('\n').map((l) => '            ' + l),
  '            ' + PANEL_HTML.split('\n')[0],
  ...PANEL_HTML.split('\n').slice(1).map((l) => '            ' + l),
  '            <!-- MULTI_SUBS_PANEL_END -->',
].join('\n');

const problems = [];

/* ============================ 1) admin/index.html ============================ */
{
  const original = fs.readFileSync(indexFile, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const toEol = (s) => (eol === '\n' ? s : s.replace(/\n/g, eol));
  let html = original;

  const begin = '<!-- MULTI_SUBS_PANEL_BEGIN -->';
  const end = '<!-- MULTI_SUBS_PANEL_END -->';
  const block = toEol(PANEL_BLOCK);

  if (html.includes(begin) && html.includes(end)) {
    const b0 = html.indexOf(begin);
    const a = html.lastIndexOf('\n', b0) + 1; // 从行首开始替换，避免缩进叠加
    const b = html.indexOf(end, b0) + end.length;
    html = html.slice(0, a) + block + html.slice(b);
  } else {
    const anchor = toEol('            <!-- WARP 凭证：初始化入口收在此面板底部 -->');
    const count = html.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的「WARP 凭证」面板锚点（出现 ${count} 次），上游可能改了管理页结构`);
      process.exit(1);
    }
    html = html.split(anchor).join(block + eol + anchor);
  }

  const subsScript = toEol('<script src="/admin/subs.js"></script>');
  if (!html.includes(subsScript)) {
    const rulesAnchor = toEol('<script src="/admin/rules.js"></script>');
    const appAnchor = toEol('<script src="/admin/app.js"></script>');
    const anchor = html.includes(rulesAnchor) ? rulesAnchor : appAnchor;
    const count = html.split(anchor).length - 1;
    if (count !== 1) {
      console.error(`[fatal] admin/index.html · 找不到唯一的 rules.js / app.js script 锚点（出现 ${count} 次）`);
      process.exit(1);
    }
    html = html.split(anchor).join(anchor + eol + subsScript);
  }

  const lf = html.replace(/\r\n/g, '\n');
  if (!lf.includes('<!-- MULTI_SUBS_PANEL_BEGIN -->')) problems.push('admin/index.html 缺少多订阅面板');
  if (!lf.includes('id="subs-body"')) problems.push('admin/index.html 缺少 #subs-body');
  if (!lf.includes('id="subs-status"')) problems.push('admin/index.html 缺少 #subs-status');
  if (!lf.includes('<script src="/admin/subs.js"></script>')) problems.push('admin/index.html 缺少 subs.js 引用');
  const iWarp = lf.indexOf('<!-- WARP 凭证：初始化入口收在此面板底部 -->');
  const iPanel = lf.indexOf('<!-- MULTI_SUBS_PANEL_BEGIN -->');
  if (!(iPanel >= 0 && iWarp > iPanel)) problems.push('admin/index.html 多订阅面板不在 WARP 凭证面板之前');
  const iApp = lf.indexOf('<script src="/admin/app.js"></script>');
  const iRules = lf.indexOf('<script src="/admin/rules.js"></script>');
  const iSubs = lf.indexOf('<script src="/admin/subs.js"></script>');
  if (!(iApp >= 0 && iSubs > iApp)) problems.push('admin/index.html subs.js 应在 app.js 之后引入');
  if (iRules >= 0 && !(iSubs > iRules)) problems.push('admin/index.html subs.js 应在 rules.js 之后引入');

  if (!problems.length && !checkOnly && html !== original) {
    fs.writeFileSync(indexFile, html);
    console.log('admin/index.html: 多订阅面板已注入');
  }
  if (checkOnly && html !== original) {
    problems.push('admin/index.html 未注入多订阅面板或与脚本不一致（运行 node scripts/apply-subs-page.mjs）');
  }
}

/* ============================ 2) admin/subs.js ============================ */
if (!fs.existsSync(subsSrcFile)) {
  console.error('[fatal] 缺少 scripts/admin-subs.js');
  process.exit(1);
}
{
  const src = fs.readFileSync(subsSrcFile, 'utf8');
  const current = fs.existsSync(subsOutFile) ? fs.readFileSync(subsOutFile, 'utf8') : null;
  if (current !== src) {
    if (checkOnly) {
      problems.push('admin/subs.js 与 scripts/admin-subs.js 不一致（运行 node scripts/apply-subs-page.mjs）');
    } else {
      fs.writeFileSync(subsOutFile, src);
      console.log('admin/subs.js: 已从 scripts/admin-subs.js 更新');
    }
  }
  if (!src.includes('var API = "/api/subs";')) problems.push('scripts/admin-subs.js 缺少 API 常量');
  if (!src.includes('生成新订阅')) problems.push('scripts/admin-subs.js 缺少「生成新订阅」');
  if (!src.includes('确认撤销')) problems.push('scripts/admin-subs.js 缺少撤销二次确认');
  if (!src.includes('location.replace("/")')) problems.push('scripts/admin-subs.js 缺少 401 跳转（隐藏前缀改写依赖它）');
  if (!src.includes('subs-cred-note')) problems.push('scripts/admin-subs.js 缺少独立凭证说明（subs-cred-note）');
  if (!src.includes('subs-token-row')) problems.push('scripts/admin-subs.js 缺少附加订阅 token 行（subs-token-row）');
  if (!src.includes('保存 token')) problems.push('scripts/admin-subs.js 缺少「保存 token」按钮');
  if (!src.includes('newToken')) problems.push('scripts/admin-subs.js 缺少 PATCH newToken 调用');
  if (!src.includes('saveMainExpiry')) problems.push('scripts/admin-subs.js 缺少主订阅有效期保存（saveMainExpiry）');
  if (!src.includes('subs-quick-row')) problems.push('scripts/admin-subs.js 缺少快捷有效期按钮（subs-quick-row）');
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
if (checkOnly) console.log('Subs page patch check passed.');
else console.log('Subs page patch applied.');
