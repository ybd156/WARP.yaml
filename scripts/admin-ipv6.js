/* =============================================================================
 * WARP.yaml · 隧道内 IPv6 开关面板（配合隐藏后台的 /api/ipv6）
 *
 *   - GET  /api/ipv6            读取开关 { ok, enabled }
 *   - POST /api/ipv6 { enabled } 写入开关 { ok, enabled }
 *
 * 约定：ES5 语法（与 app.js / subs.js 保持一致），不依赖任何框架。
 * 注意：本文件由 scripts/apply-ipv6-page.mjs 复制到 admin/ipv6.js 后由隐藏后台反代，
 *       其中 "/api/..." 字符串会被 hiddenAdminRewrite 改写到隐藏前缀下。
 * ========================================================================== */
(function () {
    "use strict";

    var API = "/api/ipv6";
    var state = { enabled: false, loaded: false, busy: false };
    var dom = {};

    function $(id) { return document.getElementById(id); }

    function setStatus(msg, kind) {
        if (!dom.status) return;
        dom.status.textContent = msg || "";
        dom.status.className = "ipv6-status" + (kind ? " " + kind : "");
    }

    /* 右下角浮层提示（复用管理面板的 #toast-region / .toast 样式；面板里没有时自建一个） */
    var TOAST_ICON = { ok: "i-check-circle", err: "i-alert-circle", info: "i-info" };

    function toast(message, type) {
        var kind = type === "err" || type === "info" ? type : "ok";
        var region = document.getElementById("toast-region");
        if (!region) {
            region = document.createElement("div");
            region.className = "toast-region";
            region.id = "toast-region";
            if (document.body && document.body.appendChild) document.body.appendChild(region);
        }
        if (!region || !region.appendChild) return;
        var node = document.createElement("div");
        node.className = "toast is-" + kind;
        if (node.setAttribute) node.setAttribute("role", kind === "err" ? "alert" : "status");
        if (typeof document.createElementNS === "function") {
            var SVG_NS = "http://www.w3.org/2000/svg";
            var svg = document.createElementNS(SVG_NS, "svg");
            svg.setAttribute("class", "icon");
            svg.setAttribute("aria-hidden", "true");
            var use = document.createElementNS(SVG_NS, "use");
            use.setAttribute("href", "#" + TOAST_ICON[kind]);
            svg.appendChild(use);
            node.appendChild(svg);
        }
        var text = document.createElement("span");
        text.textContent = String(message == null ? "" : message);
        node.appendChild(text);
        region.appendChild(node);
        while (region.children.length > 3 && region.removeChild) region.removeChild(region.children[0]);
        var timer = null;
        if (typeof window !== "undefined" && window.setTimeout) {
            timer = window.setTimeout(function () {
                node.className = node.className + " is-leaving";
                window.setTimeout(function () {
                    if (node.parentNode && node.parentNode.removeChild) node.parentNode.removeChild(node);
                }, 200);
            }, 3200);
        }
        if (node.addEventListener) {
            node.addEventListener("click", function () {
                if (timer !== null) window.clearTimeout(timer);
                if (node.parentNode && node.parentNode.removeChild) node.parentNode.removeChild(node);
            });
        }
    }

    function request(method, body) {
        var init = { method: method, credentials: "same-origin", headers: {} };
        if (body !== undefined) {
            init.headers["content-type"] = "application/json";
            init.body = JSON.stringify(body);
        }
        return fetch(API, init).then(function (res) {
            if (res.status === 401) {
                location.replace("/");
                throw new Error("登录已过期，请重新登录");
            }
            return res.json().catch(function () { return null; }).then(function (data) {
                return { status: res.status, ok: res.ok, body: data || {} };
            });
        }, function (e) {
            throw new Error("网络请求失败：" + (e && e.message ? e.message : e));
        });
    }

    function render() {
        if (!dom.sw) return;
        dom.sw.setAttribute("aria-checked", state.enabled ? "true" : "false");
        dom.sw.disabled = state.busy || !state.loaded;
        if (dom.state) {
            dom.state.textContent = state.busy
                ? "正在保存开关…"
                : (!state.loaded
                    ? "正在读取开关…"
                    : (state.enabled ? "已开启 · 订阅节点带 IPv6 地址" : "已关闭 · 仅 IPv4"));
        }
        if (dom.badge) {
            dom.badge.textContent = state.busy ? "保存中…" : (!state.loaded ? "读取中" : (state.enabled ? "已开启" : "已关闭"));
        }
        if (dom.chip) {
            dom.chip.className = "chip " + (state.busy || !state.loaded ? "is-muted" : (state.enabled ? "is-accent" : "is-muted"));
        }
    }

    function load() {
        setStatus("正在读取开关状态…", "");
        request("GET").then(function (r) {
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("读取失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                return;
            }
            state.enabled = r.body.enabled === true;
            state.loaded = true;
            render();
            setStatus("", "");
        }).catch(function (e) {
            setStatus(e && e.message ? e.message : String(e), "err");
        });
    }

    function toggle() {
        if (state.busy || !state.loaded) return;
        var target = !state.enabled;
        state.busy = true;
        render();
        request("POST", { enabled: target }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("保存失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            state.enabled = r.body.enabled === true;
            render();
            var msg = state.enabled
                ? "隧道内 IPv6 已开启，客户端重新拉取订阅后生效"
                : "隧道内 IPv6 已关闭，客户端重新拉取订阅后生效";
            setStatus(msg, "");
            toast(msg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function init() {
        dom.sw = $("ipv6-switch");
        if (!dom.sw) return;
        dom.state = $("ipv6-state-text");
        dom.status = $("ipv6-status");
        dom.badge = $("ipv6-badge-text");
        dom.chip = $("ipv6-badge");
        dom.sw.addEventListener("click", toggle);
        render();
        load();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
