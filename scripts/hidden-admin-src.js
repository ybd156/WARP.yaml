/* ==== HIDDEN_ADMIN_START ==== */
/* 隐藏后台入口（由 scripts/apply-admin-entry.mjs 注入，勿在 _worker.js 里手改）
 * 默认入口路径：/warp-panel-7f3c9a2e
 * 可用环境变量 ADMIN_PATH 覆盖（例如 ADMIN_PATH=my-secret-panel，不带前导斜杠也可以）。
 * 默认的 /、/index.html、/admin、/admin/*、/api、/api/* 一律 404；
 * /sub 与 /stats 保持公开，订阅与公开统计照常工作。
 */
const HIDDEN_ADMIN_DEFAULT_PATH = "warp-panel-7f3c9a2e";

function hiddenAdminBase(env) {
    let p = env && typeof env.ADMIN_PATH === "string" ? env.ADMIN_PATH.trim() : "";
    if (!p) p = HIDDEN_ADMIN_DEFAULT_PATH;
    if (!p.startsWith("/")) p = "/" + p;
    while (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    return p;
}

/** 把上游管理页里的绝对路径 /api/、/admin/、location.replace("/") 改写到隐藏前缀下。 */
function hiddenAdminRewrite(s, base) {
    return String(s)
        .replace(/(["'`])\/api\//g, `$1${base}/api/`)
        .replace(/(["'`])\/admin\//g, `$1${base}/admin/`)
        .replace(/location\.replace\((["'])\/\1\)/g, (_m, q) => `location.replace(${q}${base}${q})`)
        .replace(/href=(["'])\/\1/g, (_m, q) => `href=${q}${base}${q}`);
}

async function hiddenAdminLoginPage(env, method, base) {
    const baseUrl = rawBase(env);
    try {
        const r = await fetch(`${baseUrl}/login.html`, { cf: { cacheEverything: true, cacheTtl: 300 } });
        if (r.ok) {
            const body = hiddenAdminRewrite(await r.text(), base);
            return new Response(method === "HEAD" ? null : body, { status: 200, headers: HTML_HEADERS });
        }
    } catch { /* 上游不可达 -> 用内置回退页 */ }
    const fallback = hiddenAdminRewrite(fallbackLoginHtml(), base);
    return new Response(method === "HEAD" ? null : fallback, { status: 200, headers: HTML_HEADERS });
}

async function hiddenAdminAsset(env, file, base) {
    const baseUrl = rawBase(env);
    if (file === "" || file.endsWith("/")) file += "index.html";
    if (file.includes("..")) return text("路径非法", 403);
    let upstream;
    try {
        upstream = await fetch(`${baseUrl}/${file}`, { cf: { cacheEverything: true, cacheTtl: 300 } });
    } catch (e) {
        return text(`上游请求失败：${errText(e)}`, 502);
    }
    if (!upstream.ok) return text(`上游返回 ${upstream.status}`, upstream.status);
    const ext = file.split(".").pop().toLowerCase();
    const ct = MIME[ext] || "application/octet-stream";
    const headers = new Headers();
    headers.set("content-type", ct);
    headers.set("cache-control", "public, max-age=300, must-revalidate");
    if (ct.startsWith("text/") || ct.includes("javascript") || ct.includes("json")) {
        return new Response(hiddenAdminRewrite(await upstream.text(), base), { status: 200, headers });
    }
    return new Response(upstream.body, { status: 200, headers });
}

/** 返回 Response 则接管；返回 null 交回原路由（仅 /sub 与 /stats）。 */
async function handleHiddenAdmin(request, env, url, host, ua, method) {
    const pathname = url.pathname;
    if (pathname === "/sub" || pathname === "/stats") return null;
    const base = hiddenAdminBase(env);
    const isSecret = pathname === base || pathname.startsWith(base + "/");
    if (!isSecret) {
        // 隐藏入口之外的旧后台路径一律 404，不暴露登录页 / 接口是否存在
        if (pathname === "/" || pathname === "/index.html" ||
            pathname === "/admin" || pathname.startsWith("/admin/") ||
            pathname === "/api" || pathname.startsWith("/api/")) {
            return text("Not Found", 404);
        }
        return null;
    }
    if (!env || !env.ADMIN) return text("Not Found", 404);
    const rel = pathname.slice(base.length) || "/";

    // 公开统计：面板页面会请求这里（免鉴权，与原 /api/stats 语义一致）
    if (rel === "/api/stats") {
        if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
        return await handleStats(env, method, ua);
    }

    // 入口首页：未登录显示登录页，已登录显示面板
    if (rel === "/") {
        if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
        if (requireAuth(request, env, host, ua)) {
            return await hiddenAdminAsset(env, "index.html", base);
        }
        return await hiddenAdminLoginPage(env, method, base);
    }

    // 登录 / 退出 / 状态等接口（全部挂在隐藏前缀下）
    if (rel === "/api" || rel.startsWith("/api/")) {
        if (!env.KV) return json({ ok: false, error: "未绑定 KV 命名空间" }, 500);
        if (rel === "/api/login") return await handleLogin(request, env, host, ua);
        if (!requireAuth(request, env, host, ua)) return json({ ok: false, error: "未授权" }, 401);
        if (rel === "/api/logout") {
            if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
            return handleLogout();
        }
        if (rel === "/api/status") {
            if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
            return await handleStatus(env, url, host, ua);
        }
        if (rel === "/api/subtoken") {
            if (method === "GET") return await handleSubToken(env, url, host, ua);
            if (method === "POST") return await handleSubTokenSet(env, request, url, host, ua);
            return json({ ok: false, error: "请用 GET 或 POST" }, 405);
        }
        if (rel === "/api/subtoken/reset") {
            if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
            return await handleSubTokenReset(env, url, host, ua);
        }
        if (rel === "/api/reg") {
            if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
            return await handleReg(env, request);
        }
        if (rel === "/api/keys") {
            if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
            return await handleKeys(env);
        }
        if (rel === "/api/check") {
            if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
            return await handleChainCheck(env, request);
        }
        if (rel === "/api/chain") {
            if (method === "GET") return await handleChainList(env);
            if (method === "POST") return await handleChainAdd(env, request);
            if (method === "PATCH") return await handleChainReorder(env, request);
            if (method === "DELETE") return await handleChainDelete(env, url);
            return json({ ok: false, error: "请用 GET / POST / PATCH / DELETE" }, 405);
        }
        if (rel === "/api/rules") {
            if (method === "GET") {
                return json({ ok: true, rules: await loadCustomRules(env) });
            }
            if (method === "POST") {
                let payload = null;
                try { payload = await request.json(); } catch { payload = null; }
                if (!payload || !Array.isArray(payload.rules)) {
                    return json({ ok: false, error: "请求体必须是 { rules: [...] }" }, 400);
                }
                const checked = validateCustomRules(payload.rules);
                if (checked.invalid.length) {
                    const first = checked.invalid[0];
                    return json({
                        ok: false,
                        error: `第 ${first.index} 条规则不合法：${first.error}`,
                        invalid: checked.invalid.slice(0, 10),
                    }, 400);
                }
                await env.KV.put(KV_CUSTOM_RULES, JSON.stringify(checked.rules));
                await appendAuditLog(env, "rules.save", checked.rules.length + " 条规则", requestClientIp(request), ua);
                return json({ ok: true, rules: checked.rules });
            }
            return json({ ok: false, error: "请用 GET 或 POST" }, 405);
        }
        if (rel === "/api/ipv6") {
            if (method === "GET") {
                return json({ ok: true, enabled: await loadTunnelIpv6(env) });
            }
            if (method === "POST") {
                let payload = null;
                try { payload = await request.json(); } catch { payload = null; }
                if (!payload || typeof payload.enabled !== "boolean") {
                    return json({ ok: false, error: "请求体必须是 { enabled: true | false }" }, 400);
                }
                if (!(await saveTunnelIpv6(env, payload.enabled))) {
                    return json({ ok: false, error: "写入 KV 失败" }, 500);
                }
                await appendAuditLog(env, "ipv6.toggle", payload.enabled ? "开启" : "关闭", requestClientIp(request), ua);
                return json({ ok: true, enabled: payload.enabled });
            }
            return json({ ok: false, error: "请用 GET 或 POST" }, 405);
        }

        if (rel === "/api/nodes") {
            return await handleNodeOptions(env, request, method);
        }
        if (rel === "/api/logs") {
            if (method === "GET") return await handleAccessLogs(env);
            if (method === "DELETE") {
                await appendAuditLog(env, "logs.clear", "清空访问日志", requestClientIp(request), ua);
                return await handleClearAccessLogs(env);
            }
            return json({ ok: false, error: "请用 GET 或 DELETE" }, 405);
        }
        if (rel === "/api/privacy") {
            if (method === "POST") await appendAuditLog(env, "privacy.save", "更新日志隐私设置", requestClientIp(request), ua);
            return await handlePrivacy(env, request, method);
        }
        if (rel === "/api/audit") {
            if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
            return await handleAuditLogs(env);
        }
        if (rel === "/api/diag") {
            if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
            return await handleDiag(env, url, host, ua, request);
        }
        if (rel === "/api/subs") {
            return await handleSubs(env, request, url, host, ua, method);
        }
        return json({ ok: false, error: "未知接口" }, 404);
    }

    // 管理页静态资源（也要鉴权）
    if (rel === "/admin") {
        if (!requireAuth(request, env, host, ua)) return text("未授权", 401);
        return new Response(null, { status: 301, headers: { location: base + "/admin/" } });
    }
    if (rel.startsWith("/admin/")) {
        if (!requireAuth(request, env, host, ua)) {
            const accept = request.headers.get("accept") || "";
            if (accept.includes("text/html")) {
                return new Response(null, { status: 302, headers: { location: base, "cache-control": "no-store" } });
            }
            return text("未授权", 401);
        }
        return await hiddenAdminAsset(env, rel.slice("/admin/".length), base);
    }
    return text("Not Found", 404);
}

/* ------------------------- 自定义订阅 token（固定链接） ------------------------- */
/* POST /api/subtoken { token }：把主订阅链接固定成 /sub?token=<自定义值>。
 * 只换 token：旧 token 的链接立即 404；WARP 凭证（warp:wg:v1 / warp:masque:v1）保持不动，
 * 已导入客户端的节点仍可继续使用（与「重置订阅链接」不同——重置会同时轮换并注销旧设备）。
 * 校验：6–64 个字符，仅字母 / 数字 / - / _；不能与任何附加订阅的 token 冲突。 */

const SUB_TOKEN_MIN_LEN = 6;
const SUB_TOKEN_MAX_LEN = 64;
const SUB_TOKEN_PATTERN = /^[A-Za-z0-9_-]+$/;

function normalizeCustomSubToken(raw) {
    const token = typeof raw === "string" ? raw.trim() : "";
    if (!token) return { error: "token 不能为空" };
    if (token.length < SUB_TOKEN_MIN_LEN || token.length > SUB_TOKEN_MAX_LEN) {
        return { error: `token 长度需在 ${SUB_TOKEN_MIN_LEN}–${SUB_TOKEN_MAX_LEN} 个字符之间（当前 ${token.length} 个）` };
    }
    if (!SUB_TOKEN_PATTERN.test(token)) {
        return { error: "token 只能包含字母、数字、- 和 _" };
    }
    return { token };
}

async function handleSubTokenSet(env, request, url, host, ua) {
    let payload = null;
    try { payload = await request.json(); } catch { payload = null; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return json({ ok: false, error: "请求体必须是 { token: \"…\" }" }, 400);
    }
    const norm = normalizeCustomSubToken(payload.token);
    if (norm.error) return json({ ok: false, error: norm.error }, 400);
    const token = norm.token;

    // 主订阅在 matchSubscription 里优先匹配：若与某条附加订阅同值，那条附加订阅会永远匹配不到
    const extras = await readExtraSubs(env);
    if (extras.some((it) => it && it.token === token)) {
        return json({ ok: false, error: "该 token 已被一条附加订阅占用，请换一个" }, 409);
    }

    const previous = await readSubTokenRecord(env);
    const changed = previous.token !== token;
    if (changed) {
        if (!(await kvPutJson(env, KV_SUB_TOKEN, { token, ts: Date.now() }))) {
            return json({ ok: false, error: "写入 KV 失败" }, 500);
        }
        await appendAuditLog(env, "subtoken.set", "固定主订阅 token：" + maskToken(token), requestClientIp(request), ua);
    }
    return json({
        ok: true,
        token,
        subUrl: `${url.origin}/sub?token=${token}&interval=24`,
        changed,
    });
}

/* ------------------------- 多订阅（附加订阅 token） ------------------------- */
/* 存储：KV key "sub:extras:v1" → 数组 [{ token, name, createdAt, expiresAt, pulls, lastPullAt, wg, masque, revokedAt }]
 * 主订阅 token 仍由 auth:subToken 管理（面板「重置订阅链接」只换主 token）；
 * 附加订阅的 token 默认是 32 位十六进制随机值；创建时可用 `token` 字段指定，之后可用 PATCH `newToken` 改成
 * 6–64 位自定义值（字母 / 数字 / - / _，不能与主订阅或其它附加订阅重复）。/sub?token=<附加 token> 与主 token 等价可用。
 * expiresAt：失效时间（毫秒时间戳；0 表示永久有效）；过期后 /sub 返回 404，面板仍可见并可改期/撤销。
 * wg / masque：该条附加订阅自己的 WARP 设备凭证（创建时注册）；过期或撤销时注销设备，
 * 已导入客户端的节点随之失效。老记录没有这两项时退回全局凭证（warp:wg:v1 / warp:masque:v1）。 */

const KV_EXTRA_SUBS = "sub:extras:v1";
const EXTRA_SUBS_MAX = 20;
const EXTRA_SUB_NAME_MAX = 24;
const EXTRA_SUB_PULL_THROTTLE_MS = 60000;
const EXTRA_SUB_MAX_EXPIRE_DAYS = 3650;
/* 主订阅有效期：独立 KV 保存 { expiresAt, updatedAt }，0 表示永久有效。
 * 不复用 auth:subToken，因为「重置订阅链接」与「固定 token」都会重写那条记录，
 * 单独放一个 key 可让有效期跨 token 重置保留，且只需改这一处。 */
const KV_MAIN_SUB_EXPIRY = "sub:mainExpiry:v1";
/* 重新初始化 / 重置链接时被替换、但注销失败的设备进这个队列，由 cron / 面板加载重试注销。 */
const KV_REVOKE_QUEUE = "warp:revokePending:v1";
/* 主订阅拉取统计：独立 KV 保存 { pulls, lastPullAt, lastPullIp, updatedAt }，跨 token 重置保留。 */
const KV_MAIN_SUB_STATS = "sub:mainStats:v1";
/* 访问日志：最近 100 条拉取 / 登录记录，新的在前。 */
const KV_ACCESS_LOG = "warp:accessLog:v1";
const ACCESS_LOG_MAX = 100;
const PULL_LOG_THROTTLE_MS = 10 * 60 * 1000;   // 同订阅 + 同 IP 10 分钟内只记一条拉取日志
const LOGIN_FAIL_LOG_THROTTLE_MS = 10 * 60 * 1000;   // 同 IP 登录失败 10 分钟内只记一条日志（省 KV put）
const CRON_RECORD_MIN_INTERVAL_MS = 30 * 60 * 1000;  // cron 每分钟触发，但 KV 记录最多每 30 分钟写一次
const MULTI_IP_WINDOW_MS = 10 * 60 * 1000;     // 同订阅 10 分钟内出现多个 IP → 标记疑似分享
/* 访问统计（按天聚合，保留最近 7 天）：{ days: { "YYYY-MM-DD": { pulls, loginOk, loginFail, ips: [...] } } } */
const KV_ACCESS_STATS = "warp:accessStats:v1";
const ACCESS_STATS_DAYS = 7;
const ACCESS_STATS_IP_MAX = 200;
/* 日志隐私设置：{ maskIp, retainDays }（retainDays 1–30，默认 7）。 */
const KV_PRIVACY = "warp:privacy:v1";
const PRIVACY_RETAIN_MIN = 1;
const PRIVACY_RETAIN_MAX = 30;
const PRIVACY_RETAIN_DEFAULT = 7;
/* 操作审计：敏感操作记录，最近 100 条。 */
const KV_AUDIT_LOG = "warp:audit:v1";
const AUDIT_LOG_MAX = 100;
/* 定时任务最近一次执行时间：{ at }。 */
const KV_CRON_LAST = "warp:cron:v1";
/* 诊断页显示的 Worker 逻辑版本号（改功能时同步 README 的更新记录）。 */
const WORKER_VERSION = "1.1.0";

async function readMainSubExpiry(env) {
    const raw = await kvJson(env, KV_MAIN_SUB_EXPIRY);
    const at = raw && Number.isFinite(raw.expiresAt) && raw.expiresAt > 0 ? Math.floor(raw.expiresAt) : 0;
    return at;
}

async function writeMainSubExpiry(env, expiresAt) {
    return await kvPutJson(env, KV_MAIN_SUB_EXPIRY, {
        expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? Math.floor(expiresAt) : 0,
        updatedAt: Date.now(),
    });
}

function isMainSubExpired(expiresAt, now = Date.now()) {
    return !!(Number.isFinite(expiresAt) && expiresAt > 0 && now >= expiresAt);
}

function mainSubView(url, token, expiresAt, now = Date.now()) {
    return {
        token,
        subUrl: `${url.origin}/sub?token=${token}&interval=24`,
        expiresAt: expiresAt > 0 ? expiresAt : 0,
        expired: isMainSubExpired(expiresAt, now),
    };
}

async function readMainSubStats(env) {
    const raw = await kvJson(env, KV_MAIN_SUB_STATS);
    return {
        pulls: raw && Number.isFinite(raw.pulls) && raw.pulls > 0 ? Math.floor(raw.pulls) : 0,
        lastPullAt: raw && Number.isFinite(raw.lastPullAt) && raw.lastPullAt > 0 ? Math.floor(raw.lastPullAt) : 0,
        lastPullIp: raw && typeof raw.lastPullIp === "string" ? raw.lastPullIp : "",
    };
}

/** 主订阅面板视图：并入拉取统计（次数 / 最近拉取时间 / 最近来源 IP）。 */
function mainSubViewWithStats(url, token, expiresAt, stats, now = Date.now()) {
    const base = mainSubView(url, token, expiresAt, now);
    const st = stats || {};
    base.pulls = Number.isFinite(st.pulls) && st.pulls > 0 ? Math.floor(st.pulls) : 0;
    base.lastPullAt = Number.isFinite(st.lastPullAt) && st.lastPullAt > 0 ? Math.floor(st.lastPullAt) : 0;
    base.lastPullIp = typeof st.lastPullIp === "string" ? st.lastPullIp : "";
    return base;
}

/** 当天日期键（UTC，YYYY-MM-DD）。 */
function accessDayKey(ts) {
    return new Date(ts === undefined ? Date.now() : ts).toISOString().slice(0, 10);
}

/** 从 User-Agent 粗略识别客户端类型（仅用于日志展示）。 */
function detectClient(ua) {
    const s = String(ua || "").toLowerCase();
    if (!s) return "未知";
    if (s.includes("shadowrocket")) return "Shadowrocket";
    if (s.includes("clash") || s.includes("mihomo") || s.includes("stash") || s.includes("verge")) return "Clash";
    if (s.includes("v2rayn") || s.includes("v2ray")) return "v2rayN";
    if (s.includes("sing-box") || s.includes("singbox")) return "sing-box";
    if (s.includes("surge")) return "Surge";
    if (s.includes("mozilla") || s.includes("chrome") || s.includes("safari") || s.includes("edg/")) return "浏览器";
    if (s.includes("curl")) return "curl";
    if (s.includes("okhttp") || s.includes("go-http-client") || s.includes("python")) return "脚本";
    return "其他";
}

/** IP 脱敏：IPv4 保留前两段，IPv6 保留前两组，其余用 * 代替。 */
function maskIpAddress(ip) {
    const s = String(ip || "").trim();
    if (!s) return "";
    if (s.includes(":")) {
        const parts = s.split(":");
        return parts.slice(0, 2).join(":") + "::*";
    }
    const parts = s.split(".");
    if (parts.length === 4) return parts[0] + "." + parts[1] + ".*.*";
    return s;
}

function normalizePrivacy(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    let retainDays = Number.isFinite(src.retainDays) ? Math.floor(src.retainDays) : PRIVACY_RETAIN_DEFAULT;
    if (retainDays < PRIVACY_RETAIN_MIN) retainDays = PRIVACY_RETAIN_MIN;
    if (retainDays > PRIVACY_RETAIN_MAX) retainDays = PRIVACY_RETAIN_MAX;
    return { maskIp: src.maskIp === true, retainDays };
}

async function readPrivacy(env) {
    try {
        return normalizePrivacy(await kvJson(env, KV_PRIVACY));
    } catch {
        return normalizePrivacy(null);
    }
}

async function readAccessStats(env) {
    try {
        const raw = await kvJson(env, KV_ACCESS_STATS);
        const days = raw && raw.days && typeof raw.days === "object" ? raw.days : {};
        return { days };
    } catch {
        return { days: {} };
    }
}

/** 把一条已记录的日志并入按天统计（只保留最近 ACCESS_STATS_DAYS 天）。 */
async function updateAccessStats(env, rec) {
    try {
        const stats = await readAccessStats(env);
        const key = accessDayKey(rec.at || Date.now());
        const day = stats.days[key] && typeof stats.days[key] === "object" ? stats.days[key] : {};
        const next = {
            pulls: Number.isFinite(day.pulls) ? day.pulls : 0,
            loginOk: Number.isFinite(day.loginOk) ? day.loginOk : 0,
            loginFail: Number.isFinite(day.loginFail) ? day.loginFail : 0,
            ips: Array.isArray(day.ips) ? day.ips.slice(0, ACCESS_STATS_IP_MAX) : [],
        };
        if (rec.type === "pull") {
            next.pulls += 1;
            if (rec.ip && !next.ips.includes(rec.ip)) {
                if (next.ips.length >= ACCESS_STATS_IP_MAX) next.ips.shift();
                next.ips.push(rec.ip);
            }
        } else if (rec.type === "login") {
            if (rec.ok === false) next.loginFail += 1;
            else next.loginOk += 1;
        }
        stats.days[key] = next;
        const keys = Object.keys(stats.days).sort();
        while (keys.length > ACCESS_STATS_DAYS) delete stats.days[keys.shift()];
        return await kvPutJson(env, KV_ACCESS_STATS, stats);
    } catch {
        return false;
    }
}

/** 追加一条访问日志（拉取 / 登录），只保留最近 ACCESS_LOG_MAX 条；失败不抛错。
 *  - 拉取：同订阅 token + 同 IP 10 分钟内只记一条（降低 KV 写次数）；
 *  - 同订阅 10 分钟内出现其它 IP：给新条目打 multiIp 标记（疑似分享）；
 *  - 隐私设置开启时对 IP 脱敏；超过保留天数的旧日志在写入时清掉。 */
async function appendAccessLog(env, entry) {
    if (!env || !env.KV) return false;
    try {
        const now = Date.now();
        const privacy = await readPrivacy(env);
        const raw = await kvJson(env, KV_ACCESS_LOG);
        let logs = Array.isArray(raw) ? raw.filter((l) => l && typeof l === "object") : [];
        const retainMs = privacy.retainDays * 86400000;
        logs = logs.filter((l) => !l.at || now - l.at <= retainMs);
        const rec = Object.assign({ at: now }, entry || {});
        if (rec.ua) rec.ua = String(rec.ua).slice(0, 160);
        if (!rec.client) rec.client = detectClient(rec.ua);
        const rawIp = typeof rec.ip === "string" ? rec.ip.trim() : "";
        // 登录失败日志：同一 IP 10 分钟内只记一条，避免口令爆破把免费 KV 的每日写额度刷光
        if (rec.type === "login" && rec.ok === false) {
            const failIp = privacy.maskIp ? maskIpAddress(rawIp) : rawIp;
            if (logs.some((l) => l.type === "login" && l.ok === false && (l.ip || "") === failIp && now - (l.at || 0) <= LOGIN_FAIL_LOG_THROTTLE_MS)) return false;
        }
        if (rec.type === "pull" && rec.token) {
            const cmpIp = privacy.maskIp ? maskIpAddress(rawIp) : rawIp;
            const recent = logs.filter((l) => l.type === "pull" && l.token === rec.token && now - (l.at || 0) <= PULL_LOG_THROTTLE_MS);
            if (recent.some((l) => (l.ip || "") === cmpIp)) return false;
            if (rawIp && logs.some((l) => l.type === "pull" && l.token === rec.token && now - (l.at || 0) <= MULTI_IP_WINDOW_MS && l.ip && l.ip !== cmpIp)) {
                rec.multiIp = true;
            }
        }
        if (privacy.maskIp && rawIp) rec.ip = maskIpAddress(rawIp);
        logs.unshift(rec);
        if (logs.length > ACCESS_LOG_MAX) logs.length = ACCESS_LOG_MAX;
        const wrote = await kvPutJson(env, KV_ACCESS_LOG, logs);
        if (wrote) await updateAccessStats(env, rec);
        return wrote;
    } catch {
        return false;
    }
}

/** 访问日志 + 统计视图：最近日志、今日 / 7 日统计、活跃订阅数。 */
async function handleAccessLogs(env) {
    const raw = await kvJson(env, KV_ACCESS_LOG);
    const logs = Array.isArray(raw) ? raw.slice(0, ACCESS_LOG_MAX) : [];
    const stats = await readAccessStats(env);
    const days = [];
    for (let i = ACCESS_STATS_DAYS - 1; i >= 0; i--) {
        const key = accessDayKey(Date.now() - i * 86400000);
        const d = stats.days[key] && typeof stats.days[key] === "object" ? stats.days[key] : {};
        days.push({
            date: key,
            pulls: Number.isFinite(d.pulls) ? d.pulls : 0,
            loginOk: Number.isFinite(d.loginOk) ? d.loginOk : 0,
            loginFail: Number.isFinite(d.loginFail) ? d.loginFail : 0,
            uniqueIps: Array.isArray(d.ips) ? d.ips.length : 0,
        });
    }
    const todayStats = days[days.length - 1];
    let activeSubs = 0;
    let totalExtras = 0;
    try {
        const mainToken = await readSubToken(env);
        const mainExpiresAt = await readMainSubExpiry(env);
        if (mainToken && !isMainSubExpired(mainExpiresAt)) activeSubs += 1;
        const list = await readExtraSubs(env);
        totalExtras = list.length;
        const now = Date.now();
        activeSubs += list.filter((it) => !it.revokedAt && !isExtraSubExpired(it, now)).length;
    } catch { /* 统计失败不影响日志返回 */ }
    return json({
        ok: true,
        logs,
        max: ACCESS_LOG_MAX,
        stats: {
            today: {
                date: todayStats.date,
                pulls: todayStats.pulls,
                uniqueIps: todayStats.uniqueIps,
                loginOk: todayStats.loginOk,
                loginFail: todayStats.loginFail,
            },
            days,
            activeSubs,
            totalExtras,
            version: WORKER_VERSION,
        },
    });
}

async function handleClearAccessLogs(env) {
    const wrote = await kvPutJson(env, KV_ACCESS_LOG, []);
    if (!wrote) return json({ ok: false, error: "写入 KV 失败" }, 500);
    return json({ ok: true, logs: [], max: ACCESS_LOG_MAX });
}

/* ---- 隐私设置（IP 脱敏 / 日志保留天数） ---- */
async function handlePrivacy(env, request, method) {
    if (method === "GET") {
        return json(Object.assign({ ok: true }, await readPrivacy(env)));
    }
    if (method !== "POST") return json({ ok: false, error: "请用 GET 或 POST" }, 405);
    let payload = null;
    try { payload = await request.json(); } catch { payload = null; }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return json({ ok: false, error: "请求体必须是 { maskIp, retainDays }" }, 400);
    }
    const cur = await readPrivacy(env);
    if (payload.retainDays !== undefined) {
        const days = Number(payload.retainDays);
        if (!Number.isFinite(days) || days < PRIVACY_RETAIN_MIN || days > PRIVACY_RETAIN_MAX) {
            return json({ ok: false, error: `日志保留天数需在 ${PRIVACY_RETAIN_MIN}–${PRIVACY_RETAIN_MAX} 之间` }, 400);
        }
    }
    if (payload.maskIp !== undefined && typeof payload.maskIp !== "boolean") {
        return json({ ok: false, error: "maskIp 必须是 true 或 false" }, 400);
    }
    const next = normalizePrivacy({
        maskIp: payload.maskIp === undefined ? cur.maskIp : payload.maskIp,
        retainDays: payload.retainDays === undefined ? cur.retainDays : Number(payload.retainDays),
    });
    if (!(await kvPutJson(env, KV_PRIVACY, next))) return json({ ok: false, error: "写入 KV 失败" }, 500);
    return json(Object.assign({ ok: true }, next));
}

/* ---- 操作审计（敏感操作记录） ---- */
async function appendAuditLog(env, action, detail, ip, ua) {
    if (!env || !env.KV) return false;
    try {
        const raw = await kvJson(env, KV_AUDIT_LOG);
        const logs = Array.isArray(raw) ? raw : [];
        logs.unshift({
            at: Date.now(),
            action: String(action || "").slice(0, 64),
            detail: String(detail || "").slice(0, 200),
            ip: typeof ip === "string" ? ip : "",
            ua: typeof ua === "string" ? String(ua).slice(0, 160) : "",
        });
        if (logs.length > AUDIT_LOG_MAX) logs.length = AUDIT_LOG_MAX;
        return await kvPutJson(env, KV_AUDIT_LOG, logs);
    } catch {
        return false;
    }
}

async function handleAuditLogs(env) {
    const raw = await kvJson(env, KV_AUDIT_LOG);
    const logs = Array.isArray(raw) ? raw.slice(0, AUDIT_LOG_MAX) : [];
    return json({ ok: true, logs, max: AUDIT_LOG_MAX });
}

/** 定时任务（cron）每次触发时记下时间，供诊断页判断定时清理是否在跑。 */
async function recordCronRun(env) {
    if (!env || !env.KV) return false;
    try {
        // KV 免费套餐每天只有 1000 次 put：cron 每分钟触发，但最多每 30 分钟写一次（约 48 次/天）；
        // 诊断页只看「48 小时内有没有跑过」，30 分钟粒度足够。
        const prev = await kvJson(env, KV_CRON_LAST);
        const now = Date.now();
        const last = prev && Number.isFinite(prev.at) ? prev.at : 0;
        if (last > 0 && now - last < CRON_RECORD_MIN_INTERVAL_MS) return true;
        return await kvPutJson(env, KV_CRON_LAST, { at: now });
    } catch {
        return false;
    }
}

/** 系统自检：KV / 管理员口令 / 主订阅 token / WARP 凭证 / 定时任务 / 待注销队列；?net=1 追加注册 API 连通性。 */
async function handleDiag(env, url, host, ua, request) {
    const now = Date.now();
    const checks = [];
    const kvOk = !!(env && env.KV);
    checks.push({ key: "kv", name: "KV 绑定", ok: kvOk, detail: kvOk ? "已绑定" : "未绑定 KV 命名空间" });
    const adminOk = !!(env && env.ADMIN);
    checks.push({ key: "admin", name: "管理员口令", ok: adminOk, detail: adminOk ? "已配置" : "未配置" });
    let mainToken = "";
    try { mainToken = await ensureSubToken(env, host, ua); } catch { mainToken = ""; }
    checks.push({ key: "token", name: "主订阅 token", ok: !!mainToken, detail: mainToken ? maskToken(mainToken) : "未初始化" });
    let wg = null, masque = null;
    try { wg = await kvJson(env, KV_WG); masque = await kvJson(env, KV_MASQUE); } catch { wg = null; masque = null; }
    checks.push({
        key: "creds",
        name: "WARP 凭证",
        ok: !!(wg && masque),
        detail: (wg ? "WireGuard 已就绪" : "WireGuard 缺失") + " / " + (masque ? "MASQUE 已就绪" : "MASQUE 缺失"),
    });
    let cronAt = 0;
    try {
        const c = await kvJson(env, KV_CRON_LAST);
        cronAt = c && Number.isFinite(c.at) ? c.at : 0;
    } catch { cronAt = 0; }
    checks.push({
        key: "cron",
        name: "定时任务",
        ok: cronAt > 0 && now - cronAt <= 48 * 3600 * 1000,
        detail: cronAt > 0 ? ("最近执行 " + new Date(cronAt).toISOString().replace("T", " ").slice(0, 19) + " UTC") : "尚无执行记录（cron 触发一次后显示）",
    });
    let extras = [];
    try { extras = await readExtraSubs(env); } catch { extras = []; }
    const pendingRevoke = extras.filter((it) => it.revokePending).length;
    checks.push({
        key: "revoke",
        name: "待注销设备",
        ok: pendingRevoke === 0,
        detail: pendingRevoke ? (pendingRevoke + " 条订阅等待注销重试") : "无",
    });
    if (url && url.searchParams.get("net") === "1") {
        let netOk = false, netDetail = "";
        try {
            const ctrl = typeof AbortController === "function" ? new AbortController() : null;
            const timer = ctrl ? setTimeout(() => ctrl.abort(), 4000) : null;
            const res = await fetch("https://api.cloudflareclient.com/v0i1909051800/reg", ctrl ? { signal: ctrl.signal } : {});
            if (timer) clearTimeout(timer);
            netOk = res.status < 500;
            netDetail = "HTTP " + res.status;
        } catch (e) {
            netDetail = errText(e);
        }
        checks.push({ key: "net", name: "注册 API 连通性", ok: netOk, detail: netDetail });
    }
    const allOk = checks.every((c) => c.ok);
    return json({
        ok: true,
        healthy: allOk,
        version: WORKER_VERSION,
        now,
        cronLastRun: cronAt,
        checks,
    });
}

function isExtraSubExpired(it, now = Date.now()) {
    return !!(it && it.expiresAt > 0 && now >= it.expiresAt);
}

/** 解析失效时间参数：expiresAt（毫秒时间戳，0=永久）优先，否则 expiresInDays（0..3650，0=永久）。 */
function parseSubExpiry(payload, now = Date.now()) {
    if (!payload || typeof payload !== "object") return { ok: true, provided: false, expiresAt: 0 };
    const rawAt = payload.expiresAt;
    const rawDays = payload.expiresInDays;
    const hasAt = rawAt !== undefined && rawAt !== null && rawAt !== "";
    const hasDays = rawDays !== undefined && rawDays !== null && rawDays !== "";
    if (!hasAt && !hasDays) return { ok: true, provided: false, expiresAt: 0 };
    let at = 0;
    if (hasAt) {
        at = Number(rawAt);
        if (!Number.isFinite(at) || at < 0) return { ok: false, error: "失效时间格式不正确" };
        at = Math.floor(at);
    } else {
        const days = Number(rawDays);
        if (!Number.isFinite(days) || days < 0 || days > EXTRA_SUB_MAX_EXPIRE_DAYS) {
            return { ok: false, error: `有效天数需在 0–${EXTRA_SUB_MAX_EXPIRE_DAYS} 之间（0 表示永久）` };
        }
        at = days > 0 ? now + Math.round(days * 86400000) : 0;
    }
    if (at > 0) {
        if (at <= now) return { ok: false, error: "失效时间必须晚于当前时间" };
        if (at > now + EXTRA_SUB_MAX_EXPIRE_DAYS * 86400000) return { ok: false, error: `有效期最长 ${EXTRA_SUB_MAX_EXPIRE_DAYS} 天` };
    }
    return { ok: true, provided: true, expiresAt: at };
}

function normalizeSubName(name) {
    let s = String(name === null || name === undefined ? "" : name)
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (s.length > EXTRA_SUB_NAME_MAX) s = s.slice(0, EXTRA_SUB_NAME_MAX);
    return s || "未命名订阅";
}

/** 订阅标签（可选，用于分组显示）：去控制字符、压缩空白、≤24 字；空串表示无标签。 */
function normalizeSubTag(tag) {
    let s = String(tag === null || tag === undefined ? "" : tag)
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (s.length > EXTRA_SUB_NAME_MAX) s = s.slice(0, EXTRA_SUB_NAME_MAX);
    return s;
}

/** 附加订阅的节点类型覆盖：数组、元素都在 NODE_CATEGORIES 内且至少保留一类；不合法返回 { error }。 */
function parseSubNodeExclude(raw) {
    if (!Array.isArray(raw)) return { error: "nodeExclude 必须是数组" };
    const out = [];
    for (const x of raw) {
        if (!NODE_CATEGORIES.includes(x)) return { error: `未知的节点类型：${String(x)}` };
        if (!out.includes(x)) out.push(x);
    }
    if (!PROTOCOL_ORDER.some((p) => !out.includes(p))) {
        return { error: "至少保留一类 WARP 节点（AmneziaWG / MASQUE_H2 / MASQUE_H3）" };
    }
    return { exclude: out };
}

function normalizeSubNodeExclude(raw) {
    if (!Array.isArray(raw)) return [];
    const parsed = parseSubNodeExclude(raw);
    return parsed.error ? [] : parsed.exclude;
}

/** 某条订阅实际生效的节点排除列表：附加订阅自带覆盖时优先，否则用全局「节点下发」配置。 */
function effectiveNodeExclude(subMatch, nodeOptions) {
    const base = nodeOptions && Array.isArray(nodeOptions.exclude) ? nodeOptions.exclude : [];
    const own = subMatch && subMatch.kind === "extra" && Array.isArray(subMatch.nodeExclude) && subMatch.nodeExclude.length
        ? subMatch.nodeExclude
        : null;
    if (own && PROTOCOL_ORDER.some((p) => !own.includes(p))) return own;
    return base;
}

function isExtraSubToken(t) {
    return typeof t === "string" && t.length >= SUB_TOKEN_MIN_LEN && t.length <= SUB_TOKEN_MAX_LEN && SUB_TOKEN_PATTERN.test(t);
}

// 主订阅与附加订阅共用 /sub?token= 命名空间：互相冲突的 token 会让其中一条永远匹配不到
async function extraSubTokenConflict(env, list, token, exceptIdx) {
    const main = await readSubToken(env);
    if (main && safeEqual(token, main)) return "该 token 已被主订阅占用，请换一个";
    if (list.some((it, i) => i !== exceptIdx && safeEqual(it.token, token))) {
        return "该 token 已被另一条附加订阅占用，请换一个";
    }
    return "";
}

async function readExtraSubs(env) {
    const raw = await kvJson(env, KV_EXTRA_SUBS);
    const arr = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.list) ? raw.list : []);
    const out = [];
    for (const it of arr) {
        if (!it || typeof it !== "object" || !isExtraSubToken(it.token)) continue;
        out.push({
            token: it.token,
            name: normalizeSubName(it.name),
            tag: normalizeSubTag(it.tag),
            nodeExclude: normalizeSubNodeExclude(it.nodeExclude),
            createdAt: Number.isFinite(it.createdAt) && it.createdAt > 0 ? it.createdAt : 0,
            expiresAt: Number.isFinite(it.expiresAt) && it.expiresAt > 0 ? Math.floor(it.expiresAt) : 0,
            pulls: Number.isFinite(it.pulls) && it.pulls > 0 ? Math.floor(it.pulls) : 0,
            lastPullAt: Number.isFinite(it.lastPullAt) && it.lastPullAt > 0 ? it.lastPullAt : 0,
            lastPullIp: typeof it.lastPullIp === "string" ? it.lastPullIp : "",
            wg: it.wg && typeof it.wg === "object" ? it.wg : null,
            masque: it.masque && typeof it.masque === "object" ? it.masque : null,
            revokedAt: Number.isFinite(it.revokedAt) && it.revokedAt > 0 ? Math.floor(it.revokedAt) : 0,
            revokePending: !!it.revokePending,
        });
    }
    return out;
}

async function writeExtraSubs(env, list) {
    return await kvPutJson(env, KV_EXTRA_SUBS, list);
}

function newExtraSubToken() {
    const buf = new Uint8Array(16);
    crypto.getRandomValues(buf);
    let out = "";
    for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, "0");
    return out;
}

function extraSubView(url, it, now = Date.now()) {
    const expiresAt = Number.isFinite(it.expiresAt) && it.expiresAt > 0 ? Math.floor(it.expiresAt) : 0;
    return {
        token: it.token,
        name: it.name,
        tag: it.tag || "",
        subUrl: `${url.origin}/sub?token=${it.token}&interval=24`,
        createdAt: it.createdAt,
        expiresAt,
        expired: expiresAt > 0 && now >= expiresAt,
        pulls: it.pulls,
        lastPullAt: it.lastPullAt,
        lastPullIp: it.lastPullIp || "",
        ownCreds: !!(it.wg && it.masque),
        revoked: !!it.revokedAt,
        nodeExclude: Array.isArray(it.nodeExclude) ? it.nodeExclude.slice() : [],
    };
}

/** /sub 校验：先比主订阅 token，再比附加订阅 token（已过期的附加订阅视为不存在）；都不匹配返回 null。 */
/** 有 ctx 时把收尾工作（访问日志 / 拉取统计）放进 waitUntil，不阻塞响应；无 ctx（测试）时原样等待。 */
function runInBackground(ctx, promise) {
    if (ctx && typeof ctx.waitUntil === "function") {
        try {
            ctx.waitUntil(Promise.resolve(promise).catch(() => {}));
            return;
        } catch { /* waitUntil 不可用时回退为等待 */ }
    }
    return promise;
}

async function matchSubscription(env, token) {
    if (!env || !env.KV || typeof token !== "string" || !token) return null;
    // 三个 KV 读互不依赖，合并为一轮并行，省一次 /sub 往返
    const [main, list, mainExpiresAt] = await Promise.all([
        readSubToken(env),
        readExtraSubs(env),
        readMainSubExpiry(env),
    ]);
    if (main && safeEqual(token, main)) {
        if (isMainSubExpired(mainExpiresAt)) return null;
        return { kind: "main", token: main };
    }
    const now = Date.now();
    for (const it of list) {
        if (safeEqual(token, it.token)) {
            if (isExtraSubExpired(it, now) || it.revokedAt) return null;
            return {
                kind: "extra",
                token: it.token,
                name: it.name,
                tag: it.tag || "",
                nodeExclude: Array.isArray(it.nodeExclude) ? it.nodeExclude : [],
                wg: it.wg || null,
                masque: it.masque || null,
            };
        }
    }
    return null;
}

/** 附加订阅被拉取时计数：同一 token 60 秒内只写一次 KV，避免免费额度被刷爆。 */
async function recordExtraSubPull(env, token) {
    const list = await readExtraSubs(env);
    const now = Date.now();
    let changed = false;
    for (const it of list) {
        if (safeEqual(token, it.token) && !isExtraSubExpired(it, now) && now - it.lastPullAt >= EXTRA_SUB_PULL_THROTTLE_MS) {
            it.pulls += 1;
            it.lastPullAt = now;
            changed = true;
        }
    }
    if (changed) await writeExtraSubs(env, list);
}

/**
 * /sub 拉取记录：每次拉取都记访问日志（订阅 / IP）；来源 IP 变了立刻更新；
 * 拉取次数与最近拉取时间按 60 秒节流写 KV（主订阅存 sub:mainStats:v1，附加订阅存各自记录）。
 */
async function recordSubPull(env, subMatch, ip, ua) {
    if (!env || !subMatch) return;
    const now = Date.now();
    const clientIp = typeof ip === "string" ? ip : "";
    const isMain = subMatch.kind === "main";
    const maskedToken = typeof maskToken === "function" ? maskToken(subMatch.token) : "";
    await appendAccessLog(env, {
        type: "pull",
        sub: isMain ? "main" : "extra",
        name: isMain ? "主订阅" : (subMatch.name || "未命名订阅"),
        token: maskedToken,
        ua: typeof ua === "string" ? ua : "",
        ok: true,
        ip: clientIp,
    });
    if (isMain) {
        const stats = await readMainSubStats(env);
        const countIt = now - stats.lastPullAt >= EXTRA_SUB_PULL_THROTTLE_MS;
        if (countIt || (clientIp && clientIp !== stats.lastPullIp)) {
            await kvPutJson(env, KV_MAIN_SUB_STATS, {
                pulls: countIt ? stats.pulls + 1 : stats.pulls,
                lastPullAt: countIt ? now : stats.lastPullAt,
                lastPullIp: clientIp || stats.lastPullIp,
                updatedAt: now,
            });
        }
        return;
    }
    const list = await readExtraSubs(env);
    let changed = false;
    for (const it of list) {
        if (!safeEqual(it.token, subMatch.token)) continue;
        if (clientIp && it.lastPullIp !== clientIp) { it.lastPullIp = clientIp; changed = true; }
        if (!isExtraSubExpired(it, now) && now - it.lastPullAt >= EXTRA_SUB_PULL_THROTTLE_MS) {
            it.pulls += 1;
            it.lastPullAt = now;
            changed = true;
        }
    }
    if (changed) await writeExtraSubs(env, list);
}

/* ---- 附加订阅的独立 WARP 设备凭证 ----
 * 每条附加订阅在创建时注册一套自己的 WARP 设备（wireguard 一份 + masque 一份），
 * 存入记录的 wg / masque 字段；到期或撤销时用 DELETE /reg/{deviceId} 注销这套设备，
 * 已导入客户端的节点随之失效（只影响这一条订阅，主订阅与其它附加订阅不受影响）。 */

/** 注销一台 WARP 设备：2xx / 404 / 410 都视为已注销。 */
async function regDelete(path, token) {
    for (const base of regProxyOrder()) {
        for (const ep of REG_ENDPOINTS) {
            const headers = { "User-Agent": ep.ua, "CF-Client-Version": ep.ver };
            if (token) headers.Authorization = `Bearer ${token}`;
            let res = null;
            let bodyText = "";
            try {
                res = await fetch(base + ep.path + path, { method: "DELETE", headers });
                bodyText = await res.text();
            } catch {
                break;   // 入口不可用：换下一个入口
            }
            if (res.ok || res.status === 404 || res.status === 410) return true;
            if (isRateLimited(res.status, bodyText)) continue;
        }
    }
    return false;
}

/** 注销单台设备（没有设备信息视为已注销）。 */
async function revokeDeviceCred(dev) {
    if (!dev || typeof dev !== "object") return true;
    if (!dev.deviceId || !dev.token) return true;
    return await regDelete(`/reg/${dev.deviceId}`, dev.token);
}

/** 把注销失败的设备记进待注销队列（最多保留 50 条，重复 deviceId 忽略）。 */
async function queuePendingRevoke(env, dev, kind) {
    if (!dev || !dev.deviceId || !dev.token) return false;
    const raw = await kvJson(env, KV_REVOKE_QUEUE);
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.list) ? raw.list : []);
    if (list.some((x) => x && x.deviceId === dev.deviceId)) return false;
    list.push({ deviceId: dev.deviceId, token: dev.token, kind: kind || "", ts: Date.now() });
    return await kvPutJson(env, KV_REVOKE_QUEUE, list.slice(-50));
}

/** 重试注销队列里的设备；全部成功返回 true，有残留也返回 true（下次再试），只吞异常。 */
async function sweepPendingRevokes(env) {
    const raw = await kvJson(env, KV_REVOKE_QUEUE);
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.list) ? raw.list : []);
    if (!list.length) return true;
    const left = [];
    for (const it of list) {
        let ok = false;
        try { ok = await revokeDeviceCred(it); } catch { ok = false; }
        if (!ok) left.push(it);
    }
    if (left.length !== list.length) await kvPutJson(env, KV_REVOKE_QUEUE, left);
    return left.length === 0;
}

/**
 * 覆盖一套设备凭证后注销旧的那台（handleReg / 重置链接用）。
 * 注销失败不抛错（注册流程已经成功，不能让前端误判），转进待注销队列由 cron 重试。
 * 返回 true = 已注销（或没有旧设备可注销）；false = 注销失败已排队。
 */
async function revokeReplacedDevice(env, oldDev, newDev, kind) {
    try {
        if (!oldDev || !oldDev.deviceId || !oldDev.token) return true;
        if (newDev && newDev.deviceId && newDev.deviceId === oldDev.deviceId) return true;
        let ok = false;
        try { ok = await revokeDeviceCred(oldDev); } catch { ok = false; }
        if (!ok) await queuePendingRevoke(env, oldDev, kind);
        return ok;
    } catch { return false; }
}

/** 注册一套独立凭证（wireguard + masque）；中途失败会把已建好的设备注销掉，不留孤儿设备。 */
async function registerSubCredentials() {
    const stats = { tries: 0 };
    let wg = null;
    try {
        wg = await registerWireguard(stats);
        const masque = await registerMasque(stats);
        return { wg, masque };
    } catch (e) {
        if (wg) await revokeDeviceCred(wg);
        throw e;
    }
}

/** 注销附加订阅的整套凭证；两部设备都注销成功才记 revokedAt（失败留给下次清理重试）。 */
async function revokeExtraSubCreds(it) {
    let ok = true;
    if (it.wg) ok = (await revokeDeviceCred(it.wg)) && ok;
    if (it.masque) ok = (await revokeDeviceCred(it.masque)) && ok;
    if (ok) {
        it.revokedAt = it.revokedAt || Date.now();
        it.revokePending = false;
    }
    return ok;
}

/** 已过期但还没注销凭证的附加订阅 → 注销设备（cron / 面板加载时调用）。 */
async function sweepExpiredExtraSubs(env) {
    try { await sweepPendingRevokes(env); } catch { /* 待注销队列重试失败：下次再试 */ }
    const list = await readExtraSubs(env);
    const now = Date.now();
    let changed = false;
    for (const it of list) {
        const due = (isExtraSubExpired(it, now) && !it.revokedAt) || it.revokePending;
        if (due && (it.wg || it.masque)) {
            await revokeExtraSubCreds(it);
            changed = true;
        }
    }
    if (changed) await writeExtraSubs(env, list);
    return changed;
}

async function handleSubs(env, request, url, host, ua, method) {
    if (method === "GET") {
        const mainToken = await ensureSubToken(env, host, ua);
        try { await sweepExpiredExtraSubs(env); } catch { /* 清理失败不影响面板读取 */ }
        const mainExpiresAt = await readMainSubExpiry(env);
        const mainStats = await readMainSubStats(env);
        const list = await readExtraSubs(env);
        return json({
            ok: true,
            main: mainSubViewWithStats(url, mainToken, mainExpiresAt, mainStats),
            extras: list.map((it) => extraSubView(url, it)),
            max: EXTRA_SUBS_MAX,
            nameMax: EXTRA_SUB_NAME_MAX,
        });
    }
    if (method !== "POST" && method !== "PATCH" && method !== "DELETE") {
        return json({ ok: false, error: "请用 GET / POST / PATCH / DELETE" }, 405);
    }
    let payload = null;
    try { payload = await request.json(); } catch { payload = null; }
    const list = await readExtraSubs(env);
    if (method === "POST") {
        if (list.length >= EXTRA_SUBS_MAX) {
            return json({ ok: false, error: `最多只能创建 ${EXTRA_SUBS_MAX} 条附加订阅` }, 400);
        }
        const now = Date.now();
        const exp = parseSubExpiry(payload, now);
        if (!exp.ok) return json({ ok: false, error: exp.error }, 400);
        let nodeExclude = [];
        if (payload && payload.nodeExclude !== undefined && payload.nodeExclude !== null) {
            const parsed = parseSubNodeExclude(payload.nodeExclude);
            if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
            nodeExclude = parsed.exclude;
        }
        // 可选：创建时直接指定 token（在注册 WARP 设备之前校验，避免校验失败还白建设备）
        let customToken = "";
        if (payload && Object.prototype.hasOwnProperty.call(payload, "token") && payload.token !== undefined && payload.token !== null && payload.token !== "") {
            const norm = normalizeCustomSubToken(payload.token);
            if (norm.error) return json({ ok: false, error: norm.error }, 400);
            const conflict = await extraSubTokenConflict(env, list, norm.token, -1);
            if (conflict) return json({ ok: false, error: conflict }, 409);
            customToken = norm.token;
        }
        let creds = null;
        try {
            creds = await registerSubCredentials();
        } catch (e) {
            return json({ ok: false, error: `独立凭证注册失败：${errText(e)}` }, 502);
        }
        let token = customToken || newExtraSubToken();
        if (!customToken) {
            for (let i = 0; i < 5 && list.some((it) => it.token === token); i++) token = newExtraSubToken();
        }
        const rec = {
            token,
            name: normalizeSubName(payload && payload.name),
            tag: normalizeSubTag(payload && payload.tag),
            nodeExclude,
            createdAt: now,
            expiresAt: exp.expiresAt || 0,
            pulls: 0,
            lastPullAt: 0,
            lastPullIp: "",
            wg: creds.wg,
            masque: creds.masque,
            revokedAt: 0,
        };
        list.push(rec);
        if (!(await writeExtraSubs(env, list))) return json({ ok: false, error: "写入 KV 失败" }, 500);
        await appendAuditLog(env, "sub.create", "创建附加订阅：" + rec.name + (rec.tag ? " [" + rec.tag + "]" : ""), requestClientIp(request), ua);
        return json({ ok: true, sub: extraSubView(url, rec), extras: list.map((it) => extraSubView(url, it)) });
    }
    const token = String((payload && payload.token) || url.searchParams.get("token") || "").trim();
    // main:true 表示「改主订阅」，不再依赖前端手里的 token（在「订阅分发」里重置/固定 token 后，
    // 多订阅面板缓存的旧 token 已失效，按 token 匹配会误报 404「未找到该订阅」）。
    const wantsMain = method === "PATCH" && !!(payload && payload.main === true);
    if (!token && !wantsMain) return json({ ok: false, error: "缺少 token" }, 400);
    if (method === "PATCH") {
        // 主订阅只支持改有效期：token 仍由「订阅分发」面板的重置/固定 token 管理；
        // 主订阅 WARP 设备不随有效期注销（有效期只决定 /sub 是否继续下发配置）。
        const mainToken = await readSubToken(env);
        if (wantsMain || (mainToken && safeEqual(token, mainToken))) {
            if (!mainToken) return json({ ok: false, error: "主订阅尚未初始化，请刷新面板重试" }, 400);
            if (payload && (Object.prototype.hasOwnProperty.call(payload, "name") || Object.prototype.hasOwnProperty.call(payload, "newToken"))) {
                return json({ ok: false, error: "主订阅只支持修改失效时间（改 token 请到「订阅分发」面板）" }, 400);
            }
            const mainExp = parseSubExpiry(payload, Date.now());
            if (!mainExp.ok) return json({ ok: false, error: mainExp.error }, 400);
            if (!mainExp.provided) return json({ ok: false, error: "缺少 expiresAt 或 expiresInDays" }, 400);
            if (!(await writeMainSubExpiry(env, mainExp.expiresAt))) return json({ ok: false, error: "写入 KV 失败" }, 500);
            await appendAuditLog(env, "sub.main.expiry", mainExp.expiresAt > 0 ? ("主订阅改期至 " + new Date(mainExp.expiresAt).toISOString()) : "主订阅设为永久有效", requestClientIp(request), ua);
            const mainStats = await readMainSubStats(env);
            return json({
                ok: true,
                main: mainSubViewWithStats(url, mainToken, mainExp.expiresAt, mainStats),
                extras: list.map((it) => extraSubView(url, it)),
            });
        }
    }
    const idx = list.findIndex((it) => safeEqual(it.token, token));
    if (method === "DELETE") {
        if (idx < 0) {
            const main = await readSubToken(env);
            if (main && safeEqual(token, main)) {
                return json({ ok: false, error: "主订阅请在「订阅分发」面板里重置，附加订阅才能在这里撤销" }, 400);
            }
            return json({ ok: false, error: "未找到该订阅" }, 404);
        }
        const removed = list[idx];
        let revoked = true;
        try { revoked = await revokeExtraSubCreds(removed); } catch { revoked = false; }
        if (!revoked) {
            // 注销设备失败：先停用该订阅（/sub 立刻 404），记录保留，由 cron / 面板加载重试注销
            removed.revokedAt = removed.revokedAt || Date.now();
            removed.revokePending = true;
            await writeExtraSubs(env, list);
            return json({ ok: false, error: "设备注销失败，订阅已停用，稍后会自动重试注销" }, 502);
        }
        list.splice(idx, 1);
        if (!(await writeExtraSubs(env, list))) return json({ ok: false, error: "写入 KV 失败" }, 500);
        await appendAuditLog(env, "sub.revoke", "撤销附加订阅：" + removed.name + "（" + maskToken(removed.token) + "）", requestClientIp(request), ua);
        return json({ ok: true, removed: { token: removed.token, name: removed.name }, extras: list.map((it) => extraSubView(url, it)) });
    }
    // PATCH：改名 / 改失效时间 / 改 token（newToken，可任意组合）
    if (idx < 0) return json({ ok: false, error: "未找到该订阅" }, 404);
    const hasName = !!(payload && Object.prototype.hasOwnProperty.call(payload, "name") && payload.name !== undefined && payload.name !== null);
    const hasNewToken = !!(payload && Object.prototype.hasOwnProperty.call(payload, "newToken") && payload.newToken !== undefined && payload.newToken !== null && payload.newToken !== "");
    const hasTag = !!(payload && Object.prototype.hasOwnProperty.call(payload, "tag") && payload.tag !== undefined && payload.tag !== null);
    const hasNodeExclude = !!(payload && Object.prototype.hasOwnProperty.call(payload, "nodeExclude") && payload.nodeExclude !== undefined && payload.nodeExclude !== null);
    const exp = parseSubExpiry(payload, Date.now());
    if (!exp.ok) return json({ ok: false, error: exp.error }, 400);
    if (!hasName && !exp.provided && !hasNewToken && !hasTag && !hasNodeExclude) {
        return json({ ok: false, error: "没有可更新的字段（name、tag、nodeExclude、expiresAt 或 newToken）" }, 400);
    }
    let nextExclude = null;
    if (hasNodeExclude) {
        const parsed = parseSubNodeExclude(payload.nodeExclude);
        if (parsed.error) return json({ ok: false, error: parsed.error }, 400);
        nextExclude = parsed.exclude;
    }
    let nextToken = "";
    if (hasNewToken) {
        const norm = normalizeCustomSubToken(payload.newToken);
        if (norm.error) return json({ ok: false, error: norm.error }, 400);
        nextToken = norm.token;
        if (nextToken !== list[idx].token) {
            const conflict = await extraSubTokenConflict(env, list, nextToken, idx);
            if (conflict) return json({ ok: false, error: conflict }, 409);
        }
    }
    if (hasName) list[idx].name = normalizeSubName(payload.name);
    if (hasTag) list[idx].tag = normalizeSubTag(payload.tag);
    if (hasNodeExclude) list[idx].nodeExclude = nextExclude;
    if (hasNewToken) list[idx].token = nextToken;
    if (exp.provided) {
        list[idx].expiresAt = exp.expiresAt;
        const active = list[idx].expiresAt === 0 || list[idx].expiresAt > Date.now();
        const hasCreds = !!(list[idx].wg && list[idx].masque);
        if (active && (list[idx].revokedAt || !hasCreds || list[idx].revokePending)) {
            // 旧设备已注销（或老记录没有独立凭证）：重新注册一套独立凭证
            try {
                const creds = await registerSubCredentials();
                list[idx].wg = creds.wg;
                list[idx].masque = creds.masque;
                list[idx].revokedAt = 0;
                list[idx].revokePending = false;
            } catch (e) {
                return json({ ok: false, error: `续期后注册独立凭证失败：${errText(e)}` }, 502);
            }
        }
    }
    if (!(await writeExtraSubs(env, list))) return json({ ok: false, error: "写入 KV 失败" }, 500);
    await appendAuditLog(env, "sub.update", "修改附加订阅：" + list[idx].name + (list[idx].tag ? " [" + list[idx].tag + "]" : ""), requestClientIp(request), ua);
    return json({ ok: true, sub: extraSubView(url, list[idx]), extras: list.map((it) => extraSubView(url, it)) });
}
/* ==== NODE_OPTIONS_START ==== */
/* GET /api/nodes → { ok, exclude, categories, interval }；POST /api/nodes { exclude: [...] } → 写 KV。 */
async function handleNodeOptions(env, request, method) {
    if (method === "GET") {
        const opts = await loadNodeOptions(env);
        return json({ ok: true, exclude: opts.exclude, categories: NODE_CATEGORIES.slice(), interval: SUB_INTERVAL_DEFAULT_HOURS });
    }
    if (method === "POST") {
        let payload = null;
        try { payload = await request.json(); } catch { payload = null; }
        if (!payload || !Array.isArray(payload.exclude)) {
            return json({ ok: false, error: "请求体必须是 { exclude: [...] }" }, 400);
        }
        const bad = payload.exclude.find((x) => !NODE_CATEGORIES.includes(x));
        if (bad !== undefined) {
            return json({ ok: false, error: `未知的节点类型：${String(bad)}` }, 400);
        }
        const opts = normalizeNodeOptions(payload);
        if (!PROTOCOL_ORDER.some((p) => !opts.exclude.includes(p))) {
            return json({ ok: false, error: "至少保留一类 WARP 节点（AmneziaWG / MASQUE_H2 / MASQUE_H3）" }, 400);
        }
        if (!(await saveNodeOptions(env, opts))) {
            return json({ ok: false, error: "写入 KV 失败" }, 500);
        }
        return json({ ok: true, exclude: opts.exclude });
    }
    return json({ ok: false, error: "请用 GET 或 POST" }, 405);
}
/* ==== NODE_OPTIONS_END ==== */

/* ==== HIDDEN_ADMIN_END ==== */
