#!/usr/bin/env node
// 管理面板「节点下发」+「客户端下载」补丁：
//
//   1) admin/index.html
//      - 在「多订阅」面板之前注入 .panel-nodes（勾选不下发的节点类型 + 保存按钮 + 状态行）；
//      - 在「WARP 凭证」面板之前注入 .panel-clients（每个系统推荐一个客户端 + 下载链接）。
//   2) admin/app.js
//      - state.nodeExclude / state.nodeOptionsLoaded / state.savingNodes；
//      - el.nodeChecks / el.btnSaveNodes / el.nodesStatus / el.nodesBadge / el.nodesBadgeText；
//      - 新增 loadNodeOptions() / paintNodeOptions() / syncNodeOptionsUI() / setNodesStatus() / saveNodeOptions()；
//      - renderData 里调用 syncNodeOptionsUI()；bind() 绑定保存按钮与勾选框行样式；loadInitial 读取 /api/nodes。
//
// 依赖后端 GET/POST /api/nodes（scripts/apply-node-options.mjs 注入到 scripts/hidden-admin-src.js）。
//
// 用法：
//   node scripts/apply-node-options-ui.mjs          幂等应用补丁并校验
//   node scripts/apply-node-options-ui.mjs --check  只校验（CI 用）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexFile = path.join(root, 'admin', 'index.html');
const appFile = path.join(root, 'admin', 'app.js');
const checkOnly = process.argv.includes('--check');

const NODES_BEGIN = '<!-- NODE_OPTIONS_UI_BEGIN -->';
const NODES_END = '<!-- NODE_OPTIONS_UI_END -->';
const CLIENTS_BEGIN = '<!-- CLIENT_DOWNLOAD_BEGIN -->';
const CLIENTS_END = '<!-- CLIENT_DOWNLOAD_END -->';

const NODES_BLOCK = [
  NODES_BEGIN,
  '<!-- 节点下发过滤（scripts/apply-node-options-ui.mjs 注入） -->',
  '<style>',
  '/* —— 节点下发过滤（scripts/apply-node-options-ui.mjs 注入）—— */',
  '.panel-nodes .nodes-list{display:flex;flex-direction:column;gap:8px}',
  '.panel-nodes .nodes-row{display:flex;align-items:flex-start;gap:12px;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--surface-2);cursor:pointer;transition:border-color .15s ease,background .15s ease}',
  '.panel-nodes .nodes-row:hover{border-color:var(--line-strong)}',
  '.panel-nodes .nodes-row.is-off{background:var(--surface);border-style:dashed}',
  '.panel-nodes .nodes-check{flex:none;width:18px;height:18px;margin:2px 0 0;accent-color:var(--accent);cursor:pointer}',
  '.panel-nodes .nodes-check:disabled{cursor:default;opacity:.55}',
  '.panel-nodes .nodes-copy{min-width:0;flex:1}',
  '.panel-nodes .nodes-copy strong{display:block;font-size:13.5px;color:var(--ink);line-height:1.4}',
  '.panel-nodes .nodes-copy span{display:block;margin-top:2px;font-size:12px;color:var(--muted);line-height:1.5}',
  '.panel-nodes .nodes-foot{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:12px}',
  '.panel-nodes .nodes-hint{margin:0;font-size:11.5px;color:var(--faint);line-height:1.5;flex:1 1 260px}',
  '.panel-nodes .nodes-status{margin:8px 0 0;font-size:12.5px;color:var(--muted);min-height:1.2em}',
  '.panel-nodes .nodes-status.ok{color:var(--ok-text)}',
  '.panel-nodes .nodes-status.err{color:var(--danger-text)}',
  '</style>',
  '<section class="panel panel-nodes" aria-label="节点下发">',
  '    <div class="panel-head">',
  '        <div class="panel-title">',
  '            <span class="panel-icon" aria-hidden="true"><svg class="icon"><use href="#i-nodes"></use></svg></span>',
  '            <div>',
  '                <h2>节点下发</h2>',
  '                <p>勾选不下发的节点类型，保存后客户端重新拉取订阅即生效（主订阅与多订阅通用）</p>',
  '            </div>',
  '        </div>',
  '        <span class="chip is-muted" id="nodes-badge"><span class="chip-dot"></span><span id="nodes-badge-text">读取中</span></span>',
  '    </div>',
  '    <div class="nodes-list" id="nodes-list">',
  '        <label class="nodes-row">',
  '            <input class="nodes-check" type="checkbox" data-node-cat="AmneziaWG" disabled>',
  '            <span class="nodes-copy"><strong>不下发 AmneziaWG</strong><span>AmneziaWG-*：WireGuard + 混淆（UDP），兼容性最好</span></span>',
  '        </label>',
  '        <label class="nodes-row">',
  '            <input class="nodes-check" type="checkbox" data-node-cat="MASQUE_H2" disabled>',
  '            <span class="nodes-copy"><strong>不下发 MASQUE_H2</strong><span>MASQUE_H2-*：MASQUE over HTTP/2（TCP 443）</span></span>',
  '        </label>',
  '        <label class="nodes-row">',
  '            <input class="nodes-check" type="checkbox" data-node-cat="MASQUE_H3" disabled>',
  '            <span class="nodes-copy"><strong>不下发 MASQUE_H3</strong><span>MASQUE_H3-*：MASQUE over HTTP/3（QUIC，UDP 443），抗探测最好</span></span>',
  '        </label>',
  '        <label class="nodes-row">',
  '            <input class="nodes-check" type="checkbox" data-node-cat="VPNGate" disabled>',
  '            <span class="nodes-copy"><strong>不下发落地节点</strong><span>🏠 落地家宽（VPN Gate 住宅出口），仅 mihomo 订阅包含</span></span>',
  '        </label>',
  '    </div>',
  '    <div class="nodes-foot">',
  '        <button class="btn btn-dark" id="btn-save-nodes" type="button" disabled>保存下发设置</button>',
  '        <p class="nodes-hint">三类 WARP 节点至少保留一类（全部勾掉时不会保存）。订阅链接自带 &amp;interval=24，客户端每 24 小时自动更新一次。</p>',
  '    </div>',
  '    <p class="nodes-status" id="nodes-status" role="status" aria-live="polite"></p>',
  '</section>',
  NODES_END,
];

const CLIENTS_BLOCK = [
  CLIENTS_BEGIN,
  '<!-- 客户端下载推荐（scripts/apply-node-options-ui.mjs 注入） -->',
  '<style>',
  '/* —— 客户端下载推荐（scripts/apply-node-options-ui.mjs 注入）—— */',
  '.panel-clients .clients-list{display:flex;flex-direction:column;gap:8px}',
  '.panel-clients .clients-row{display:flex;align-items:center;gap:12px;padding:12px 14px;border:1px solid var(--line);border-radius:12px;background:var(--surface-2);color:var(--ink);text-decoration:none;transition:border-color .15s ease,background .15s ease}',
  '.panel-clients .clients-row:hover{border-color:var(--line-strong);background:var(--surface)}',
  '.panel-clients .clients-row:focus-visible{outline:2px solid var(--accent);outline-offset:2px}',
  '.panel-clients .clients-os{flex:none;width:96px;font-family:var(--font-mono);font-size:11.5px;letter-spacing:.06em;color:var(--muted);text-transform:uppercase}',
  '.panel-clients .clients-copy{min-width:0;flex:1}',
  '.panel-clients .clients-copy strong{display:block;font-size:13.5px;color:var(--ink);line-height:1.4}',
  '.panel-clients .clients-copy span{display:block;margin-top:2px;font-size:12px;color:var(--muted);line-height:1.5}',
  '.panel-clients .clients-go{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:12px;font-weight:650;color:var(--accent-strong)}',
  '.panel-clients .clients-go .icon{width:14px;height:14px}',
  '@media (max-width:640px){',
  '.panel-clients .clients-row{align-items:flex-start;flex-wrap:wrap}',
  '.panel-clients .clients-os{width:auto}',
  '}',
  '</style>',
  '<section class="panel panel-clients" aria-label="客户端下载">',
  '    <div class="panel-head">',
  '        <div class="panel-title">',
  '            <span class="panel-icon" aria-hidden="true"><svg class="icon"><use href="#i-arrow-up-right"></use></svg></span>',
  '            <div>',
  '                <h2>客户端下载</h2>',
  '                <p>每个系统推荐一个支持本订阅（AmneziaWG + MASQUE）的客户端，下载后导入上面的订阅链接</p>',
  '            </div>',
  '        </div>',
  '    </div>',
  '    <div class="clients-list">',
  '        <a class="clients-row" href="https://github.com/clash-verge-rev/clash-verge-rev/releases" target="_blank" rel="noopener noreferrer">',
  '            <span class="clients-os">Windows</span>',
  '            <span class="clients-copy"><strong>Clash Verge Rev</strong><span>下载 x64-setup.exe；开源 Tauri 客户端，内核 mihomo，占用最小</span></span>',
  '            <span class="clients-go">GitHub Releases<svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg></span>',
  '        </a>',
  '        <a class="clients-row" href="https://github.com/clash-verge-rev/clash-verge-rev/releases" target="_blank" rel="noopener noreferrer">',
  '            <span class="clients-os">macOS</span>',
  '            <span class="clients-copy"><strong>Clash Verge Rev</strong><span>Intel 选 x64.dmg，Apple 芯片选 aarch64.dmg；内核 mihomo</span></span>',
  '            <span class="clients-go">GitHub Releases<svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg></span>',
  '        </a>',
  '        <a class="clients-row" href="https://github.com/chen08209/FlClash/releases" target="_blank" rel="noopener noreferrer">',
  '            <span class="clients-os">Linux</span>',
  '            <span class="clients-copy"><strong>FlClash</strong><span>选 amd64.deb / .rpm 或 AppImage；Flutter 客户端，内核 mihomo</span></span>',
  '            <span class="clients-go">GitHub Releases<svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg></span>',
  '        </a>',
  '        <a class="clients-row" href="https://github.com/MetaCubeX/ClashMetaForAndroid/releases" target="_blank" rel="noopener noreferrer">',
  '            <span class="clients-os">Android</span>',
  '            <span class="clients-copy"><strong>ClashMetaForAndroid</strong><span>下载 arm64-v8a.apk；内核 mihomo，支持 AmneziaWG 与 MASQUE</span></span>',
  '            <span class="clients-go">GitHub Releases<svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg></span>',
  '        </a>',
  '        <a class="clients-row" href="https://apps.apple.com/app/clash-mi/id6744321968" target="_blank" rel="noopener noreferrer">',
  '            <span class="clients-os">iOS</span>',
  '            <span class="clients-copy"><strong>Clash Mi</strong><span>App Store 下载（需非中国大陆区 Apple ID）；mihomo 内核，完整支持 AmneziaWG / MASQUE / 落地节点与策略组</span></span>',
  '            <span class="clients-go">App Store<svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg></span>',
  '        </a>',
  '        <a class="clients-row" href="https://github.com/vernesong/OpenClash/releases" target="_blank" rel="noopener noreferrer">',
  '            <span class="clients-os">OpenWrt</span>',
  '            <span class="clients-copy"><strong>OpenClash</strong><span>路由器插件（.ipk）；内核 mihomo，全屋设备共用一条订阅</span></span>',
  '            <span class="clients-go">GitHub Releases<svg class="icon" aria-hidden="true"><use href="#i-arrow-up-right"></use></svg></span>',
  '        </a>',
  '    </div>',
  '</section>',
  CLIENTS_END,
];

const APP_BLOCK = `    /* ------------------------- 节点下发过滤 ------------------------- */

    /** 读取 KV 中的节点下发过滤（GET /api/nodes）；失败时保持默认（全部下发）。 */
    async function loadNodeOptions() {
        try {
            var r = await api("/api/nodes");
            if (!r.ok) return;
            var body = r.body || {};
            state.nodeExclude = Array.isArray(body.exclude) ? body.exclude.slice() : [];
            state.nodeOptionsLoaded = true;
            paintNodeOptions();
            renderData();
        } catch (e) {
            /* 读取失败不阻断面板其它功能：按「全部下发」显示 */
        }
    }

    /** 把 state.nodeExclude 回填到勾选框与行样式。 */
    function paintNodeOptions() {
        var boxes = el.nodeChecks || [];
        for (var i = 0; i < boxes.length; i++) {
            var box = boxes[i];
            var cat = box.getAttribute("data-node-cat");
            var on = state.nodeExclude.indexOf(cat) >= 0;
            box.checked = on;
            var row = box.parentNode;
            if (row && row.classList) row.classList.toggle("is-off", on);
        }
    }

    /** 同步「节点下发」的禁用态与状态胶囊。 */
    function syncNodeOptionsUI() {
        var boxes = el.nodeChecks || [];
        var locked = state.running || state.savingNodes || !state.nodeOptionsLoaded;
        for (var i = 0; i < boxes.length; i++) boxes[i].disabled = locked;
        if (el.btnSaveNodes) el.btnSaveNodes.disabled = locked;
        if (el.nodesBadgeText) {
            el.nodesBadgeText.textContent = !state.nodeOptionsLoaded
                ? "读取中"
                : (state.nodeExclude.length ? "隐藏 " + state.nodeExclude.length + " 类" : "全部下发");
        }
        if (el.nodesBadge) {
            setClass(el.nodesBadge, "chip " + (!state.nodeOptionsLoaded ? "is-muted" : (state.nodeExclude.length ? "is-warn" : "is-ok")));
        }
    }

    function setNodesStatus(text, cls) {
        if (!el.nodesStatus) return;
        el.nodesStatus.textContent = text || "";
        el.nodesStatus.className = "nodes-status" + (cls ? " " + cls : "");
    }

    /** 保存节点下发过滤：POST /api/nodes { exclude: [...] }。 */
    async function saveNodeOptions() {
        if (state.running || state.savingNodes) return;
        var boxes = el.nodeChecks || [];
        var next = [];
        var warpKept = false;
        for (var i = 0; i < boxes.length; i++) {
            var cat = boxes[i].getAttribute("data-node-cat");
            if (boxes[i].checked) next.push(cat);
            if (cat !== "VPNGate" && !boxes[i].checked) warpKept = true;
        }
        if (!warpKept) {
            setNodesStatus("三类 WARP 节点至少保留一类（全部勾掉时不会保存）", "err");
            toast("三类 WARP 节点至少保留一类", "err");
            return;
        }
        state.savingNodes = true;
        var span = el.btnSaveNodes.querySelector("span");
        var label = span || el.btnSaveNodes;
        var prevLabel = label.textContent;
        label.textContent = "正在保存…";
        setNodesStatus("正在保存…", "");
        renderData();
        try {
            var r = await api("/api/nodes", { method: "POST", body: { exclude: next } });
            if (!r.ok) {
                var msg = errOf(r);
                setNodesStatus("保存失败：" + msg, "err");
                log("保存节点下发设置失败：" + msg, "err");
                toast("保存节点下发设置失败：" + msg, "err");
                return;
            }
            state.nodeExclude = (r.body && Array.isArray(r.body.exclude)) ? r.body.exclude.slice() : next;
            state.nodeOptionsLoaded = true;
            paintNodeOptions();
            renderData();
            setNodesStatus(
                state.nodeExclude.length
                    ? "已保存：不下发 " + state.nodeExclude.join("、") + "；客户端重新拉取订阅后生效"
                    : "已保存：全部节点都下发；客户端重新拉取订阅后生效",
                "ok"
            );
            log("节点下发设置已保存：" + (state.nodeExclude.length ? "不下发 " + state.nodeExclude.join("、") : "全部下发"), "ok");
            toast("节点下发设置已保存", "ok");
        } catch (e) {
            var em = (e && e.message) ? e.message : String(e);
            setNodesStatus("保存失败：" + em, "err");
            log("保存节点下发设置失败：" + em, "err");
            toast("保存节点下发设置失败，请稍后重试", "err");
        } finally {
            state.savingNodes = false;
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

/** 把带 BEGIN/END 标记的块插到 anchor（或原位替换已有块）。 */
function placeBlock(text, begin, end, blockLines, anchor, label) {
  const eol = eolOf(text);
  const indent = '            ';
  const block = toEol(blockLines.map((l) => (l ? indent + l : l)).join('\n'), eol);
  if (text.includes(begin) && text.includes(end)) {
    const b0 = text.indexOf(begin);
    const a = text.lastIndexOf('\n', b0) + 1;
    const b = text.indexOf(end, b0) + end.length;
    return text.slice(0, a) + block + text.slice(b);
  }
  const anchorText = toEol(indent + anchor, eol);
  const count = text.split(anchorText).length - 1;
  if (count !== 1) {
    console.error(`[fatal] admin/index.html · ${label} 锚点出现 ${count} 次（预期 1）：${anchor}`);
    process.exit(1);
  }
  return text.split(anchorText).join(block + eol + anchorText);
}

/* ============================ 1) admin/index.html ============================ */
{
  const original = fs.readFileSync(indexFile, 'utf8');
  let html = original;
  html = placeBlock(html, NODES_BEGIN, NODES_END, NODES_BLOCK, '<!-- MULTI_SUBS_PANEL_BEGIN -->', '节点下发面板');
  html = placeBlock(html, CLIENTS_BEGIN, CLIENTS_END, CLIENTS_BLOCK, '<!-- WARP 凭证：初始化入口收在此面板底部 -->', '客户端下载面板');

  if (html !== original && !checkOnly) {
    fs.writeFileSync(indexFile, html);
    notes.push('admin/index.html: 已注入「节点下发」与「客户端下载」面板');
  }

  const lf = html.replace(/\r\n/g, '\n');
  for (const needle of [
    NODES_BEGIN, NODES_END, 'id="nodes-list"', 'id="nodes-badge"', 'id="nodes-badge-text"', 'id="btn-save-nodes"', 'id="nodes-status"',
    'data-node-cat="AmneziaWG"', 'data-node-cat="MASQUE_H2"', 'data-node-cat="MASQUE_H3"', 'data-node-cat="VPNGate"',
    CLIENTS_BEGIN, CLIENTS_END, 'class="panel panel-clients"', 'class="panel panel-nodes"',
  ]) {
    if (!lf.includes(needle)) problems.push(`admin/index.html 缺少 ${needle}`);
  }
  const iHero = lf.indexOf('class="panel panel-hero"');
  const iNodes = lf.indexOf(NODES_BEGIN);
  const iSubs = lf.indexOf('<!-- MULTI_SUBS_PANEL_BEGIN -->');
  if (!(iHero >= 0 && iNodes > iHero && iSubs > iNodes)) problems.push('admin/index.html 节点下发面板应在订阅分发之后、多订阅之前');
  const iIpv6End = lf.indexOf('<!-- IPV6_PANEL_END -->');
  const iClients = lf.indexOf(CLIENTS_BEGIN);
  const iCreds = lf.indexOf('<!-- WARP 凭证：初始化入口收在此面板底部 -->');
  if (!(iIpv6End >= 0 && iClients > iIpv6End && iCreds > iClients)) problems.push('admin/index.html 客户端下载面板应在 IPv6 面板之后、WARP 凭证之前');
  if (checkOnly && html !== original) {
    problems.push('admin/index.html 未注入「节点下发 / 客户端下载」面板或与脚本不一致（运行 node scripts/apply-node-options-ui.mjs）');
  }
}

/* ============================ 2) admin/app.js ============================ */
{
  const original = fs.readFileSync(appFile, 'utf8');
  const eol = eolOf(original);
  let js = original;

  const APP_BEGIN = '    /* NODE_OPTIONS_UI_BEGIN */';
  const APP_END = '    /* NODE_OPTIONS_UI_END */';
  const appBlock = toEol(APP_BEGIN + '\n' + APP_BLOCK + APP_END + '\n', eol);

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

  patchOnce(
    'state 节点下发字段',
    '        savingToken: false,  // 保存自定义订阅 token 请求进行中\n',
    '        savingToken: false,  // 保存自定义订阅 token 请求进行中\n'
      + '        nodeExclude: [],     // /api/nodes 返回的「不下发」节点类型列表\n'
      + '        nodeOptionsLoaded: false, // 是否已读到 /api/nodes\n'
      + '        savingNodes: false,  // 保存节点下发设置请求进行中\n'
  );

  patchOnce(
    'el 节点下发引用',
    '        subTokenStatus: $("sub-token-status"),\n',
    '        subTokenStatus: $("sub-token-status"),\n'
      + '        nodeChecks: Array.prototype.slice.call(document.querySelectorAll("[data-node-cat]")),\n'
      + '        btnSaveNodes: $("btn-save-nodes"),\n'
      + '        nodesStatus: $("nodes-status"),\n'
      + '        nodesBadge: $("nodes-badge"),\n'
      + '        nodesBadgeText: $("nodes-badge-text"),\n'
  );

  patchOnce(
    'renderData 调用 syncNodeOptionsUI',
    '        syncSubTokenUI(subReady);\n',
    '        syncSubTokenUI(subReady);\n        syncNodeOptionsUI();\n'
  );

  patchOnce(
    'bind() 绑定保存节点下发按钮与勾选框',
    '        el.btnLogout.addEventListener("click", runSafely(logout));\n',
    '        if (el.btnSaveNodes) el.btnSaveNodes.addEventListener("click", runSafely(saveNodeOptions));\n'
      + '        if (el.nodeChecks && el.nodeChecks.length) {\n'
      + '            for (var ni = 0; ni < el.nodeChecks.length; ni++) {\n'
      + '                (function (box) {\n'
      + '                    box.addEventListener("change", function () {\n'
      + '                        var row = box.parentNode;\n'
      + '                        if (row && row.classList) row.classList.toggle("is-off", !!box.checked);\n'
      + '                    });\n'
      + '                })(el.nodeChecks[ni]);\n'
      + '            }\n'
      + '        }\n'
      + '        el.btnLogout.addEventListener("click", runSafely(logout));\n'
  );

  patchOnce(
    'loadInitial 读取 /api/nodes',
    '            await loadSubToken();\n            renderQr(true);\n',
    '            await loadSubToken();\n            await loadNodeOptions();\n            renderQr(true);\n'
  );

  if (js !== original && !checkOnly) {
    fs.writeFileSync(appFile, js);
    notes.push('admin/app.js: 已写入「节点下发过滤」逻辑');
  }

  const lf = js.replace(/\r\n/g, '\n');
  for (const needle of [
    'nodeExclude: [],',
    'nodeOptionsLoaded: false,',
    'savingNodes: false,',
    'btnSaveNodes: $("btn-save-nodes")',
    'nodesStatus: $("nodes-status")',
    'function loadNodeOptions()',
    'function paintNodeOptions()',
    'function syncNodeOptionsUI()',
    'function setNodesStatus(text, cls)',
    'async function saveNodeOptions()',
    'syncNodeOptionsUI();',
    'api("/api/nodes", { method: "POST", body: { exclude: next } })',
    'await loadNodeOptions();',
    'el.btnSaveNodes.addEventListener("click", runSafely(saveNodeOptions))',
  ]) {
    if (!lf.includes(needle)) problems.push(`admin/app.js 缺少：${needle}`);
  }
  if (checkOnly && js !== original) {
    problems.push('admin/app.js 未写入「节点下发过滤」逻辑或与脚本不一致（运行 node scripts/apply-node-options-ui.mjs）');
  }
}

if (problems.length) {
  for (const p of problems) console.error(`[fail] ${p}`);
  process.exit(1);
}
for (const n of notes) console.log(n);
console.log(checkOnly ? 'Node options UI patch check passed.' : 'Node options UI patch applied.');
