/* =============================================================================
 * WARP.yaml · 自定义规则面板（配合隐藏后台的 GET/POST /api/rules）
 *
 * 两种模式：
 *   - 简单模式：常用 geosite / geoip 一键 ＋ 添加 / － 移除；下方可逐条添加自定义规则；
 *   - 专家模式：直接编辑规则文本（一行一条，支持 # 注释）。
 *
 * 保存后写入 KV（custom:rules:v1），下一次生成 mihomo 订阅时插入 rules 段
 * （位于 cn-ip 直连之后、落地敏感规则之前，自上而下首次命中生效）。
 *
 * 约定：ES5 语法（与 app.js 保持一致），不依赖任何框架。
 * 注意：本文件由 scripts/apply-rules-page.mjs 复制到 admin/rules.js 后由隐藏后台反代，
 *       其中 "/api/..." 字符串会被 hiddenAdminRewrite 改写到隐藏前缀下。
 * ========================================================================== */
(function () {
    "use strict";

    var API = "/api/rules";
    var MAX_RULES = 200;
    var TARGETS = ["🏠 落地家宽", "🏠 落地自动", "🚀 节点选择", "⚡ 自动选择", "DIRECT", "REJECT"];
    var TYPES = ["GEOSITE", "GEOIP", "DOMAIN-SUFFIX", "DOMAIN", "DOMAIN-KEYWORD", "IP-CIDR", "IP-CIDR6", "RULE-SET"];
    var NO_RESOLVE_TYPES = { GEOIP: 1, "IP-CIDR": 1, "IP-CIDR6": 1, "RULE-SET": 1 };

    /* 快捷开关预设：点 ＋ 添加一条 GEOSITE/GEOIP 规则，点 － 移除（按「类型,值」前缀匹配，不限目标策略）。 */
    var PRESET_GROUPS = [
        {
            title: "AI 服务",
            items: [
                { label: "OpenAI / ChatGPT", type: "GEOSITE", value: "openai" },
                { label: "Anthropic / Claude", type: "GEOSITE", value: "anthropic" },
                { label: "Google Gemini", type: "GEOSITE", value: "google-gemini" },
                { label: "xAI / Grok", type: "GEOSITE", value: "xai" },
                { label: "Perplexity", type: "GEOSITE", value: "perplexity" },
                { label: "Cursor", type: "GEOSITE", value: "cursor" },
                { label: "Windsurf", type: "GEOSITE", value: "windsurf" },
                { label: "Hugging Face", type: "GEOSITE", value: "huggingface" },
                { label: "Poe", type: "GEOSITE", value: "poe" },
                { label: "DeepSeek", type: "GEOSITE", value: "deepseek" },
                { label: "Meta AI", type: "GEOSITE", value: "meta" },
                { label: "AI 全类 category-ai-!cn", type: "GEOSITE", value: "category-ai-!cn" },
                { label: "AI 对话 category-ai-chat-!cn", type: "GEOSITE", value: "category-ai-chat-!cn" }
            ]
        },
        {
            title: "流媒体 / 影音",
            items: [
                { label: "YouTube", type: "GEOSITE", value: "youtube" },
                { label: "Netflix", type: "GEOSITE", value: "netflix" },
                { label: "Disney+", type: "GEOSITE", value: "disney" },
                { label: "HBO Max", type: "GEOSITE", value: "hbo" },
                { label: "Prime Video", type: "GEOSITE", value: "primevideo" },
                { label: "Hulu", type: "GEOSITE", value: "hulu" },
                { label: "DAZN", type: "GEOSITE", value: "dazn" },
                { label: "Viu", type: "GEOSITE", value: "viu" },
                { label: "Abema", type: "GEOSITE", value: "abema" },
                { label: "Niconico", type: "GEOSITE", value: "niconico" },
                { label: "BBC", type: "GEOSITE", value: "bbc" },
                { label: "Twitch", type: "GEOSITE", value: "twitch" },
                { label: "Kick", type: "GEOSITE", value: "kick" },
                { label: "Spotify", type: "GEOSITE", value: "spotify" },
                { label: "Tidal", type: "GEOSITE", value: "tidal" },
                { label: "Deezer", type: "GEOSITE", value: "deezer" },
                { label: "SoundCloud", type: "GEOSITE", value: "soundcloud" },
                { label: "Vimeo", type: "GEOSITE", value: "vimeo" },
                { label: "TikTok", type: "GEOSITE", value: "tiktok" },
                { label: "流媒体合集 category-media", type: "GEOSITE", value: "category-media" }
            ]
        },
        {
            title: "社交 / 通讯",
            items: [
                { label: "Telegram", type: "GEOSITE", value: "telegram" },
                { label: "Twitter / X", type: "GEOSITE", value: "twitter" },
                { label: "Discord", type: "GEOSITE", value: "discord" },
                { label: "WhatsApp", type: "GEOSITE", value: "whatsapp" },
                { label: "Facebook", type: "GEOSITE", value: "facebook" },
                { label: "Instagram", type: "GEOSITE", value: "instagram" },
                { label: "Reddit", type: "GEOSITE", value: "reddit" },
                { label: "LinkedIn", type: "GEOSITE", value: "linkedin" },
                { label: "Threads", type: "GEOSITE", value: "threads" },
                { label: "Bluesky", type: "GEOSITE", value: "bluesky" },
                { label: "Pinterest", type: "GEOSITE", value: "pinterest" },
                { label: "Tumblr", type: "GEOSITE", value: "tumblr" },
                { label: "VK", type: "GEOSITE", value: "vk" },
                { label: "LINE", type: "GEOSITE", value: "line" },
                { label: "Signal", type: "GEOSITE", value: "signal" },
                { label: "Viber", type: "GEOSITE", value: "viber" },
                { label: "Slack", type: "GEOSITE", value: "slack" },
                { label: "Zoom", type: "GEOSITE", value: "zoom" },
                { label: "社媒合集 category-social-media-!cn", type: "GEOSITE", value: "category-social-media-!cn" },
                { label: "通讯合集 category-communication", type: "GEOSITE", value: "category-communication" },
                { label: "VOIP 合集 category-voip", type: "GEOSITE", value: "category-voip" }
            ]
        },
        {
            title: "游戏",
            items: [
                { label: "Steam", type: "GEOSITE", value: "steam" },
                { label: "Epic Games", type: "GEOSITE", value: "epicgames" },
                { label: "PlayStation", type: "GEOSITE", value: "playstation" },
                { label: "Xbox", type: "GEOSITE", value: "xbox" },
                { label: "Nintendo", type: "GEOSITE", value: "nintendo" },
                { label: "Riot Games", type: "GEOSITE", value: "riot" },
                { label: "Blizzard", type: "GEOSITE", value: "blizzard" },
                { label: "EA", type: "GEOSITE", value: "ea" },
                { label: "Ubisoft", type: "GEOSITE", value: "ubisoft" },
                { label: "GOG", type: "GEOSITE", value: "gog" },
                { label: "Roblox", type: "GEOSITE", value: "roblox" },
                { label: "游戏合集 category-games", type: "GEOSITE", value: "category-games" },
                { label: "海外游戏合集 category-games-!cn", type: "GEOSITE", value: "category-games-!cn" }
            ]
        },
        {
            title: "开发 / 云服务",
            items: [
                { label: "GitHub", type: "GEOSITE", value: "github" },
                { label: "GitLab", type: "GEOSITE", value: "gitlab" },
                { label: "Docker", type: "GEOSITE", value: "docker" },
                { label: "Vercel", type: "GEOSITE", value: "vercel" },
                { label: "Netlify", type: "GEOSITE", value: "netlify" },
                { label: "Cloudflare", type: "GEOSITE", value: "cloudflare" },
                { label: "AWS", type: "GEOSITE", value: "aws" },
                { label: "Azure", type: "GEOSITE", value: "azure" },
                { label: "DigitalOcean", type: "GEOSITE", value: "digitalocean" },
                { label: "Heroku", type: "GEOSITE", value: "heroku" },
                { label: "JetBrains", type: "GEOSITE", value: "jetbrains" },
                { label: "MDN", type: "GEOSITE", value: "mdn" },
                { label: "Atlassian", type: "GEOSITE", value: "atlassian" },
                { label: "Notion", type: "GEOSITE", value: "notion" },
                { label: "开发合集 category-dev", type: "GEOSITE", value: "category-dev" }
            ]
        },
        {
            title: "支付 / 金融 / 加密",
            items: [
                { label: "PayPal", type: "GEOSITE", value: "paypal" },
                { label: "Stripe", type: "GEOSITE", value: "stripe" },
                { label: "Wise", type: "GEOSITE", value: "wise" },
                { label: "Visa", type: "GEOSITE", value: "visa" },
                { label: "Mastercard", type: "GEOSITE", value: "mastercard" },
                { label: "Binance", type: "GEOSITE", value: "binance" },
                { label: "OKX", type: "GEOSITE", value: "okx" },
                { label: "Bybit", type: "GEOSITE", value: "bybit" },
                { label: "Kraken", type: "GEOSITE", value: "kraken" },
                { label: "金融合集 category-finance", type: "GEOSITE", value: "category-finance" },
                { label: "加密货币合集 category-cryptocurrency", type: "GEOSITE", value: "category-cryptocurrency" }
            ]
        },
        {
            title: "购物 / 科技 / 其他",
            items: [
                { label: "Google", type: "GEOSITE", value: "google" },
                { label: "Google Play", type: "GEOSITE", value: "google-play" },
                { label: "Microsoft", type: "GEOSITE", value: "microsoft" },
                { label: "Apple", type: "GEOSITE", value: "apple" },
                { label: "Amazon", type: "GEOSITE", value: "amazon" },
                { label: "eBay", type: "GEOSITE", value: "ebay" },
                { label: "Walmart", type: "GEOSITE", value: "walmart" },
                { label: "Best Buy", type: "GEOSITE", value: "bestbuy" },
                { label: "电商合集 category-ecommerce", type: "GEOSITE", value: "category-ecommerce" },
                { label: "学术合集 category-scholar-!cn", type: "GEOSITE", value: "category-scholar-!cn" },
                { label: "测速合集 category-speedtest", type: "GEOSITE", value: "category-speedtest" },
                { label: "IP 检测 category-ip-geo-detect", type: "GEOSITE", value: "category-ip-geo-detect" },
                { label: "远程控制 category-remote-control", type: "GEOSITE", value: "category-remote-control" },
                { label: "网页存档 category-web-archive", type: "GEOSITE", value: "category-web-archive" },
                { label: "论坛合集 category-forums", type: "GEOSITE", value: "category-forums" },
                { label: "企业合集 category-companies", type: "GEOSITE", value: "category-companies" },
                { label: "组织合集 category-orgs", type: "GEOSITE", value: "category-orgs" },
                { label: "技术媒体 category-tech-media", type: "GEOSITE", value: "category-tech-media" },
                { label: "娱乐合集 category-entertainment", type: "GEOSITE", value: "category-entertainment" }
            ]
        },
        {
            title: "成人内容",
            items: [
                { label: "Pornhub", type: "GEOSITE", value: "pornhub" },
                { label: "XVideos", type: "GEOSITE", value: "xvideos" },
                { label: "XNXX", type: "GEOSITE", value: "xnxx" },
                { label: "xHamster", type: "GEOSITE", value: "xhamster" },
                { label: "RedTube", type: "GEOSITE", value: "redtube" },
                { label: "YouPorn", type: "GEOSITE", value: "youporn" },
                { label: "Brazzers", type: "GEOSITE", value: "brazzers" },
                { label: "SpankBang", type: "GEOSITE", value: "spankbang" },
                { label: "JavBus", type: "GEOSITE", value: "javbus" },
                { label: "成人合集 category-porn", type: "GEOSITE", value: "category-porn" }
            ]
        },
        {
            title: "GeoIP 国家（自动带 no-resolve）",
            items: [
                { label: "美国 US", type: "GEOIP", value: "US" },
                { label: "日本 JP", type: "GEOIP", value: "JP" },
                { label: "香港 HK", type: "GEOIP", value: "HK" },
                { label: "新加坡 SG", type: "GEOIP", value: "SG" },
                { label: "台湾 TW", type: "GEOIP", value: "TW" },
                { label: "韩国 KR", type: "GEOIP", value: "KR" },
                { label: "英国 GB", type: "GEOIP", value: "GB" },
                { label: "德国 DE", type: "GEOIP", value: "DE" },
                { label: "法国 FR", type: "GEOIP", value: "FR" },
                { label: "荷兰 NL", type: "GEOIP", value: "NL" },
                { label: "加拿大 CA", type: "GEOIP", value: "CA" },
                { label: "澳大利亚 AU", type: "GEOIP", value: "AU" },
                { label: "俄罗斯 RU", type: "GEOIP", value: "RU" },
                { label: "土耳其 TR", type: "GEOIP", value: "TR" },
                { label: "印度 IN", type: "GEOIP", value: "IN" },
                { label: "巴西 BR", type: "GEOIP", value: "BR" },
                { label: "越南 VN", type: "GEOIP", value: "VN" },
                { label: "泰国 TH", type: "GEOIP", value: "TH" },
                { label: "马来西亚 MY", type: "GEOIP", value: "MY" },
                { label: "菲律宾 PH", type: "GEOIP", value: "PH" },
                { label: "印尼 ID", type: "GEOIP", value: "ID" }
            ]
        },
        {
            title: "直连 · 国内 / 内网",
            items: [
                { label: "国内域名 geosite:cn", type: "GEOSITE", value: "cn", target: "DIRECT" },
                { label: "国内 IP GEOIP CN", type: "GEOIP", value: "CN", target: "DIRECT" },
                { label: "私有 / 局域网域名 geosite:private", type: "GEOSITE", value: "private", target: "DIRECT" },
                { label: "苹果国内 apple-cn", type: "GEOSITE", value: "apple-cn", target: "DIRECT" },
                { label: "苹果 @cn apple@cn", type: "GEOSITE", value: "apple@cn", target: "DIRECT" },
                { label: "国内 AI category-ai-cn", type: "GEOSITE", value: "category-ai-cn", target: "DIRECT" },
                { label: "银行 category-bank-cn", type: "GEOSITE", value: "category-bank-cn", target: "DIRECT" },
                { label: "CDN category-cdn-cn", type: "GEOSITE", value: "category-cdn-cn", target: "DIRECT" },
                { label: "汽车 category-automobile-cn", type: "GEOSITE", value: "category-automobile-cn", target: "DIRECT" },
                { label: "博客 category-blog-cn", type: "GEOSITE", value: "category-blog-cn", target: "DIRECT" }
            ]
        }
    ];

    var state = {
        rules: [],
        savedRules: [],
        target: TARGETS[0],
        filter: "",
        group: -1,
        expert: false,
        busy: false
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
        dom.status.className = "rules-status" + (kind ? " " + kind : "");
    }

    /* 有未保存的修改时，在「保存规则」旁显示一个「未保存」胶囊 */
    function updateDirty() {
        if (!dom.dirty) return;
        var dirty = JSON.stringify(state.rules) !== JSON.stringify(state.savedRules);
        dom.dirty.hidden = !dirty;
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

    function presetRule(item, target) {
        return item.type + "," + item.value + "," + (item.target || target) + (NO_RESOLVE_TYPES[item.type] ? ",no-resolve" : "");
    }

    function findPreset(item) {
        var prefix = (item.type + "," + item.value + ",").toLowerCase();
        for (var i = 0; i < state.rules.length; i++) {
            if (state.rules[i].toLowerCase().indexOf(prefix) === 0) return i;
        }
        return -1;
    }

    function syncTextarea() {
        if (dom.textarea) dom.textarea.value = state.rules.join("\n");
    }

    function parseTextarea() {
        var lines = String(dom.textarea.value).split("\n");
        var out = [];
        for (var i = 0; i < lines.length; i++) {
            var line = trim(lines[i]);
            if (line) out.push(line);
        }
        return out;
    }

    /* ---- 接口 ---- */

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

    function load() {
        setStatus("正在读取规则…", "");
        request("GET").then(function (r) {
            if (!r.ok) {
                var loadErr = (r.body && r.body.error) || ("读取失败（HTTP " + r.status + "）");
                setStatus(loadErr, "err");
                toast(loadErr, "err");
                return;
            }
            state.rules = Array.isArray(r.body.rules) ? r.body.rules : [];
            state.savedRules = state.rules.slice();
            syncTextarea();
            render();
            setStatus("已载入 " + state.rules.length + " 条自定义规则", "");
        }).catch(function (e) {
            var msg = e.message || String(e);
            setStatus(msg, "err");
            toast(msg, "err");
        });
    }

    function save() {
        if (state.busy) return;
        if (state.expert) state.rules = parseTextarea();
        if (state.rules.length > MAX_RULES) {
            setStatus("规则太多（最多 " + MAX_RULES + " 条）", "err");
            toast("规则太多（最多 " + MAX_RULES + " 条）", "err");
            return;
        }
        state.busy = true;
        setStatus("正在保存…", "");
        request("POST", { rules: state.rules }).then(function (r) {
            state.busy = false;
            if (!r.ok) {
                var saveErr = (r.body && r.body.error) || ("保存失败（HTTP " + r.status + "）");
                setStatus(saveErr, "err");
                toast(saveErr, "err");
                return;
            }
            state.rules = Array.isArray(r.body.rules) ? r.body.rules : [];
            state.savedRules = state.rules.slice();
            syncTextarea();
            render();
            var okMsg = "已保存 " + state.rules.length + " 条规则；重新拉取订阅（或在客户端更新订阅）后生效";
            setStatus(okMsg, "ok");
            toast("规则已保存（" + state.rules.length + " 条），重新拉取订阅后生效", "ok");
        }).catch(function (e) {
            state.busy = false;
            var msg = e.message || String(e);
            setStatus(msg, "err");
            toast(msg, "err");
        });
    }

    /* ---- 渲染 ---- */

    function render() {
        if (!dom.body) return;
        dom.quick.hidden = state.expert;
        dom.add.hidden = state.expert;
        dom.current.hidden = state.expert;
        if (dom.tabs) dom.tabs.hidden = state.expert;
        dom.expertBox.hidden = !state.expert;
        if (dom.expertBtn) dom.expertBtn.textContent = state.expert ? "简单模式" : "专家模式";
        updateDirty();
        if (state.expert) {
            syncTextarea();
            return;
        }
        renderTabs();
        renderQuick();
        renderCurrent();
    }

    /* 分类标签：全部 / 各预设分组（只影响快捷开关区的显示，不改变已添加的规则） */
    function renderTabs() {
        var box = dom.tabs;
        if (!box) return;
        box.textContent = "";
        var labels = ["全部"];
        for (var g = 0; g < PRESET_GROUPS.length; g++) labels.push(PRESET_GROUPS[g].title);
        for (var i = 0; i < labels.length; i++) {
            (function (idx) {
                var tab = el("button", "rule-tab" + (state.group === idx ? " active" : ""), labels[i]);
                tab.type = "button";
                tab.addEventListener("click", function () {
                    state.group = idx;
                    renderTabs();
                    renderQuick();
                });
                box.appendChild(tab);
            })(i - 1);
        }
    }

    function renderQuick() {
        var box = dom.quick;
        box.textContent = "";
        var q = trim(state.filter || "").toLowerCase();
        var only = q ? -1 : state.group;
        for (var g = 0; g < PRESET_GROUPS.length; g++) {
            if (only >= 0 && g !== only) continue;
            var group = PRESET_GROUPS[g];
            var visible = [];
            for (var v = 0; v < group.items.length; v++) {
                var it = group.items[v];
                if (!q || (it.label + " " + it.value + " " + it.type).toLowerCase().indexOf(q) >= 0) visible.push(it);
            }
            if (!visible.length) continue;
            box.appendChild(el("div", "rules-group-title", group.title));
            var row = el("div", "rules-chips");
            for (var i = 0; i < visible.length; i++) {
                (function (item) {
                    var idx = findPreset(item);
                    var active = idx >= 0;
                    var btn = el("button", "rule-chip" + (active ? " active" : ""), (active ? "－ " : "＋ ") + item.label);
                    btn.type = "button";
                    if (btn.setAttribute) btn.setAttribute("aria-pressed", active ? "true" : "false");
                    btn.title = active ? ("点击移除：" + state.rules[idx]) : ("点击添加：" + presetRule(item, state.target));
                    btn.addEventListener("click", function () {
                        var at = findPreset(item);
                        if (at >= 0) {
                            state.rules.splice(at, 1);
                            setStatus("已移除 " + item.label + "（尚未保存）", "");
                        } else {
                            if (state.rules.length >= MAX_RULES) {
                                setStatus("规则太多（最多 " + MAX_RULES + " 条）", "err");
                                return;
                            }
                            state.rules.push(presetRule(item, state.target));
                            setStatus("已添加 " + item.label + "（尚未保存）", "");
                        }
                        syncTextarea();
                        render();
                    });
                    row.appendChild(btn);
                })(visible[i]);
            }
            box.appendChild(row);
        }
        if (q && !box.children.length) {
            box.appendChild(el("p", "rules-empty", "没有匹配「" + state.filter + "」的快捷开关；可以切到「专家模式」手写规则，或在下方「添加自定义规则」里填写。"));
        }
    }

    function renderCurrent() {
        var box = dom.current;
        box.textContent = "";
        box.appendChild(el("div", "rules-group-title", "当前自定义规则（" + state.rules.length + " 条，自上而下首次命中生效）"));
        if (!state.rules.length) {
            box.appendChild(el("p", "rules-empty", "暂无自定义规则：点上方 ＋ 快捷添加，或在下方「添加自定义规则」里填写；也可以切到「专家模式」手写。"));
            return;
        }
        var list = el("div", "rules-list");
        for (var i = 0; i < state.rules.length; i++) {
            (function (idx) {
                var rule = state.rules[idx];
                var row = el("div", "rule-row");
                var text = el("code", "rule-text" + (rule.charAt(0) === "#" ? " rule-comment" : ""), rule);
                var del = el("button", "rule-del", "－ 移除");
                del.type = "button";
                del.title = "移除这条规则（保存后生效）";
                del.addEventListener("click", function () {
                    state.rules.splice(idx, 1);
                    syncTextarea();
                    render();
                    setStatus("已移除 1 条规则（尚未保存）", "");
                });
                row.appendChild(text);
                row.appendChild(del);
                list.appendChild(row);
            })(i);
        }
        box.appendChild(list);
    }

    /* ---- 骨架与事件 ---- */

    function buildSkeleton() {
        var body = $("rules-body");
        if (!body) return false;
        dom.body = body;
        body.textContent = "";

        /* 快捷目标策略 */
        var toolbar = el("div", "rules-toolbar");
        toolbar.appendChild(el("span", "rules-hint", "快捷添加的目标策略："));
        var targetSel = el("select", "rules-input");
        for (var i = 0; i < TARGETS.length; i++) {
            var opt = el("option", "", TARGETS[i]);
            opt.value = TARGETS[i];
            targetSel.appendChild(opt);
        }
        targetSel.value = state.target;
        targetSel.addEventListener("change", function () {
            state.target = targetSel.value;
            renderQuick();
        });
        toolbar.appendChild(targetSel);
        toolbar.appendChild(el("span", "rules-hint", "（已添加的规则保持添加时的目标；要改目标请先 － 再 ＋）"));
        var filterInput = el("input", "rules-input rules-filter");
        filterInput.type = "search";
        filterInput.placeholder = "搜索快捷开关（如 discord / 日本）";
        filterInput.value = state.filter;
        filterInput.addEventListener("input", function () {
            state.filter = filterInput.value;
            renderQuick();
        });
        dom.filter = filterInput;
        toolbar.appendChild(filterInput);
        body.appendChild(toolbar);

        dom.tabs = el("div", "rules-tabs");
        body.appendChild(dom.tabs);

        dom.quick = el("div", "rules-quick");
        body.appendChild(dom.quick);

        /* 自定义规则添加 */
        dom.add = el("div", "rules-add");
        dom.add.appendChild(el("div", "rules-group-title", "添加自定义规则"));
        var form = el("div", "rules-form");
        var typeSel = el("select", "rules-input");
        for (var t = 0; t < TYPES.length; t++) {
            var topt = el("option", "", TYPES[t]);
            topt.value = TYPES[t];
            typeSel.appendChild(topt);
        }
        var valueInput = el("input", "rules-input rules-value");
        valueInput.type = "text";
        valueInput.placeholder = "如 openai / example.com / 1.2.3.0/24";
        valueInput.maxLength = 120;
        var addTargetSel = el("select", "rules-input");
        for (var k = 0; k < TARGETS.length; k++) {
            var aopt = el("option", "", TARGETS[k]);
            aopt.value = TARGETS[k];
            addTargetSel.appendChild(aopt);
        }
        addTargetSel.value = state.target;
        var noResolveLabel = el("label", "rules-check");
        var noResolve = el("input");
        noResolve.type = "checkbox";
        noResolveLabel.appendChild(noResolve);
        noResolveLabel.appendChild(el("span", "", "no-resolve"));
        function syncNoResolve() {
            var need = !!NO_RESOLVE_TYPES[typeSel.value];
            noResolve.checked = need;
            noResolve.disabled = !need;
            noResolveLabel.style.opacity = need ? "1" : "0.45";
        }
        typeSel.addEventListener("change", syncNoResolve);
        syncNoResolve();

        var addBtn = el("button", "btn btn-primary", "＋ 添加");
        addBtn.type = "button";
        addBtn.addEventListener("click", function () {
            var value = trim(valueInput.value);
            if (!value) {
                setStatus("请填写规则值", "err");
                valueInput.focus();
                return;
            }
            if (/[\s,]/.test(value)) {
                setStatus("规则值不能包含空格或逗号", "err");
                valueInput.focus();
                return;
            }
            var rule = typeSel.value + "," + value + "," + addTargetSel.value +
                (noResolve.checked ? ",no-resolve" : "");
            if (state.rules.indexOf(rule) >= 0) {
                setStatus("这条规则已经在列表里了", "err");
                return;
            }
            if (state.rules.length >= MAX_RULES) {
                setStatus("规则太多（最多 " + MAX_RULES + " 条）", "err");
                return;
            }
            state.rules.push(rule);
            valueInput.value = "";
            syncTextarea();
            render();
            setStatus("已添加：" + rule + "（尚未保存）", "");
        });

        form.appendChild(typeSel);
        form.appendChild(valueInput);
        form.appendChild(el("span", "rules-hint", "→"));
        form.appendChild(addTargetSel);
        form.appendChild(noResolveLabel);
        form.appendChild(addBtn);
        dom.add.appendChild(form);
        body.appendChild(dom.add);

        dom.current = el("div", "rules-current");
        body.appendChild(dom.current);

        /* 专家模式 */
        dom.expertBox = el("div", "rules-expert");
        dom.expertBox.hidden = true;
        dom.expertBox.appendChild(el(
            "p",
            "rules-hint",
            "一行一条规则，例如 GEOSITE,openai,🏠 落地家宽 或 GEOIP,US,🚀 节点选择,no-resolve；以 # 开头的行按注释原样写入。保存时服务端逐条校验，非法行会提示序号。"
        ));
        dom.textarea = el("textarea", "rules-textarea");
        dom.textarea.rows = 12;
        dom.textarea.spellcheck = false;
        dom.textarea.placeholder = "GEOSITE,openai,🏠 落地家宽\nGEOIP,US,🚀 节点选择,no-resolve";
        dom.textarea.addEventListener("input", function () {
            state.rules = parseTextarea();
            updateDirty();
        });
        dom.expertBox.appendChild(dom.textarea);
        body.appendChild(dom.expertBox);

        dom.status = $("rules-status");
        dom.dirty = $("rules-dirty");

        dom.expertBtn = $("btn-rules-expert");
        if (dom.expertBtn) {
            dom.expertBtn.addEventListener("click", function () {
                if (!state.expert) {
                    state.expert = true;
                    render();
                    setStatus("专家模式：一行一条规则，编辑后点「保存规则」", "");
                } else {
                    state.rules = parseTextarea();
                    state.expert = false;
                    render();
                    setStatus("已切回简单模式（尚未保存）", "");
                }
            });
        }
        var saveBtn = $("btn-rules-save");
        if (saveBtn) saveBtn.addEventListener("click", save);
        var reloadBtn = $("btn-rules-reload");
        if (reloadBtn) reloadBtn.addEventListener("click", function () {
            if (state.expert) state.rules = parseTextarea();
            load();
        });
        return true;
    }

    function init() {
        if (!document.getElementById("rules-body")) return;
        if (!buildSkeleton()) return;
        render();
        load();
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
