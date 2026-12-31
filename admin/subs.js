/* =============================================================================
 * WARP.yaml · 多订阅面板（配合隐藏后台的 /api/subs）
 *
 *   - GET    /api/subs        读取主订阅 + 附加订阅列表
 *   - POST   /api/subs        生成一条附加订阅 { name, expiresAt, token? }（expiresAt=0 或留空=永久；token 留空随机 32 位）
 *   - PATCH  /api/subs        改附加订阅备注名 / 失效时间 / token { token, name?, expiresAt?, newToken? }
 *   - DELETE /api/subs        撤销附加订阅 { token }（立即失效）
 *
 * 约定：ES5 语法（与 app.js 保持一致），不依赖任何框架。
 * 注意：本文件由 scripts/apply-subs-page.mjs 复制到 admin/subs.js 后由隐藏后台反代，
 *       其中 "/api/..." 字符串会被 hiddenAdminRewrite 改写到隐藏前缀下。
 * ========================================================================== */
(function () {
    "use strict";

    var API = "/api/subs";
    var LOG_API = "/api/logs";
    var AUDIT_API = "/api/audit";
    var PRIVACY_API = "/api/privacy";
    var DIAG_API = "/api/diag";
    var ACCESS_LOG_MAX = 100;
    var AUTO_REFRESH_MS = 15000;
    var state = {
        main: null, extras: [], max: 20, nameMax: 24, busy: false, armed: "",
        logs: null, logsError: "", logsMax: ACCESS_LOG_MAX, stats: null,
        filter: "all", query: "", autoRefresh: false, autoTimer: null, armedClear: false,
        privacy: null, privacyError: "", privacyBusy: false,
        audit: null, auditError: "", auditOpen: false,
        diag: null, diagError: "", diagBusy: false
    };
    var dom = {};

    function $(id) { return document.getElementById(id); }

    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined && text !== null) e.textContent = text;
        return e;
    }

    function trim(s) { return String(s).replace(/^\s+|\s+$/g, ""); }

    function setStatus(msg, kind) {
        if (!dom.status) return;
        dom.status.textContent = msg || "";
        dom.status.className = "subs-status" + (kind ? " " + kind : "");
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

    function fmtTime(ts) {
        var d = new Date(ts);
        function p(n) { return n < 10 ? "0" + n : String(n); }
        return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
    }

    /* 毫秒时间戳 -> <input type="datetime-local"> 的本地时间字符串；0 -> 空串（永久） */
    function toLocalInput(ts) {
        if (!ts) return "";
        var d = new Date(ts);
        function p(n) { return n < 10 ? "0" + n : String(n); }
        return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
    }

    /* datetime-local 输入 -> 毫秒时间戳；留空 = 0（永久）；格式非法 = NaN */
    function parseExpiryInput(value) {
        var s = trim(value || "");
        if (!s) return 0;
        var t = new Date(s).getTime();
        return isFinite(t) ? t : NaN;
    }

    function isExpired(rec) {
        var at = Number(rec && rec.expiresAt) || 0;
        return at > 0 && Date.now() >= at;
    }

    /* 到期配色：已过期 is-expired；剩余 ≤1 天 is-urgent；剩余 ≤7 天 is-soon；其余无类。 */
    function expiryClass(rec) {
        var at = Number(rec && rec.expiresAt) || 0;
        if (!at) return "";
        var left = at - Date.now();
        if (left <= 0) return "is-expired";
        if (left <= 86400000) return "is-urgent";
        if (left <= 7 * 86400000) return "is-soon";
        return "";
    }

    /* 自定义 token：6–64 个字符，仅字母 / 数字 / - / _（与后端 normalizeCustomSubToken 一致） */
    function normalizeTokenInput(value) {
        var s = trim(value || "");
        if (!s) return { error: "token 不能为空" };
        if (s.length < 6 || s.length > 64) {
            return { error: "token 长度需在 6–64 个字符之间（当前 " + s.length + " 个）" };
        }
        if (!/^[A-Za-z0-9_-]+$/.test(s)) return { error: "token 只能包含字母、数字、- 和 _" };
        return { token: s };
    }

    function expiryText(rec) {
        var at = Number(rec && rec.expiresAt) || 0;
        if (!at) return "永久有效";
        if (isExpired(rec)) {
            return rec && rec.revoked
                ? "已过期（" + fmtTime(at) + "，独立凭证已注销）"
                : "已过期（" + fmtTime(at) + "）";
        }
        var left = at - Date.now();
        var days = Math.floor(left / 86400000);
        var hours = Math.floor((left % 86400000) / 3600000);
        var tail = days >= 1
            ? ("剩余 " + days + " 天")
            : (hours >= 1 ? ("剩余 " + hours + " 小时") : ("剩余 " + Math.max(1, Math.floor(left / 60000)) + " 分钟"));
        return "有效期至 " + fmtTime(at) + "（" + tail + "）";
    }

    function fallbackCopy(text) {
        try {
            var ta = document.createElement("textarea");
            ta.value = text;
            if (document.body && document.body.appendChild) document.body.appendChild(ta);
            if (ta.select) ta.select();
            var ok = document.execCommand ? document.execCommand("copy") : false;
            if (ta.parentNode && ta.parentNode.removeChild) ta.parentNode.removeChild(ta);
            return !!ok;
        } catch (e) {
            return false;
        }
    }

    function copyText(text) {
        if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
            return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return fallbackCopy(text); });
        }
        return Promise.resolve(fallbackCopy(text));
    }

    /* ---- 接口 ---- */

    function request(method, body, path) {
        var init = { method: method, credentials: "same-origin", headers: {} };
        if (body !== undefined) {
            init.headers["content-type"] = "application/json";
            init.body = JSON.stringify(body);
        }
        return fetch(path || API, init).then(function (res) {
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

    function load() {
        setStatus("正在读取订阅列表…", "");
        request("GET").then(function (r) {
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("读取失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                return;
            }
            state.main = r.body.main || null;
            state.extras = Array.isArray(r.body.extras) ? r.body.extras : [];
            state.max = r.body.max || 20;
            state.nameMax = r.body.nameMax || 24;
            render();
            setStatus("共 " + state.extras.length + " 条附加订阅（最多 " + state.max + " 条）", "");
        }).catch(function (e) {
            setStatus(e && e.message ? e.message : String(e), "err");
        });
    }

    function loadLogs() {
        request("GET", undefined, LOG_API).then(function (r) {
            if (!r.ok) {
                state.logsError = (r.body && r.body.error) || ("读取访问日志失败（HTTP " + r.status + "）");
                state.logs = state.logs || [];
                render();
                return;
            }
            state.logsError = "";
            state.logs = Array.isArray(r.body.logs) ? r.body.logs : [];
            state.logsMax = r.body.max || ACCESS_LOG_MAX;
            state.stats = r.body.stats && typeof r.body.stats === "object" ? r.body.stats : null;
            render();
        }).catch(function (e) {
            state.logsError = e && e.message ? e.message : String(e);
            state.logs = state.logs || [];
            render();
        });
    }

    function loadAudit() {
        request("GET", undefined, AUDIT_API).then(function (r) {
            if (!r.ok) {
                state.auditError = (r.body && r.body.error) || ("读取操作审计失败（HTTP " + r.status + "）");
                state.audit = state.audit || [];
                render();
                return;
            }
            state.auditError = "";
            state.audit = Array.isArray(r.body.logs) ? r.body.logs : [];
            render();
        }).catch(function (e) {
            state.auditError = e && e.message ? e.message : String(e);
            state.audit = state.audit || [];
            render();
        });
    }

    function loadPrivacy() {
        request("GET", undefined, PRIVACY_API).then(function (r) {
            if (!r.ok) {
                state.privacyError = (r.body && r.body.error) || ("读取隐私设置失败（HTTP " + r.status + "）");
                render();
                return;
            }
            state.privacyError = "";
            state.privacy = { maskIp: r.body.maskIp === true, retainDays: Number(r.body.retainDays) || 7 };
            render();
        }).catch(function (e) {
            state.privacyError = e && e.message ? e.message : String(e);
            render();
        });
    }

    function savePrivacy(patch) {
        if (state.privacyBusy) return;
        var base = state.privacy || { maskIp: false, retainDays: 7 };
        var payload = { maskIp: patch && patch.maskIp !== undefined ? patch.maskIp : base.maskIp, retainDays: patch && patch.retainDays !== undefined ? patch.retainDays : base.retainDays };
        state.privacyBusy = true;
        render();
        request("POST", payload, PRIVACY_API).then(function (r) {
            state.privacyBusy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("保存隐私设置失败（HTTP " + r.status + "）");
                state.privacyError = err;
                toast(err, "err");
                render();
                return;
            }
            state.privacyError = "";
            state.privacy = { maskIp: r.body.maskIp === true, retainDays: Number(r.body.retainDays) || 7 };
            toast("隐私设置已保存", "ok");
            loadLogs();
        }).catch(function (e) {
            state.privacyBusy = false;
            var msg = e && e.message ? e.message : String(e);
            state.privacyError = msg;
            toast(msg, "err");
            render();
        });
    }

    function clearLogs() {
        if (!state.armedClear) {
            state.armedClear = true;
            render();
            setStatus("再点一次「确认清空」：访问日志会被清空（统计数字保留）", "");
            return;
        }
        state.armedClear = false;
        request("DELETE", undefined, LOG_API).then(function (r) {
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("清空访问日志失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            state.logs = [];
            setStatus("访问日志已清空", "");
            toast("访问日志已清空", "ok");
            render();
        }).catch(function (e) {
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function setLogFilter(f) {
        state.filter = f || "all";
        render();
    }

    function setLogQuery(v) {
        state.query = trim(v || "");
        render();
    }

    function toggleAutoRefresh() {
        state.autoRefresh = !state.autoRefresh;
        if (state.autoRefresh) {
            if (!state.autoTimer && typeof window !== "undefined" && window.setInterval) {
                state.autoTimer = window.setInterval(function () {
                    if (!state.autoRefresh) return;
                    loadLogs();
                    if (state.auditOpen) loadAudit();
                }, AUTO_REFRESH_MS);
            }
            loadLogs();
        } else if (state.autoTimer && typeof window !== "undefined" && window.clearInterval) {
            window.clearInterval(state.autoTimer);
            state.autoTimer = null;
        }
        render();
    }

    function runDiag() {
        if (state.diagBusy) return;
        state.diagBusy = true;
        state.diagError = "";
        render();
        request("GET", undefined, DIAG_API).then(function (r) {
            state.diagBusy = false;
            if (!r.ok) {
                state.diagError = (r.body && r.body.error) || ("系统自检失败（HTTP " + r.status + "）");
                render();
                return;
            }
            state.diag = r.body || null;
            render();
        }).catch(function (e) {
            state.diagBusy = false;
            state.diagError = e && e.message ? e.message : String(e);
            render();
        });
    }

    function csvCell(v) {
        var s = v === null || v === undefined ? "" : String(v);
        if (/[",\r\n]/.test(s)) s = "\"" + s.replace(/"/g, "\"\"") + "\"";
        return s;
    }

    function logsToCsv(logs) {
        var head = ["时间", "类型", "结果", "订阅", "名称", "标签", "IP", "客户端", "UA", "多IP"];
        var rows = [head.join(",")];
        for (var i = 0; i < logs.length; i++) {
            var r = logs[i] || {};
            var isLogin = r.type === "login";
            rows.push([
                logTime(r.at),
                isLogin ? "登录" : "拉取",
                isLogin ? (r.ok === false ? "失败" : "成功") : "成功",
                isLogin ? "" : (r.sub === "main" ? "主订阅" : "附加订阅"),
                isLogin ? (r.user || "") : (r.name || ""),
                r.tag || "",
                r.ip || "",
                r.client || "",
                r.ua || "",
                r.multiIp ? "是" : ""
            ].map(csvCell).join(","));
        }
        return rows.join("\r\n");
    }

    function exportLogsCsv() {
        var logs = filterLogs(state.logs || []);
        if (!logs.length) { toast("没有可导出的日志", "info"); return; }
        var csv = "\ufeff" + logsToCsv(logs);
        if (typeof Blob === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
            toast("当前环境不支持导出文件", "err");
            return;
        }
        var blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "warp-access-logs-" + new Date().toISOString().slice(0, 10) + ".csv";
        if (document.body && document.body.appendChild) document.body.appendChild(a);
        if (a.click) a.click();
        if (a.parentNode && a.parentNode.removeChild) a.parentNode.removeChild(a);
        if (URL.revokeObjectURL) URL.revokeObjectURL(url);
        toast("已导出 " + logs.length + " 条日志", "ok");
    }

    /* 按类型与关键词过滤访问日志。 */
    function filterLogs(logs) {
        var q = String(state.query || "").toLowerCase();
        var out = [];
        for (var i = 0; i < logs.length; i++) {
            var r = logs[i] || {};
            var isLogin = r.type === "login";
            if (state.filter === "pull" && isLogin) continue;
            if (state.filter === "login" && !isLogin) continue;
            if (state.filter === "fail" && !(isLogin && r.ok === false)) continue;
            if (q) {
                var hay = [r.ip, r.name, r.tag, r.ua, r.user, r.client, r.token].join(" ").toLowerCase();
                if (hay.indexOf(q) === -1) continue;
            }
            out.push(r);
        }
        return out;
    }

    function createSub() {
        if (state.busy) return;
        var name = trim(dom.input ? dom.input.value : "");
        var expiresAt = parseExpiryInput(dom.expires ? dom.expires.value : "");
        if (isNaN(expiresAt)) {
            setStatus("失效时间格式不正确", "err");
            toast("失效时间格式不正确", "err");
            return;
        }
        var payload = { name: name, expiresAt: expiresAt };
        var rawToken = trim(dom.tokenInput ? dom.tokenInput.value : "");
        if (rawToken) {
            var norm = normalizeTokenInput(rawToken);
            if (norm.error) {
                setStatus(norm.error, "err");
                toast(norm.error, "err");
                return;
            }
            payload.token = norm.token;
        }
        state.busy = true;
        render();
        request("POST", payload).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("生成失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            var sub = r.body.sub || {};
            state.extras = Array.isArray(r.body.extras) ? r.body.extras : state.extras.concat([sub]);
            if (dom.input) dom.input.value = "";
            if (dom.expires) dom.expires.value = "";
            if (dom.tokenInput) dom.tokenInput.value = "";
            render();
            var okMsg = "已生成新订阅「" + (sub.name || "未命名订阅") + "」";
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function setExpiry(token, value) {
        if (state.busy) return;
        var expiresAt = parseExpiryInput(value);
        if (isNaN(expiresAt)) {
            setStatus("失效时间格式不正确", "err");
            toast("失效时间格式不正确", "err");
            return;
        }
        state.busy = true;
        render();
        request("PATCH", { token: token, expiresAt: expiresAt }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("修改失效时间失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            if (Array.isArray(r.body.extras)) state.extras = r.body.extras;
            render();
            var okMsg = expiresAt ? ("已设置失效时间：" + fmtTime(expiresAt)) : "已设为永久有效";
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function saveMainExpiry(expiresAt) {
        if (state.busy) return;
        if (!state.main || !state.main.token) {
            setStatus("主订阅尚未就绪，请刷新面板重试", "err");
            toast("主订阅尚未就绪，请刷新面板重试", "err");
            return;
        }
        state.busy = true;
        render();
        // main:true 让服务端按「主订阅」处理，不再依赖本地缓存的 token（重置/固定 token 后旧 token 会匹配失败）
        request("PATCH", { main: true, token: state.main.token, expiresAt: expiresAt }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("修改主订阅失效时间失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            if (r.body.main) state.main = r.body.main;
            if (Array.isArray(r.body.extras)) state.extras = r.body.extras;
            render();
            var okMsg = expiresAt ? ("主订阅已设置失效时间：" + fmtTime(expiresAt)) : "主订阅已设为永久有效";
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function setMainExpiry(value) {
        var expiresAt = parseExpiryInput(value);
        if (isNaN(expiresAt)) {
            setStatus("失效时间格式不正确", "err");
            toast("失效时间格式不正确", "err");
            return;
        }
        saveMainExpiry(expiresAt);
    }

    var EXPIRY_QUICK_DAYS = [30, 180, 360];

    /** 快捷有效期按钮：30 / 180 / 360 天。onPick(at) 存在时立即保存，否则只回填输入框。 */
    function quickExpiryRow(input, onPick) {
        var wrap = el("div", "subs-quick-row");
        wrap.appendChild(el("span", "subs-quick-label", "快捷有效期"));
        for (var i = 0; i < EXPIRY_QUICK_DAYS.length; i++) {
            (function (days) {
                var btn = el("button", "mini-btn", days + " 天");
                btn.type = "button";
                btn.title = "设为 " + days + " 天后失效";
                btn.addEventListener("click", function () {
                    var at = Date.now() + days * 86400000;
                    if (input) input.value = toLocalInput(at);
                    if (onPick) onPick(at);
                });
                wrap.appendChild(btn);
            })(EXPIRY_QUICK_DAYS[i]);
        }
        return wrap;
    }

    function saveToken(oldToken, value) {
        if (state.busy) return;
        var norm = normalizeTokenInput(value);
        if (norm.error) {
            setStatus(norm.error, "err");
            toast(norm.error, "err");
            return;
        }
        if (norm.token === oldToken) {
            setStatus("token 未变化，无需保存", "");
            return;
        }
        state.busy = true;
        render();
        request("PATCH", { token: oldToken, newToken: norm.token }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("保存 token 失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            if (Array.isArray(r.body.extras)) state.extras = r.body.extras;
            if (state.armed === oldToken) state.armed = "";
            render();
            var okMsg = "已固定 token：" + norm.token + "（旧链接立即失效，WARP 凭证不变）";
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function renameSub(token, name) {
        if (state.busy) return;
        state.busy = true;
        render();
        request("PATCH", { token: token, name: name }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("改名失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            if (Array.isArray(r.body.extras)) state.extras = r.body.extras;
            render();
            var renamed = (r.body.sub && r.body.sub.name) || name || "未命名订阅";
            var okMsg = "已改名为「" + renamed + "」";
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function patchExtra(token, patch, okMsg, errPrefix) {
        if (state.busy) return;
        state.busy = true;
        render();
        var body = { token: token };
        for (var k in patch) { if (Object.prototype.hasOwnProperty.call(patch, k)) body[k] = patch[k]; }
        request("PATCH", body).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || (errPrefix + "（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                render();
                return;
            }
            if (Array.isArray(r.body.extras)) state.extras = r.body.extras;
            render();
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    function saveTag(token, value) {
        var tag = trim(value);
        patchExtra(token, { tag: tag }, tag ? ("已保存标签「" + tag + "」") : "已清除标签", "保存标签失败");
    }

    function saveNodeExclude(token, list) {
        patchExtra(token, { nodeExclude: list }, list.length ? ("已覆盖本条节点类型：排除 " + list.join("、")) : "已恢复为跟随全局节点类型", "保存节点类型失败");
    }

    function toggleNodeExclude(rec, type) {
        var cur = Array.isArray(rec.nodeExclude) ? rec.nodeExclude.slice() : [];
        var idx = cur.indexOf(type);
        if (idx >= 0) cur.splice(idx, 1);
        else cur.push(type);
        saveNodeExclude(rec.token, cur);
    }

    function revokeSub(token) {
        if (state.busy) return;
        state.busy = true;
        render();
        request("DELETE", { token: token }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var err = (r.body && r.body.error) || ("撤销失败（HTTP " + r.status + "）");
                setStatus(err, "err");
                toast(err, "err");
                state.armed = "";
                render();
                // 刷新列表：注销失败时服务端已把该条标成「已停用」，重试成功后再点一次撤销即可删掉
                request("GET").then(function (g) {
                    if (g.ok) {
                        state.extras = Array.isArray(g.body.extras) ? g.body.extras : state.extras;
                        render();
                    }
                }).catch(function () { /* 忽略 */ });
                return;
            }
            state.extras = Array.isArray(r.body.extras)
                ? r.body.extras
                : state.extras.filter(function (x) { return x.token !== token; });
            state.armed = "";
            render();
            var removedName = r.body.removed && r.body.removed.name ? "「" + r.body.removed.name + "」" : "";
            var okMsg = "已撤销订阅" + removedName + "，旧链接立即失效";
            setStatus(okMsg, "");
            toast(okMsg, "ok");
        }).catch(function (e) {
            state.busy = false;
            state.armed = "";
            var msg = e && e.message ? e.message : String(e);
            setStatus(msg, "err");
            toast(msg, "err");
            render();
        });
    }

    /* ---- 渲染 ---- */

    function renderUrlRow(url, label) {
        var box = el("div", "url-box");
        var input = el("input", "subs-url");
        input.type = "text";
        input.readOnly = true;
        input.spellcheck = false;
        input.value = url || "";
        if (input.setAttribute) input.setAttribute("aria-label", label || "订阅地址");
        var btn = el("button", "btn btn-dark", "复制链接");
        btn.type = "button";
        btn.addEventListener("click", function () {
            copyText(url || "").then(function (ok) {
                if (ok) toast("订阅链接已复制", "ok");
                else toast("复制失败，请手动选择链接复制", "err");
            });
        });
        box.appendChild(input);
        box.appendChild(btn);
        return box;
    }

    function renderMain() {
        var rec = state.main || {};
        var expired = isExpired(rec);
        var ecl = expiryClass(rec);
        var row = el("div", "subs-row subs-main" + (ecl ? " " + ecl : ""));
        var head = el("div", "subs-row-head");
        head.appendChild(el("span", "subs-tag", "主订阅"));
        head.appendChild(el("strong", "subs-title", "默认"));
        head.appendChild(el("span", "subs-meta", "重置请在「订阅分发」面板操作"));
        head.appendChild(el("span", "subs-meta subs-pull-meta", pullSummary(rec)));
        row.appendChild(head);
        row.appendChild(renderUrlRow(state.main ? state.main.subUrl : "", "主订阅地址"));

        var expRow = el("div", "subs-expiry-row");
        var expInput = el("input", "subs-input subs-expires");
        expInput.type = "datetime-local";
        expInput.value = toLocalInput(rec.expiresAt);
        expInput.title = "失效时间（留空表示永久有效）";
        if (expInput.setAttribute) expInput.setAttribute("aria-label", "主订阅失效时间");
        expRow.appendChild(expInput);
        var expBtn = el("button", "mini-btn", "保存失效时间");
        expBtn.type = "button";
        expBtn.addEventListener("click", function () {
            setMainExpiry(expInput.value);
        });
        expRow.appendChild(expBtn);
        expRow.appendChild(el("span", "subs-expiry-note" + (ecl ? " " + ecl : ""), expiryText(rec)));
        row.appendChild(expRow);
        row.appendChild(quickExpiryRow(expInput, function (at) {
            saveMainExpiry(at);
        }));
        row.appendChild(el("p", "subs-cred-note", "主订阅到期后 /sub 返回 404，已导入客户端的配置不再更新；续期后原链接恢复可用（主订阅 WARP 凭证不随到期注销）。"));
        return row;
    }

    function renderExtra(rec) {
        var expired = isExpired(rec);
        var ecl = expiryClass(rec);
        var row = el("div", "subs-row" + (ecl ? " " + ecl : ""));
        var head = el("div", "subs-row-head");
        if (rec.tag) head.appendChild(el("span", "subs-tag subs-tag-label", rec.tag));

        var nameInput = el("input", "subs-input subs-name");
        nameInput.type = "text";
        nameInput.maxLength = state.nameMax;
        nameInput.value = rec.name || "未命名订阅";
        nameInput.title = "修改备注名后点「改名」";
        if (nameInput.setAttribute) nameInput.setAttribute("aria-label", "订阅备注名");
        head.appendChild(nameInput);

        var renameBtn = el("button", "mini-btn", "改名");
        renameBtn.type = "button";
        renameBtn.addEventListener("click", function () {
            renameSub(rec.token, nameInput.value);
        });
        head.appendChild(renameBtn);

        var metaText = pullSummary(rec);
        if (rec.ownCreds === false) metaText += " · 共享凭证";
        head.appendChild(el("span", "subs-meta", metaText));
        row.appendChild(head);

        var tagRow = el("div", "subs-token-row");
        var tagInput = el("input", "subs-input subs-tag-input");
        tagInput.type = "text";
        tagInput.maxLength = state.nameMax;
        tagInput.value = rec.tag || "";
        tagInput.placeholder = "标签（可选，如：家人 / 测试）";
        if (tagInput.setAttribute) tagInput.setAttribute("aria-label", "订阅标签");
        tagInput.addEventListener("keydown", function (ev) {
            if (ev && (ev.key === "Enter" || ev.keyCode === 13)) saveTag(rec.token, tagInput.value);
        });
        tagRow.appendChild(tagInput);
        var tagBtn = el("button", "mini-btn", "保存标签");
        tagBtn.type = "button";
        tagBtn.addEventListener("click", function () {
            saveTag(rec.token, tagInput.value);
        });
        tagRow.appendChild(tagBtn);
        tagRow.appendChild(el("span", "subs-token-note", "标签只用于面板分组与日志展示，不影响订阅内容"));
        row.appendChild(tagRow);

        var nodeRow = el("div", "subs-token-row subs-node-row");
        nodeRow.appendChild(el("span", "subs-token-note", "节点类型（本条）："));
        var hasOverride = Array.isArray(rec.nodeExclude) && rec.nodeExclude.length > 0;
        var inheritBtn = el("button", "mini-btn" + (!hasOverride ? " is-active" : ""), "跟随全局");
        inheritBtn.type = "button";
        inheritBtn.disabled = !!state.busy;
        inheritBtn.addEventListener("click", function () { saveNodeExclude(rec.token, []); });
        nodeRow.appendChild(inheritBtn);
        var NODE_OPTS = [["AmneziaWG", "AmneziaWG"], ["MASQUE_H2", "MASQUE H2"], ["MASQUE_H3", "MASQUE H3"]];
        for (var ni = 0; ni < NODE_OPTS.length; ni++) {
            (function (type, label) {
                var excluded = hasOverride && rec.nodeExclude.indexOf(type) >= 0;
                var nb = el("button", "mini-btn" + (excluded ? " is-off" : " is-active"), (excluded ? "不含 " : "含 ") + label);
                nb.type = "button";
                nb.disabled = !!state.busy;
                nb.title = "点击切换本条订阅是否包含该协议";
                nb.addEventListener("click", function () { toggleNodeExclude(rec, type); });
                nodeRow.appendChild(nb);
            })(NODE_OPTS[ni][0], NODE_OPTS[ni][1]);
        }
        nodeRow.appendChild(el("span", "subs-token-note", "只影响本条订阅，至少保留一类"));
        row.appendChild(nodeRow);

        row.appendChild(renderUrlRow(rec.subUrl, "附加订阅地址"));

        var tokRow = el("div", "subs-token-row");
        var tokInput = el("input", "subs-input subs-token");
        tokInput.type = "text";
        tokInput.maxLength = 64;
        tokInput.spellcheck = false;
        tokInput.value = rec.token || "";
        tokInput.title = "固定这条订阅的 token（6–64 位：字母、数字、- 或 _）";
        if (tokInput.setAttribute) tokInput.setAttribute("aria-label", "附加订阅 token");
        tokInput.addEventListener("keydown", function (ev) {
            if (ev && (ev.key === "Enter" || ev.keyCode === 13)) saveToken(rec.token, tokInput.value);
        });
        tokRow.appendChild(tokInput);
        var tokBtn = el("button", "mini-btn", "保存 token");
        tokBtn.type = "button";
        tokBtn.addEventListener("click", function () {
            saveToken(rec.token, tokInput.value);
        });
        tokRow.appendChild(tokBtn);
        tokRow.appendChild(el("span", "subs-token-note", "只换 token，旧链接立即失效；WARP 凭证不变"));
        row.appendChild(tokRow);

        var expRow = el("div", "subs-expiry-row");
        var expInput = el("input", "subs-input subs-expires");
        expInput.type = "datetime-local";
        expInput.value = toLocalInput(rec.expiresAt);
        expInput.title = "失效时间（留空表示永久有效）";
        if (expInput.setAttribute) expInput.setAttribute("aria-label", "失效时间");
        expRow.appendChild(expInput);
        var expBtn = el("button", "mini-btn", "保存失效时间");
        expBtn.type = "button";
        expBtn.addEventListener("click", function () {
            setExpiry(rec.token, expInput.value);
        });
        expRow.appendChild(expBtn);
        expRow.appendChild(el("span", "subs-expiry-note" + (ecl ? " " + ecl : ""), expiryText(rec)));
        row.appendChild(expRow);
        row.appendChild(quickExpiryRow(expInput, function (at) {
            expInput.value = toLocalInput(at);
            setExpiry(rec.token, expInput.value);
        }));
        if (rec.ownCreds) {
            row.appendChild(el("p", "subs-cred-note", rec.revoked
                ? "这条订阅的 WARP 设备已注销：已导入的节点已失效；改期续用会自动分配一套新凭证。"
                : "这条订阅使用独立 WARP 凭证：撤销或到期后会注销设备，已导入的节点随之失效。"));
        }

        var actions = el("div", "subs-actions");
        var armed = state.armed === rec.token;
        var revokeBtn = el("button", "mini-btn danger" + (armed ? " armed" : ""), armed ? "确认撤销（旧链接立即失效）" : "撤销");
        revokeBtn.type = "button";
        revokeBtn.addEventListener("click", function () {
            if (state.armed !== rec.token) {
                state.armed = rec.token;
                render();
                setStatus("再点一次「确认撤销」：该订阅链接会立即失效", "");
                return;
            }
            revokeSub(rec.token);
        });
        actions.appendChild(revokeBtn);
        row.appendChild(actions);
        return row;
    }

    /** 拉取统计文本：次数 · 最近拉取时间 · 最近来源 IP。 */
    function pullSummary(rec) {
        var r = rec || {};
        return "拉取 " + (r.pulls || 0) + " 次 · " + (r.lastPullAt ? ("最近 " + fmtTime(r.lastPullAt)) : "尚未拉取") + " · " + (r.lastPullIp ? ("IP " + r.lastPullIp) : "IP 未知");
    }

    function logTime(ts) {
        if (!ts) return "--";
        var d = new Date(ts);
        function p(n) { return n < 10 ? "0" + n : String(n); }
        return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
    }

    function logItem(rec) {
        var isLogin = rec.type === "login";
        var item = el("div", "subs-log-item" + (isLogin && rec.ok === false ? " is-fail" : "") + (rec.multiIp ? " is-multi-ip" : ""));
        item.appendChild(el("span", "subs-log-time", logTime(rec.at)));
        item.appendChild(el("span", "subs-log-kind" + (isLogin ? " is-login" : ""), isLogin ? (rec.ok === false ? "登录失败" : "登录") : "拉取"));
        var what;
        if (isLogin) what = rec.user ? ("账号 " + rec.user) : "管理员";
        else what = rec.sub === "main" ? "主订阅" : ("附加订阅" + (rec.name ? " · " + rec.name : ""));
        item.appendChild(el("span", "subs-log-what", what));
        if (rec.tag) item.appendChild(el("span", "subs-log-tag", rec.tag));
        if (rec.client) item.appendChild(el("span", "subs-log-client", rec.client));
        if (rec.multiIp) item.appendChild(el("span", "subs-log-flag", "多 IP"));
        item.appendChild(el("span", "subs-log-ip", rec.ip ? ("IP " + rec.ip) : "IP 未知"));
        if (rec.ua) item.appendChild(el("span", "subs-log-ua", rec.ua));
        return item;
    }

    function renderStats() {
        var s = state.stats;
        if (!s) return null;
        var box = el("div", "subs-stats");
        var today = s.today || {};
        var cards = el("div", "subs-stat-cards");
        var defs = [
            ["今日拉取（去重）", String(today.pulls || 0)],
            ["今日独立 IP", String(today.uniqueIps || 0)],
            ["今日登录失败", String(today.loginFail || 0)],
            ["活跃订阅", String(s.activeSubs || 0)]
        ];
        for (var i = 0; i < defs.length; i++) {
            var card = el("div", "subs-stat-card");
            card.appendChild(el("span", "subs-stat-num", defs[i][1]));
            card.appendChild(el("span", "subs-stat-label", defs[i][0]));
            cards.appendChild(card);
        }
        box.appendChild(cards);

        var days = Array.isArray(s.days) ? s.days : [];
        if (days.length) {
            var max = 1;
            for (var j = 0; j < days.length; j++) max = Math.max(max, Number(days[j].pulls) || 0);
            var chart = el("div", "subs-trend");
            chart.title = "最近 " + days.length + " 天拉取次数（按订阅 + IP 10 分钟去重）";
            for (var k = 0; k < days.length; k++) {
                var d = days[k] || {};
                var col = el("div", "subs-trend-col");
                var val = Number(d.pulls) || 0;
                var bar = el("span", "subs-trend-bar");
                bar.style.height = Math.max(2, Math.round((val / max) * 44)) + "px";
                if (!val) bar.className += " is-zero";
                col.appendChild(bar);
                col.appendChild(el("span", "subs-trend-val", String(val)));
                col.appendChild(el("span", "subs-trend-day", String(d.date || "").slice(5)));
                chart.appendChild(col);
            }
            box.appendChild(chart);
        }
        return box;
    }

    function renderPrivacyBar() {
        var row = el("div", "subs-privacy-row");
        row.appendChild(el("span", "subs-meta", "日志隐私"));
        var p = state.privacy || { maskIp: false, retainDays: 7 };
        var maskBtn = el("button", "mini-btn" + (p.maskIp ? " is-active" : ""), "IP 脱敏：" + (p.maskIp ? "开" : "关"));
        maskBtn.type = "button";
        maskBtn.disabled = !!state.privacyBusy;
        maskBtn.addEventListener("click", function () { savePrivacy({ maskIp: !p.maskIp }); });
        row.appendChild(maskBtn);
        var DAY_OPTS = [3, 7, 14, 30];
        for (var i = 0; i < DAY_OPTS.length; i++) {
            (function (days) {
                var b = el("button", "mini-btn" + (p.retainDays === days ? " is-active" : ""), "保留 " + days + " 天");
                b.type = "button";
                b.disabled = !!state.privacyBusy;
                b.addEventListener("click", function () { savePrivacy({ retainDays: days }); });
                row.appendChild(b);
            })(DAY_OPTS[i]);
        }
        if (state.privacyError) row.appendChild(el("span", "subs-log-empty is-err", state.privacyError));
        return row;
    }

    function renderLogs() {
        if (!dom.logs) return;
        dom.logs.textContent = "";
        var panel = el("div", "subs-log-panel");
        var head = el("div", "subs-log-head");
        head.appendChild(el("strong", "subs-log-title", "访问日志"));
        head.appendChild(el("span", "subs-meta", "最近 " + (state.logsMax || ACCESS_LOG_MAX) + " 条 · 订阅拉取 / 后台登录"));
        var refreshBtn = el("button", "mini-btn", "刷新");
        refreshBtn.type = "button";
        refreshBtn.addEventListener("click", function () { loadLogs(); });
        head.appendChild(refreshBtn);
        var autoBtn = el("button", "mini-btn" + (state.autoRefresh ? " is-active" : ""), state.autoRefresh ? "自动刷新：开" : "自动刷新：关");
        autoBtn.type = "button";
        autoBtn.title = "每 " + Math.round(AUTO_REFRESH_MS / 1000) + " 秒自动刷新日志";
        autoBtn.addEventListener("click", toggleAutoRefresh);
        head.appendChild(autoBtn);
        var clearBtn = el("button", "mini-btn danger" + (state.armedClear ? " armed" : ""), state.armedClear ? "确认清空" : "清空");
        clearBtn.type = "button";
        clearBtn.addEventListener("click", clearLogs);
        head.appendChild(clearBtn);
        var exportBtn = el("button", "mini-btn", "导出 CSV");
        exportBtn.type = "button";
        exportBtn.addEventListener("click", exportLogsCsv);
        head.appendChild(exportBtn);
        var diagBtn = el("button", "mini-btn", state.diagBusy ? "自检中…" : "系统自检");
        diagBtn.type = "button";
        diagBtn.disabled = !!state.diagBusy;
        diagBtn.addEventListener("click", runDiag);
        head.appendChild(diagBtn);
        panel.appendChild(head);

        var statsBox = renderStats();
        if (statsBox) panel.appendChild(statsBox);
        panel.appendChild(renderPrivacyBar());

        var filters = el("div", "subs-log-filters");
        var FILTERS = [["all", "全部"], ["pull", "拉取"], ["login", "登录"], ["fail", "登录失败"]];
        for (var f = 0; f < FILTERS.length; f++) {
            (function (key, label) {
                var fb = el("button", "mini-btn" + (state.filter === key ? " is-active" : ""), label);
                fb.type = "button";
                fb.addEventListener("click", function () { setLogFilter(key); });
                filters.appendChild(fb);
            })(FILTERS[f][0], FILTERS[f][1]);
        }
        var search = el("input", "subs-input subs-log-search");
        search.type = "search";
        search.value = state.query;
        search.placeholder = "搜索 IP / 名称 / 标签 / UA";
        if (search.setAttribute) search.setAttribute("aria-label", "搜索访问日志");
        search.addEventListener("input", function (ev) { setLogQuery(ev && ev.target ? ev.target.value : search.value); });
        filters.appendChild(search);
        panel.appendChild(filters);

        var list = el("div", "subs-log-list");
        if (state.logsError) list.appendChild(el("p", "subs-log-empty is-err", state.logsError));
        if (state.logs === null) {
            list.appendChild(el("p", "subs-log-empty", "正在读取访问日志…"));
        } else if (!state.logs.length) {
            list.appendChild(el("p", "subs-log-empty", "暂无记录：有人拉取订阅或登录后台后会显示在这里。"));
        } else {
            var visible = filterLogs(state.logs);
            if (!visible.length) list.appendChild(el("p", "subs-log-empty", "没有符合筛选条件的日志。"));
            for (var i = 0; i < visible.length; i++) list.appendChild(logItem(visible[i]));
        }
        panel.appendChild(list);

        var auditHead = el("div", "subs-log-head subs-audit-head");
        auditHead.appendChild(el("strong", "subs-log-title", "操作审计"));
        auditHead.appendChild(el("span", "subs-meta", state.audit === null ? "敏感操作记录（改链接 / 订阅 / 规则等）" : ("共 " + state.audit.length + " 条")));
        var auditBtn = el("button", "mini-btn", state.auditOpen ? "收起" : "展开");
        auditBtn.type = "button";
        auditBtn.addEventListener("click", function () {
            state.auditOpen = !state.auditOpen;
            if (state.auditOpen) loadAudit();
            render();
        });
        auditHead.appendChild(auditBtn);
        panel.appendChild(auditHead);
        if (state.auditOpen) {
            var auditList = el("div", "subs-audit-list");
            if (state.auditError) auditList.appendChild(el("p", "subs-log-empty is-err", state.auditError));
            else if (!state.audit || !state.audit.length) auditList.appendChild(el("p", "subs-log-empty", "暂无操作审计记录。"));
            else {
                for (var a = 0; a < state.audit.length; a++) {
                    var ar = state.audit[a] || {};
                    var ai = el("div", "subs-log-item subs-audit-item");
                    ai.appendChild(el("span", "subs-log-time", logTime(ar.at)));
                    ai.appendChild(el("span", "subs-log-kind is-login", ar.action || "操作"));
                    ai.appendChild(el("span", "subs-log-what", ar.detail || ""));
                    if (ar.ip) ai.appendChild(el("span", "subs-log-ip", "IP " + ar.ip));
                    auditList.appendChild(ai);
                }
            }
            panel.appendChild(auditList);
        }

        if (state.diagError) {
            panel.appendChild(el("p", "subs-log-empty is-err", state.diagError));
        } else if (state.diag) {
            var dg = el("div", "subs-diag");
            var dgHead = el("div", "subs-diag-head");
            dgHead.appendChild(el("strong", "subs-log-title", "系统自检"));
            dgHead.appendChild(el("span", "subs-meta", "v" + (state.diag.version || "?") + " · " + (state.diag.healthy ? "全部正常" : "存在异常项")));
            var dgClose = el("button", "mini-btn", "关闭");
            dgClose.type = "button";
            dgClose.addEventListener("click", function () { state.diag = null; render(); });
            dgHead.appendChild(dgClose);
            dg.appendChild(dgHead);
            var checks = Array.isArray(state.diag.checks) ? state.diag.checks : [];
            for (var c = 0; c < checks.length; c++) {
                var ck = checks[c] || {};
                var ci = el("div", "subs-diag-item " + (ck.ok ? "is-ok" : "is-bad"));
                ci.appendChild(el("span", "subs-diag-mark", ck.ok ? "✓" : "✗"));
                ci.appendChild(el("span", "subs-log-what", ck.name || ""));
                ci.appendChild(el("span", "subs-meta", ck.detail || ""));
                dg.appendChild(ci);
            }
            panel.appendChild(dg);
        }
        dom.logs.appendChild(panel);
    }

    function render() {
        if (!dom.list) return;
        dom.list.textContent = "";

        if (state.main) dom.list.appendChild(renderMain());

        if (!state.extras.length) {
            dom.list.appendChild(el("p", "subs-empty", "还没有附加订阅：输入备注名（可选失效时间）后点「生成新订阅」。"));
        } else {
            for (var i = 0; i < state.extras.length; i++) dom.list.appendChild(renderExtra(state.extras[i]));
        }
        renderLogs();

        if (dom.badge) dom.badge.textContent = state.busy ? "处理中…" : (state.extras.length + " 条附加订阅");
        if (dom.addBtn) dom.addBtn.disabled = state.busy;
        if (dom.input) dom.input.disabled = state.busy;
        if (dom.expires) dom.expires.disabled = state.busy;
        if (dom.tokenInput) dom.tokenInput.disabled = state.busy;
    }

    /* ---- 骨架与事件 ---- */

    function buildSkeleton() {
        var body = $("subs-body");
        if (!body) return false;
        dom.body = body;
        body.textContent = "";

        var add = el("div", "subs-add");
        var input = el("input", "subs-input subs-new-name");
        input.type = "text";
        input.maxLength = state.nameMax;
        input.placeholder = "备注名（如：手机 / 朋友A）";
        if (input.setAttribute) input.setAttribute("aria-label", "新订阅备注名");
        input.addEventListener("keydown", function (ev) {
            if (ev && (ev.key === "Enter" || ev.keyCode === 13)) createSub();
        });
        var expires = el("input", "subs-input subs-new-expires");
        expires.type = "datetime-local";
        expires.title = "失效时间（留空表示永久有效）";
        if (expires.setAttribute) expires.setAttribute("aria-label", "新订阅失效时间");
        var tokenInput = el("input", "subs-input subs-new-token");
        tokenInput.type = "text";
        tokenInput.maxLength = 64;
        tokenInput.spellcheck = false;
        tokenInput.placeholder = "自定义 token（留空随机）";
        tokenInput.title = "固定新订阅的 token（6–64 位：字母、数字、- 或 _；留空生成 32 位随机值）";
        if (tokenInput.setAttribute) tokenInput.setAttribute("aria-label", "新订阅自定义 token");
        tokenInput.addEventListener("keydown", function (ev) {
            if (ev && (ev.key === "Enter" || ev.keyCode === 13)) createSub();
        });
        var expiresQuick = quickExpiryRow(expires, null);
        var addBtn = el("button", "btn btn-primary", "＋ 生成新订阅");
        addBtn.type = "button";
        addBtn.addEventListener("click", createSub);
        add.appendChild(input);
        add.appendChild(expires);
        add.appendChild(expiresQuick);
        add.appendChild(tokenInput);
        add.appendChild(addBtn);
        body.appendChild(add);
        dom.input = input;
        dom.expires = expires;
        dom.tokenInput = tokenInput;
        dom.addBtn = addBtn;

        dom.list = el("div", "subs-list");
        body.appendChild(dom.list);

        dom.logs = el("div", "subs-logs");
        body.appendChild(dom.logs);

        dom.status = $("subs-status");
        dom.badge = $("subs-badge-text");
        return true;
    }

    function init() {
        if (!document.getElementById("subs-body")) return;
        if (!buildSkeleton()) return;
        render();
        load();
        loadLogs();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
