/* 管理面板左侧分类标签（scripts/apply-sidebar-nav.mjs 注入到 admin/nav.js） */
(function () {
    "use strict";
    var STORE_KEY = "warp.nav.tab";
    var nav = document.querySelector(".side-nav");
    if (!nav) return;
    var tabs = Array.prototype.slice.call(nav.querySelectorAll("[data-nav-tab]"));
    var panels = Array.prototype.slice.call(document.querySelectorAll("#main-content > section.panel"));
    if (!tabs.length) return;

    function groupOf(panel) {
        if (panel.classList.contains("panel-hero")) return "hero";
        if (panel.classList.contains("panel-nodes")) return "nodes";
        if (panel.classList.contains("panel-subs")) return "subs";
        if (panel.classList.contains("panel-ipv6")) return "ipv6";
        if (panel.classList.contains("panel-rules")) return "rules";
        if (panel.classList.contains("panel-logs")) return "logs";
        if (panel.classList.contains("panel-clients")) return "clients";
        if (panel.querySelector(".cred-list")) return "creds";
        return "";
    }

    panels.forEach(function (panel) {
        var g = groupOf(panel);
        if (!g) return;
        panel.setAttribute("data-nav-group", g);
        if (!panel.id) panel.id = "nav-panel-" + g;
    });

    function hasTab(name) {
        return tabs.some(function (t) { return t.getAttribute("data-nav-tab") === name; });
    }

    function apply(tab, opts) {
        if (!hasTab(tab)) tab = tabs[0].getAttribute("data-nav-tab");
        tabs.forEach(function (t) {
            var on = t.getAttribute("data-nav-tab") === tab;
            t.classList.toggle("is-active", on);
            t.setAttribute("aria-selected", on ? "true" : "false");
            t.tabIndex = on ? 0 : -1;
        });
        panels.forEach(function (panel) {
            var g = panel.getAttribute("data-nav-group");
            if (!g) return;
            panel.hidden = g !== tab;
        });
        try { localStorage.setItem(STORE_KEY, tab); } catch (e) { /* 缓存不可写 */ }
        if (opts && opts.scroll && window.scrollY > 120) {
            var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
            try { window.scrollTo({ top: 0, behavior: reduce ? "auto" : "smooth" }); } catch (e) { window.scrollTo(0, 0); }
        }
    }

    tabs.forEach(function (t, i) {
        t.addEventListener("click", function () { apply(t.getAttribute("data-nav-tab"), { scroll: true }); });
        t.addEventListener("keydown", function (ev) {
            var dir = ev.key === "ArrowDown" || ev.key === "ArrowRight" ? 1
                : ev.key === "ArrowUp" || ev.key === "ArrowLeft" ? -1 : 0;
            if (!dir) return;
            ev.preventDefault();
            var next = tabs[(i + dir + tabs.length) % tabs.length];
            next.focus();
            apply(next.getAttribute("data-nav-tab"), { scroll: true });
        });
    });

    var saved = "";
    try { saved = localStorage.getItem(STORE_KEY) || ""; } catch (e) { /* 缓存不可读 */ }
    apply(hasTab(saved) ? saved : tabs[0].getAttribute("data-nav-tab"), { scroll: false });
})();
