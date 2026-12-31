const Version = '1.0', Build = '2026-12-31 15:08:42';
/* =============================================================================
 * WARP订阅管理面板 — WARP -> mihomo 订阅生成（Cloudflare Workers / Pages 单文件后端）
 *
 * 设计要点
 *   1. 单文件自包含（ESM），零外部依赖：Worker 与 Pages 高级模式共用同一入口。
 *   2. 鉴权不落库明文密码：会话标记 = md5(ADMIN + host + ua)，
 *      登录时用常数时间比较 md5(输入密码 + host + ua)，命中即下发 HttpOnly Cookie。
 *   3. 订阅 token 与管理员会话标记解耦：/sub?token=... 只要 token 对就出配置，
 *      因此 token 可以单独重置（旧链接立即失效）。token 记录 auth:subToken 每次直读 KV、
 *      不进 KV 内存缓存，所以重置后其它 isolate 不会继续按旧值放行（见第 3.1 节）。
 *   4. 注册 WARP 凭证：注册入口在线优先、本地兜底（超时或校验失败回退本地），
 *      每轮注册前随机打乱当次入口顺序，先试第一个入口，失败就换另一个；
 *      入口内部再走版本降级链，全程 fetch 直连。
 *      入口地址属内部实现细节，任何错误文案、注释与日志都不得暴露。
 *
 * 环境绑定
 *   ADMIN            必需，管理员密码明文（一切鉴权的根基）
 *   KV               必需，KV 命名空间
 *   ADMIN_RAW_BASE   可选，管理页静态资源源地址
 *   KV_CACHE_TTL     可选，KV 内存缓存 TTL（单位：秒，默认 300 即 5 分钟，上限同样为 300）；
 *                    配置值超出上限会被截断为 300 秒；0 或负数关闭缓存，非法值回退默认，
 *                    读写全部直连 KV（见第 3.1 节）。缓存只覆盖 WARP 凭证
 *                    （warp:wg:v1 / warp:masque:v1）；订阅 token（auth:subToken）、
 *                    VPN Gate 库存（vpngate:pool:v2）与链式节点（chain:nodes:v1）任何情况下都直读 KV
 *
 * 路由
 *   GET  /                    登录页（反代 raw，失败返回 502 报错页提示检查/更换 ADMIN_RAW_BASE）
 *   POST /api/login           登录（失败计数为 isolate 级纯内存，不读不写 KV，见第 11.1 节）
 *   POST /api/logout          退出
 *   GET  /api/status          面板状态（自动创建订阅 token）
 *   GET  /api/subtoken        取当前订阅 token（明文）
 *   POST /api/subtoken/reset  重置订阅 token
 *   POST /api/reg             注册 WARP 凭证
 *   GET  /api/keys            导出完整凭证（含私钥，仅管理员）
 *   POST /api/check           验证一个链式代理（socks5 / http / https）的出口 IP 与可用性
 *   GET  /api/chain           列出全部链式落地节点
 *   POST /api/chain           添加链式落地节点（携带有效 verifyToken 免重复验证，否则一律由后端重新验证后写入 KV）
 *   DELETE /api/chain?id=...  删除指定 id 的链式落地节点
 *   GET  /sub?token=...       订阅配置（按 UA 分流：UA 含 shadowrocket 返回小火箭订阅，
 *                             其余返回 mihomo YAML；YAML 会附带 VPN Gate OpenVPN 落地节点，见第 8.2 节；
 *                             来源 IP 为 IPv6 时额外追加各协议 ipv6s 字段的补充节点（端口复用 ports），否则保持 IPv4 输出不变）
 *   GET  /stats               公开统计（免鉴权、不读 KV；别名 /api/stats）：实时拉取 admin/ips.json 后
 *                             输出 JSON `{"ok":true,"AmneziaWG":n,"MASQUE_H2":n,"MASQUE_H3":n,"total":n}`（详见 handleStats）
 *   GET  /admin               301 -> /admin/
 *   GET  /admin/*             反代管理页静态资源
 * ========================================================================== */

/* ------------------------------ 1. 常量 ------------------------------ */

const DEFAULT_RAW_BASE =
    "https://raw.githubusercontent.com/ybd156/WARP.yaml/refs/heads/main/admin";

// 本地兜底注册入口：路径前缀与 api.cloudflareclient.com 上的版本路径一一对应。
// 在线列表拉取成功且校验通过时优先使用在线入口；拉取失败 / 超时 / 校验不通过时回退到这里。
// 每次注册 API 调用前都会随机打乱当次入口顺序（见 regProxyOrder），
// 第一个入口失败就换下一个，起到分流与容错的作用。
// 注意：入口地址属内部实现细节，不得出现在响应文案、注释或日志里。
const REG_PROXIES = [
    "https://api-cloudflareclient-com.cmliussss.net",
    "https://api-cloudflareclient-com.cmliussss.com",
    "https://g-api-cloudflareclient-com.090227.xyz",
    "https://f-api-cloudflareclient-com.090227.xyz",
];

// 在线注册入口列表地址与拉取 / 缓存策略：
// 成功缓存 5 分钟，超时 4 秒，失败冷却 1 分钟；失败时一律回退本地 REG_PROXIES（不沿用旧在线缓存）。
const REG_PROXIES_ONLINE_URL = "https://raw.githubusercontent.com/cmliu/cmliu/refs/heads/main/json/warp-reg-proxies.json";
const REG_PROXIES_ONLINE_TIMEOUT_MS = 4000;
const REG_PROXIES_ONLINE_TTL_MS = 5 * 60 * 1000;
const REG_PROXIES_FAIL_COOLDOWN_MS = 60 * 1000;

// 注册端点降级链：path 与 ver（CF-Client-Version）必须严格对应，否则直接被拒。
// 每个注册入口内部按此顺序依次尝试，一个入口的全部版本都失败后才换下一个入口。
const REG_ENDPOINTS = [
    { path: "/v0a4471", ver: "a-6.35-4471", ua: "WARP for Android" },
    { path: "/v0a2158", ver: "a-6.11-2223", ua: "okhttp/3.12.1" },
    { path: "/v0a1922", ver: "a-6.10-1922", ua: "okhttp/3.12.1" },
    { path: "/v0i1909051800", ver: "a-6.5-1909", ua: "okhttp/3.12.1" },
];

// 边缘（peer）侧的固定常量
const EDGE_SNI = "consumer-masque.cloudflareclient.com";
const EDGE_URI = "https://cloudflareaccess.com";
const WG_SERVER_PUBLIC_KEY = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
// 边缘 pinning 公钥（PKIX DER -> base64）。PATCH 响应会给出，这里只作兜底。
const EDGE_PUBLIC_KEY_FALLBACK =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEIaU7MToJm9NKp8YfGxR6r+/h4mcG7SxI8tsW8OR1A5tv/zCzVbCRRh2t87/kxnP6lAy0lkr7qYwu+ox+k3dr6w==";

// KV 键名（全项目统一，勿改）
const KV_WG = "warp:wg:v1";
const KV_MASQUE = "warp:masque:v1";
const KV_SUB_TOKEN = "auth:subToken";
// 订阅 token 记录 {token, ts}：故意不进 KV 内存缓存，每次直读（重置后旧 token 立刻失效，见第 3.1 节）。
// 注：登录失败计数不再落 KV，改为 isolate 级内存 Map（第 11.1 节 LOGIN_FAIL_STORE）。
// 旧版本曾写入的登录失败计数 KV 键已废弃，本版本对它不再有任何读 / 写 / 删操作。
// VPN Gate 落地节点库存快照：{at, nodes}（详见第 8.2 节）。每次 YAML /sub 先直读它，
// 上游成功后立刻用最新版（≤24 个）原样覆写，不设过期；上游失败保持原样。
// v2：KV 键沿用 v2；节点展示名升级为「<国旗> <中文国名>-<住宅/机房>-<n>」（国旗与国名间有一个空格，如 🇯🇵 日本-住宅-1），
// 旧 key（VPNGate-CC-n 命名）不再读取；v2 库存里的旧名（JP住宅-1）读入时自动迁移成新展示名
const KV_VPNGATE = "vpngate:pool:v3";
// 链式落地节点列表（手工添加 / CM 代理池添加），JSON 数组，元素结构见第 12 节；
// 每次读取都直读 KV（不进 KV 内存缓存），写入后立即生效。
const KV_CHAIN = "chain:nodes:v1";

const COOKIE_NAME = "warp_auth";
const COOKIE_MAX_AGE = 2592000;          // 30 天
const LOGIN_FAIL_LIMIT = 5;              // 同一 IP 连续失败上限（isolate 级内存计数，见第 11.1 节）
const LOGIN_FAIL_TTL = 600;              // 失败计数窗口（秒，滑动：每次失败后重算 expireAt）
const LOGIN_FAIL_STORE_MAX = 4096;       // 内存计数条目上限，防伪造 CF-Connecting-IP 打爆内存

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const TEXT_HEADERS = { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" };
const HTML_HEADERS = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" };
// 已登录访问登录页时直接跳转面板。跳转结果取决于请求方是否持有有效会话，
// 必须 no-store，避免被浏览器 / CDN 缓存后误发给未登录用户（或让已登录用户卡在登录页）。
const LOGIN_REDIRECT_HEADERS = { location: "/admin/", "cache-control": "no-store" };

const te = new TextEncoder();

/* ------------------------------ 2. MD5 ------------------------------ */
/* Workers 无内置 MD5，这里实现标准 RFC 1321。仅用于派发会话标记与订阅 token，
 * 不承载密码学强度需求（真正保护的是 HttpOnly Cookie 与 ADMIN 明文）。 */

const MD5_S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const MD5_K = [
    0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee,
    0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
    0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be,
    0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
    0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa,
    0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
    0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed,
    0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
    0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c,
    0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
    0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05,
    0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
    0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039,
    0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
    0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1,
    0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
];

/** 32 位字按小端序输出 8 位十六进制。 */
function hexLE(v) {
    let out = "";
    for (let i = 0; i < 4; i++) out += ((v >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
    return out;
}

/**
 * 计算字符串（UTF-8 编码）的 MD5，返回 32 位小写十六进制。
 * @param {unknown} input 任意值，内部转字符串
 * @returns {string}
 */
function md5(input) {
    const bytes = te.encode(String(input === null || input === undefined ? "" : input));
    const len = bytes.length;
    // 填充后长度：len + 1 + pad + 8，向上取 64 的整数倍
    const total = ((len + 8) >> 6) * 64 + 64;
    const buf = new Uint8Array(total);
    buf.set(bytes, 0);
    buf[len] = 0x80;
    const view = new DataView(buf.buffer);
    const bits = len * 8;
    view.setUint32(total - 8, bits >>> 0, true);
    view.setUint32(total - 4, Math.floor(bits / 4294967296), true);

    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const M = new Uint32Array(16);
    for (let off = 0; off < total; off += 64) {
        for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);
        let A = a0, B = b0, C = c0, D = d0;
        for (let i = 0; i < 64; i++) {
            let F, g;
            if (i < 16) { F = (B & C) | (~B & D); g = i; }
            else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
            else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
            else { F = C ^ (B | ~D); g = (7 * i) % 16; }
            F = (F + A + MD5_K[i] + M[g]) >>> 0;
            A = D; D = C; C = B;
            const s = MD5_S[i];
            B = (B + (((F << s) | (F >>> (32 - s))) >>> 0)) >>> 0;
        }
        a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return hexLE(a0) + hexLE(b0) + hexLE(c0) + hexLE(d0);
}

/* ------------------------------ 3. 小工具 ------------------------------ */

/**
 * 字节数组 → 标准 Base64（非 URL-safe）。
 * 用分块的 String.fromCharCode 而不是 `...u8` 展开：整份订阅正文可达数十 KB，
 * 一次性展开参数会触碰引擎的参数个数 / 调用栈上限。
 * @param {Uint8Array} u8 字节数组
 * @returns {string} Base64 文本
 */
const b64 = (u8) => {
    const CHUNK = 0x8000;
    let bin = "";
    for (let i = 0; i < u8.length; i += CHUNK) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + CHUNK));
    }
    return btoa(bin);
};
const ub64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

function json(data, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}
function text(body, status = 200) {
    return new Response(body, { status, headers: TEXT_HEADERS });
}
/** 订阅类 404：不返回任何提示，避免暴露凭证状态。 */
function subNotFound() {
    return new Response("Not Found", { status: 404, headers: TEXT_HEADERS });
}

function rawBase(env) {
    const v = env && typeof env.ADMIN_RAW_BASE === "string" ? env.ADMIN_RAW_BASE.trim() : "";
    return (v || DEFAULT_RAW_BASE).replace(/\/+$/, "");
}

/** 常数时间字符串比较：逐字符异或累加，不提前返回。 */
function safeEqual(a, b) {
    const x = String(a === null || a === undefined ? "" : a);
    const y = String(b === null || b === undefined ? "" : b);
    const n = Math.max(x.length, y.length);
    let diff = x.length ^ y.length;
    for (let i = 0; i < n; i++) {
        diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
    }
    return diff === 0;
}

/* ------------------------- 3.1 KV 内存缓存层 -------------------------
 *
 * 背景：KV 的每日读额度很紧（免费额度一天 10 万次读）。管理面板打开一轮（/api/status、
 * /api/keys、/api/subtoken）与每次 /sub 拉订阅都要读凭证类键（warp:wg:v1、warp:masque:v1
 * 各 1 次），模板被大量拉取时额度先被读请求耗尽。因此在这里建一层模块级内存缓存，把热路径
 * 的凭证类 KV 读降到「每个 isolate 生命周期内基本每类数据各一次」。
 *
 * 故意不进本缓存、每次直读 KV 的键（每请求各 1 次 get，不受 TTL 影响）：
 *   - auth:subToken（订阅 token 记录）：/api/status、/api/subtoken、/sub 每次都直读。
 *     重置链接必须跨 isolate 尽快生效——缓存 300s 会让别的实例继续接受旧 token。
 *   - vpngate:pool:v2（VPN Gate 落地节点库存）：每次 YAML /sub 都要读真实库存并在上游
 *     成功后立刻覆写（详见下文「不进白名单的键」）。
 *   - 登录失败计数：根本不在 KV 里，是 isolate 级纯内存 Map（见第 11.1 节）。
 *
 * 设计
 *   - 隔离：缓存以 env.KV 绑定对象为键（WeakMap）。不同绑定 / 不同测试 mock 之间绝不串
 *     数据；绑定对象本身被回收时整份缓存随之消失。
 *   - 内容：KV 里存的解析后的 JSON 对象，只有 WARP 凭证两个键——warp:wg:v1（AmneziaWG）
 *     与 warp:masque:v1（MASQUE）。命中时不再调用 env.KV.get。
 *   - TTL：默认 KV_CACHE_TTL_MS（300s，即 5 分钟），可用环境变量 env.KV_CACHE_TTL（单位：秒）
 *     覆盖；非法值回退默认，0 或负数彻底关闭缓存（全部读写直连 KV，行为与改动前等价）。
 *     默认值与硬上限相同（KV_CACHE_TTL_MAX_MS = 300s）：配置值超过上限一律截断为 300s，
 *     无法把缓存 TTL 调到 5 分钟以上。TTL 是凭证缓存的跨 isolate 最终一致上限：别的实例
 *     重新初始化覆盖 wg / masque 凭证后，本实例最多在一个 TTL 内仍按旧值服务
 *     （订阅 token 重置不走缓存，改完直读即刻生效，见上）。过期后惰性回源。
 *   - 写穿透：kvPutJson 成功写入后立刻刷新缓存（expireAt = now + TTL）。注册 / 重新初始化
 *     写入 wg、masque 凭证之后，同实例下一次读一定是最新值。写 auth:subToken、
 *     vpngate:pool:v2 不在白名单，没有写穿透可言：后续读一律直读 KV，天然拿到刚写入的新值。
 *   - 并发去重：同一 key 同一时刻只发一次 env.KV.get，并发调用方共享同一个 in-flight
 *     Promise；Promise 结束（成功或失败）立即摘掉记录，临时失败不会被固化。
 *   - 失败不缓存：KV 返回空 / JSON 损坏时只去重不写缓存，避免初始化完成后长期读到空值。
 *   - 对象防污染：缓存本体只在内部持有，进出都做一次浅拷贝（cloneKvCachedValue），调用方
 *     原地改对象不会污染缓存；嵌套结构（元素对象，以及带 nodes 数组时只额外复制一层数组）
 *     按只读约定共享。
 *   - 不进白名单的键（一律直连 KV）有两类：
 *     1) auth:subToken：订阅 token 的安全撤销语义要求「重置即生效」。本缓存是 isolate 级、
 *        默认 5 分钟，一旦缓存它，别处 /api/subtoken/reset 之后本实例仍会用旧 token 放行
 *        /sub 最长 300s。因此 readSubTokenRecord / readSubToken 显式走 kvReadJsonDirect，
 *        每请求 1 次 get（/api/status、/api/subtoken、/sub 各 1 次）。
 *     2) vpngate:pool:v2（VPN Gate 落地节点库存）：每次 YAML /sub 都要读「真实库存」——
 *        上游成功要立即用最新版覆写它，上游失败要靠它兜底；一旦被 isolate 内存缓存 5 分钟，
 *        同实例会拿旧库存覆盖新写的池 / 看不到别处写入的库存。因此该键的 kvJson / kvPutJson
 *        一律直连 KV（每请求 1 次 get、上游成功时 1 次 put）。
 *   - 安全状态不进本缓存：登录防爆破计数早已不落 KV，现在是 isolate 级纯内存 Map
 *     （LOGIN_FAIL_STORE，按 IP 计数、10 分钟滑动 TTL、带容量上限，详见第 11.1 节），
 *     全程不读不写 KV，也不经过本缓存层。其语义是「单 isolate 尽力限流」：跨 isolate
 *     不同步、实例重启后计数重置；安全底线仍然是足够强的 ADMIN 密码。
 *
 * 为什么不用 wrangler.toml 声明 KV_CACHE_TTL：wrangler.toml 已开 keep_vars = true，
 * 在 Cloudflare 面板（Workers / Pages 的环境变量）里直接加这个变量即可，无需改配置。
 * ------------------------------------------------------------------------- */

/**
 * 走内存缓存的 KV 键白名单：仅 WARP 凭证（warp:wg:v1 / warp:masque:v1）。
 * 订阅 token（auth:subToken）、VPN Gate 库存（vpngate:pool:v2）与安全状态都不在其中，
 * 登录失败计数根本不落 KV——理由见第 3.1 节。
 */
const KV_CACHE_KEYS = new Set([KV_WG, KV_MASQUE]);
/** 默认缓存 TTL（毫秒，5 分钟）：也是默认值与上限，同时是凭证缓存的跨 isolate 最终一致最大延迟。 */
const KV_CACHE_TTL_MS = 300000;
/** 缓存 TTL 硬上限（毫秒，5 分钟）：env.KV_CACHE_TTL 超过它时一律截断到该值。 */
const KV_CACHE_TTL_MAX_MS = 300000;

/**
 * env.KV 对象 -> { map: Map<key, {value, expireAt}>, version: number }。
 * version 在写穿透与 clearKvCache 时递增：正在进行的读只要发现版本变了就不回写缓存，
 * 避免「读旧值」的并发请求把刚写入的新值盖回去。
 */
const KV_CACHE_STORE = new WeakMap();
/** env.KV 对象 -> Map<key, Promise>：同一 key 的并发读共享一个 in-flight Promise。 */
const KV_CACHE_INFLIGHT = new WeakMap();

/** 能否作为 WeakMap 键（正常是 KV 命名空间绑定对象，测试里可能是普通对象）。 */
function isKvCacheHost(v) {
    return !!v && (typeof v === "object" || typeof v === "function");
}

/**
 * 解析缓存 TTL（毫秒）。env.KV_CACHE_TTL 单位为秒；缺失 / 非法值回退默认（300s）；
 * 0 或负数返回 0 表示关闭缓存；正值超过上限（300s）时截断为 KV_CACHE_TTL_MAX_MS。
 * 例：60 → 60000，300 → 300000，600 → 300000（截断），0.05 → 50，0 / -1 → 0。
 * @param {object|null|undefined} env Worker 环境
 * @returns {number} 毫秒；返回 0 表示缓存关闭，最大不超过 KV_CACHE_TTL_MAX_MS
 */
function kvCacheTtlMs(env) {
    const raw = env ? env.KV_CACHE_TTL : undefined;
    if (typeof raw === "number") {
        if (!Number.isFinite(raw)) return KV_CACHE_TTL_MS;
        return raw > 0 ? Math.min(raw * 1000, KV_CACHE_TTL_MAX_MS) : 0;
    }
    if (typeof raw === "string") {
        const s = raw.trim();
        if (!s) return KV_CACHE_TTL_MS;
        const n = Number(s);
        if (!Number.isFinite(n)) return KV_CACHE_TTL_MS;
        return n > 0 ? Math.min(n * 1000, KV_CACHE_TTL_MAX_MS) : 0;
    }
    // undefined / null / 布尔等其它类型：按未配置处理
    return KV_CACHE_TTL_MS;
}

/** 该 key 是否在缓存白名单内。 */
function isKvCacheKey(key) {
    return KV_CACHE_KEYS.has(String(key));
}

/** 取（或懒建）某个 KV 绑定上的缓存容器。 */
function kvCacheHolder(kv) {
    let holder = KV_CACHE_STORE.get(kv);
    if (!holder) {
        holder = { map: new Map(), version: 0 };
        KV_CACHE_STORE.set(kv, holder);
    }
    return holder;
}

/** 取（或懒建）某个 KV 绑定上的 in-flight 去重表。 */
function kvInflightOf(kv) {
    let table = KV_CACHE_INFLIGHT.get(kv);
    if (!table) {
        table = new Map();
        KV_CACHE_INFLIGHT.set(kv, table);
    }
    return table;
}

/**
 * 缓存值浅拷贝：返回副本而不是缓存本体，防止调用方原地改对象污染缓存。
 * 带 nodes 数组的对象额外复制一层 nodes 数组（元素对象按只读约定共享）。
 * @param {object|null} value 缓存中的对象
 * @returns {object|null} 浅拷贝
 */
function cloneKvCachedValue(value) {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.slice();
    const copy = { ...value };
    if (Array.isArray(copy.nodes)) copy.nodes = copy.nodes.slice();
    return copy;
}

/**
 * 直读 KV 并解析 JSON（不走缓存的唯一实现；env.KV.get 抛错则向上抛）。
 * 空值 / 非对象 / JSON 损坏统一返回 null。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @returns {Promise<object|null>}
 */
async function kvReadJsonDirect(env, key) {
    const raw = await env.KV.get(key);
    if (!raw) return null;
    try {
        const obj = JSON.parse(raw);
        return obj && typeof obj === "object" ? obj : null;
    } catch {
        return null;
    }
}

/**
 * 读 KV JSON（内存缓存 + 并发去重）。命中未过期直接返回副本，不发 kv.get；
 * 未命中时同一 key 只发一次 kv.get，并发调用方共享同一个 Promise。
 * KV 抛错时向上抛（与 readSubTokenRecord / readSubToken 的直读语义一致，
 * 需要吞掉错误的调用方自己 try/catch，见 kvJson）。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @returns {Promise<object|null>} 解析后的对象副本；缺失 / 损坏为 null
 */
async function kvGetJsonCached(env, key) {
    const kv = env && env.KV;
    const ttlMs = kvCacheTtlMs(env);
    // 旁路：缓存关闭（KV_CACHE_TTL<=0）、非白名单键、KV 绑定不可用 → 直连 KV
    if (ttlMs <= 0 || !isKvCacheKey(key) || !isKvCacheHost(kv)) {
        return cloneKvCachedValue(await kvReadJsonDirect(env, key));
    }

    const holder = kvCacheHolder(kv);
    const hit = holder.map.get(key);
    if (hit && hit.expireAt > Date.now()) return cloneKvCachedValue(hit.value);

    const inflight = kvInflightOf(kv);
    const pending = inflight.get(key);
    if (pending) return cloneKvCachedValue(await pending);

    const versionAtStart = holder.version;
    const task = (async () => {
        const value = await kvReadJsonDirect(env, key);
        // 只回填「读到对象」且期间没被写入 / 清理过的结果
        if (value !== null && holder.version === versionAtStart) {
            const ttl = kvCacheTtlMs(env);
            if (ttl > 0) holder.map.set(key, { value, expireAt: Date.now() + ttl });
        }
        return value;
    })();
    inflight.set(key, task);
    try {
        return cloneKvCachedValue(await task);
    } finally {
        // 无论成功失败都摘掉 in-flight 记录，避免一次临时失败被永久固化
        if (inflight.get(key) === task) inflight.delete(key);
    }
}

/**
 * 写穿透：KV 写成功后同步刷新内存缓存（只对白名单 key、且值确实是对象时生效）。
 * 同时递增 version，让还在飞行的旧读请求放弃回写缓存。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @param {object} value 刚写入的值
 * @returns {void}
 */
function kvCacheWriteThrough(env, key, value) {
    const kv = env && env.KV;
    const ttlMs = kvCacheTtlMs(env);
    if (ttlMs <= 0 || !isKvCacheKey(key) || !isKvCacheHost(kv)) return;
    if (!value || typeof value !== "object") return;   // 与读路径一致：只缓存对象形态
    const holder = kvCacheHolder(kv);
    holder.map.set(key, { value: cloneKvCachedValue(value), expireAt: Date.now() + ttlMs });
    holder.version += 1;
}

/**
 * 清空 KV 内存缓存（强制回源），供自检 / 测试复用。
 * 同时递增版本号并摘掉 in-flight 记录：正在进行中的读不会再把旧值写回缓存。
 * @param {object} kv KV 绑定对象（即 env.KV）；不可用作键时无效果
 * @param {string} [key] 指定键；省略则清空该绑定上的全部键
 * @returns {void}
 */
function clearKvCache(kv, key) {
    if (!isKvCacheHost(kv)) return;
    const holder = KV_CACHE_STORE.get(kv);
    const inflight = KV_CACHE_INFLIGHT.get(kv);
    const all = key === undefined || key === null || key === "";
    if (holder) {
        if (all) holder.map.clear();
        else holder.map.delete(String(key));
        holder.version += 1;
    }
    if (inflight) {
        if (all) inflight.clear();
        else inflight.delete(String(key));
    }
}

/**
 * 读 KV JSON（走内存缓存，见第 3.1 节；不在白名单的键如 auth:subToken、vpngate:pool:v2 直连 KV）。
 * 缺失 / 值损坏 / KV 抛错一律返回 null。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @returns {Promise<object|null>} 解析结果副本
 */
async function kvJson(env, key) {
    try {
        return await kvGetJsonCached(env, key);
    } catch {
        return null;
    }
}

/**
 * 写 KV JSON；写成功后写穿透刷新内存缓存（见第 3.1 节；不在白名单的键如 auth:subToken、
 * vpngate:pool:v2 不写缓存）。
 * @param {object} env Worker 环境
 * @param {string} key KV 键
 * @param {object} value 待写入对象
 * @param {object} [options] KV put 选项（如 expirationTtl）
 * @returns {Promise<boolean>} 是否写入成功
 */
async function kvPutJson(env, key, value, options) {
    try {
        await env.KV.put(key, JSON.stringify(value), options);
    } catch {
        return false;
    }
    kvCacheWriteThrough(env, key, value);
    return true;
}

function errText(e) {
    if (!e) return "未知错误";
    const msg = e && e.message ? e.message : String(e);
    return msg.length > 200 ? msg.slice(0, 200) + "..." : msg;
}

/* ------------------------------ 4. 鉴权 ------------------------------ */

/** 请求维度指纹宿主：hostname 不含端口与协议，ua 缺省为空串。 */
function requestHost(request) {
    try {
        return new URL(request.url).hostname;
    } catch {
        return "";
    }
}
function requestUa(request) {
    return request.headers.get("user-agent") || "";
}

/** 会话标记 AUTH_KEY = md5(ADMIN + host + ua)。 */
function authKey(env, host, ua) {
    return md5(String(env.ADMIN) + host + ua);
}

function readCookie(request, name) {
    const raw = request.headers.get("cookie") || "";
    if (!raw) return "";
    const parts = raw.split(";");
    for (const part of parts) {
        const item = part.trim();
        if (!item) continue;
        const eq = item.indexOf("=");
        if (eq < 0) continue;
        if (item.slice(0, eq).trim() === name) return item.slice(eq + 1).trim();
    }
    return "";
}

/**
 * 校验会话：Cookie -> X-Auth-Key -> Authorization: Bearer 依次尝试。
 * @returns {boolean}
 */
function requireAuth(request, env, host, ua) {
    if (!env || !env.ADMIN) return false;
    const expect = authKey(env, host === undefined ? requestHost(request) : host,
        ua === undefined ? requestUa(request) : ua);
    const candidates = [];
    const cookie = readCookie(request, COOKIE_NAME);
    if (cookie) candidates.push(cookie);
    const header = request.headers.get("x-auth-key");
    if (header) candidates.push(header.trim());
    const authz = request.headers.get("authorization") || "";
    const m = authz.match(/^Bearer\s+(.+)$/i);
    if (m) candidates.push(m[1].trim());
    for (const c of candidates) {
        if (safeEqual(c, expect)) return true;
    }
    return false;
}

function sessionCookie(value, maxAge) {
    return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

/* ------------------------------ 5. 订阅 token ------------------------------ */

function newSubToken(env, host, ua) {
    // 严格规则：md5(md5(ADMIN + host + ua) + String(Date.now()))
    return deriveSubToken(env, host, ua, Date.now());
}

/** 按规则在指定毫秒时间戳上计算 token（可复算，不使用随机数）。 */
function deriveSubToken(env, host, ua, ts) {
    return md5(md5(String(env.ADMIN) + host + ua) + String(ts));
}

/**
 * 生成"保证与上一条记录不同"的 token，并返回 { token, ts }。
 * 同一毫秒内连续重置会算出相同的 time-based 值，故时间戳取 max(now, 旧 ts + 1)，
 * 沿时间轴确定性递推（不引入随机数，保持 md5(派生键 + 时间戳) 的可复算性）；
 * 若仍有碰撞（理论上的 md5 碰撞），继续递推，最多再尝试 5 次。
 */
function uniqueSubToken(env, host, ua, previous) {
    const prevTs = previous && Number.isFinite(previous.ts) && previous.ts > 0 ? previous.ts : 0;
    const prevToken = previous && typeof previous.token === "string" ? previous.token : "";
    let ts = Math.max(Date.now(), prevTs + 1);
    let token = deriveSubToken(env, host, ua, ts);
    for (let i = 0; i < 5 && prevToken && token === prevToken; i++) {
        ts += 1;
        token = deriveSubToken(env, host, ua, ts);
    }
    return { token, ts };
}

/**
 * 读取订阅 token 记录（含时间戳）；缺失或损坏时返回 { token: "", ts: 0 }。
 *
 * 显式直读 KV（kvReadJsonDirect），不经过任何内存缓存 / in-flight 缓存：
 * 重置链接必须跨 isolate 尽快生效，仅缓存 300s 会让别的实例继续放行旧 token。
 * env.KV.get 抛错则向上抛（由路由顶层 catch 统一转成 500 内部错误，与改动前一致）。
 * @param {object} env Worker 环境
 * @returns {Promise<{token: string, ts: number}>}
 */
async function readSubTokenRecord(env) {
    const obj = await kvReadJsonDirect(env, KV_SUB_TOKEN);
    if (!obj) return { token: "", ts: 0 };
    const token = typeof obj.token === "string" ? obj.token : "";
    const ts = Number.isFinite(obj.ts) ? obj.ts : 0;
    return { token, ts };
}

/** 读取订阅 token；缺失（或值损坏）时按规则生成并写入 KV（幂等）。 */
async function ensureSubToken(env, host, ua) {
    const previous = await readSubTokenRecord(env);
    if (previous.token) return previous.token;
    const next = uniqueSubToken(env, host, ua, previous);
    await kvPutJson(env, KV_SUB_TOKEN, next);
    return next.token;
}

/**
 * 读取订阅 token 明文（/sub 鉴权用）；缺失 / 损坏返回空串。
 *
 * 同 readSubTokenRecord：显式直读 KV，不走 KV 内存缓存——重置后旧 token 必须立刻失效，
 * 不能被本 isolate 的 300s 缓存继续接受。env.KV.get 抛错向上抛（顶层 catch 转 500）。
 * @param {object} env Worker 环境
 * @returns {Promise<string>}
 */
async function readSubToken(env) {
    const obj = await kvReadJsonDirect(env, KV_SUB_TOKEN);
    if (!obj) return "";
    return typeof obj.token === "string" ? obj.token : "";
}

function maskToken(token) {
    const t = String(token || "");
    if (t.length <= 12) return t;
    return `${t.slice(0, 8)}...${t.slice(-4)}`;
}
function maskId(id) {
    const t = String(id || "");
    if (!t) return "";
    return t.length <= 8 ? t : `${t.slice(0, 8)}...`;
}

/* ============================================================================
 * 6. X25519 / P-256 密钥对
 * ========================================================================== */

const P25519 = (2n ** 255n) - 19n;
const A24 = 121665n;
const md = (a, m = P25519) => { const r = a % m; return r < 0n ? r + m : r; };
const pw = (b, e, m = P25519) => {
    let r = 1n;
    let base = md(b, m);
    let exp = e;
    while (exp > 0n) {
        if (exp & 1n) r = md(r * base, m);
        base = md(base * base, m);
        exp >>= 1n;
    }
    return r;
};
const b2n = (b) => {
    let r = 0n;
    for (let i = b.length - 1; i >= 0; i--) r = (r << 8n) | BigInt(b[i]);
    return r;
};
const n2b = (n, len) => {
    const o = new Uint8Array(len);
    let v = n;
    for (let i = 0; i < len; i++) { o[i] = Number(v & 0xffn); v >>= 8n; }
    return o;
};

function x25519(scalar, base = 9n) {
    const k = Uint8Array.from(scalar);
    k[0] &= 248;
    k[31] &= 127;
    k[31] |= 64;                       // WireGuard/X25519 标准 clamp
    const K = b2n(k);
    let x2 = 1n, z2 = 0n, x3 = base, z3 = 1n, swap = 0n;
    for (let t = 254; t >= 0; t--) {
        const kt = (K >> BigInt(t)) & 1n;
        swap ^= kt;
        if (swap) {
            const tx = x2; x2 = x3; x3 = tx;
            const tz = z2; z2 = z3; z3 = tz;
        }
        swap = kt;
        const A = md(x2 + z2);
        const AA = md(A * A);
        const Bv = md(x2 - z2);
        const BB = md(Bv * Bv);
        const E = md(AA - BB);
        const Cv = md(x3 + z3);
        const D = md(x3 - z3);
        const DA = md(D * A);
        const CB = md(Cv * Bv);
        x3 = md((DA + CB) * (DA + CB));
        z3 = md(base * md((DA - CB) * (DA - CB)));
        x2 = md(AA * BB);
        z2 = md(E * md(AA + A24 * E));
    }
    if (swap) {
        const tx = x2; x2 = x3; x3 = tx;
        const tz = z2; z2 = z3; z3 = tz;
    }
    return n2b(md(x2 * pw(z2, P25519 - 2n)), 32);
}

function newWgKeyPair() {
    const seed = new Uint8Array(32);
    crypto.getRandomValues(seed);
    return { privateKey: b64(seed), publicKey: b64(x25519(seed)) };
}

// SEC1 ECPrivateKey = 30 77 | 02 01 01 | 04 20 <seed32> | a0 0a <OID> | a1 44 03 42 00 <point65>
function buildSec1(seed32, point65) {
    return new Uint8Array([
        0x30, 0x77, 0x02, 0x01, 0x01, 0x04, 0x20, ...seed32,
        0xa0, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
        0xa1, 0x44, 0x03, 0x42, 0x00, ...point65,
    ]);
}

async function newMasqueKeyPair() {
    const kp = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]));
    const spki = new Uint8Array(/** @type {ArrayBuffer} */ (await crypto.subtle.exportKey("spki", kp.publicKey))); // 91B PKIX
    const jwk = /** @type {{ d: string }} */ (await crypto.subtle.exportKey("jwk", kp.privateKey));                  // d = 32B base64url
    const seed = b64url(jwk.d);
    const point65 = spki.slice(spki.length - 65);                                     // 04 || X || Y
    return { sec1B64: b64(buildSec1(seed, point65)), spkiB64: b64(spki) };
}

function assertWgPrivateKey(k) {
    let n = -1;
    try { n = ub64(k).length; } catch { /* 非法 base64 */ }
    if (n !== 32) {
        throw new Error(`WG private-key 必须是 32 字节 base64，当前 ${n < 0 ? "不是合法 base64" : n + " 字节"}`
            + (n === 121 ? "（这是 MASQUE 的 P-256 SEC1 私钥，二者不通用）" : ""));
    }
}

function pemToB64Der(pem) {
    if (!pem) return "";
    if (!pem.includes("-----")) return pem.replace(/\s+/g, "");
    return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

/* ============================================================================
 * 7. 注册 WARP 凭证
 * ========================================================================== */

class RegError extends Error {
    constructor(code, message) {
        super(message);
        this.name = "RegError";
        this.code = code;
    }
}

/** 第一步请求体：warp_enabled 必须写在 POST 里，否则隧道无出口流量。 */
const 第一步请求体 = (wgPub) => ({
    key: wgPub,
    install_id: "",
    fcm_token: "",
    tos: new Date().toISOString(),
    model: "PC",
    serial_number: [...crypto.getRandomValues(new Uint8Array(8))]
        .map((b) => b.toString(16).padStart(2, "0")).join(""),
    key_type: "curve25519",
    tunnel_type: "wireguard",
    locale: "en_US",
    warp_enabled: true,
});

function isRateLimited(status, bodyText) {
    return status === 429 || /error code:\s*1015/i.test(bodyText || "");
}

// 在线入口缓存状态（isolate 级内存）：初始值安全，模块顶层不发起任何请求。
let regProxiesOnlineCache = null;       // { list: string[], expiresAt: number } | null
let regProxiesOnlineInflight = null;    // Promise<string[]> | null：单飞去重，保证 resolve 为可用数组
let regProxiesOnlineRetryAfter = 0;     // 失败冷却截止时间戳（ms）

/**
 * 严格校验并归一化在线注册入口数组。
 * 规则：必须是非空数组；每项为字符串且可解析为 http:/https: URL（不含 query/hash）；
 * 去首尾空白、去末尾 `/`、去重；任一元素非法或结果为空即整组判无效，返回 []。
 * @param {unknown} raw 上游 JSON 解析结果
 * @returns {string[]} 归一化后的合法 base 列表，或 [] 表示无效
 */
function normalizeRegProxyList(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out = [];
    for (const item of raw) {
        if (typeof item !== "string") return [];
        const s = item.trim();
        if (!s) return [];
        let u = null;
        try {
            u = new URL(s);
        } catch {
            return [];
        }
        if (u.protocol !== "http:" && u.protocol !== "https:") return [];
        if (!u.hostname || u.search || u.hash || u.username || u.password) return [];
        const base = s.replace(/\/+$/, "");
        if (!base) return [];
        if (!out.includes(base)) out.push(base);
    }
    return out.length > 0 ? out : [];
}

/**
 * 拉取在线注册入口列表（HTTP GET + AbortController 超时）。
 * 任何异常 / 超时 / 非 2xx / JSON 解析失败 / 校验失败都返回 null，绝不向外抛错，也不写日志。
 * @returns {Promise<string[]|null>} 合法非空列表，或 null 表示本次拉取失败
 */
async function fetchOnlineRegProxies() {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* 忽略 */ }
    }, REG_PROXIES_ONLINE_TIMEOUT_MS);
    try {
        const res = await fetch(REG_PROXIES_ONLINE_URL, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        const list = normalizeRegProxyList(data);
        return list.length > 0 ? list : null;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 获取本轮注册可用的候选入口（在线优先、本地兜底）。
 * - 成功缓存 TTL 内直接复用，不重复请求；
 * - 缓存过期或未命中时单飞拉取（并发共享同一个 Promise）；
 * - 拉取失败（含过期刷新失败）立即回退本地 REG_PROXIES，不沿用旧在线缓存，并进入失败冷却；
 * - 冷却期内直接返回本地 REG_PROXIES，不访问上游。
 * @returns {Promise<string[]>} 入口 base 数组副本
 */
async function loadRegProxies() {
    const now = Date.now();
    if (regProxiesOnlineCache && regProxiesOnlineCache.expiresAt > now) {
        return regProxiesOnlineCache.list.slice();
    }
    if (regProxiesOnlineInflight) return regProxiesOnlineInflight;
    if (regProxiesOnlineRetryAfter > now) return REG_PROXIES.slice();

    regProxiesOnlineInflight = (async () => {
        const list = await fetchOnlineRegProxies();
        const doneAt = Date.now();
        if (list && list.length > 0) {
            regProxiesOnlineCache = { list, expiresAt: doneAt + REG_PROXIES_ONLINE_TTL_MS };
            return list.slice();
        }
        regProxiesOnlineCache = null;
        regProxiesOnlineRetryAfter = doneAt + REG_PROXIES_FAIL_COOLDOWN_MS;
        return REG_PROXIES.slice();
    })().catch(() => REG_PROXIES.slice()).finally(() => {
        regProxiesOnlineInflight = null;
    });
    return regProxiesOnlineInflight;
}

/**
 * 打乱注册入口的尝试顺序（Fisher-Yates，随机源用 crypto.getRandomValues）。
 * 每次注册 API 调用前都调用一次，避免请求总是先落在同一个入口上。
 * @param {string[]} [sources] 候选入口数组，默认本地 REG_PROXIES
 * @returns {string[]} 入口 base 地址数组（新数组，不改动传入数组与 REG_PROXIES）
 */
function regProxyOrder(sources = REG_PROXIES) {
    const out = sources.slice();
    const rand = crypto.getRandomValues(new Uint32Array(out.length));
    for (let i = out.length - 1; i > 0; i--) {
        const j = rand[i] % (i + 1);
        const t = out[i];
        out[i] = out[j];
        out[j] = t;
    }
    return out;
}

/**
 * 完成一次 WARP API 调用（fetch 直连注册入口）。
 * 尝试顺序：每轮注册先获取有效入口列表（在线优先、本地兜底）并随机打乱
 * -> 入口内按 REG_ENDPOINTS 版本降级链依次尝试
 * -> 一个入口全部失败后换另一个入口 -> 全部失败则抛 RegError。
 *
 * 失败时只抛出中性文案（不含入口地址 / 路径 / 上游响应），
 * 具体失败明细仅用于内部判定「是否限流」，不写响应、不落日志。
 * @param {string} path 例如 "/reg"
 * @param {string} method POST / PATCH
 * @param {object|null} body 请求体对象
 * @param {string|null} token 设备 token（PATCH 时需要）
 * @param {{tries:number}} stats 尝试计数（供上层汇报）
 * @returns {Promise<object>} 上游 JSON
 */
async function regCall(path, method, body, token, stats) {
    // 每轮注册只拉取/读取一次入口列表，绝不放进下面的入口或版本重试循环里
    const sources = await loadRegProxies();
    const entries = regProxyOrder(sources);
    let attempts = 0;          // 总尝试次数（仅计数，不保留任何尝试明细）
    let rateLimited = false;   // 是否出现过限流响应（决定上层 HTTP 状态码）

    for (const base of entries) {
        for (const ep of REG_ENDPOINTS) {
            const headers = {
                "Content-Type": "application/json",
                "User-Agent": ep.ua,
                "CF-Client-Version": ep.ver,
            };
            if (token) headers.Authorization = `Bearer ${token}`;
            if (stats) stats.tries += 1;
            attempts += 1;

            let res = null;
            let bodyText = "";
            try {
                res = await fetch(base + ep.path + path, {
                    method,
                    headers,
                    body: body ? JSON.stringify(body) : undefined,
                });
                bodyText = await res.text();
            } catch {
                // 网络异常通常与版本端点无关：整个入口不可用，直接换下一个入口
                break;
            }

            if (isRateLimited(res.status, bodyText)) {
                rateLimited = true;
                continue;                        // 换下一个版本端点再试
            }
            if (!res.ok) {
                continue;                        // 该版本端点不可用：换下一个版本端点
            }
            try {
                const parsed = JSON.parse(bodyText);
                // 旧版端点（/v0i1909051800）把设备包在 { result: {...} } 里，统一拆平；
                // 现代版本端点是扁平对象，原样返回。
                const data = parsed && typeof parsed === "object"
                    && parsed.result && typeof parsed.result === "object"
                    ? parsed.result
                    : parsed;
                // 最小结构校验：不合格就当作该版本端点失败，继续降级链，避免写入空凭证。
                // PATCH 响应不含 token，故仅 POST（token 为空）时要求 token。
                if (!data || typeof data !== "object" || !data.id) continue;
                if (!token && !data.token) continue;
                return data;
            } catch {
                // 响应不是 JSON：换下一个版本端点继续尝试
            }
        }
    }

    throw new RegError(rateLimited ? "RATE_LIMITED" : "FAILED",
        rateLimited
            ? `注册服务繁忙，请稍后重试（已尝试 ${attempts} 次）`
            : `注册服务暂时不可用，请稍后重试（已尝试 ${attempts} 次）`);
}

/** WireGuard reserved 兜底值：旧 KV 记录没有 reserved / client_id 缺失或非法时使用。 */
const WG_RESERVED_FALLBACK = [0, 0, 0];

/**
 * 解析注册响应里的 `config.client_id`（Base64 文本）为 WireGuard 的 reserved 三字节。
 *
 * Cloudflare 客户端就是把 client_id 解码成 3 字节后填进 WireGuard 配置的 `reserved` 字段，
 * 因此这里只接受「解码后正好 3 字节」的 Base64；其它形状一律视为缺失。
 *
 * @param {unknown} clientId 注册响应里的 config.client_id
 * @returns {number[]|null} 形如 [b0, b1, b2]；缺失/非法时返回 null
 */
function parseWgReserved(clientId) {
    if (typeof clientId !== "string") return null;
    const raw = clientId.trim();
    if (!raw) return null;
    try {
        const bytes = ub64(raw);
        if (bytes.length !== 3) return null;
        return [bytes[0], bytes[1], bytes[2]];
    } catch {
        return null;                       // 非法 Base64：按缺失处理
    }
}

/**
 * 校验 reserved 是否合法（正好 3 个 0-255 整数）。
 * @param {unknown} value 候选值（KV 记录里的 dev.reserved）
 * @returns {number[]|null} 合法时返回新的三元数组（元素统一为数字）；非法返回 null
 */
function normalizeWgReserved(value) {
    if (!Array.isArray(value) || value.length !== 3) return null;
    const out = [];
    for (const item of value) {
        const n = typeof item === "number" ? item : Number(item);
        if (!Number.isInteger(n) || n < 0 || n > 255) return null;
        out.push(n);
    }
    return out;
}

/**
 * 取一个 WireGuard 设备的 reserved，兼容旧 KV 记录（无 reserved 字段）。
 *
 * 优先级：dev.reserved（已校验）→ dev.clientId（Base64 解码 3 字节）→ 兜底 [0, 0, 0]。
 * 本函数永不抛错，坏记录只会退化成兜底值，保证订阅生成不受影响。
 *
 * @param {object|null|undefined} dev AmneziaWG 设备记录（KV warp:wg:v1）
 * @returns {number[]} 形如 [b0, b1, b2] 的三元数组
 */
function wgReserved(dev) {
    if (!dev || typeof dev !== "object") return [...WG_RESERVED_FALLBACK];
    return normalizeWgReserved(dev.reserved)
        || parseWgReserved(dev.clientId)
        || [...WG_RESERVED_FALLBACK];
}

/** AWG 用：只做第一步，保持 tunnel_type=wireguard。 */
async function registerWireguard(stats) {
    const kp = newWgKeyPair();
    const j = await regCall("/reg", "POST", 第一步请求体(kp.publicKey), null, stats);
    const clientId = (j.config && typeof j.config.client_id === "string") ? j.config.client_id : "";
    const dev = {
        privateKey: kp.privateKey,
        publicKey: kp.publicKey,
        serverPublicKey: (j.config && j.config.peers && j.config.peers[0] && j.config.peers[0].public_key)
            || WG_SERVER_PUBLIC_KEY,
        addressV4: (j.config && j.config.interface && j.config.interface.addresses
            && j.config.interface.addresses.v4) || "172.16.0.2",
        addressV6: (j.config && j.config.interface && j.config.interface.addresses
            && j.config.interface.addresses.v6) || "",
        // WireGuard reserved（3 字节）：来自注册响应的 config.client_id，缺失/非法时兜底 0,0,0
        reserved: parseWgReserved(clientId) || [...WG_RESERVED_FALLBACK],
        clientId,                          // 保留原值（Base64），供排查与旧记录同构回退
        deviceId: j.id,
        token: j.token,
        warpEnabled: !!j.warp_enabled,
        source: "registered",
        ts: Date.now(),
    };
    if (!dev.warpEnabled && dev.deviceId) {
        try {
            await regCall(`/reg/${dev.deviceId}`, "PATCH", { warp_enabled: true }, dev.token, stats);
            dev.warpEnabled = true;
        } catch { /* 保持 false，上层可见 */ }
    }
    return dev;
}

/** MASQUE 用：第一步建 wireguard 设备 -> 第二步 PATCH 换成 secp256r1/masque。 */
async function registerMasque(stats) {
    const throwaway = newWgKeyPair();
    const j1 = await regCall("/reg", "POST", 第一步请求体(throwaway.publicKey), null, stats);

    const kp = await newMasqueKeyPair();
    const j2 = await regCall(`/reg/${j1.id}`, "PATCH", {
        key: kp.spkiB64,
        key_type: "secp256r1",
        tunnel_type: "masque",
    }, j1.token, stats);

    const peer = (j2.config && j2.config.peers && j2.config.peers[0]) || {};
    const ep = peer.endpoint || {};
    const host = String(ep.v4 || "").split(":")[0] || "162.159.198.2";

    return {
        privateKey: kp.sec1B64,
        publicKey: pemToB64Der(peer.public_key) || EDGE_PUBLIC_KEY_FALLBACK,
        serverV4: host,
        ports: ep.ports || [443],
        addressV4: (j2.config && j2.config.interface && j2.config.interface.addresses
            && j2.config.interface.addresses.v4) || "172.16.0.2",
        addressV6: (j2.config && j2.config.interface && j2.config.interface.addresses
            && j2.config.interface.addresses.v6) || "",
        deviceId: j2.id,
        token: j1.token,
        keyType: j2.key_type,
        tunnelType: j2.tunnel_type,
        source: "registered",
        ts: Date.now(),
    };
}

// 同一 isolate 内的注册去重
const PENDING = Object.create(null);

async function dedupe(key, fn) {
    if (PENDING[key]) return PENDING[key];
    const p = (async () => fn())();
    PENDING[key] = p;
    try {
        return await p;
    } finally {
        if (PENDING[key] === p) PENDING[key] = null;
    }
}

/** 凭证摘要（绝不包含 privateKey / token）。 */
function wgSummary(dev) {
    if (!dev) return null;
    return {
        deviceId: maskId(dev.deviceId),
        addressV4: dev.addressV4 || "",
        source: dev.source || "",
        ts: Number(dev.ts) || 0,
    };
}
function masqueSummary(dev) {
    if (!dev) return null;
    return {
        deviceId: maskId(dev.deviceId),
        serverV4: dev.serverV4 || "",
        addressV4: dev.addressV4 || "",
        ts: Number(dev.ts) || 0,
    };
}

async function handleReg(env, request) {
    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    if (!payload || typeof payload !== "object") payload = {};

    const stage = payload.stage === "wg" || payload.stage === "masque" ? payload.stage : "all";
    const started = Date.now();
    const stats = { tries: 0 };
    const errors = [];

    let wgDev = null;
    let masqueDev = null;
    let revokedWg = true;
    let revokedMasque = true;

    const runWg = async () => {
        try {
            const dev = await dedupe("wg", async () => {
                const prev = await kvReadJsonDirect(env, KV_WG).catch(() => null);
                const d = await registerWireguard(stats);
                await kvPutJson(env, KV_WG, d);
                revokedWg = await revokeReplacedDevice(env, prev, d, "wg");
                return d;
            });
            wgDev = dev;
        } catch (e) {
            errors.push({ stage: "wg", code: (e && e.code) || "ERROR", message: errText(e) });
        }
    };

    const runMasque = async () => {
        try {
            const dev = await dedupe("masque", async () => {
                const prev = await kvReadJsonDirect(env, KV_MASQUE).catch(() => null);
                const d = await registerMasque(stats);
                await kvPutJson(env, KV_MASQUE, d);
                revokedMasque = await revokeReplacedDevice(env, prev, d, "masque");
                return d;
            });
            masqueDev = dev;
        } catch (e) {
            errors.push({ stage: "masque", code: (e && e.code) || "ERROR", message: errText(e) });
        }
    };

    if (stage === "wg") await runWg();
    else if (stage === "masque") await runMasque();
    else {
        await runWg();
        await runMasque();
    }

    const elapsed = Date.now() - started;
    const wantWg = stage === "wg" || stage === "all";
    const wantMasque = stage === "masque" || stage === "all";
    const gotWg = !!(wgDev || (await kvJson(env, KV_WG)));
    const gotMasque = !!(masqueDev || (await kvJson(env, KV_MASQUE)));

    const anySucceeded = (wantWg && wgDev) || (wantMasque && masqueDev);
    if (!anySucceeded) {
        const rateLimited = errors.some((e) => e.code === "RATE_LIMITED");
        return json({
            ok: false,
            stage,
            error: errors.length ? errors.map((e) => `${e.stage}: ${e.message}`).join(" / ") : "注册失败",
            tried: stats.tries,
            tries: errors.map((e) => `${e.stage}[${e.code}] ${e.message}`),
        }, rateLimited ? 429 : 502);
    }

    const body = {
        ok: true,
        stage,
        wg: wgSummary(wgDev || (wantWg ? await kvJson(env, KV_WG) : null)),
        masque: masqueSummary(masqueDev || (wantMasque ? await kvJson(env, KV_MASQUE) : null)),
        tried: stats.tries,
        elapsed,
        revoked: { wg: revokedWg, masque: revokedMasque },
    };
    if (errors.length) {
        body.partial = true;
        body.errors = errors;
        body.initialized = gotWg && gotMasque;
    }
    return json(body);
}

function 随机SNI域名() {
    const 域名列表 = [
        // 主站与分享（4）
        "www.temu.com", "m.temu.com", "app.temu.com", "share.temu.com",
        // 区域站点（27）
        "us.temu.com", "us-ds.temu.com", "uk.temu.com", "eu.temu.com",
        "de.temu.com", "fr.temu.com", "it.temu.com", "es.temu.com",
        "nl.temu.com", "pl.temu.com", "pt.temu.com", "se.temu.com",
        "at.temu.com", "ch.temu.com", "be.temu.com",
        "ca.temu.com", "mx.temu.com", "br.temu.com",
        "au.temu.com", "nz.temu.com", "jp.temu.com", "kr.temu.com",
        "sg.temu.com", "za.temu.com", "qa.temu.com",
        "global.temu.com", "locale.temu.com",
        // 流量网关（23，统一 403）
        "gslb.temu.com", "gw-gslb-us.temu.com",
        "gw-us.temu.com", "gw-eu.temu.com", "gw-euo.temu.com", "gw-usg.temu.com",
        "gw-default-us.temu.com", "gw-b-us.temu.com", "us-gw-b.temu.com",
        "gw-c-us.temu.com", "gw-c-us-ds.temu.com", "gw-c-us-isp.temu.com",
        "gw-c-eu.temu.com", "gw-c-eu-ds.temu.com", "gw-c-eu-isp.temu.com", "gw-c-euo.temu.com",
        "gw-c-jp.temu.com", "gw-c-sg.temu.com", "gw-c-br.temu.com", "gw-c-qa.temu.com",
        "gw-cp-us-isp.temu.com",
        "gw-cfile-us.temu.com", "gw-cfile-eu.temu.com",
        // API 接口（6，403 需鉴权）
        "api.temu.com", "api-us.temu.com", "api-usg.temu.com",
        "api-eu.temu.com", "api-euo.temu.com", "openapi.temu.com",
        // 商家与联盟（9）
        "seller.temu.com", "seller-eu.temu.com",
        "agentseller.temu.com", "agentseller-us.temu.com", "agentseller-eu.temu.com",
        "agentpartner.temu.com", "supplier.temu.com",
        "partner.temu.com", "influencer-program.temu.com",
        // 广告与埋点（13，多为 204）
        "ads.temu.com", "us.ads.temu.com",
        "adtk-us.temu.com", "adtk-eu.temu.com",
        "matk-us-ds.temu.com", "matk-br-ds.temu.com", "us.matk.temu.com", "ca.matk.temu.com", "br.matk.temu.com",
        "pftk-us.temu.com", "pftk-eu.temu.com", "us.pftk.temu.com", "eu.pftk.temu.com",
        "thtk-us.temu.com", "thtk-eu.temu.com", "thtk-br.temu.com", "us.thtk.temu.com", "eu.thtk.temu.com", "br.thtk.temu.com",
        "gtm.temu.com", "gtm-us.temu.com", "dbm.temu.com",
        // 邮件系统（10）
        "mxmail.temu.com", "mxmail-us.temu.com", "mxmail-usg.temu.com",
        "mxmail-eu.temu.com", "mxmail-in.temu.com",
        "mxmail-market.temu.com", "mxmail-market-us.temu.com", "mxmail-market-or.temu.com",
        "mail-252-217.temu.com", "mail-78-163.temu.com",
        // 邮件投递 MTA（4，SendGrid 随机主机名）
        "o1.ptr1163.order.temu.com", "o1.ptr4103.order.temu.com",
        "o2.ptr1101.order.temu.com", "o5.ptr9479.order.temu.com",
        // 文件 / 证书 / 订单（1）
        "logistics.temu.com",
        "pos-u.file.temu.com", "pos-eu.file.temu.com",
        // 内部与运维（6）
        "doh.temu.com", "docs.temu.com", "careers.temu.com",
        "jobs.temu.com", "research.temu.com", "tax-da.temu.com",
        // Cloudflare 前端（1，当前 530）
        "www-cf.temu.com",
        // ── 以下 35 条当前 NXDOMAIN，仅存于证书日志，需要时取消注释 ──
        // "customer.temu.com", "file.temu.com", "order.temu.com",
        // "orders.temu.com", "user.temu.com",
        // "matk.temu.com", "pftk.temu.com", "thtk.temu.com",
        // "apissl.payssl.temu.com", "devssl.payssl.temu.com", "devsign.payssl.temu.com",
        // "finssl.payssl.temu.com", "finsign.payssl.temu.com",
        // "financessl.payssl.temu.com", "financesign.payssl.temu.com",
        // "prodssl.payssl.temu.com", "prodsign.payssl.temu.com",
        // "product.payssl.temu.com", "productsign.payssl.temu.com",
        // "testssl.payssl.temu.com", "testsign.payssl.temu.com",
        // "www.mxmail.temu.com", "www.mxmail-us.temu.com", "www.mxmail-usg.temu.com",
        // "www.mxmail-eu.temu.com", "www.mxmail-in.temu.com",
        // "www.mxmail-market.temu.com", "www.mxmail-market-us.temu.com",
        // "www.mxmail-market-or.temu.com",
        // "www.doh.temu.com", "www.gtm.temu.com", "www.gtm-us.temu.com",
        // "www.research.temu.com", "www.tax-da.temu.com", "2fwww.temu.com"
    ];

    return 域名列表[Math.floor(Math.random() * 域名列表.length)];
}

/* ============================================================================
 * 8. mihomo 订阅配置：模板内嵌 + 行级渲染（节点参数沿用 demo/注册warp.js 的已验证取值）
 * ========================================================================== */

// 说明：ipv6 等全局字段由下方 MIHOMO_TEMPLATE 决定；CFG.enableIpv6 只控制节点内的 ipv6: 字段，
// 打开它时需把模板里的 ipv6: false 同步改成 true。
const CFG = {
    mtu: 1280,
    dns: ["1.1.1.1", "8.8.8.8"],
    masquePort: 443,
    enableIpv6: false,
    // AWG 混淆参数（jc/jmin/jmax/i1）不写死全局值：见 awgObfsOption()，按设备私钥 + 端点派生。
    // 端点配置：**按协议区分 IP 与端口，默认交叉展开（笛卡尔积：IP 外层、端口内层）**。
    // 即 每个 IP × 每个端口 = 一个节点，序号按协议各自从 1 递增。
    // 协议键各自独立：AmneziaWG / MASQUE_H2 / MASQUE_H3；H2 与 H3 仅小部分 IP 与端口重合，
    // 因此新增 MASQUE_H2 单独控制 H2 的 IP 范围与端口，H3 继续沿用老的共享键 MASQUE。
    // 兼容性：老字段 MASQUE 保持原样不动（已部署项目与旧 ips.json 仍按原语义工作）；
    // 某个 MASQUE 协议未写自己的同名键时，才会回落到共享键 MASQUE（见 endpointConfig）。
    // 实际节点数由下方配置展开决定。
    // 写法：ips 是端点条目数组（字符串，或 {ip, port} 对象），ports 是端口数组（数字或字符串均可）。
    // **自带端口的 ips 条目**（如 "engage.cloudflareclient.com:4500"、"211.47.66.131:50044"、
    // "[2001:db8::1]:4500"，或 {ip, port} 对象）**只生成 1 个节点（就用该条目预设的端口）**，
    // 不再与下方 ports 列表交叉展开；不带端口（或端口非法，如 "host:abc"、"host:70000"、"host:"）
    // 的条目仍与 ports 列表交叉展开（端口一律以 ports 为准）。ips 的条目既可以是普通 IP / 域名 /
    // IPv6 字面量，也可以是严格 IPv4 CIDR（如 "162.159.192.0/24"）：CIDR 条目**每次生成订阅时在该网段内随机取
    // 一个主机地址**（prefix ≤ 30 排除网络地址与广播地址；/31、/32 不过滤，/32 即该地址本身），
    // 每个 CIDR 条目仍只算 1 个 IP，展开顺序不变；非法 CIDR（如 "999.1.1.1/24"、"1.2.3.4/33"）
    // 回退该协议缺省 IP，不会把带 "/" 的原始串写进节点。缺配置 / 缺 ips 回退该协议缺省 IP，缺 ports
    // 回退缺省端口（AmneziaWG 2408、MASQUE 443）；非法端口同样回退。改这里即可换 IP / 端口。
    endpoints: {
        AmneziaWG: {
            ips: [
                "8.6.112.0/24",
                "8.34.70.0/24",
                "8.34.146.0/24",
                "8.35.211.0/24",
                "8.39.125.0/24",
                "8.39.204.0/24",
                "8.39.214.0/24",
                "8.47.69.0/24",
                "162.159.192.0/24",
                "162.159.193.0/24",
                "162.159.195.0/24",
                "188.114.96.0/24",
                "188.114.97.0/24",
                "188.114.98.0/24",
                "188.114.99.0/24",
            ],

            // IPv6 补充端点（复用下方 ports）：仅当订阅请求来源是 IPv6 时追加；非 IPv6 请求完全不使用。
            ipv6s: ["2606:4700:d0::/48", "2606:4700:d1::/48"],
            ports: [2408, 500, 1701, 4500],
        },
        // 老的共享字段：保持原值不改，旧部署 / 旧 ips.json 与 H3 缺省继续使用。
        MASQUE: {
            ips: ["162.159.198.1", "162.159.198.2", "162.159.199.1", "162.159.199.2"],
            ipv6s: [
                "2606:4700:103::1",
                "2606:4700:103::2",
                "2606:4700:104::1",
                "2606:4700:104::2",
            ],
            ports: [443, 500, 1701, 4500, 4443, 8443, 8095],
        },
        // 新增字段：单独控制 MASQUE over HTTP/2（实测 198/199 两段除 .1 外均可用的区段）。
        MASQUE_H2: {
            ips: ["162.159.198.0/24", "162.159.199.0/24"],
            ipv6s: ["2606:4700:103::/48", "2606:4700:104::/48"],
            ports: [443, 500, 1701, 4500, 4443, 8443, 8095],
        },
    },
};

/* ---- 协议标签与端点缺省值（只在这一处定义，改这里即可全局换名 / 换缺省端口） ---- */

/** AmneziaWG 协议标签（节点名后缀 + 策略组名）。 */
const PROTOCOL_AWG = "AmneziaWG";
/** MASQUE over HTTP/2 协议标签。 */
const PROTOCOL_H2 = "MASQUE_H2";
/** MASQUE over HTTP/3 协议标签。 */
const PROTOCOL_H3 = "MASQUE_H3";
/** 协议固定顺序：决定节点块顺序与节点名顺序。 */
const PROTOCOL_ORDER = [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3];
/** 端口合法区间（含两端）。 */
const PORT_MIN = 1;
const PORT_MAX = 65535;
/** AmneziaWG 缺省端口（端点未显式写端口时使用）。 */
const AWG_DEFAULT_PORT = 2408;
/** MASQUE 缺省端口（CFG.masquePort 缺失/非法时的兜底）。 */
const MASQUE_DEFAULT_PORT = 443;
/** AmneziaWG 缺省端点 IP（端点参数为空时沿用原硬编码值）。 */
const AWG_DEFAULT_IP = "162.159.192.1";
/** MASQUE 缺省端点 IP（设备记录没有 serverV4 时使用）。 */
const MASQUE_DEFAULT_IP = "162.159.198.2";
/**
 * 老的 MASQUE 共享配置键（向下兼容，勿改）：
 * 已部署项目与旧 ips.json 只用 MASQUE 同时控制 H2 / H3；新配置可用协议同名键
 * （PROTOCOL_H2 / PROTOCOL_H3，如 MASQUE_H2）单独覆盖自己的 IP 范围与端口，
 * 未单独配置的协议才回落到此共享键。
 */
const MASQUE_ENDPOINT_KEY = "MASQUE";
/** IPv4 点分十进制的段数。 */
const IPV4_OCTET_COUNT = 4;
/** IPv4 单段最大值。 */
const IPV4_OCTET_MAX = 255;
/** IPv4 最大 prefix 长度（/32）。 */
const IPV4_PREFIX_MAX = 32;
/** 32 位无符号整数空间大小（2^32），用于拒绝采样换算。 */
const UINT32_SPACE = 4294967296;

/* ---- 在线端点配置（admin/ips.json，与 CFG.endpoints 同结构） ---- */

/**
 * 上游端点配置文件名：生成订阅时实时拉取 `${rawBase(env)}/ips.json`，
 * 与 `CFG.endpoints` 同结构（`{"AmneziaWG":{"ips":[...],"ports":[...]},"MASQUE":{...},"MASQUE_H2":{...}}`）。
 * 老部署 / 旧 ips.json 只写 `MASQUE` 时仍同时作用于 H2 与 H3（见 resolveEndpoints 的兼容处理）。
 * 拉取失败 / 结构非法一律回退内置 `CFG.endpoints`，不影响订阅生成。
 */
const IPS_JSON_FILE = "ips.json";
/** 拉取上游端点配置的超时（毫秒），超时按失败处理（回退内置配置）。 */
const IPS_JSON_TIMEOUT_MS = 3000;
/** 上游端点配置 key 的合法形态：字母/数字开头，只含字母数字与 `_` `-`（挡住 `__proto__` 这类键）。 */
const IPS_JSON_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// mihomo 订阅模板：直接编辑下方 YAML 即可
//（__PROXIES__ / __CHAIN_PROXIES__ / __NODE_NAMES__ / __AUTO_NODE_NAMES__ / __VPNGATE_PROXIES__ /
//  __LANDING_PROXIES__ / __AI_PROXIES__ / __LANDING_AUTO_GROUP__ / __CUSTOM_RULES__
//  由 renderMihomoConfig 按行替换，注释行不参与替换）。
const MIHOMO_TEMPLATE = `
# ============================================================================
# mihomo 基础订阅模板（Warp.yaml 项目内置）
# ----------------------------------------------------------------------------
# 用途：
#   本文件是「模板」，不是可直接使用的成品配置。生成器（_worker.js）读取本文件，
#   完成占位符替换后输出最终订阅 YAML。分区顺序 = 最终输出字段顺序，请勿随意重排。
#
# 节点与分组约定（内置端点来自 _worker.js 的 CFG.endpoints；生成订阅时可由 ADMIN_RAW_BASE 的
#   ips.json 同名协议块实时覆盖，拉取失败 / 结构非法一律回退内置 CFG.endpoints）：
#   端点按协议区分 IP 与端口并交叉展开（IP 外层、端口内层；ips 里自带合法端口的条目
#   只生成 1 个该端口节点、不与 ports 交叉），序号按协议各自从 1 递增
#   节点名格式：协议-序号（不含端点，端点见各节点 server/port 字段）
#   例：AmneziaWG-1 / MASQUE_H2-1 / MASQUE_H3-1（同协议内序号各自从 1 递增）
#   协议固定三种：AmneziaWG、MASQUE_H2、MASQUE_H3（改标签见 PROTOCOL_* 常量）
#   分组依次为「🚀 节点选择」（select，普通流量 WARP 直出）、「⚡ 自动选择」（url-test）、「🤖 AI智能体」（select，默认跟随 🏠 落地家宽）、「🏠 落地家宽」（select，落地敏感流量）、「🏠 落地自动」（url-test，仅当有落地节点时渲染），定义见下方 proxy-groups。
#   组名以 emoji 开头便于在客户端里一眼区分用途（组名含 emoji 与空格，YAML 里一律双引号）。
#   节点名含连字符与下划线（如 MASQUE_H2-1），流式列表里一律保持双引号（生成器已用 JSON.stringify 输出）。
#
# 占位符（只有这六个，名字固定，请勿新增第七个；按行替换，注释行不参与替换）：
#   __PROXIES__     位于 proxies: 之下，独占一行（保留 2 空格缩进）。
#                   生成时被替换为节点列表项，每项以 "- " 开头、整体缩进 2 空格。
#   __NODE_NAMES__  位于 proxy-groups 各分组的 proxies: 流式列表内（🚀 节点选择 / ⚡ 自动选择 各出现一次）。
#                   生成时被替换为 "节点A", "节点B" 形式的逗号分隔带引号列表。
#   __CHAIN_PROXIES__    位于 proxies: 之下（__PROXIES__ 行之后），独占一行（保留 2 空格缩进）。
#                   生成时被替换为链式落地节点（socks5 / http / https）列表项；无节点时整行删除。
#   __VPNGATE_PROXIES__  位于 proxies: 之下（__CHAIN_PROXIES__ 行之后），独占一行（保留 2 空格缩进）。
#                   生成时被替换为 VPN Gate OpenVPN 落地节点列表项；无可用节点时整行删除。
#   __LANDING_PROXIES__  位于「🏠 落地家宽」分组的 proxies: 行（独占该行的值位置）。
#                   生成时被替换为 ["🚀 节点选择"] 或 ["🏠 落地自动", "🚀 节点选择", 链式节点..., "🇦🇺 澳大利亚-住宅-1", ...]。
#                   无落地节点时退化为 ["🚀 节点选择"]；有落地节点时首项为「🏠 落地自动」，第二项为「🚀 节点选择」（不套落地）。
#                   链式节点按 KV 数组顺序（默认添加顺序，可在管理面板拖拽调整）排在 VPN Gate 节点之前；
#                   VPN Gate 成员先排序再添加：国家代码 ASCII 升序 → 住宅优先于机房 → 序号数值升序
#                   （故 🇯🇵 日本-住宅-2 排在 🇯🇵 日本-住宅-10 前、🇯🇵 日本-住宅-* 全部排在 🇯🇵 日本-机房-* 前）。
#                   排序只作用于 VPN Gate 部分，proxies: 里的节点定义顺序不变。
#   __AI_PROXIES__      位于「🤖 AI智能体」分组的 proxies: 行（独占该行的值位置）。
#                   生成时被替换为 ["🏠 落地家宽"] 或 ["🏠 落地家宽", 链式节点..., "🇦🇺 澳大利亚-住宅-1", ...]：
#                   首项固定为「🏠 落地家宽」= 默认跟随「🏠 落地家宽」组的选择结果（该组有落地节点时默认走 🏠 落地自动，否则落到 🚀 节点选择 → WARP）；
#                   其余成员（链式 + VPN Gate 节点及排序、去重规则）与 __LANDING_PROXIES__ 完全一致；
#                   列表不直接包含「🚀 节点选择」。无链式且无 VPN Gate 节点时退化为 ["🏠 落地家宽"]。
#
# 校验（生成后必做，替换后的成品文件）：
#   mihomo -t -f ./warp.yaml
#
# 自检（替换是否漏做；注释行里出现占位符名属正常，故先剔除注释行）：
#   grep -vE '^[[:space:]]*#' ./warp.yaml | grep -nE '__[A-Z0-9_]+__'   # 必须无输出
#
# 兼容性：mihomo 内核 >= v1.19.25（OpenVPN 出站自该版本引入，落地节点需此版本；建议 >= v1.19.29，
#   data-ciphers / ping / handshake-timeout / tls-* 自该版本起才被解析）；已按 Clash Verge Rev /
#   Clash Party / OpenClash 的通用字段写，未使用任何只有单一客户端才认的私有字段。
#   注：FlClash 0.9.6+ 改用 Concord（Rust）内核，会因 VPN Gate 的 X.509 v1 客户端证书报
#   UnsupportedCertVersion 而 set aside 全部落地节点（WARP 节点不受影响）。
#
# 注意：本文件单独运行会因 proxies 为空（仍是占位符字符串）而报错，属预期行为。
# ============================================================================

# ---------------------------------------------------------------------------
# 1. 运行入口（客户端全局行为，通常不需要改）
# ---------------------------------------------------------------------------
mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
# 降低延迟测量误差：统一用同一次握手结果，避免 urltest 抖动
unified-delay: true
tcp-concurrent: true
find-process-mode: strict
# TLS 指纹：全局字段 global-client-fingerprint 已被官方弃用，
# 需要指纹伪装请在节点内用 client-fingerprint 设置（本模板不注入）
# 仅监听本机，避免把控制端口暴露到局域网
external-controller: 127.0.0.1:9090
# 需要远程管理面板时取消下一行注释，并换成自己的强随机口令
# secret: "CHANGE_ME_TO_A_LONG_RANDOM_SECRET"

profile:
  # 记住每个分组上一次手选的节点
  store-selected: true
  # 记住 fake-ip 映射，减少重启后 DNS 抖动
  store-fake-ip: true

# ---------------------------------------------------------------------------
# 2. geodata（GEOIP 规则与 geosite: 策略依赖，必须有）
# ---------------------------------------------------------------------------
geox-url:
  geoip: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat"
  geosite: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat"
  mmdb: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/country.mmdb"
geo-auto-update: true
geo-update-interval: 24

# ---------------------------------------------------------------------------
# 3. DNS（fake-ip + 国内 DoH 解析，并按 geosite 分流国内外域名）
# ---------------------------------------------------------------------------
dns:
  enable: true
  ipv6: false
  # 只监听本机；需要给局域网其它设备提供 DNS（如路由器场景）时再改为 0.0.0.0:1053
  # （TUN 场景由 dns-hijack 在进程内处理，不依赖该端口对外可达）
  # 防 DNS 泄露：Windows TUN 下把物理网卡 DNS 设为 127.0.0.1，mihomo 必须在 53 端口接住
  listen: 127.0.0.1:53
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
  # 这些域名不能走 fake-ip：局域网、NTP、STUN、腾讯登录态校验
  fake-ip-filter:
    - "+.lan"
    - "+.local"
    - "+.localhost"
    - "+.home.arpa"
    - "+.internal"
    - "localhost.ptlogin2.qq.com"
    - "+.ntp.org"
    - "time.*.com"
    - "+.stun.*"
  # 引导 DNS 只能是纯 IP，不能填 DoH 域名（鸡生蛋问题）
  default-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  # 业务 DNS：国内 DoH，无代理时也能直连解析
  nameserver:
    - "https://cloudflare-dns.com/dns-query#🚀 节点选择"
    - "https://dns.google/dns-query#🚀 节点选择"
  # 解析代理节点域名时用国内 DNS，避免节点域名走代理造成死锁
  proxy-server-nameserver:
    - 223.5.5.5
    - 119.29.29.29
  # 按 geosite 分流：国内域名用国内 DoH，海外域名用海外 DoH（避免解析被污染）
  nameserver-policy:
    "geosite:cn":
      - https://dns.alidns.com/dns-query
      - https://doh.pub/dns-query
    "geosite:geolocation-!cn":
      - "https://cloudflare-dns.com/dns-query#🚀 节点选择"
      - "https://dns.google/dns-query#🚀 节点选择"

# ---------------------------------------------------------------------------
# 4. TUN（默认关闭；客户端需要全局接管流量时改为 true）
# ---------------------------------------------------------------------------
tun:
  enable: false
  stack: mixed
  # 网卡名：不填由内核按平台自动取名（macOS 只接受 utun* 前缀，指定别的名字会启动失败）
  # device: mihomo
  auto-route: true
  auto-detect-interface: true
  dns-hijack:
    - "any:53"
    - "tcp://any:53"
  # 需要强制接管（含系统级应用）时取消注释
  # strict-route: true

# ---------------------------------------------------------------------------
# 5. sniffer（从 TLS/HTTP 握手还原真实域名，提升规则命中率）
# ---------------------------------------------------------------------------
sniffer:
  enable: true
  force-dns-mapping: true
  parse-pure-ip: true
  override-destination: false
  sniff:
    HTTP:
      ports: [80, 8080-8880]
    TLS:
      ports: [443, 8443]
    QUIC:
      ports: [443, 8443]
  # 这些域名的流量不做嗅探（设备云、苹果推送）
  skip-domain:
    - "Mijia Cloud"
    - "+.push.apple.com"

# ---------------------------------------------------------------------------
# 6. proxies（占位符：生成时整行替换为节点列表，每项 2 空格缩进 + "- " 开头）
#    __CHAIN_PROXIES__ 行 = 链式落地节点（socks5 / http / https，无节点时整行删除）
#    __VPNGATE_PROXIES__ 行 = VPN Gate OpenVPN 落地节点（无可用节点时整行删除）
# ---------------------------------------------------------------------------
proxies:
  __PROXIES__
  __CHAIN_PROXIES__
  __VPNGATE_PROXIES__

# ---------------------------------------------------------------------------
# 7. proxy-groups（分组名被 rules 与生成器引用，改名需同步改 rules）
#    🚀 节点选择（手选）引用全部 WARP 节点；⚡ 自动选择（测速）默认引用全部，Clash Mi iOS 仅引用少量代表节点（见 __AUTO_NODE_NAMES__）
#    🚀 节点选择 / ⚡ 自动选择 = 普通境外流量直出（不套落地，出口是 WARP 节点）
#    🤖 AI智能体（select，默认首项「🏠 落地家宽」自动跟随其出口，其余成员同「🏠 落地家宽」去掉首项后的列表）→ 统一承接国外 AI 服务流量
#    🏠 落地家宽（默认首项「🏠 落地自动」= 自动挑最快住宅落地）→ 落地敏感流量（流媒体 / 支付金融 / TikTok 等需要干净住宅 IP 的服务）
#    🏠 落地自动（url-test，仅当有落地节点时渲染；成员只含落地节点，不含 🚀 节点选择）→ 当前延迟最低的落地节点
#    __LANDING_AUTO_GROUP__ 行 = 「🏠 落地自动」分组（无落地节点时整行删除）
#    组名以 emoji 开头便于一眼区分用途；组名含 emoji 与空格，必须双引号（JSON.stringify 风格）。
# ---------------------------------------------------------------------------
proxy-groups:
  # 主选择器：默认跟随「⚡ 自动选择」，也可手选具体节点或 DIRECT
  - name: "🚀 节点选择"
    type: select
    proxies: ["⚡ 自动选择", __NODE_NAMES__, DIRECT]
  # 延迟自动测速：全部节点里挑当前最快的
  - name: "⚡ 自动选择"
    type: url-test
    url: "https://www.gstatic.com/generate_204"
    interval: 150
    tolerance: 50
    proxies: [__AUTO_NODE_NAMES__]
  # 落地家宽：落地敏感流量（流媒体 / 支付金融 / TikTok 等需要干净住宅 IP 的服务）专用。
  # 默认首项「🏠 落地自动」= 自动挑延迟最低的住宅落地；选「🚀 节点选择」= 回退 WARP 直连（不套落地）；
  # 其余落地节点先按「国家代码升序 → 住宅优先于机房 → 序号数值升序」排序再添加；
  # 选中任一具体落地节点即固定走该节点（链式：🚀 节点选择（WARP 载体，见节点块的 dialer-proxy）→ VPN Gate OpenVPN 出口）
  # 统一分流国外 AI 服务：默认首项「🏠 落地家宽」（自动跟随「🏠 落地家宽」组的出口结果），
  # 其余成员为全部链式代理与 VPN Gate 落地节点（与「🏠 落地家宽」去掉首项后完全一致，不直接列 🚀 节点选择）。
  # 场景 A（全局住宅）：只在「🏠 落地家宽」选住宅落地节点，本组保持默认「🏠 落地家宽」即自动走同一住宅出口。
  # 场景 B（仅 AI 单独分流）：「🏠 落地家宽」保持默认「🏠 落地自动」，只在本组直接选住宅/链式落地节点。
  - name: "🤖 AI智能体"
    type: select
    proxies: __AI_PROXIES__
  # 注意：mihomo 的 openvpn 出站只支持 TCP，VPN Gate 侧也只发 IPv4（节点块里 udp: true 仅为内核 outbound 宣告）
  - name: "🏠 落地家宽"
    type: select
    proxies: __LANDING_PROXIES__
  __LANDING_AUTO_GROUP__

# ---------------------------------------------------------------------------
# 8. rule-providers（规则集在线拉取 + 本地缓存，无需内置大文件）
#    镜像切换：把下方 URL 中的
#      https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/
#    整体替换为
#      https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/
#    即从 jsDelivr 换回 GitHub 直连（两条链路均已实测可用）。
#    关于 proxy: DIRECT —— 规则集默认走「规则匹配」下载，会命中 MATCH 落到「🚀 节点选择」；
#    节点全不可用时规则集永远拉不下来（ruleCount 恒为 0），分流形同失效。
#    jsDelivr 国内可直连，故显式 proxy: DIRECT：没有可用节点也能拉到规则集。
#    若把 URL 换成 raw.githubusercontent 且本机直连不通，再把 proxy: DIRECT 改为 proxy: 🚀 节点选择。
# ---------------------------------------------------------------------------
rule-providers:
  # 内网 / RFC1918 网段（CIDR 列表，避免局域网流量被 MATCH 丢进代理）
  lan-ip:
    type: http
    behavior: ipcidr
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/lan-ip.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/private.yaml"
  private:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/private.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/private.yaml"
  ads:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/ads.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ads-all.yaml"
  cn-domain:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/cn-domain.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/cn.yaml"
  cn-ip:
    type: http
    behavior: ipcidr
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/cn-ip.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geoip/cn.yaml"
  proxy-domain:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/proxy-domain.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/geolocation-!cn.yaml"
  # 国外 AI 服务综合规则（网站 / API / 模型 / 开发辅助工具，社区在线维护，覆盖 OpenAI/ChatGPT、Claude、Gemini、Copilot、Grok 等）
  ai:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/ai.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ai-!cn.yaml"

  # —— 落地敏感规则集（命中后走「🏠 落地家宽」，默认 🏠 落地自动；需要干净 / 住宅 IP 的服务）——
  # Netflix（流媒体解锁对 IP 敏感）
  landing-netflix:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-netflix.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/netflix.yaml"
  # Disney+
  landing-disney:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-disney.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/disney.yaml"
  # HBO Max
  landing-hbo:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-hbo.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/hbo.yaml"
  # Prime Video
  landing-primevideo:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-primevideo.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/primevideo.yaml"
  # Spotify
  landing-spotify:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-spotify.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/spotify.yaml"
  # TikTok（账号风控对 IP 极敏感）
  landing-tiktok:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-tiktok.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/tiktok.yaml"
  # PayPal（支付风控对 IP 敏感）
  landing-paypal:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-paypal.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/paypal.yaml"
  # 金融 / 支付（Stripe 等，风控对 IP 敏感）
  landing-finance:
    type: http
    behavior: domain
    format: yaml
    interval: 86400
    proxy: DIRECT
    path: ./ruleset/landing-finance.yaml
    url: "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-finance.yaml"

# ---------------------------------------------------------------------------
# 9. rules（自上而下首次命中即生效，顺序不可变；AI 规则先于 proxy-domain 命中）
#    RULE-SET 里的 name 必须与上方 rule-providers 的 key 逐字一致；
#    target 必须是已存在的分组名，或内置策略 DIRECT / REJECT。
# ---------------------------------------------------------------------------
rules:
  # —— 内联直连：本机 / 局域网 / 私有网段（不依赖规则集下载，规则集拉取失败也生效）——
  - DOMAIN,localhost,DIRECT
  - DOMAIN-SUFFIX,localhost,DIRECT
  - DOMAIN-SUFFIX,local,DIRECT
  - DOMAIN-SUFFIX,lan,DIRECT
  - DOMAIN-SUFFIX,home.arpa,DIRECT
  - DOMAIN-SUFFIX,internal,DIRECT
  - DOMAIN-SUFFIX,cn,DIRECT
  - IP-CIDR,127.0.0.0/8,DIRECT,no-resolve
  - IP-CIDR,10.0.0.0/8,DIRECT,no-resolve
  - IP-CIDR,172.16.0.0/12,DIRECT,no-resolve
  - IP-CIDR,192.168.0.0/16,DIRECT,no-resolve
  - IP-CIDR,169.254.0.0/16,DIRECT,no-resolve
  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve
  - IP-CIDR,224.0.0.0/4,DIRECT,no-resolve
  - IP-CIDR,255.255.255.255/32,DIRECT,no-resolve
  - IP-CIDR6,::1/128,DIRECT,no-resolve
  - IP-CIDR6,fc00::/7,DIRECT,no-resolve
  - IP-CIDR6,fe80::/10,DIRECT,no-resolve
  # —— 网络探测 / 时间同步直连（避免走代理拖慢或误判断网）——
  - DOMAIN,connectivitycheck.gstatic.com,DIRECT
  - DOMAIN,www.msftconnecttest.com,DIRECT
  - DOMAIN,www.msftncsi.com,DIRECT
  - DOMAIN,captive.apple.com,DIRECT
  - DOMAIN,time.windows.com,DIRECT
  - DOMAIN,time.apple.com,DIRECT
  - DOMAIN,ntp.aliyun.com,DIRECT
  - DOMAIN,ntp.tencent.com,DIRECT
  # 内网 / RFC1918 网段直连，必须在最前
  - RULE-SET,lan-ip,DIRECT,no-resolve
  # 局域网 / 私有域名直连
  - RULE-SET,private,DIRECT
  # geodata 兜底：规则集拉取失败时仍按 geosite:private 直连
  - GEOSITE,private,DIRECT
  # 广告拦截
  - RULE-SET,ads,REJECT
  # 国内域名直连
  - RULE-SET,cn-domain,DIRECT
  # geodata 兜底：规则集拉取失败时仍按 geosite:cn 直连
  - GEOSITE,cn,DIRECT
  # 国内 IP 直连（no-resolve：不触发额外 DNS 解析）
  - RULE-SET,cn-ip,DIRECT,no-resolve
  # geodata 兜底：国内 IP 段直连（no-resolve，不触发额外 DNS 解析）
  - GEOIP,CN,DIRECT,no-resolve
  __CUSTOM_RULES__
  # 国外 AI 服务走「🤖 AI智能体」分组（默认跟随「🏠 落地家宽」，也可在该组单独选落地节点）
  - RULE-SET,ai,🤖 AI智能体
  # —— 落地敏感（需要干净 / 住宅 IP）：走「🏠 落地家宽」（默认 🏠 落地自动）——
  # 流媒体解锁（Netflix / Disney+ / HBO / Prime Video / Spotify）
  - RULE-SET,landing-netflix,🏠 落地家宽
  - RULE-SET,landing-disney,🏠 落地家宽
  - RULE-SET,landing-hbo,🏠 落地家宽
  - RULE-SET,landing-primevideo,🏠 落地家宽
  - RULE-SET,landing-spotify,🏠 落地家宽
  # TikTok（账号风控对 IP 极敏感）
  - RULE-SET,landing-tiktok,🏠 落地家宽
  # 支付 / 金融（PayPal、Stripe 等，风控对 IP 敏感）
  - RULE-SET,landing-paypal,🏠 落地家宽
  - RULE-SET,landing-finance,🏠 落地家宽
  # 其余境外域名走 WARP 节点直出（不套落地）
  - RULE-SET,proxy-domain,🚀 节点选择
  # geodata 兜底：国内 IP 仍直连
  - GEOIP,CN,DIRECT
  # 其余全部走 WARP 节点直出
  - MATCH,🚀 节点选择

`;

const withMask = (addr, mask) => (!addr ? "" : addr.includes("/") ? addr : addr + mask);

/**
 * YAML 端点 `server` 标量：IPv4 / 域名原样输出；合法 IPv6 先规范化为 RFC 5952 文本
 * （小写、去前导零、最长零段压缩、去方括号），再按需加双引号：
 *   - 以冒号开头或结尾的 IPv6（如 `::`、`::1`、`2001:db8::`）会被 YAML 当作映射分隔符，必须加引号，
 *     否则整份订阅无法解析；
 *   - 规范形仍为「纯数字 + 单冒号」的 IPv6（如 `1:2:3:4:5:6:7:8`）会被 YAML 1.1 解析器
 *     （PyYAML 等）当成六十进制整数，也加引号（mihomo 的 yaml.v3 不误判，但引号更通用）。
 * 其余常规 IPv6 保持裸写，非 IPv6 输出保持原样。
 * @param {string} ip 端点地址
 * @returns {string} YAML 标量文本
 */
function yamlEndpointHost(ip) {
    const host = normalizeEndpointHost(ip);
    if (!host.includes(":")) return host;
    if (host.startsWith(":") || host.endsWith(":") || /^\d+(?::\d+)+$/.test(host)) {
        return JSON.stringify(host);
    }
    return host;
}

/**
 * 端口归一化：只接受 1..65535 的整数（字符串数字亦可），其余一律返回 0。
 *
 * 类型守卫：只处理 number 与 string，其余类型（null / undefined / 对象 / 数组 / 布尔等）直接返回 0。
 * 这样即使上游 JSON 的端口条目是不可字符串化的对象（如 `{"toString":null}`，`String()` 会抛 TypeError），
 * 也只按「无效端口」处理并回退缺省端口，不会让订阅生成失败（/sub 仍 200）。
 * @param {unknown} value 端口原值（number / string / 其它非法类型）
 * @returns {number} 合法端口，或 0 表示「无效」
 */
function normalizePort(value) {
    if (typeof value !== "number" && typeof value !== "string") return 0;
    const text = String(value).trim();
    if (!/^\d{1,5}$/.test(text)) return 0;
    const port = Number(text);
    if (port < PORT_MIN || port > PORT_MAX) return 0;
    return port;
}

/**
 * 解析端点参数，支持 "ip"、"ip:port"、"[ipv6]:port" 与 {ip, port}，并自动 trim。
 *
 * 回退规则（稳健性）：
 *   - 端口缺失 / 非法（非整数、越界、非数字）→ 用 defaultPort
 *   - ip 缺失 / 非法（空串、含空白）→ ip 用 fallback.ip（显式给过合法端口时保留该端口）
 *
 * 注意：本函数无法区分「端口是显式写的」还是「回退到 defaultPort 的」。
 * 需要判断 ips 条目是否自带端口时用 explicitPortOf（返回 0 表示没有合法显式端口）。
 *
 * @param {string|{ip?: string, port?: number|string}|null|undefined} endpoint 端点原值
 * @param {number} defaultPort 端点没写端口时使用的端口
 * @param {{ip: string, port: number}} fallback 端点为空/非法时的兜底端点
 * @returns {{ip: string, port: number}} 解析后的端点
 */
function parseEndpoint(endpoint, defaultPort, fallback) {
    let ip = "";
    let portRaw;

    if (typeof endpoint === "string") {
        const text = endpoint.trim();
        if (text) {
            const bracketed = /^\[([^\]]+)\](?::([^:]*))?$/.exec(text);
            if (bracketed) {
                // [ipv6]:port 形式
                ip = bracketed[1].trim();
                portRaw = bracketed[2];
            } else {
                const first = text.indexOf(":");
                const last = text.lastIndexOf(":");
                if (first === -1) {
                    ip = text;
                } else if (first === last) {
                    // 恰好一个冒号才是 ip:port；首个冒号在 0 位说明缺 ip（如 ":443"），交给兜底
                    ip = text.slice(0, first).trim();
                    portRaw = text.slice(first + 1).trim();
                } else {
                    // 多个冒号 → 裸 IPv6，不拆端口
                    ip = text;
                }
            }
        }
    } else if (endpoint && typeof endpoint === "object") {
        ip = typeof endpoint.ip === "string" ? endpoint.ip.trim() : "";
        portRaw = endpoint.port;
    }

    const port = normalizePort(portRaw) || normalizePort(defaultPort) || fallback.port;
    if (!ip || /\s/.test(ip)) return { ip: fallback.ip, port };
    return { ip, port };
}

/**
 * 取 endpoints 配置里单条 ips 条目**自带的显式端口**（归一化为 1..65535；没有 / 非法返回 0）。
 *
 * 与 parseEndpoint 的拆分规则严格一致，但**不套缺省端口**，因此能区分「条目显式带了端口」
 * 与「端口只是回退出来的」：
 *   - 字符串：trim 后为空 → 0；`[ipv6]:port` → 取冒号后的端口并 normalizePort；
 *     恰好一个冒号且不在首位（`first === last && first > 0`）才是 `ip:port`，同样 normalizePort；
 *     无冒号 / 多个冒号（裸 IPv6）/ 冒号在首位（缺 ip，如 ":443"）→ 0；
 *   - 对象 `{ip, port}`（与 parseEndpoint 的对象支持保持一致）→ `normalizePort(entry.port)`；
 *   - 其它类型 → 0。
 *
 * 端口部分非法（"host:abc"、"host:70000"、"host:"、空白等）一律返回 0，调用方按
 * 「没有显式端口」处理（仍与 ports 列表交叉展开）。
 *
 * @param {unknown} entry ips 条目原值（字符串 / 对象 / 其它）
 * @returns {number} 合法显式端口（1..65535），或 0 表示「没有合法显式端口」
 */
function explicitPortOf(entry) {
    if (typeof entry === "string") {
        const text = entry.trim();
        if (!text) return 0;
        const bracketed = /^\[([^\]]+)\](?::([^:]*))?$/.exec(text);
        if (bracketed) return normalizePort(bracketed[2]);
        const first = text.indexOf(":");
        const last = text.lastIndexOf(":");
        if (first === -1 || first !== last || first <= 0) return 0;
        return normalizePort(text.slice(first + 1));
    }
    if (entry && typeof entry === "object") return normalizePort(/** @type {{port?: unknown}} */ (entry).port);
    return 0;
}

/**
 * 取某协议的缺省端点（端点参数为空或非法时的兜底）。
 * AmneziaWG 用 162.159.192.1:2408；MASQUE 用 dev.serverV4（缺则 162.159.198.2）:443。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object|null} masque 设备记录（其 serverV4 参与 MASQUE 兜底）
 * @returns {{ip: string, port: number}}
 */
function defaultEndpoint(protocol, masque) {
    if (protocol === PROTOCOL_AWG) return { ip: AWG_DEFAULT_IP, port: AWG_DEFAULT_PORT };
    return {
        ip: (masque && masque.serverV4) || MASQUE_DEFAULT_IP,
        port: normalizePort(CFG.masquePort) || MASQUE_DEFAULT_PORT,
    };
}

/**
 * 是否为普通对象（排除 null 与数组）——校验端点配置块用。
 * @param {unknown} value 待判断的值
 * @returns {boolean}
 */
function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * 归一化协议块里的可选 `ipv6s` 字段：非空数组才有效（复制一份），其余返回 null。
 * 端口不单独配置，统一复用该协议原有的 `ports` 字段。
 * @param {unknown} value 协议块里的 ipv6s 值
 * @returns {unknown[]|null} 合法 ipv6s 数组副本，非法时 null
 */
function normalizeIpv6s(value) {
    return Array.isArray(value) && value.length > 0 ? value.slice() : null;
}

/**
 * 从上游 ips.json 的解析结果里挑出合法端点配置块（「一个有效块都没有」返回 null）。
 *
 * 合法条件（逐 key 判定）：key 形态合法（`IPS_JSON_KEY_RE`）、配置块是普通对象、
 * `ips` 是非空数组、`ports` 是非空数组。合法的块复制成 `{ips:[...], ports:[...]}`
 * 进入结果集；可选 `ipv6s` 字段为非空数组时一并保留（供 IPv6 来源的订阅追加补充节点，
 * 端口复用该块的 `ports`）。非法的块整体跳过（该 key 保留内置回退）；非法 `ipv6s`
 * 仅丢弃 ipv6s 字段，不影响 IPv4 配置。
 *
 * @param {unknown} data `await res.json()` 的解析结果
 * @returns {Record<string, {ips: unknown[], ports: unknown[], ipv6s?: unknown[]}>|null} 合法配置块集合，无有效块时 null
 */
function pickRemoteEndpoints(data) {
    if (!isPlainObject(data)) return null;
    const picked = /** @type {Record<string, {ips: unknown[], ports: unknown[], ipv6s?: unknown[]}>} */ ({});
    let count = 0;
    for (const key of Object.keys(data)) {
        if (!IPS_JSON_KEY_RE.test(key)) continue;
        const block = data[key];
        if (!isPlainObject(block)) continue;
        if (!Array.isArray(block.ips) || block.ips.length === 0) continue;
        if (!Array.isArray(block.ports) || block.ports.length === 0) continue;
        const item = /** @type {{ips: unknown[], ports: unknown[], ipv6s?: unknown[]}} */ ({ ips: block.ips.slice() });
        const ipv6s = normalizeIpv6s(block.ipv6s);
        if (ipv6s) item.ipv6s = ipv6s;
        item.ports = block.ports.slice();
        picked[key] = item;
        count += 1;
    }
    return count ? picked : null;
}

/**
 * 实时拉取上游端点配置 `${rawBase(env)}/ips.json`（3 秒超时，仅 2xx 视为成功）。
 *
 * 任何失败（网络异常 / 超时 / 非 2xx / 响应不是 JSON / 结构非法）都返回 null，
 * 绝不抛错：调用方按「没有远程配置」回退内置 `CFG.endpoints`。
 *
 * 上游请求不设置固定的 User-Agent：只有调用方传来非空 `ua`（访问者请求的 User-Agent）时
 * 才原样透传该头，`ua` 为空串时不设置 `User-Agent`（不伪造、不落回固定 UA）。
 * @param {object} env Worker 环境（ADMIN_RAW_BASE 可选）
 * @param {string} [ua] 访问者请求的 User-Agent（原样透传；空串表示不设置上游 UA 头）
 * @returns {Promise<Record<string, {ips: unknown[], ports: unknown[]}>|null>} 合法远程配置块，或 null
 */
async function fetchRemoteEndpoints(env, ua = "") {
    const headers = /** @type {Record<string, string>} */ ({});
    if (typeof ua === "string" && ua) headers["User-Agent"] = ua;
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try { controller.abort(); } catch { /* 忽略 */ }
    }, IPS_JSON_TIMEOUT_MS);
    try {
        const res = await fetch(`${rawBase(env)}/${IPS_JSON_FILE}`, {
            method: "GET",
            headers,
            signal: controller.signal,
        });
        if (!res || !res.ok) return null;
        const data = await res.json();
        return pickRemoteEndpoints(data);
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 解析本次请求实际使用的端点配置：内置 `CFG.endpoints` 打底，上游 ips.json 的同名 key 覆盖。
 *
 * 浅合并语义：远程合法的 key 覆盖内置同名 key，远程缺失 / 非法的 key 保留内置回退。
 * 返回新对象（不修改全局 `CFG.endpoints`），避免并发请求互相污染。
 *
 * 向下兼容（老格式远程 ips.json 只有共享键 MASQUE、没有 MASQUE_H2 / MASQUE_H3）：
 * 此时保持老语义「MASQUE 同时控制 H2 与 H3」——移除内置的单独协议键，让 H2 / H3 都回落到
 * 远程 MASQUE；若远程已显式给出某协议的单独键，则该协议用远程单独键，不受影响。
 * @param {object} env Worker 环境
 * @param {string} [ua] 访问者请求的 User-Agent（原样透传给上游；空串则上游请求不设置 UA 头）
 * @returns {Promise<object>} 本次请求使用的端点配置（永不为 null）
 */
async function resolveEndpoints(env, ua = "") {
    const base = isPlainObject(CFG.endpoints) ? CFG.endpoints : {};
    const remote = await fetchRemoteEndpoints(env, ua);
    const merged = { ...base, ...(remote || {}) };
    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
    if (remote && hasOwn(remote, MASQUE_ENDPOINT_KEY)) {
        // 旧版 ips.json 只写了共享 MASQUE：不能被内置新增的 MASQUE_H2（或未来内置的 MASQUE_H3）抢占，
        // 否则老用户自定义的 MASQUE 对 H2 会悄悄失效。
        for (const protocol of [PROTOCOL_H2, PROTOCOL_H3]) {
            if (!hasOwn(remote, protocol)) delete merged[protocol];
        }
    }
    return merged;
}

/**
 * 取某协议的端点配置块（默认取 `CFG.endpoints` 里的 `{ips, ports}`）。
 * 查找顺序：先按协议名取（如 MASQUE_H2 / MASQUE_H3 单独覆盖自己的 IP 与端口），
 * 该协议没有单独配置块时，MASQUE 系列再回落到老的共享键 MASQUE（向下兼容）。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取的合并结果）
 * @returns {{ips?: unknown[], ports?: unknown[], ipv6s?: unknown[]}|null} 端点配置块，缺失时 null
 */
function endpointConfig(protocol, endpoints = CFG.endpoints) {
    const all = isPlainObject(endpoints) ? endpoints : {};
    const own = all[protocol];
    if (isPlainObject(own)) return own;
    if (protocol === PROTOCOL_AWG) return null;
    const shared = all[MASQUE_ENDPOINT_KEY];
    return isPlainObject(shared) ? shared : null;
}

/**
 * 解析严格 IPv4 点分十进制为 32 位无符号整数。
 * 仅接受 4 段十进制 0–255（不接受十六进制、简写或空段），否则返回 null。
 * @param {string} text 已 trim 的 IPv4 文本
 * @returns {number|null} 32 位无符号整数，非法返回 null
 */
function parseIpv4(text) {
    if (typeof text !== "string") return null;
    const parts = text.split(".");
    if (parts.length !== IPV4_OCTET_COUNT) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const octet = Number(part);
        if (octet > IPV4_OCTET_MAX) return null;
        value = value * 256 + octet;
    }
    return value >>> 0;
}

/**
 * 32 位无符号整数转 IPv4 点分十进制。
 * @param {number} value 32 位整数（高位溢出部分忽略）
 * @returns {string} 形如 "162.159.192.37" 的 IPv4 字符串
 */
function formatIpv4(value) {
    const n = value >>> 0;
    return [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");
}

/**
 * 用 crypto.getRandomValues 在 [0, size) 上近似均匀取一个整数。
 * 采用拒绝采样消除取模偏差（避免 Math.random() * size 在 2^32 量级上的精度/分布问题）。
 * @param {number} size 取样空间大小，取值 1..2^32（含 2^32；非法/≤1 时按 1 处理）
 * @returns {number} [0, size) 内的随机整数
 */
function randomUint32Below(size) {
    const span = Math.floor(Number(size));
    if (!(span > 1)) return 0;
    // 有效区间 [0, limit)：limit 是 span 的最大整数倍且 ≤ 2^32，仅此区间内取模才等概率
    const limit = Math.floor(UINT32_SPACE / span) * span;
    const buf = new Uint32Array(1);
    for (; ;) {
        crypto.getRandomValues(buf);
        const r = buf[0];
        if (r < limit) return r % span;
    }
}

/**
 * 解析 IPv4 CIDR（a.b.c.d/p）并在网段内随机取一个主机地址。
 *
 * 规则：
 *   - 仅识别严格 IPv4 CIDR：4 段十进制 0–255 + 整数 prefix 0–32，允许首尾空白；
 *   - prefix ≤ 30：排除网络地址（主机位全 0）与广播地址（主机位全 1），在可用主机地址中均匀随机；
 *   - prefix 为 31 / 32：使用网段内全部地址（/31 两个地址，/32 即该地址本身）；
 *   - 任何非法输入返回 null（调用方回退该协议缺省 IP），不会把带 "/" 的原始串泄漏出去。
 *
 * @param {string} text CIDR 文本（可含首尾空白）
 * @returns {string|null} 随机选出的 IPv4 点分十进制，或 null 表示非法 CIDR
 */
function randomIpFromCidr(text) {
    if (typeof text !== "string") return null;
    const match = /^([^/\s]+)\/(\d{1,2})$/.exec(text.trim());
    if (!match) return null;
    const base = parseIpv4(match[1]);
    if (base === null) return null;
    const prefix = Number(match[2]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > IPV4_PREFIX_MAX) return null;

    // 主机位数 → 网段大小（1 .. 2^32，2^32 在 double 下精确表示）与主机位掩码
    const hostBits = IPV4_PREFIX_MAX - prefix;
    const size = Math.pow(2, hostBits);
    const hostMask = size - 1;
    // 网络地址（主机位清零）。~hostMask 是 32 位按位取反，结果用 >>> 0 还原为无符号
    const network = ((base & ~hostMask) >>> 0);

    // 可用主机地址区间：[usableStart, usableStart + usableCount)
    const usableStart = prefix <= 30 ? 1 : 0;
    const usableCount = prefix <= 30 ? size - 2 : size;
    if (usableCount <= 0) return null;
    const offset = usableStart + randomUint32Below(usableCount);
    return formatIpv4((network + offset) >>> 0);
}

/**
 * 解析 IPv6 字面量为 128 位无符号整数（支持 `::` 压缩、大小写与末尾内嵌 IPv4）。
 * 仅用于端点配置与来源地址判定，严格拒绝空串、空白、`%zone` 与非法段。
 * @param {string} text IPv6 文本（可带方括号）
 * @returns {BigInt|null} 128 位整数，非法返回 null
 */
function parseIpv6BigInt(text) {
    if (typeof text !== "string") return null;
    let s = text.trim().toLowerCase();
    if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
    if (!s || /\s/.test(s) || s.includes("%")) return null;
    // 内嵌 IPv4 只能出现在整个地址的末尾（最后一个冒号之后），且不能带前导零
    if (s.includes(".")) {
        const lastColon = s.lastIndexOf(":");
        if (lastColon < 0) return null;
        if (s.slice(0, lastColon).includes(".")) return null;
        if (!s.slice(lastColon + 1).includes(".")) return null;
    }

    const parsePart = (part) => {
        if (part === "") return [];
        const segs = part.split(":");
        const out = [];
        for (let i = 0; i < segs.length; i += 1) {
            const seg = segs[i];
            if (!seg) return null;
            if (seg.includes(".")) {
                if (i !== segs.length - 1) return null;
                const v4 = parseIpv4(seg);
                if (v4 === null) return null;
                if (seg.split(".").some((p) => p.length > 1 && p.startsWith("0"))) return null;
                out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
                out.push(parseInt(seg, 16));
            }
        }
        return out;
    };

    const halves = s.split("::");
    let groups;
    if (halves.length > 2) return null;
    if (halves.length === 2) {
        const left = parsePart(halves[0]);
        const right = parsePart(halves[1]);
        if (!left || !right) return null;
        const missing = 8 - (left.length + right.length);
        if (missing < 1) return null;
        groups = [...left, ...new Array(missing).fill(0), ...right];
    } else {
        const all = parsePart(s);
        if (!all || all.length !== 8) return null;
        groups = all;
    }
    let value = 0n;
    for (const g of groups) value = (value << 16n) | BigInt(g);
    return value;
}

/**
 * 把 128 位无符号整数格式化为 RFC 5952 风格的压缩 IPv6 文本（小写，最长连续 0 段压缩为 ::）。
 * @param {BigInt} value 128 位整数
 * @returns {string} IPv6 文本
 */
function formatIpv6(value) {
    let n = BigInt(value) & ((1n << 128n) - 1n);
    const groups = new Array(8);
    for (let i = 7; i >= 0; i -= 1) {
        groups[i] = Number(n & 0xffffn);
        n >>= 16n;
    }
    let bestStart = -1;
    let bestLen = 0;
    for (let i = 0; i < 8;) {
        if (groups[i] !== 0) {
            i += 1;
            continue;
        }
        let j = i;
        while (j < 8 && groups[j] === 0) j += 1;
        if (j - i > bestLen) {
            bestStart = i;
            bestLen = j - i;
        }
        i = j;
    }
    if (bestLen < 2) return groups.map((g) => g.toString(16)).join(":");
    const left = groups.slice(0, bestStart).map((g) => g.toString(16)).join(":");
    const right = groups.slice(bestStart + bestLen).map((g) => g.toString(16)).join(":");
    return `${left}::${right}`;
}

/**
 * 判断文本是否为合法 IPv6 字面量（可带方括号；不接受带端口写法与 IPv4）。
 * @param {string} text 待判断文本
 * @returns {boolean}
 */
function isIpv6Address(text) {
    if (typeof text !== "string") return false;
    const s = text.trim();
    if (!s || !s.includes(":")) return false;
    return parseIpv6BigInt(s) !== null;
}

/**
 * 端点地址归一化：合法 IPv6 字面量（可带方括号、大小写、未压缩、内嵌 IPv4）统一成
 * RFC 5952 规范文本（小写、去前导零、最长零段压缩为 `::`、去掉方括号）；
 * IPv4 / 域名 / 非法串原样返回。导出 YAML 与小火箭链接共用，避免方括号嵌套或非规范写法。
 * @param {string} ip 端点地址
 * @returns {string} 规范化后的端点地址
 */
function normalizeEndpointHost(ip) {
    const value = isIpv6Address(ip) ? parseIpv6BigInt(ip) : null;
    return value === null ? String(ip) : formatIpv6(value);
}

/**
 * 解析 IPv6 CIDR（如 `2606:4700:d0::/48`）并在网段内随机取一个地址。
 * 规则：prefix 0..128 合法；/128 返回原地址本身；prefix < 128 清零主机位后随机填充主机位，
 * 并避开全零主机位（网络地址）。非法输入返回 null（IPv6 补充端点会跳过该条目，不写入非法串）。
 * @param {string} text IPv6 CIDR 文本（可含首尾空白）
 * @returns {string|null} 随机 IPv6 地址，或 null
 */
function randomIpv6FromCidr(text) {
    if (typeof text !== "string") return null;
    const match = /^([^/\s]+)\/(\d{1,3})$/.exec(text.trim());
    if (!match) return null;
    const base = parseIpv6BigInt(match[1]);
    if (base === null) return null;
    const prefix = Number(match[2]);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) return null;
    const hostBits = 128 - prefix;
    if (hostBits === 0) return formatIpv6(base);
    const allOnes = (1n << 128n) - 1n;
    const hostMask = (1n << BigInt(hostBits)) - 1n;
    const network = base & (allOnes ^ hostMask);
    const byteLen = Math.ceil(hostBits / 8);
    const bytes = new Uint8Array(byteLen);
    crypto.getRandomValues(bytes);
    let rand = 0n;
    for (const b of bytes) rand = (rand << 8n) | BigInt(b);
    rand &= hostMask;
    if (rand === 0n) rand = 1n; // 避开网络地址；hostBits >= 1 时 1 一定在主机位范围内
    return formatIpv6(network | rand);
}

/**
 * 把某协议的端点配置展开成节点端点列表（默认 **IP 外层、端口内层** 的笛卡尔积）。
 *
 * 两种 ips 条目形态：
 *   - **自带合法端口**（"engage.cloudflareclient.com:4500"、"211.47.66.131:50044"、
 *     "[2001:db8::1]:4500"、{ip, port} 等，端口由 explicitPortOf 判定）→ **只生成 1 个节点**，
 *     端口就用该条目预设的端口，**不再与 ports 列表交叉展开**；
 *   - **不带端口 / 端口非法**（普通 IP、域名、裸 IPv6、IPv4 CIDR、"host:abc"、"host:70000"、"host:"）→
 *     与下方 ports 列表交叉展开（端口一律以 ports 为准，端口部分由 parseEndpoint 丢弃）。
 *
 * ips 条目支持：普通 IP / 域名 / IPv6 字面量（原样保留），以及严格 IPv4 CIDR
 * （如 "162.159.192.0/24"：每次生成订阅时在网段内随机取一个主机地址，prefix ≤ 30 排除
 * 网络地址与广播地址，/31、/32 不过滤；每个 CIDR 条目仍只产生 1 个 IP）。
 * CIDR 条目也可以带显式端口（如 "162.159.192.0/24:4500"）：随机得到的 IP + 固定 4500 单节点
 * （parseEndpoint 会先把 `:4500` 拆掉，不会把端口混进 CIDR 解析）。
 *
 * 稳健性：配置缺失 / ips 为空 → 回退该协议缺省 IP；ports 为空 → 回退该协议缺省端口；
 * 非法 CIDR → 回退该协议缺省 IP（不把带 "/" 的原始串写进节点）；
 * 每个组合都过一遍 parseEndpoint，非法 ip / 端口按协议缺省值回退。
 * 因此无论配置怎么缺，都会至少返回 1 个端点（该协议的缺省单端点）。
 *
 * 条目顺序即输出顺序（生成proxies / 生成Shadowrocket链接按返回数组顺序编号，两条路径节点数一致）。
 * 节点数统计见 统计节点数：两者共用 explicitPortOf / endpointNodeCount 判定，不会漂移。
 *
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object|null} masque 设备记录（其 serverV4 参与 MASQUE 缺省 IP）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 来源为 IPv6 请求时追加该协议 `ipv6s` 的补充端点（端口复用 `ports`；默认 false）
 * @returns {Array<{ip: string, port: number}>} 展开后的端点列表，长度 ≥ 1
 */
function expandEndpoints(protocol, masque, endpoints = CFG.endpoints, includeIpv6 = false) {
    const fallback = defaultEndpoint(protocol, masque);
    const config = endpointConfig(protocol, endpoints);
    const rawIps = config && Array.isArray(config.ips) ? config.ips : [];
    const rawPorts = config && Array.isArray(config.ports) ? config.ports : [];
    const list = expandEndpointEntries(rawIps, rawPorts, fallback);
    if (!includeIpv6) return list;
    const ipv6s = config ? normalizeIpv6s(config.ipv6s) : null;
    if (!ipv6s) return list;
    // ipv6s 不单独配端口，统一复用该协议原有 ports
    return list.concat(expandEndpointEntries(ipv6s, rawPorts, fallback, { ipv6: true }));
}

/**
 * 展开一组 ips / ports（IPv4 与 IPv6 共用）。
 * IPv4：非法 CIDR 回退 fallback.ip（保持旧行为）；
 * IPv6：CIDR 走 randomIpv6FromCidr，非法 / 非 IPv6 条目直接跳过（不写入 IPv4 兜底，避免重复节点）。
 * @param {unknown[]} rawIps ips 条目数组
 * @param {unknown[]} rawPorts ports 数组
 * @param {{ip: string, port: number}} fallback 缺省端点
 * @param {{ipv6?: boolean}} [options] ipv6 标记
 * @returns {Array<{ip: string, port: number}>} 端点列表
 */
function expandEndpointEntries(rawIps, rawPorts, fallback, { ipv6 = false } = {}) {
    const ips = rawIps.length ? rawIps : [fallback.ip];
    const ports = rawPorts.length ? rawPorts : [fallback.port];
    const list = [];
    for (const ip of ips) {
        // 条目自带合法端口 → 只出 1 个该端口节点（忽略 ports 列表）；否则与全部 ports 交叉
        const presetPort = explicitPortOf(ip);
        // ip 部分也过一遍 parseEndpoint：带端口写法会先拆掉端口（如 CIDR:port / 域名:port）
        const ipOnly = parseEndpoint(ip, fallback.port, fallback).ip;
        let resolvedIp;
        if (ipOnly.includes("/")) {
            // IPv4 / IPv6 CIDR 各自随机取一个主机地址；IPv4 非法 CIDR 回退缺省 IP，IPv6 非法条目跳过
            resolvedIp = ipv6 ? randomIpv6FromCidr(ipOnly) : randomIpFromCidr(ipOnly);
            if (!resolvedIp) {
                if (ipv6) continue;
                resolvedIp = fallback.ip;
            }
        } else {
            resolvedIp = ipOnly;
            if (ipv6 && !isIpv6Address(resolvedIp)) continue;
        }
        // 合法 IPv6 统一规范为 RFC 5952 文本（字符串条目已去方括号，对象条目可能带方括号，这里一并处理）；
        // IPv4 与域名原样返回，非 IPv6 输出不受影响
        resolvedIp = normalizeEndpointHost(resolvedIp);
        if (presetPort > 0) {
            list.push(parseEndpoint({ ip: resolvedIp, port: presetPort }, fallback.port, fallback));
            continue;
        }
        for (const port of ports) {
            list.push(parseEndpoint({ ip: resolvedIp, port: /** @type {string|number} */ (port) }, fallback.port, fallback));
        }
    }
    return list;
}

/**
 * 单条 ips 条目在该协议下会生成多少个节点（expandEndpoints 与 统计节点数 共用的唯一判定）。
 * 自带合法显式端口 → 1（不与 ports 交叉）；否则 → ports 数量（调用方保证 ≥ 1）。
 * @param {unknown} entry ips 条目原值
 * @param {number} portCount 该协议生效的端口个数（ports 为空时调用方按 1 传入）
 * @returns {number} 该条目贡献的节点数
 */
function endpointNodeCount(entry, portCount) {
    return explicitPortOf(entry) > 0 ? 1 : portCount;
}

/**
 * 统计某份端点配置下各协议的节点数，产出公开统计接口（/stats）的 JSON 数据。
 *
 * 计数规则与 expandEndpoints 的展开规则完全一致（同一份 endpointConfig 解析结果 + 同一个
 * endpointNodeCount 判定）：配置块缺失 / ips 为空 → 按 1 个（无显式端口的）IP 计；
 * ports 为空 → 按 1 个端口计；逐 ips 条目求和：自带合法显式端口的条目计 1，其余计 ports 数量。
 * 字段名直接用协议原名（PROTOCOL_ORDER：AmneziaWG / MASQUE_H2 / MASQUE_H3），键顺序与协议顺序一致，
 * 末尾 `total` 为各协议节点数之和。默认内置配置返回形如
 * `{ ok: true, AmneziaWG: 60, MASQUE_H2: 14, MASQUE_H3: 28, total: 102 }`。
 *
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @returns {object} 统计对象（`ok` + 各协议节点数 + `total`）
 */
function 统计节点数(endpoints = CFG.endpoints) {
    const counts = {};
    let total = 0;
    for (const protocol of PROTOCOL_ORDER) {
        const config = endpointConfig(protocol, endpoints);
        const rawIps = config && Array.isArray(config.ips) ? config.ips : [];
        const rawPorts = config && Array.isArray(config.ports) ? config.ports : [];
        // 与 expandEndpoints 的取值一致：ips 为空视为 1 个缺省 IP 条目（无显式端口，此处用 null 占位），
        // ports 为空视为 1 个缺省端口
        const entries = rawIps.length ? rawIps : [null];
        const portCount = rawPorts.length ? rawPorts.length : 1;
        let count = 0;
        for (const entry of entries) count += endpointNodeCount(entry, portCount);
        counts[protocol] = count;
        total += count;
    }
    return { ok: true, ...counts, total };
}

/**
 * 分配唯一节点名：与已用名冲突时追加 -2 / -3 …（Clash/mihomo 不允许重名节点，
 * 重名会导致整份配置加载失败）。
 * @param {Set<string>} used 已用名集合（原地更新）
 * @param {string} base 基础名
 * @returns {string} 唯一节点名
 */
function uniqueNodeName(used, base) {
    if (!used.has(base)) {
        used.add(base);
        return base;
    }
    for (let i = 2; i <= 99; i += 1) {
        const candidate = `${base}-${i}`;
        if (!used.has(candidate)) {
            used.add(candidate);
            return candidate;
        }
    }
    throw new Error(`节点名冲突过多，无法为 ${base} 分配唯一名称`);
}

// AmneziaWG I1 伪造 DNS A 应答的域名池。
// 约束：① 域名本身托管在 Cloudflare（A 记录天然是 CF anycast IP，与 WARP 端点同属 CF 网络，
// 避免「应答指向非 CF IP、流量却发往 CF 端点」的语义矛盾）；② 选国内可正常访问、未被墙的站点，
// 不使用 google / medium / quora / patreon 等敏感域名；③ IP 取近期真实解析结果。
const AWG_I1_PROFILES = [
    { host: "www.cloudflare.com", ips: ["104.16.123.96", "104.16.124.96"] },
    { host: "www.ifanr.com", ips: ["172.66.132.166", "172.66.140.72"] },
    { host: "www.made-in-china.com", ips: ["104.18.15.186", "104.18.14.186"] },
    { host: "www.shopify.com", ips: ["104.18.42.163", "172.64.145.93"] },
    { host: "www.canva.com", ips: ["104.16.102.112", "104.16.103.112"] },
    { host: "www.udemy.com", ips: ["104.16.142.237", "104.16.143.237"] },
    { host: "www.paypal.com", ips: ["104.18.6.168", "104.18.7.168"] },
    { host: "www.digitalocean.com", ips: ["104.19.174.68", "104.19.173.68"] },
    { host: "www.namecheap.com", ips: ["104.19.251.10", "104.19.250.10"] },
    { host: "www.gitlab.com", ips: ["172.65.251.78"] },
    { host: "www.shein.com", ips: ["104.18.0.237", "104.18.1.237"] },
];
// 真实 DNS 应答常见 TTL 档位，避免固定 4186 这种显眼值
const AWG_I1_TTL = [60, 120, 300, 600, 900, 1800, 3600];

/**
 * 生成一个 AmneziaWG 混淆参数的结构化取值（不依赖任何输出格式）。
 *
 * 取值约束（与 WARP / 标准 WG 兼容性相关，勿随意改动）：
 *   - s1/s2 固定 0、h1..h4 固定 1..4：保持标准 WireGuard 握手类型字，改了 WARP 服务端不认；
 *   - jc=4..6、jmin=10..50、jmax=jmin+20..100：落在已验证可用区间内，仅做客户端侧
 *     握手前垃圾噪声，WARP 服务端丢弃，不参与握手解析；
 *   - i1：DNS A 应答伪装包（qc=0x8180，RD/RA 置位），从域名池 + TTL 档位中选，
 *     2 字节 DNS 事务 ID 仍由客户端 `<r 2>` 运行时随机。
 *
 * 全部取值由 `${dev.privateKey}|${endpoint.ip}|${endpoint.port}` 的 md5 派生：
 * 同一节点每次拉订阅结果稳定（可复算、不抖动），不同节点/不同用户各不相同，
 * 不会出现全网共用一套固定混淆指纹的问题。
 *
 * @param {object} dev AmneziaWG 设备记录（需含 privateKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @returns {{jc: number, jmin: number, jmax: number,
 *            s1: number, s2: number, h1: number, h2: number, h3: number, h4: number,
 *            i1: string}} 混淆参数字段（YAML 与 Shadowrocket 共用）
 */
function awgObfsFields(dev, endpoint) {
    const seed = md5(`${dev.privateKey}|${endpoint.ip}|${endpoint.port}|awg-obfs`);
    const pick = (start, span) => parseInt(seed.slice(start, start + 4), 16) % span;

    const jc = 4 + pick(0, 3);               // 4..6
    const jmin = 10 + pick(4, 41);           // 10..50
    const jmax = jmin + 20 + pick(8, 81 - jmin); // jmin+20 .. 100

    const profile = AWG_I1_PROFILES[pick(12, AWG_I1_PROFILES.length)];
    const ip = profile.ips[pick(16, profile.ips.length)].split(".").map(Number);
    const ttl = AWG_I1_TTL[pick(20, AWG_I1_TTL.length)];

    // 构造 DNS 应答报文（不含开头的 2 字节事务 ID，由 <r 2> 运行时生成）：
    //   12 字节头（2 字节 ID 运行时补）→ QNAME → QTYPE/QCLASS → 应答（c00c 指针 → QNAME）
    const pkt = [0x81, 0x80, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00];
    for (const label of profile.host.split(".")) {
        pkt.push(label.length);
        for (let i = 0; i < label.length; i++) pkt.push(label.charCodeAt(i));
    }
    pkt.push(0x00, 0x00, 0x01, 0x00, 0x01);                      // QNAME 结束 + QTYPE=A/QCLASS=IN
    pkt.push(0xc0, 0x0c, 0x00, 0x01, 0x00, 0x01);                // 应答名指针 + TYPE=A/CLASS=IN
    pkt.push((ttl >>> 24) & 255, (ttl >>> 16) & 255, (ttl >>> 8) & 255, ttl & 255, 0x00, 0x04);
    pkt.push(ip[0], ip[1], ip[2], ip[3]);
    const hex = pkt.map((b) => (b & 255).toString(16).padStart(2, "0")).join("");

    // 结构化结果：YAML（awgObfsOption）与 Shadowrocket（wg:// 的 obfsParam JSON）共用同一套派生，
    // 避免两处各自取值后发生漂移。
    return {
        jc,
        jmin,
        jmax,
        s1: 0,
        s2: 0,
        h1: 1,
        h2: 2,
        h3: 3,
        h4: 4,
        i1: `<r 2><b 0x${hex}>`,
    };
}

/**
 * 生成 amnezia-wg-option 的内联文本（mihomo YAML 用）。
 * 取值来源见 awgObfsFields；本函数的输出必须保持逐字节稳定。
 * @param {object} dev AmneziaWG 设备记录（需含 privateKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @returns {string} 可直接嵌入 YAML 的 `{jc: ..., i1: "..."}` 单行文本
 */
function awgObfsOption(dev, endpoint) {
    const f = awgObfsFields(dev, endpoint);
    return `{jc: ${f.jc}, jmin: ${f.jmin}, jmax: ${f.jmax}, s1: ${f.s1}, s2: ${f.s2}, `
        + `h1: ${f.h1}, h2: ${f.h2}, h3: ${f.h3}, h4: ${f.h4}, i1: "${f.i1}"}`;
}

/**
 * 生成一个 AmneziaWG（wireguard + amnezia-wg-option）节点。
 *
 * peer 下输出 `reserved: [b0, b1, b2]`（取自设备记录，见 wgReserved；旧记录兜底 0, 0, 0）。
 *
 * @param {object} dev AmneziaWG 设备记录（KV warp:wg:v1，含 privateKey）
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint]
 *        连接端点：字符串 "ip" 或 "ip:port"，或对象 {ip, port}。
 *        省略/为空时回退 162.159.192.1；端口缺失/非法时回退 2408。
 * @param {string} [name] 节点名；省略时用纯协议标签 AmneziaWG
 * @returns {string} YAML 列表项文本（首字符为 "\n"）
 */
function GetAmneziaWG(dev, endpoint, name = PROTOCOL_AWG, ipv6Tunnel = false) {
    assertWgPrivateKey(dev.privateKey);
    const fallback = defaultEndpoint(PROTOCOL_AWG, undefined);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    const v6 = (ipv6Tunnel || CFG.enableIpv6) && dev.addressV6 ? `\n    ipv6: ${withMask(dev.addressV6, "/128")}` : "";
    const allowed = v6 ? "['0.0.0.0/0', '::/0']" : "['0.0.0.0/0']";
    // reserved 是每个设备各自的 3 字节（来自注册响应 client_id），旧记录兜底 0, 0, 0
    const reserved = wgReserved(dev).join(", ");
    return `
  - name: ${JSON.stringify(String(name))}
    type: wireguard
    private-key: "${dev.privateKey}"${v6}
    ip: 172.16.0.2
    peers:
      - server: ${yamlEndpointHost(target.ip)}
        port: ${target.port}
        public-key: "${dev.serverPublicKey || WG_SERVER_PUBLIC_KEY}"
        reserved: [${reserved}]
        allowed-ips: ${allowed}
        persistent-keepalive: 25
    amnezia-wg-option: ${awgObfsOption(dev, target)}
    mtu: ${CFG.mtu}
    udp: true
    remote-dns-resolve: true
    dns: [ ${CFG.dns.join(", ")} ]
`;
}

/**
 * 生成一个 MASQUE 节点（network 决定 quic → H3 / h2 → H2）。
 *
 * @param {object} dev MASQUE 设备记录（KV warp:masque:v1，含 publicKey）
 * @param {string|{ip?: string, port?: number|string}|null|undefined} endpoint
 *        连接端点："ip" / "ip:port" / {ip, port}；省略时用 dev.serverV4 || 162.159.198.2，
 *        端口缺失/非法时回退 CFG.masquePort || 443（不再取 dev.ports[0]）。
 * ip / ipv6 输出裸地址（不带掩码，缺省回退 172.16.0.2），与 GetAmneziaWG 的裸 IP 写法一致。
 *
 * @param {string} name 节点名
 * @param {"quic"|"h2"} network 传输网络
 * @returns {string} YAML 列表项文本（首字符为 "\n"）
 */
function masqueNode(dev, endpoint, name, network, ipv6Tunnel = false) {
    if (!dev || !dev.publicKey) throw new Error("MASQUE 设备缺少边缘公钥，无法 pinning");
    const protocol = network === "h2" ? PROTOCOL_H2 : PROTOCOL_H3;
    const fallback = defaultEndpoint(protocol, dev);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    // ip / ipv6 去掉掩码输出裸地址：mihomo 对无 "/" 的 ip / ipv6 会自动补 /32 / /128，
    // 最终前缀解析不变，同时兼容按裸 IP 校验 ip 字段的客户端（如 iOS Karing，issue #32）
    const ip = String(dev.addressV4 || "").split("/")[0].trim() || "172.16.0.2";
    const ipv6 = (ipv6Tunnel || CFG.enableIpv6) && dev.addressV6 ? String(dev.addressV6).split("/")[0].trim() : "";
    const v6 = ipv6 ? `\n    ipv6: ${ipv6}` : "";
    return `
  - name: ${JSON.stringify(String(name))}
    type: masque
    server: ${yamlEndpointHost(target.ip)}
    port: ${target.port}${network === "h2" ? "\n    network: h2" : ""}
    uri: ${EDGE_URI}
    sni: ${随机SNI域名()}
    private-key: "${dev.privateKey}"
    public-key: "${dev.publicKey}"${v6}
    ip: ${ip}
    congestion-controller: bbr
    ip-stack:
      mode: auto
    handshake-timeout: 5
    mtu: ${CFG.mtu}
    udp: true
    remote-dns-resolve: true
    dns: [ ${CFG.dns.join(", ")} ]
`;
}

/**
 * 生成一个 MASQUE over HTTP/3（QUIC）节点。
 * @param {object} dev MASQUE 设备记录
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint] 连接端点，缺省端口 443
 * @param {string} [name] 节点名，省略时用 MASQUE_H3
 * @returns {string} YAML 列表项文本
 */
function GetMASQUEH3(dev, endpoint, name = PROTOCOL_H3, ipv6Tunnel = false) {
    return masqueNode(dev, endpoint, name, "quic", ipv6Tunnel);
}

/**
 * 生成一个 MASQUE over HTTP/2（TCP）节点。
 * @param {object} dev MASQUE 设备记录
 * @param {string|{ip?: string, port?: number|string}|null} [endpoint] 连接端点，缺省端口 443
 * @param {string} [name] 节点名，省略时用 MASQUE_H2
 * @returns {string} YAML 列表项文本
 */
function GetMASQUEH2(dev, endpoint, name = PROTOCOL_H2, ipv6Tunnel = false) {
    return masqueNode(dev, endpoint, name, "h2", ipv6Tunnel);
}

/**
 * 按协议分派到对应的节点生成函数。
 * @param {string} protocol 协议标签（PROTOCOL_*）
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {{ip: string, port: number}} endpoint 已解析的端点
 * @param {string} name 节点名
 * @returns {string} YAML 列表项文本
 */
function renderProxy(protocol, wg, masque, endpoint, name, ipv6Tunnel = false) {
    if (protocol === PROTOCOL_AWG) return GetAmneziaWG(wg, endpoint, name, ipv6Tunnel);
    if (protocol === PROTOCOL_H2) return GetMASQUEH2(masque, endpoint, name, ipv6Tunnel);
    return GetMASQUEH3(masque, endpoint, name, ipv6Tunnel);
}

/**
 * 生成全部节点（按端点配置展开：默认 IP 外层、端口内层；自带合法端口的 ips 条目只出 1 个节点）与平铺的节点名列表。
 *
 * 端点配置默认取内置 CFG.endpoints，也可由调用方传入在线解析的 endpoints 参数
 * （内置 + 远程 ips.json 合并结果）。
 * 节点总数与分协议数量取决于本次生效的端点配置，不在注释里硬编码。
 * 命名约定：`协议-序号`（序号按协议各自从 1 递增，节点名不含端点，端点见各节点 server/port），
 * 例：AmneziaWG-1 / MASQUE_H2-1 / MASQUE_H3-1。
 * 节点块顺序与节点名顺序一致：AmneziaWG → MASQUE_H2 → MASQUE_H3。
 * 全部节点名经 Set 去重（冲突时追加 -2 / -3 …），保证不出现重名节点。
 *
 * @param {object} wg AmneziaWG 设备记录（KV warp:wg:v1）
 * @param {object} masque MASQUE 设备记录（KV warp:masque:v1）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时在各协议 IPv4 节点后追加 ipv6s 补充节点）
 * @returns {{proxies: string, nodeNames: string[]}}
 *          proxies 首字符为 "\n"；nodeNames 顺序与 proxies 中的节点顺序一致。
 */
function 生成proxies(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, ipv6Tunnel = false, exclude = []) {
    const used = new Set();
    const nodeNames = [];
    const blocks = [];

    for (const protocol of activeProtocolOrder(exclude)) {
        // 每协议独立展开（序号各自从 1 起）；IPv6 来源时同协议 IPv4 在前、IPv6 补充节点在后，序号连续
        expandEndpoints(protocol, masque, endpoints, includeIpv6).forEach((endpoint, index) => {
            const baseName = `${protocol}-${index + 1}`;
            const name = uniqueNodeName(used, baseName);
            nodeNames.push(name);
            blocks.push(renderProxy(protocol, wg, masque, endpoint, name, ipv6Tunnel));
        });
    }
    return { proxies: blocks.join(""), nodeNames };
}

/* ==== IPV6_TOGGLE_HELPERS_START ==== */
/* ---------------------------------------------------------------------------
 * 7.y 隧道内 IPv6 开关（面板「隧道 IPv6」维护；KV: setting:ipv6:v1）
 *
 * 关闭（默认）：订阅里所有节点只带 IPv4 地址，mihomo 全局 ipv6 / dns.ipv6 为 false。
 * 打开：节点追加 ipv6 字段（AmneziaWG 为 <addressV6>/128 并放开 ::/0；MASQUE 为裸地址），
 *       mihomo 全局 ipv6 / dns.ipv6 改为 true。Shadowrocket 链接格式没有 IPv6 字段，不受影响。
 * 任何读取失败都按关闭处理，订阅照常生成。
 * ------------------------------------------------------------------------- */
const KV_IPV6_TUNNEL = "setting:ipv6:v1";

/** 归一化开关值：只认 KV 里的 { enabled: true }（兼容 true / 1 / "true" / "1"）。 */
function normalizeTunnelIpv6(raw) {
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const v = raw.enabled;
        if (typeof v === "boolean") return v;
        if (typeof v === "number") return v === 1;
        if (typeof v === "string") return v.toLowerCase() === "true" || v === "1";
    }
    return false;
}

/** 读取 KV 里的隧道内 IPv6 开关；缺省 / 失败 / 数据损坏一律 false。 */
async function loadTunnelIpv6(env) {
    try {
        if (!env || !env.KV) return false;
        return normalizeTunnelIpv6(await kvJson(env, KV_IPV6_TUNNEL));
    } catch {
        return false;
    }
}

/** 写入 KV 里的隧道内 IPv6 开关；成功返回 true。 */
async function saveTunnelIpv6(env, enabled) {
    if (!env || !env.KV) return false;
    return await kvPutJson(env, KV_IPV6_TUNNEL, { enabled: enabled === true, at: Date.now() });
}
/* ==== IPV6_TOGGLE_HELPERS_END ==== */

/* ==== NODE_OPTIONS_HELPERS_START ==== */
/* ---------------------------------------------------------------------------
 * 7.z 节点下发过滤 + 订阅自动更新间隔（面板「节点下发」维护；KV: setting:nodes:v1）
 *
 * exclude 列出「不下发」的节点类型：AmneziaWG / MASQUE_H2 / MASQUE_H3 / VPNGate。
 * 缺省（无记录 / 读取失败）一律不下发过滤 = 全部下发；三类 WARP 全勾掉时回退为全部下发，
 * 避免订阅里一个节点都没有。
 * 订阅链接自带 &interval=24（小时），/sub 按它回 profile-update-interval（1–168，非法回退 24）。
 * ------------------------------------------------------------------------- */
const KV_NODE_OPTIONS = "setting:nodes:v1";
const NODE_CATEGORIES = [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3, "VPNGate"];
const SUB_INTERVAL_DEFAULT_HOURS = 24;
const SUB_INTERVAL_MIN_HOURS = 1;
const SUB_INTERVAL_MAX_HOURS = 168;

/** 归一化节点下发过滤：只保留已知类型，按固定顺序去重。 */
function normalizeNodeOptions(raw) {
    const src = raw && Array.isArray(raw.exclude) ? raw.exclude : [];
    return { exclude: NODE_CATEGORIES.filter((name) => src.includes(name)) };
}

/** 读取 KV 里的节点下发过滤；缺省 / 失败 / 数据损坏一律「全部下发」。 */
async function loadNodeOptions(env) {
    try {
        if (!env || !env.KV) return normalizeNodeOptions(null);
        return normalizeNodeOptions(await kvJson(env, KV_NODE_OPTIONS));
    } catch {
        return normalizeNodeOptions(null);
    }
}

/** 写入节点下发过滤；返回是否写成功。 */
async function saveNodeOptions(env, raw) {
    try {
        if (!env || !env.KV) return false;
        return await kvPutJson(env, KV_NODE_OPTIONS, normalizeNodeOptions(raw));
    } catch {
        return false;
    }
}

/** 过滤后要生成的协议列表；全被勾掉时回退为全部下发。 */
function activeProtocolOrder(exclude) {
    const list = Array.isArray(exclude) ? exclude : [];
    const kept = PROTOCOL_ORDER.filter((p) => !list.includes(p));
    return kept.length ? kept : PROTOCOL_ORDER.slice();
}

/** /sub?interval=<小时>：自动更新间隔（1–168，缺省 / 非法回退 24）。 */
function parseSubInterval(url) {
    let raw = null;
    try { raw = url && url.searchParams ? url.searchParams.get("interval") : null; } catch { raw = null; }
    if (raw === null || raw === "" || !/^\d+$/.test(raw)) return SUB_INTERVAL_DEFAULT_HOURS;
    const n = Number(raw);
    if (!Number.isFinite(n)) return SUB_INTERVAL_DEFAULT_HOURS;
    return Math.min(SUB_INTERVAL_MAX_HOURS, Math.max(SUB_INTERVAL_MIN_HOURS, Math.trunc(n)));
}
/* ==== NODE_OPTIONS_HELPERS_END ==== */

/**
 * 把节点名列表渲染成流式列表里的带引号节点名（`"A", "B"`）。
 * JSON.stringify 天然带双引号并转义特殊字符；节点名含连字符与下划线，统一带引号更安全。
 * @param {string[]} nodeNames 节点名列表
 * @returns {string} 逗号分隔的带引号节点名；非数组按空列表处理
 */
function renderNodeNames(nodeNames) {
    const names = Array.isArray(nodeNames) ? nodeNames : [];
    return names.map((n) => JSON.stringify(String(n))).join(", ");
}

/**
 * 从落地节点名开头的国旗 emoji（两个区域指示符字母，如 🇯🇵）反解出国家代码（"JP"）。
 * 区域指示符 U+1F1E6..U+1F1FF 依次对应 A..Z；不是两位区域指示符开头（如白旗 🏳️ / 旧命名）返回空串。
 * @param {string} name 节点名
 * @returns {string} 两位大写国家代码或空串
 */
function vpnGateCountryCodeFromFlag(name) {
    const chars = Array.from(String(name === null || name === undefined ? "" : name));
    if (chars.length < 2) return "";
    const a = chars[0].codePointAt(0);
    const b = chars[1].codePointAt(0);
    if (a < 0x1F1E6 || a > 0x1F1FF || b < 0x1F1E6 || b > 0x1F1FF) return "";
    return String.fromCharCode(65 + (a - 0x1F1E6), 65 + (b - 0x1F1E6));
}
/** 落地节点类别在「🏠 落地家宽」成员列表里的排序优先级：住宅在前（0），机房在后（1）。 */
const VPNGATE_SORT_RANK_HOME = 0;
const VPNGATE_SORT_RANK_IDC = 1;

/**
 * 把成员名归一化成字符串（null / undefined 视为空串，与原渲染行为的「跳过空名」一致）。
 * @param {*} name 任意成员值
 * @returns {string} 归一化后的字符串（可能为空串）
 */
function normalizeVpnGateName(name) {
    return name === null || name === undefined ? "" : String(name);
}

/**
 * 取落地节点名的排序键：国家代码 / 类别优先级 / 序号数值。
 *
 * 节点命名为「<国旗 emoji> <中文国家名>-<住宅|机房>-<序号>」（国旗与国名之间有一个空格，如 `🇯🇵 日本-住宅-1`）：
 *   - 国家代码从开头的国旗 emoji 反解（区域指示符 → 字母），因此仍能按 ISO 代码 ASCII 升序排列；
 *   - 类别与序号取名字末尾的 `-(住宅|机房)-<序号>`（国家名里允许出现连字符，不影响后缀匹配）；
 *   - 白旗 🏳️（上游国家代码缺失 / 非 ISO 码时的兜底）没有国家代码，按 `ZZZ` 排在所有真实国家之后；
 *   - 不符合 `VPNGATE_NAME_RE` 的名字（旧命名、无空格展示名 `🇯🇵日本-住宅-1`、缺国名如 `🇯🇵 -住宅-1`、含换行等）返回 null（排在最后，调用方按「非法名排在所有合法名之后」处理）。
 * @param {string} name 归一化后的节点名
 * @returns {{cc: string, rank: number, index: number}|null} 排序键；非法名返回 null
 */
function vpnGateSortKey(name) {
    const text = normalizeVpnGateName(name);
    if (!VPNGATE_NAME_RE.test(text)) return null;
    const suffix = /-(住宅|机房)-([1-9]\d*)$/.exec(text);
    if (suffix === null) return null;
    let cc = vpnGateCountryCodeFromFlag(text);
    if (!cc) {
        if (!text.startsWith("🏳️")) return null;
        cc = "ZZZ";
    }
    return {
        cc,
        rank: suffix[1] === VPNGATE_LABEL_HOME ? VPNGATE_SORT_RANK_HOME : VPNGATE_SORT_RANK_IDC,
        index: Number(suffix[2]),
    };
}

/**
 * 「🏠 落地家宽」成员列表的排序比较器（内部函数，不导出；纯函数、确定性、严格全序，绝不返回 NaN）。
 *
 * 排序键优先级：
 *   1. 国家代码（由国旗 emoji 反解出的 ISO 代码）按 ASCII 升序（`AU` < `JP` < `KR` → 同国节点连成一段）；
 *   2. 同一国家内 `住宅` 排在 `机房` 前（VPNGATE_LABEL_HOME 优先于 VPNGATE_LABEL_IDC）；
 *   3. 同一国家 + 类别内序号按数值升序（`🇯🇵 日本-住宅-2` 在 `🇯🇵 日本-住宅-10` 前，不做字典序比较）；
 * 不符合新命名格式的名字（旧命名 / 防御性分支，正常流程不会出现）排在所有合法名之后，按字符串码升序；
 * 白旗节点（无国家代码）同样排在真实国家之后；键完全相同时返回 0，由 sort 的稳定性保持原有相对顺序。
 * @param {*} a 成员名
 * @param {*} b 成员名
 * @returns {number} 负数 / 0 / 正数（-1 / 0 / 1）
 */
function compareVpnGateNames(a, b) {
    const sa = normalizeVpnGateName(a);
    const sb = normalizeVpnGateName(b);
    const ka = vpnGateSortKey(sa);
    const kb = vpnGateSortKey(sb);
    // 非法名一律排后；两个都非法时按字符串码升序，保证全序
    if (ka === null || kb === null) {
        if (ka === null && kb === null) return sa < sb ? -1 : sa > sb ? 1 : 0;
        return ka === null ? 1 : -1;
    }
    if (ka.cc !== kb.cc) return ka.cc < kb.cc ? -1 : 1;
    if (ka.rank !== kb.rank) return ka.rank < kb.rank ? -1 : 1;
    // 用比较而非相减：序号极大时 Number 会溢出成 Infinity，相减会得到 NaN（比较不会）
    if (ka.index !== kb.index) return ka.index < kb.index ? -1 : 1;
    return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** 「🏠 落地自动」分组名（url-test，自动挑当前延迟最低的落地节点）。 */
const LANDING_AUTO_GROUP_NAME = "🏠 落地自动";
/** 「🏠 落地家宽」分组名（select，落地敏感流量专用；默认首项 🏠 落地自动）。 */
const LANDING_HOME_GROUP_NAME = "🏠 落地家宽";

/**
 * 过滤出有效的落地节点名（去掉 null / undefined / 空串）。
 * @param {string[]} vpnGateNames 落地节点名列表
 * @returns {string[]} 非空节点名列表；非数组按空列表处理
 */
function 有效落地节点名(vpnGateNames) {
    return (Array.isArray(vpnGateNames) ? vpnGateNames : [])
        .map((name) => (name === null || name === undefined ? "" : String(name)))
        .filter(Boolean);
}

/**
 * Clash Mi iOS 的 Network Extension 内存上限很紧：mihomo 启动时会对每个 url-test 组
 * 的全部成员做首轮健康检查，而每个 AmneziaWG / MASQUE 节点首次拨号都会创建独立的
 * 用户态协议栈。订阅里有上百个节点时，首轮测速会同时实例化几十个协议栈，扩展会被
 * iOS 以内存超限直接终止（表现为“一启动就自动关闭”）。
 *
 * 因此仅对 Clash Mi iOS 缩小「⚡ 自动选择」的测速候选：每类协议保留前 N 个代表节点。
 * 所有节点仍完整保留在 proxies 与「🚀 节点选择」手选列表中，只是不参与启动自动测速。
 */
const CLASHMI_IOS_AUTO_TEST_PER_PROTOCOL = 1;
/** Clash Mi iOS 的「🏠 落地自动」最多纳入的 VPN Gate OpenVPN 节点数（链式节点不受限）。 */
const CLASHMI_IOS_AUTO_TEST_LANDING_MAX = 2;
/** 「🤖 AI智能体」分组名（select，默认首项跟随「🏠 落地家宽」）。 */
const AI_AGENT_GROUP_NAME = "🤖 AI智能体";

/**
 * 从 WARP 节点名列表中按协议前缀各取前 limit 个，用于生成 Clash Mi iOS 的自动测速候选。
 * 节点名形如 AmneziaWG-1 / MASQUE_H2-14 / MASQUE_H3-28（重名时可能有 -2 后缀）。
 * 非数组或空列表原样返回空数组。
 * @param {string[]} nodeNames 全部 WARP 节点名
 * @param {number} [limit] 每类协议保留数量
 * @returns {string[]} 缩减后的自动测速候选名
 */
function selectAutoTestNodeNames(nodeNames, limit = CLASHMI_IOS_AUTO_TEST_PER_PROTOCOL) {
    const counts = new Map();
    const out = [];
    for (const raw of Array.isArray(nodeNames) ? nodeNames : []) {
        const name = raw === null || raw === undefined ? "" : String(raw);
        if (!name) continue;
        const proto = name.replace(/-\d+(?:-\d+)*$/, "");
        const used = counts.get(proto) || 0;
        if (used >= limit) continue;
        counts.set(proto, used + 1);
        out.push(name);
    }
    return out;
}

/**
 * 「🏠 落地家宽」与「🤖 AI智能体」两组共享的落地成员名数组（不含任何组首项）：
 * 依次是链式落地节点名（保持传入顺序 = KV 数组顺序，默认添加顺序、可在面板拖拽调整，不排序）与
 * VPN Gate 落地节点名（先排序再添加：国家代码升序 → 住宅优先于机房 → 序号数值升序，见 compareVpnGateNames），
 * 避免多国节点交错、序号跳跃；空名（null / undefined / ""）跳过；重复名只保留第一个；
 * 「🚀 节点选择」被排除（避免 AI 组绕过落地家宽直连 WARP，也避免落地组首项重复）；不修改传入数组。
 * @param {string[]} vpnGateNames VPN Gate 落地节点名列表（按 proxies 里的定义顺序传入，此处排序只影响分组）
 * @param {string[]} [chainNames] 链式落地节点名列表（按当前节点顺序传入，保持原顺序）
 * @returns {string[]} 去重后的落地节点名数组（顺序：链式传入顺序 → 排序后 VPN Gate）
 */
function buildLandingMemberNames(vpnGateNames, chainNames = []) {
    const names = Array.isArray(vpnGateNames) ? vpnGateNames : [];
    const sorted = names
        .map(normalizeVpnGateName)
        .filter((text) => text !== "")
        .sort(compareVpnGateNames);
    const chain = Array.isArray(chainNames) ? chainNames : [];
    const members = [];
    const seen = new Set(["🚀 节点选择"]);
    for (const raw of chain) {
        const text = normalizeVpnGateName(raw);
        if (text === "" || seen.has(text)) continue;
        seen.add(text);
        members.push(text);
    }
    for (const text of sorted) {
        if (seen.has(text)) continue;
        seen.add(text);
        members.push(text);
    }
    return members;
}

/**
 * 把「🏠 落地家宽」分组（落地敏感流量专用）的成员列表渲染成流式列表。
 * 无落地节点时返回 ["🚀 节点选择"]：敏感流量回退 WARP 直连（不套落地）。
 * 有落地节点（链式落地节点或 VPN Gate 节点）时：首项固定为「🏠 落地自动」（url-test，自动挑延迟最低的落地），
 * 第二项固定为「🚀 节点选择」（手动回退 WARP 直连），其后是链式节点（保持传入顺序）与全部 VPN Gate 节点
 * （先排序再添加，可手动固定某个出口）。
 * 所有项统一 JSON.stringify：组名含 emoji 与空格，带双引号才能被 YAML 正确解析。
 * @param {string[]} vpnGateNames VPN Gate 落地节点名列表
 * @param {string[]} [chainNames] 链式落地节点名列表（保持传入顺序）
 * @returns {string} 带方括号的流式列表文本
 */
function renderLandingProxies(vpnGateNames, chainNames = []) {
    const members = buildLandingMemberNames(vpnGateNames, chainNames);
    const items = [];
    if (members.length) items.push(JSON.stringify(LANDING_AUTO_GROUP_NAME));
    items.push(JSON.stringify("🚀 节点选择"));
    for (const text of members) items.push(JSON.stringify(text));
    return `[${items.join(", ")}]`;
}

/**
 * 把「🤖 AI智能体」分组的成员列表渲染成流式列表（`["🏠 落地家宽"]` 或
 * `["🏠 落地家宽", "我的落地-1", "🇦🇺 澳大利亚-住宅-1", ...]`）。
 * 首项固定为「🏠 落地家宽」（select 默认选索引 0，即默认跟随「🏠 落地家宽」组的选择结果），
 * 其余成员与 renderLandingProxies 去掉首项后一致（共用 buildLandingMemberNames 防止排序/过滤规则漂移；
 * 仅在本函数内防御性过滤与组名相同/首项引用的脏数据项，保证 AI 组永不直接自引用）。
 * @param {string[]} vpnGateNames VPN Gate 落地节点名列表（按 proxies 里的定义顺序传入）
 * @param {string[]} [chainNames] 链式落地节点名列表（按当前节点顺序传入，保持原顺序）
 * @returns {string} 带方括号的流式列表文本；非数组/空数组时返回 `["🏠 落地家宽"]`
 */
function renderAiProxies(vpnGateNames, chainNames = []) {
    const items = [JSON.stringify(LANDING_HOME_GROUP_NAME)];
    for (const text of buildLandingMemberNames(vpnGateNames, chainNames)) {
        if (text === AI_AGENT_GROUP_NAME || text === LANDING_HOME_GROUP_NAME) continue;
        items.push(JSON.stringify(text));
    }
    return `[${items.join(", ")}]`;
}

/**
 * 渲染「🏠 落地自动」分组（type: url-test，仅在有落地节点时输出，无落地节点返回空串）。
 * 成员只含落地节点（链式落地节点 + VPN Gate 节点），不含「🚀 节点选择」：
 * WARP 直连测速通常更快，混进去会让自动组永远不选落地出口。
 * 每 300 秒在落地节点之间测速一次，自动切到延迟最低的节点；全部落地节点不可用时不会自动回退到直连，
 * 需要在「🏠 落地家宽」里改选「🚀 节点选择」。
 * @param {string[]} vpnGateNames VPN Gate 落地节点名列表
 * @param {string[]} [chainNames] 链式落地节点名列表
 * @param {boolean} [safeAutoTest] 是否启用 Clash Mi iOS 启动测速保护（限制 OpenVPN 落地候选数）
 * @returns {string} 两空格缩进的 YAML 分组文本；无落地节点时为空串
 */
function renderLandingAutoGroup(vpnGateNames, chainNames = [], safeAutoTest = false) {
    const names = 有效落地节点名(chainNames);
    const seen = new Set(names);
    const gateNames = 有效落地节点名(vpnGateNames).sort(compareVpnGateNames);
    // Clash Mi iOS：只让少量 OpenVPN 落地节点参与启动自动测速，避免同时初始化过多协议栈；
    // 未被纳入自动组的节点仍保留在「🏠 落地家宽」手选列表里。
    const autoGateNames = safeAutoTest ? gateNames.slice(0, CLASHMI_IOS_AUTO_TEST_LANDING_MAX) : gateNames;
    for (const name of autoGateNames) {
        if (seen.has(name)) continue;
        seen.add(name);
        names.push(name);
    }
    if (!names.length) return "";
    const list = names.map((name) => JSON.stringify(name)).join(", ");
    return [
        "  # 自动选优落地：只在落地节点之间测速，自动切到延迟最低的那个（链式：🚀 节点选择（WARP 载体）→ 链式落地节点 / VPN Gate OpenVPN 出口）",
        `  - name: ${JSON.stringify(LANDING_AUTO_GROUP_NAME)}`,
        "    type: url-test",
        '    url: "https://www.gstatic.com/generate_204"',
        "    interval: 300",
        "    tolerance: 50",
        `    proxies: [${list}]`,
    ].join("\n");
}

/**
 * 把占位行对应的节点块归一化成可直接插入 lines 的文本：
 * 去掉尾部空白与最前面的换行（每块节点文本自带前导 "\n"；插入前会额外补 1 个空行）。
 * @param {unknown} block 节点块文本
 * @returns {string} 归一化后的块文本；空值返回空串
 */
function normalizeProxyBlock(block) {
    return (block === null || block === undefined ? "" : String(block))
        .trimEnd()
        .replace(/^\n/, "");
}

/* ==== CUSTOM_RULES_HELPERS_START ==== */
/* ---------------------------------------------------------------------------
 * 7.x 自定义规则（面板「规则」页维护；KV: custom:rules:v1）
 *
 * 订阅生成时插入 MIHOMO_TEMPLATE 的 __CUSTOM_RULES__ 占位行（位于 cn-ip 直连之后、
 * 落地敏感规则之前），自上而下首次命中即生效，可覆盖后面的默认分流。
 * ------------------------------------------------------------------------- */
const KV_CUSTOM_RULES = "custom:rules:v1";
const CUSTOM_RULES_MAX = 200;
const CUSTOM_RULE_TYPES = new Set([
    "GEOSITE", "GEOIP", "DOMAIN", "DOMAIN-SUFFIX", "DOMAIN-KEYWORD", "DOMAIN-REGEX",
    "IP-CIDR", "IP-CIDR6", "IP-ASN", "SRC-IP-CIDR", "RULE-SET",
    "DST-PORT", "SRC-PORT", "PROCESS-NAME", "PROCESS-PATH", "NETWORK", "MATCH",
]);

/** 校验并归一化单条自定义规则；返回 { rule } 或 { error }。注释行（# 开头）原样保留。 */
function validateCustomRule(raw) {
    if (typeof raw !== "string") return { error: "规则必须是字符串" };
    const line = raw.trim();
    if (!line) return { error: "规则为空" };
    if (line.length > 300) return { error: "规则过长（最多 300 字符）" };
    if (line.startsWith("#")) return { rule: line };
    const parts = line.split(",").map((s) => s.trim());
    const type = parts[0].toUpperCase();
    if (!CUSTOM_RULE_TYPES.has(type)) return { error: `不支持的规则类型：${parts[0] || "(空)"}` };
    if (type === "MATCH") {
        if (parts.length !== 2) return { error: "MATCH 需要且仅需要 2 段（MATCH,策略）" };
        const target = parts[1] || "";
        if (!target || /[,\r\n]/.test(target) || target.length > 40) return { error: "目标策略不合法" };
        return { rule: `MATCH,${target}` };
    }
    const need = 3;
    if (parts.length < need) return { error: `字段不足：${type} 至少需要 ${need} 段（类型,值,策略）` };
    if (parts.length > need + 1) return { error: "字段过多" };
    const value = parts[1] || "";
    if (!value || /[\s,]/.test(value)) return { error: "规则值不能为空，也不能包含空格或逗号" };
    const target = parts[2] || "";
    if (!target || /[,\r\n]/.test(target) || target.length > 40) return { error: "目标策略不合法" };
    let extra = "";
    if (parts.length === need + 1) {
        if (parts[need].toLowerCase() !== "no-resolve") return { error: "附加参数只支持 no-resolve" };
        extra = ",no-resolve";
    }
    return { rule: `${type},${value},${target}${extra}` };
}

/** 批量校验：返回 { rules, invalid: [{ index, line, error }] }（index 从 1 开始）。 */
function validateCustomRules(input) {
    const list = Array.isArray(input) ? input : [];
    const rules = [];
    const invalid = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
        if (rules.length >= CUSTOM_RULES_MAX) {
            invalid.push({ index: i + 1, line: String(list[i]).slice(0, 80), error: `超过上限 ${CUSTOM_RULES_MAX} 条` });
            continue;
        }
        const r = validateCustomRule(list[i]);
        if (r.error) { invalid.push({ index: i + 1, line: String(list[i]).slice(0, 80), error: r.error }); continue; }
        if (seen.has(r.rule)) continue;
        seen.add(r.rule);
        rules.push(r.rule);
    }
    return { rules, invalid };
}

/** 仅保留合法规则（去重、去非法），供订阅渲染 / 读取 KV 时使用，永不抛错。 */
function normalizeCustomRules(input) {
    return validateCustomRules(input).rules;
}

/** 读取 KV 里的自定义规则；KV 未绑定 / 读取失败 / 数据损坏都返回 []（订阅照常生成）。 */
async function loadCustomRules(env) {
    try {
        if (!env || !env.KV) return [];
        const raw = await kvJson(env, KV_CUSTOM_RULES);
        return normalizeCustomRules(raw);
    } catch {
        return [];
    }
}

/** 把自定义规则渲染成 rules 段的缩进行；为空返回空数组（占位行整行删除）。 */
function renderCustomRules(rules) {
    const list = normalizeCustomRules(rules);
    if (!list.length) return [];
    const out = ["  # —— 自定义规则（面板「规则」页维护，自上而下首次命中生效）——"];
    for (const rule of list) {
        out.push(rule.startsWith("#") ? `  ${rule}` : `  - ${rule}`);
    }
    return out;
}

/* ==== CUSTOM_RULES_HELPERS_END ==== */
/**
 * 按 MIHOMO_TEMPLATE 头部注释的占位符约定，把模板 + 节点数据渲染成最终订阅。
 * 按行处理并跳过注释行：模板头注释里写着占位符名本身，全局 replaceAll 会污染注释。
 *
 * 九个占位符（缺省参数保证旧调用方行为不变）：
 *   - __PROXIES__          独占行，整体替换为 proxies 块；
 *   - __CHAIN_PROXIES__    独占行，有链式落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块
 *                          的分块风格一致），无则整行删除（不留空行）；
 *   - __VPNGATE_PROXIES__  独占行，有落地节点则替换为节点块（其前补 1 个空行，与 WARP 节点块
 *                          的分块风格一致），无则整行删除（不留空行）；
 *   - __NODE_NAMES__       行内替换为全部 WARP 节点名（🚀 节点选择 手选列表）；
 *   - __AUTO_NODE_NAMES__  行内替换为「⚡ 自动选择」的测速候选；默认全部节点，safeAutoTest=true 时
 *                          每类协议只保留前几个代表节点（Clash Mi iOS 启动内存保护）；
 *   - __LANDING_PROXIES__  行内替换为 ["🚀 节点选择"]（无落地）或 ["🏠 落地自动", "🚀 节点选择", 链式节点..., "🇦🇺 澳大利亚-住宅-1", ...]；
 *                          有落地节点时首项固定「🏠 落地自动」，次项固定「🚀 节点选择」，其后是链式节点（保持传入顺序）
 *                          与 VPN Gate 节点（先按国家代码升序 → 住宅优先于机房 → 序号数值升序排序，见 compareVpnGateNames）；
 *   - __AI_PROXIES__       只注入「🤖 AI智能体」组的 proxies 行，渲染为 ["🏠 落地家宽", ...] 或 ["🏠 落地家宽"]；
 *                          首项固定「🏠 落地家宽」（默认跟随「🏠 落地家宽」组出口），其余成员与 __LANDING_PROXIES__
 *                          去掉首项后完全一致（两组共享链式 + VPN Gate 部分，但首项不同）；
 *   - __LANDING_AUTO_GROUP__  独占行，有落地节点则替换为「🏠 落地自动」分组（url-test），无则整行删除。
 *   - __CUSTOM_RULES__        独占行，有自定义规则则替换为规则行（面板「规则」页维护），无则整行删除。
 *
 * @param {string} template MIHOMO_TEMPLATE 原文
 * @param {{proxies: string, nodeNames: string[], vpnGateProxies?: string, vpnGateNames?: string[],
 *          chainProxies?: string, chainNames?: string[], customRules?: string[], safeAutoTest?: boolean}} data
 *        proxies: 节点块文本，首字符为 "\n"（"\n  - name: ..."）；
 *        nodeNames: 平铺的节点名列表，注入 __NODE_NAMES__；
 *        chainProxies: 链式落地节点块文本（首字符为 "\n"，相邻节点块之间以 1 个空行分隔），
 *                      省略/空串时删除占位行；
 *        chainNames: 链式落地节点名列表（按当前节点顺序），注入 __LANDING_PROXIES__ 与 __AI_PROXIES__；
 *        vpnGateProxies: VPN Gate 节点块文本（首字符为 "\n"，相邻节点块之间以 1 个空行分隔），
 *                        省略/空串时删除占位行；
 *        vpnGateNames: VPN Gate 节点名列表（按 proxies 定义顺序传入），注入 __LANDING_PROXIES__ 与 __AI_PROXIES__；
 *                        渲染时先排序再添加（国家代码升序 → 住宅优先于机房 → 序号数值升序），
 *                        两组首项分别为「🏠 落地自动」（无落地节点时为「🚀 节点选择」）与「🏠 落地家宽」；传入数组不会被原地修改
 *        customRules: 自定义规则列表（如 "GEOSITE,openai,🏠 落地家宽"），注入 __CUSTOM_RULES__
 * @returns {string} 可被 mihomo 直接加载的完整 YAML
 */
function renderMihomoConfig(template, {
    proxies,
    nodeNames,
    vpnGateProxies = "",
    vpnGateNames = [],
    chainProxies = "",
    chainNames = [],
    customRules = [],
    ipv6Tunnel = false,
    safeAutoTest = false,
}) {
    if (!proxies || !proxies.trim()) throw new Error("proxies block is empty");
    const names = renderNodeNames(nodeNames);
    const autoNames = renderNodeNames(safeAutoTest ? selectAutoTestNodeNames(nodeNames) : nodeNames);
    const landing = renderLandingProxies(vpnGateNames, chainNames);
    const aiLanding = renderAiProxies(vpnGateNames, chainNames);
    const gateBlock = normalizeProxyBlock(vpnGateProxies);
    const chainBlock = normalizeProxyBlock(chainProxies);
    const lines = [];
    for (const line of String(template).split("\n")) {
        if (/^\s*#/.test(line)) {
            lines.push(line);
            continue;
        }
        if (line.trim() === "__PROXIES__") {
            lines.push(proxies.trimEnd().replace(/^\n/, ""));
            continue;
        }
        if (line.trim() === "__CHAIN_PROXIES__") {
            // 无链式节点时不输出该行（整行删除，不留下缩进空行）
            // 有链式节点时先补一个空行：与 WARP 节点块之间的分块风格保持一致（恰好 1 个空行）
            if (chainBlock) {
                lines.push("");
                lines.push(chainBlock);
            }
            continue;
        }
        if (line.trim() === "__VPNGATE_PROXIES__") {
            // 无落地节点时不输出该行（整行删除，不留下缩进空行）
            // 有落地节点时先补一个空行：与 WARP（或链式）节点块之间的分块风格保持一致（恰好 1 个空行）
            if (gateBlock) {
                lines.push("");
                lines.push(gateBlock);
            }
            continue;
        }
        if (line.trim() === "__LANDING_AUTO_GROUP__") {
            // 无落地节点时不输出该行（整行删除，不留下缩进空行）
            const autoGroup = renderLandingAutoGroup(vpnGateNames, chainNames, safeAutoTest);
            if (autoGroup) lines.push(autoGroup);
            continue;
        }
        if (line.trim() === "__CUSTOM_RULES__") {
            // 无自定义规则时整行删除；有则替换为规则行（# 注释行原样缩进）
            for (const r of renderCustomRules(customRules)) lines.push(r);
            continue;
        }
        const rendered = line
            .split("__AUTO_NODE_NAMES__").join(autoNames)
            .split("__NODE_NAMES__").join(names)
            .split("__LANDING_PROXIES__").join(landing)
            .split("__AI_PROXIES__").join(aiLanding);
        lines.push(ipv6Tunnel && /^\s*ipv6:\s*false\s*$/.test(rendered)
            ? rendered.replace(/ipv6:\s*false/, "ipv6: true")
            : rendered);
    }
    const out = lines.join("\n");
    const dataLines = out
        .split("\n")
        .filter((l) => !/^\s*#/.test(l))
        .join("\n");
    // 字符类含 0-9：万一以后模板里出现带数字的占位符名（如 __NODE_NAMES_MASQUE_H2__）也能拦住
    if (/__[A-Z0-9_]+__/.test(dataLines)) throw new Error("subscription template not fully rendered");
    return out;
}

/**
 * 生成最终订阅 YAML：按端点配置交叉展开生成全部 WARP 节点，填充策略组与节点名，
 * 并把链式落地节点（socks5 / http / https）与已选点的 VPN Gate OpenVPN 落地节点（带 name）
 * 拼进 proxies、「🏠 落地家宽」与「🤖 AI智能体」分组（两组共享同一批链式 + VPN Gate 成员，首项分别为
 * 「🏠 落地自动」（有落地节点时）/「🚀 节点选择」与「🏠 落地家宽」，即 AI 组默认跟随落地家宽组的出口）。
 * 节点块排版：WARP 块之间、链式块之间、落地节点块之间，以及相邻两类节点块之间，
 * 均以恰好 1 个空行分隔（空行对 YAML 合法，便于人眼分辨相邻节点块）。
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {object[]} [vpnGateNodes] 已选点的 VPN Gate 节点数组（元素含 name 与渲染所需字段）；
 *        省略/空数组时「🏠 落地家宽」不含 VPN Gate 成员（敏感流量回退 WARP 直连），「🤖 AI智能体」仍跟随「🏠 落地家宽」，
 *        输出为 WARP 节点 + 4 个分组；有链式或 VPN Gate 落地节点时额外多一个「🏠 落地自动」分组（url-test），共 5 个分组；
 *        数组顺序 = proxies: 里的落地节点定义顺序（库存 + 上游合并顺序），此处不做排序；
 *        各组成员列表另由 renderLandingProxies / renderAiProxies 生成（有落地节点时落地家宽首项固定「🏠 落地自动」、
 *        次项固定「🚀 节点选择」，AI 组首项固定「🏠 落地家宽」，其后是链式节点与排序后的 VPN Gate 节点），两者顺序可以不同
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时追加各协议 ipv6s 补充节点）
 * @param {object[]} [chainNodes] 链式落地节点数组（按当前节点顺序传入，直接决定 proxies 与
 *        「🏠 落地家宽」「🤖 AI智能体」里的相对顺序）；省略/空数组时不含链式节点
 * @returns {string} 可被 mihomo 直接加载的完整 YAML（确定性输出，无时间戳）
 */
function 生成完整配置(wg, masque, vpnGateNodes = [], endpoints = CFG.endpoints, includeIpv6 = false, chainNodes = [], customRules = [], ipv6Tunnel = false, exclude = [], safeAutoTest = false) {
    const { proxies, nodeNames } = 生成proxies(wg, masque, endpoints, includeIpv6, ipv6Tunnel, exclude);
    const gate = Array.isArray(vpnGateNodes) && !(Array.isArray(exclude) && exclude.includes("VPNGate")) ? vpnGateNodes : [];
    // 每个落地节点块自带前导 "\n"；用 "\n" 连接后相邻两块之间恰好是 1 个空行
    const vpnGateProxies = gate.map(renderVpnGateProxy).join("\n");
    const vpnGateNames = gate.map((node) => String(node.name));
    // 链式节点同样先归一化（挡 KV 脏数据），无效节点整条丢弃，不影响整份订阅
    const chain = Array.isArray(chainNodes)
        ? chainNodes.map(normalizeChainNode).filter((node) => node !== null)
        : [];
    const chainProxies = chain.map(renderChainProxy).join("\n");
    const chainNames = chain.map((node) => String(node.name));
    return renderMihomoConfig(MIHOMO_TEMPLATE, {
        proxies,
        nodeNames,
        vpnGateProxies,
        vpnGateNames,
        chainProxies,
        chainNames,
        customRules,
        ipv6Tunnel,
        safeAutoTest,
    });
}

/* ---------------------------------------------------------------------------
 * 8.1 Shadowrocket（小火箭）订阅：wg:// / masque:// 导入链接
 *
 * 链接格式与编码规范见 demo/shadowrocket-import-formats.md。要点：
 *   - 节点顺序 / 数量 / 命名与 mihomo 节点完全一致（同一套 expandEndpoints + uniqueNodeName）；
 *   - AmneziaWG：wg://host:port?...&obfs=amneziawg&obfsParam=<URL 编码 JSON>&flag=CDN#名称
 *   - MASQUE：masque://host:port?...&flag=CDN#名称，H2（network h2）必须带 h2=1，H3 绝不带；
 *   - 编码按真机导出风格：+ → %2B、= → %3D，而 / , : 保持原样（见 encodeSrValue）。
 * ------------------------------------------------------------------------- */

/** Shadowrocket 隧道内固定地址（与 YAML 节点 `ip: 172.16.0.2` 一致，链接里不写 /32）。 */
const SR_TUNNEL_IP = "172.16.0.2";
/** Shadowrocket 链接固定字段：保活秒数（对应 YAML persistent-keepalive）。 */
const SR_KEEPALIVE = 25;
/** Shadowrocket 链接固定字段：拥塞控制算法（对应 YAML congestion-controller: bbr）。 */
const SR_CONGESTION = "bbr";
/** 小火箭自动附加的节点标记（真机导出为 CDN）。 */
const SR_FLAG = "CDN";
/** obfsParam 里真机自动补齐的两个布尔字段（源配置没有，按真机默认 "false" 写入）。 */
const SR_AWG_RANDOM_TRAILERS = "false";
const SR_AWG_DISABLE_COOKIES = "false";

/**
 * Shadowrocket 真机导出风格的 query 值编码。
 *
 * 与标准 encodeURIComponent 的差异（见 demo 第 3 节）：
 *   - `+` → `%2B`、`=` → `%3D`（base64 与 query 语义都必须转义）；
 *   - `{` `}` `"` `<` `>` 空格 → `%7B` `%7D` `%22` `%3C` `%3E` `%20`（obfsParam JSON 需要）；
 *   - 但 `/`、`,`、`:` **保持原样**：base64 里的 `/`、`dns`/`reserved` 的逗号分隔、
 *     `uri=https://...` 的冒号与斜杠都按真机导出不转义（全量转义会被小火箭拒绝导入）。
 *
 * 实现方式：先做标准 encodeURIComponent，再把这三类被转义掉的字符精确还原。
 * @param {unknown} value 原始值（内部转字符串）
 * @returns {string} 可直接拼进 query 的编码结果
 */
function encodeSrValue(value) {
    return encodeURIComponent(String(value === null || value === undefined ? "" : value))
        .replace(/%2F/g, "/")
        .replace(/%2C/g, ",")
        .replace(/%3A/g, ":");
}

/**
 * 把已解析端点格式化成链接里的 host:port（IPv6 字面量统一规范化为 RFC 5952 并加单层方括号）。
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @returns {string} 形如 "162.159.192.185:2408" 或 "[2606:4700::1]:2408"
 */
function srHostPort(endpoint) {
    const host = normalizeEndpointHost(endpoint.ip);
    return `${host.includes(":") ? `[${host}]` : host}:${endpoint.port}`;
}

/**
 * 生成一条 AmneziaWG 的 Shadowrocket 导入链接（wg://）。
 *
 * 字段来源：publicKey = 服务端公钥（dev.serverPublicKey 或内置兜底），privateKey = 本机私钥，
 * ip 固定 172.16.0.2（不带 /32），mtu/dns 取 CFG，keepalive 25、udp=1、
 * reserved 取设备记录（wgReserved，旧记录兜底 0,0,0）、
 * obfs=amneziawg、flag=CDN。obfsParam 为 awgObfsFields 产物序列化后的 JSON 再 URL 编码，
 * 所有值都是字符串（h1..h4 单值写 "1".."4"，i1 原样保留）。
 *
 * @param {object} dev AmneziaWG 设备记录（需含 privateKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @param {string} name 节点名（链接 #片段，URL 编码后写入）
 * @returns {string} wg:// 链接
 * @throws {Error} 私钥非法时（由 assertWgPrivateKey 抛出，与 YAML 路径一致）
 */
function shadowrocketWgLink(dev, endpoint, name) {
    // 与 GetAmneziaWG 走同一道校验：坏凭证在两种订阅里同样抛错（/sub 会兜底成 404）
    assertWgPrivateKey(dev.privateKey);

    const fallback = defaultEndpoint(PROTOCOL_AWG, undefined);
    const target = parseEndpoint(endpoint, fallback.port, fallback);
    const fields = awgObfsFields(dev, target);

    const obfsParam = encodeSrValue(JSON.stringify({
        jc: String(fields.jc),
        jmin: String(fields.jmin),
        jmax: String(fields.jmax),
        s1: String(fields.s1),
        s2: String(fields.s2),
        h1: String(fields.h1),
        h2: String(fields.h2),
        h3: String(fields.h3),
        h4: String(fields.h4),
        i1: String(fields.i1),
        random_trailers: SR_AWG_RANDOM_TRAILERS,
        disable_cookies: SR_AWG_DISABLE_COOKIES,
    }));

    const query = [
        `publicKey=${encodeSrValue(dev.serverPublicKey || WG_SERVER_PUBLIC_KEY)}`,
        `privateKey=${encodeSrValue(dev.privateKey)}`,
        `ip=${SR_TUNNEL_IP}`,
        `mtu=${CFG.mtu}`,
        `dns=${encodeSrValue(CFG.dns.join(","))}`,
        `keepalive=${SR_KEEPALIVE}`,
        "udp=1",
        `reserved=${wgReserved(dev).join(",")}`,
        "obfs=amneziawg",
        `obfsParam=${obfsParam}`,
        `flag=${SR_FLAG}`,
    ];
    return `wg://${srHostPort(target)}?${query.join("&")}#${encodeURIComponent(String(name))}`;
}

/**
 * 生成一条 MASQUE 的 Shadowrocket 导入链接（masque://）。
 *
 * @param {object} dev MASQUE 设备记录（需含 publicKey）
 * @param {{ip: string, port: number}} endpoint 已解析端点
 * @param {string} name 节点名（链接 #片段，URL 编码后写入）
 * @param {"h2"|"quic"} network 传输网络：h2 带 `h2=1`，quic（H3）绝不带
 * @returns {string} masque:// 链接
 * @throws {Error} 设备缺少边缘公钥时（与 masqueNode 同一道校验）
 */
function shadowrocketMasqueLink(dev, endpoint, name, network) {
    if (!dev || !dev.publicKey) throw new Error("MASQUE 设备缺少边缘公钥，无法 pinning");
    const protocol = network === "h2" ? PROTOCOL_H2 : PROTOCOL_H3;
    const fallback = defaultEndpoint(protocol, dev);
    const target = parseEndpoint(endpoint, fallback.port, fallback);

    // ip 只写 IPv4，去掉 /32 等掩码；设备记录缺地址时回退隧道固定地址
    const ipText = String(dev.addressV4 || "").split("/")[0].trim();
    const ip = ipText || SR_TUNNEL_IP;

    const query = [
        `publicKey=${encodeSrValue(pemToB64Der(dev.publicKey))}`,
        `privateKey=${encodeSrValue(pemToB64Der(dev.privateKey))}`,
        `ip=${ip}`,
        `mtu=${CFG.mtu}`,
        `dns=${encodeSrValue(CFG.dns.join(","))}`,
        "udp=1",
        `cc=${SR_CONGESTION}`,
        `sni=${encodeSrValue(随机SNI域名())}`,
        `uri=${encodeSrValue(EDGE_URI)}`,
    ];
    // H2 必须带 h2=1（放在 uri 之后、flag 之前）；H3 是默认模式，带了这个参数反而会按 TCP 去连
    if (network === "h2") query.push("h2=1");
    query.push(`flag=${SR_FLAG}`);
    return `masque://${srHostPort(target)}?${query.join("&")}#${encodeURIComponent(String(name))}`;
}

/**
 * 生成全部节点的 Shadowrocket 导入链接。
 *
 * 节点顺序 / 数量 / 命名与 mihomo 节点完全一致：按 PROTOCOL_ORDER
 * （AmneziaWG → MASQUE_H2 → MASQUE_H3）逐协议 expandEndpoints，
 * 名称 `${protocol}-${index+1}` 并经 uniqueNodeName 去重（同一份 Set 语义）。
 *
 * @param {object} wg AmneziaWG 设备记录（KV warp:wg:v1）
 * @param {object} masque MASQUE 设备记录（KV warp:masque:v1）
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时追加各协议 ipv6s 补充节点）
 * @returns {string[]} 链接数组，顺序与 mihomo 订阅里的节点顺序一致
 */
function 生成Shadowrocket链接(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {
    const used = new Set();
    const links = [];

    for (const protocol of activeProtocolOrder(exclude)) {
        expandEndpoints(protocol, masque, endpoints, includeIpv6).forEach((endpoint, index) => {
            const name = uniqueNodeName(used, `${protocol}-${index + 1}`);
            if (protocol === PROTOCOL_AWG) {
                links.push(shadowrocketWgLink(wg, endpoint, name));
            } else {
                links.push(shadowrocketMasqueLink(
                    masque, endpoint, name, protocol === PROTOCOL_H2 ? "h2" : "quic"));
            }
        });
    }
    return links;
}

/**
 * 生成 Shadowrocket 标准订阅正文：每条链接一行，整体做标准 Base64（非 URL-safe）。
 * 节点顺序 / 数量 / 命名与 mihomo 订阅一致；与 YAML 路径同理，端点 CIDR 取址与 MASQUE 的
 * `sni` 每次请求各自随机，因此正文不逐字节可复算（无时间戳字段）。
 * @param {object} wg AmneziaWG 设备记录
 * @param {object} masque MASQUE 设备记录
 * @param {object} [endpoints] 端点配置（缺省用内置 CFG.endpoints；可为在线拉取后的合并结果）
 * @param {boolean} [includeIpv6] 是否为 IPv6 来源请求（为 true 时追加各协议 ipv6s 补充节点）
 * @returns {string} Base64 订阅正文（UTF-8 安全）
 */
function 生成Shadowrocket订阅(wg, masque, endpoints = CFG.endpoints, includeIpv6 = false, exclude = []) {
    const links = 生成Shadowrocket链接(wg, masque, endpoints, includeIpv6, exclude);
    if (!links.length) throw new Error("shadowrocket subscription is empty");
    return b64(te.encode(links.join("\n")));
}

/* ---------------------------------------------------------------------------
 * 8.2 VPN Gate 住宅落地：OpenVPN 节点池（仅 mihomo YAML 订阅附带）
 *
 * 数据来源：VPN Gate 公共 API（CSV，第 14 列 = 整份 .ovpn 的 base64）。
 * 取舍（见 demo/XEHN VPNGate OpenVPN 家宽落地实现分析.md §2.1 / §5.1 / §6 / §12）：
 *   - 只收 TCP：mihomo 的 openvpn 出站只有 TCP 拨号路径，UDP 中继不可能可用；
 *   - 只收内联 ca / cert / key 齐全的 profile：缺凭据无法渲染出站；
 *   - 落地节点经载体拨出：节点块固定带 dialer-proxy（指向「🚀 节点选择」）；
 *   - 家宽 / 机房用离线先验：HostName 以 public-vpn 开头视为机房（排序靠后），其余按家宽；
 *   - 节点命名：`<国旗> <中文国家名>-<住宅|机房>-<序号>`（国旗与国名间有一个空格），如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-1`
 *     （国旗由上游 `CountryShort` 转区域指示符；中文名统一由 Intl.DisplayNames 生成，
 *     不做特殊覆盖；Intl 翻译不到时退回上游 `CountryLong` 或国家代码 + 白旗 🏳️）；
 *   - 池是「库存 + 最新版」两层语义：KV 里存的是上一次成功拉取的库存快照（≤24）；
 *     每次 YAML /sub 都直读库存 + 实时请求上游：上游成功 → 先把最新版原样覆写进 KV
 *     （不设过期，上游故障期间库存也不会丢），再把「覆盖前库存 + 最新版」按 host|port
 *     去重合并下发；上游失败 → 不动 KV，只下发库存。
 *   - 拉取为流式读取 + 6s 超时：超时 / 读流中断时保留已完整收到的 CSV 行继续解析
 *     （上游慢响应下也能产出住宅节点）；完全无可用行 / 非 2xx / 连接失败按上游失败处理，
 *     不覆盖 KV（避免把可用库存清成空池）。
 *   - 每次拉取（即每次 YAML 订阅）在返回前输出且仅输出一条 `[vpngate] {json}` 日志：
 *     `{"kv":库存有效节点数,"upstream":上游本次有效节点数,"merged":最终下发节点数,"stats":{分组计数}}`
 *     （见 summarizeVpnGateNodeStats / logVpnGatePoolStats），只含数量与「国家代码 + 类别」分组名，
 *     不含 token / host / 端口 / 凭据；日志失败静默忽略，绝不影响订阅响应。
 * 任何失败（网络、解析、KV）都不影响订阅生成：落地节点为空时「🏠 落地家宽」只剩 ["🚀 节点选择"]。
 * ------------------------------------------------------------------------- */

/** VPN Gate 公共 API 拉取地址列表（iphone CSV 接口，第 14 列为 .ovpn 的 base64）；按顺序尝试：
 *  1) 本仓库 `vpngate-data` 分支镜像（GitHub Actions 每 15 分钟抓取提交；Cloudflare 边缘与国内网络拉不到 vpngate.net 时的主通道）；
 *  2) jsDelivr 上的同一镜像（备用 CDN）；
 *  3) vpngate.net 官方 https；
 *  4) vpngate.net 官方 http 兜底。 */
const VPNGATE_API_URLS = [
    "https://raw.githubusercontent.com/ybd156/WARP.yaml/vpngate-data/vpngate.csv",
    "https://cdn.jsdelivr.net/gh/ybd156/WARP.yaml@vpngate-data/vpngate.csv",
    "https://www.vpngate.net/api/iphone/",
    "http://www.vpngate.net/api/iphone/",
];
/**
 * 单次上游最多选取的落地节点数（与上游客户端连接候选上限一致）：
 * 既是一次上游成功写入 KV 库存的节点数上限（库存就是某次上游结果的原样快照，不会累积），
 * 也是响应侧合并前的每边上限——响应 = 库存（≤24）+ 最新版（≤24）去重后最多 48 个。
 */
const VPNGATE_MAX_NODES = 24;
/** 拉取 VPN Gate API 的超时（毫秒）；超时后保留流式读取中已完整收到的 CSV 行。 */
const VPNGATE_TIMEOUT_MS = 15000;
/** 单个 VPN Gate API 地址的单次尝试超时（毫秒）；https 挂住时也要留预算给 http 兜底。 */
const VPNGATE_ATTEMPT_TIMEOUT_MS = 7000;
/** 落地节点块 dialer-proxy 固定指向的分组（WARP 载体，组名带 emoji）。 */
const VPNGATE_DIALER_PROXY = "🚀 节点选择";
/** 落地节点命名的类别后缀：家宽（普通节点，排序靠前）与机房（public-vpn 前缀的节点）。 */
const VPNGATE_LABEL_HOME = "住宅";
const VPNGATE_LABEL_IDC = "机房";
/**
 * 落地节点名的合法格式（当前展示命名）。
 * 形如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-2`：国旗 emoji（两位区域指示符或白旗 🏳️）+ 一个空格 +
 * 非空国家名 + `-(住宅|机房)-` + 从 1 递增的序号（无前导零）。
 */
const VPNGATE_NAME_RE = /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|🏳️) .+-(?:住宅|机房)-[1-9]\d*$/u;
/**
 * 旧命名格式（`JP住宅-1` / `KR机房-2`）：只用于兼容迁移已存在的 KV 库存（v2 键）。
 * 读到旧名节点时 vpnGateStockNodes 会经 nameVpnGateNodes 统一改成新展示名，下游不再产生旧名。
 */
const VPNGATE_LEGACY_NAME_RE = /^[A-Z0-9]+(?:住宅|机房)-[1-9]\d*$/;
/**
 * 国家代码别名：上游偶尔用非 ISO 写法时映射到 ISO 3166-1 alpha-2，保证国旗 emoji 与中文名正确。
 */
const VPNGATE_COUNTRY_CODE_ALIASES = Object.freeze({ UK: "GB" });
/** CSV 最多解析的行数（解析满即停）。 */
const VPNGATE_PARSE_CAP = 600;
/** 请求 VPN Gate API 时携带的 User-Agent。 */
const VPNGATE_USER_AGENT = "Warp.yaml";
/** .ovpn 缺省值：remote 未写端口、dev、ping、ping-restart 倍数、握手超时。 */
const VPNGATE_DEFAULT_PORT = 1194;
const VPNGATE_DEFAULT_DEV = "tun";
const VPNGATE_DEFAULT_PING = 10;
const VPNGATE_PING_RESTART_FACTOR = 6;
const VPNGATE_HANDSHAKE_TIMEOUT = 30;
/** 允许出现在节点块里的 TLS 静态密钥字段名（三者互斥，按此优先级只输出一个；也是渲染白名单）。 */
const VPNGATE_TLS_KIND_ORDER = ["tls-crypt-v2", "tls-crypt", "tls-auth"];
/** 内联块标签 → 收集桶（`<tag>` … `</tag>`）：ca / cert / key 必备，tls-* 可选。 */
const VPNGATE_INLINE_TAGS = ["ca", "cert", "key", "tls-auth", "tls-crypt", "tls-crypt-v2"];

/**
 * 解析一行 CSV（支持引号字段）。
 * 规则：引号内逗号不切分；`""` 转义为一个 `"`；未闭合的引号容错（已收集内容照常返回）。
 * @param {string} line 单行 CSV 原文
 * @returns {string[]} 字段数组（原样，不 trim）
 */
function splitVpnGateCsvLine(line) {
    const fields = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quoted) {
            if (ch === '"') {
                if (line[i + 1] === '"') {
                    cur += '"';
                    i += 1;
                } else {
                    quoted = false;
                }
            } else {
                cur += ch;
            }
            continue;
        }
        if (ch === '"' && cur === "") {
            quoted = true;
            continue;
        }
        if (ch === ",") {
            fields.push(cur);
            cur = "";
            continue;
        }
        cur += ch;
    }
    fields.push(cur);
    return fields;
}

/**
 * 取 CSV 第 14 列（OpenVPN_ConfigData_Base64）并解码成 .ovpn 文本。
 * 解码链路：atob → Uint8Array → TextDecoder("utf-8")；失败返回空串（该行会被丢弃）。
 * @param {unknown} field CSV 第 14 列原文
 * @returns {string} .ovpn 文本，或空串表示不可用
 */
function decodeVpnGateProfile(field) {
    const raw = String(field === null || field === undefined ? "" : field).replace(/\s+/g, "");
    if (!raw) return "";
    try {
        const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
        return new TextDecoder("utf-8").decode(bytes);
    } catch {
        return "";
    }
}

/**
 * 解析 VPN Gate API 的 CSV 正文，返回可用字段数组列表。
 * 规则：去 CR；跳过空行、`*` 开头行、`#` 开头行；列数 < 15 跳过；`fields[1] === "IP"` 表头跳过；
 * 最多解析 VPNGATE_PARSE_CAP 行（解析满即停）。
 * @param {string} text API 响应正文
 * @returns {string[][]} 字段数组列表
 */
function parseVpnGateCsv(text) {
    const rows = [];
    const lines = String(text === null || text === undefined ? "" : text).replace(/\r/g, "").split("\n");
    for (const line of lines) {
        if (rows.length >= VPNGATE_PARSE_CAP) break;
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith("*")) continue;
        if (trimmed.startsWith("#")) continue;
        const fields = splitVpnGateCsvLine(line);
        if (fields.length < 15) continue;
        const second = fields[1] === null || fields[1] === undefined ? "" : String(fields[1]).trim();
        if (second === "IP") continue;
        rows.push(fields);
    }
    return rows;
}

/**
 * 归一 OpenVPN 的 proto 取值：TCP 系 / 未知 / 缺失 → "tcp"（按 TCP 处理），UDP 系 → "udp"。
 * TCP 系含 tcp、tcp-client、tcp4、tcp6（及其 -client 变体）；UDP 系含 udp、udp4、udp6。
 * @param {unknown} raw proto 原值
 * @returns {"tcp"|"udp"}
 */
function normalizeOpenVpnProto(raw) {
    const v = String(raw === null || raw === undefined ? "" : raw).trim().toLowerCase();
    if (v === "udp" || v === "udp4" || v === "udp6") return "udp";
    return "tcp";
}

/**
 * 归一 comp-lzo 取值：裸 `comp-lzo` 视为 "yes"，`no` 归一为空串（不输出），其余原样小写。
 * @param {unknown} value comp-lzo 后的参数
 * @returns {string} 可写入 YAML 的值，空串表示省略该字段
 */
function normalizeCompLzo(value) {
    const v = String(value === null || value === undefined ? "" : value).trim().toLowerCase();
    if (!v) return "yes";
    if (v === "no") return "";
    return v;
}

/**
 * 解析非负整数参数（ping / ping-restart 用）；非法或 <= 0 返回 0（表示未给）。
 * @param {unknown} value 参数原文
 * @returns {number}
 */
function parsePositiveInt(value) {
    const text = String(value === null || value === undefined ? "" : value).trim();
    if (!/^\d{1,6}$/.test(text)) return 0;
    const n = Number(text);
    return n > 0 ? n : 0;
}

/**
 * 从内联块收集结果里挑出唯一一个 TLS 静态密钥块（互斥，按 tls-crypt-v2 > tls-crypt > tls-auth）。
 * @param {Record<string, string[]>} blocks 标签 → 块内容行数组
 * @returns {{kind: string, value: string}} kind 为空串表示没有该块
 */
function pickVpnGateTlsBlock(blocks) {
    for (const kind of VPNGATE_TLS_KIND_ORDER) {
        const value = (blocks[kind] || []).join("\n").trim();
        if (value) return { kind, value };
    }
    return { kind: "", value: "" };
}

/**
 * 解析 `.ovpn` 文本（只取渲染 mihomo openvpn 出站所需的字段）。
 *
 * 支持形态：行级指令 + 内联块（<ca> <cert> <key> <tls-auth> <tls-crypt> <tls-crypt-v2>，
 * 块内容按行拼接后 trim）；CRLF 先归一为 LF；`#` / `;` 开头的注释行忽略。
 *
 * 判定不可用（返回 null）的情形：
 *   - 没有 remote（或 host 为空），或 remote 显式写的端口不是 1..65535 的整数；
 *   - proto 归一为 udp（mihomo 的 openvpn 出站只有 TCP 拨号路径）；
 *   - 内联 ca / cert / key 任一缺失。
 *
 * @param {string} text .ovpn 原文
 * @returns {{host: string, port: number, proto: string, dev: string, cipher: string,
 *            dataCiphers: string[], auth: string, ca: string, cert: string, key: string,
 *            tlsKind: string, tlsValue: string, keyDirection: string, compLzo: string,
 *            ping: number, pingRestart: number}|null}
 */
function parseOpenVpnProfile(text) {
    const lines = String(text === null || text === undefined ? "" : text).replace(/\r/g, "").split("\n");
    const blocks = /** @type {Record<string, string[]>} */ ({});
    for (const tag of VPNGATE_INLINE_TAGS) blocks[tag] = [];

    let openTag = "";
    let seenRemote = false;
    let remoteHost = "";
    let remotePort = VPNGATE_DEFAULT_PORT;
    let portBad = false;
    let remoteProto = "";
    let protoDirective = "";
    let dev = "";
    let cipher = "";
    let dataCiphers = [];
    let auth = "";
    let compLzo = "";
    let keyDirection = "";
    let ping = 0;
    let pingRestart = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (openTag) {
            if (line.toLowerCase() === `</${openTag}>`) openTag = "";
            else blocks[openTag].push(rawLine);
            continue;
        }
        if (!line) continue;
        if (line.startsWith("#") || line.startsWith(";")) continue;

        const tagMatch = /^<([A-Za-z0-9-]+)>$/.exec(line);
        if (tagMatch) {
            const tag = tagMatch[1].toLowerCase();
            if (VPNGATE_INLINE_TAGS.includes(tag)) {
                openTag = tag;
                blocks[tag] = [];
            }
            continue;
        }

        const parts = line.split(/\s+/);
        const directive = parts[0].toLowerCase();
        if (directive === "remote") {
            // 只取第一条 remote；显式端口非法 → 整个节点跳过
            if (!seenRemote) {
                seenRemote = true;
                remoteHost = (parts[1] || "").trim();
                if (parts.length > 2) {
                    const port = normalizePort(parts[2]);
                    if (port) remotePort = port;
                    else portBad = true;
                }
                if (parts.length > 3) remoteProto = parts[3];
            }
            continue;
        }
        if (directive === "proto") { protoDirective = parts[1] || ""; continue; }
        if (directive === "dev") { dev = (parts[1] || "").trim(); continue; }
        if (directive === "cipher") { cipher = (parts[1] || "").trim(); continue; }
        if (directive === "data-ciphers") {
            dataCiphers = line.slice(directive.length).split(/[\s:]+/).map((s) => s.trim()).filter(Boolean);
            continue;
        }
        if (directive === "auth") { auth = (parts[1] || "").trim(); continue; }
        if (directive === "comp-lzo") { compLzo = normalizeCompLzo(parts.slice(1).join(" ")); continue; }
        if (directive === "key-direction") { keyDirection = (parts[1] || "").trim(); continue; }
        if (directive === "ping") {
            const n = parsePositiveInt(parts[1]);
            if (n) ping = n;
            continue;
        }
        if (directive === "ping-restart") {
            const n = parsePositiveInt(parts[1]);
            if (n) pingRestart = n;
            continue;
        }
    }

    if (!seenRemote || !remoteHost || portBad) return null;
    if (normalizeOpenVpnProto(remoteProto || protoDirective) !== "tcp") return null;

    const ca = blocks.ca.join("\n").trim();
    const cert = blocks.cert.join("\n").trim();
    const key = blocks.key.join("\n").trim();
    if (!ca || !cert || !key) return null;

    const tls = pickVpnGateTlsBlock(blocks);
    const pingSec = ping > 0 ? ping : VPNGATE_DEFAULT_PING;
    let restartSec = pingRestart > 0 ? pingRestart : pingSec * VPNGATE_PING_RESTART_FACTOR;
    if (restartSec <= pingSec) restartSec = pingSec * VPNGATE_PING_RESTART_FACTOR;

    return {
        host: remoteHost,
        port: remotePort,
        proto: "tcp",
        dev: dev || VPNGATE_DEFAULT_DEV,
        cipher,
        dataCiphers,
        auth,
        ca,
        cert,
        key,
        tlsKind: tls.kind,
        tlsValue: tls.value,
        keyDirection,
        compLzo,
        ping: pingSec,
        pingRestart: restartSec,
    };
}

/**
 * 把 CSV 里的数值列转成有限数字（空 / 非法 / NaN → 0）。
 * @param {unknown} value 列原文
 * @returns {number}
 */
function toFiniteNumber(value) {
    const n = Number(String(value === null || value === undefined ? "" : value).trim());
    return Number.isFinite(n) ? n : 0;
}

/**
 * 把 CountryShort 清洗成节点名里的国家代码：大写、只留 `[A-Z0-9]`，结果为空则用 "XX"。
 * @param {unknown} raw CountryShort 原值
 * @returns {string}
 */
function sanitizeCountryCode(raw) {
    const cleaned = String(raw === null || raw === undefined ? "" : raw)
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "");
    return cleaned || "XX";
}

/**
 * 落地节点排序比较器（顺序固定）：
 *   机房/家宽（家宽在前）→ Score 降序 → Speed 降序 → Ping 升序（<=0/缺失视为无穷）→ host 升序 → port 升序。
 * @param {object} a 节点 A
 * @param {object} b 节点 B
 * @returns {number}
 */
function compareVpnGateNodes(a, b) {
    if (a.classRank !== b.classRank) return a.classRank - b.classRank;
    if (a.score !== b.score) return b.score - a.score;
    if (a.speed !== b.speed) return b.speed - a.speed;
    const pa = a.pingMs > 0 ? a.pingMs : Infinity;
    const pb = b.pingMs > 0 ? b.pingMs : Infinity;
    if (pa < pb) return -1;
    if (pa > pb) return 1;
    if (a.host !== b.host) return a.host < b.host ? -1 : 1;
    return a.port - b.port;
}

/**
 * 选点：先按排序顺序取每个国家的第一个节点（保证国家覆盖），再按排序顺序补满上限。
 * @param {object[]} nodes 已排序的节点列表
 * @param {number} max 上限
 * @returns {object[]} 选中的节点（顺序 = 先国家覆盖、后补满）
 */
function selectVpnGateNodes(nodes, max) {
    const limit = max > 0 ? max : 0;
    if (!limit) return [];
    const picked = [];
    const pickedNodes = new Set();
    const covered = new Set();
    for (const node of nodes) {
        if (picked.length >= limit) break;
        const cc = normalizeVpnGateCountryCode(node.countryShort);
        if (covered.has(cc)) continue;
        covered.add(cc);
        picked.push(node);
        pickedNodes.add(node);
    }
    for (const node of nodes) {
        if (picked.length >= limit) break;
        if (pickedNodes.has(node)) continue;
        picked.push(node);
        pickedNodes.add(node);
    }
    return picked;
}

/**
 * 把两位 ISO 国家/地区代码转成国旗 emoji（区域指示符字母）：JP → 🇯🇵。
 * 仅接受两位大写字母，其它输入返回白旗 🏳️（不伪造不存在的国旗）。
 * @param {string} countryCode 两位大写国家代码
 * @returns {string}
 */
function vpnGateFlagEmoji(countryCode) {
    const cc = String(countryCode === null || countryCode === undefined ? "" : countryCode).toUpperCase();
    if (!/^[A-Z]{2}$/.test(cc)) return "🏳️";
    return String.fromCodePoint(
        0x1F1E6 + cc.charCodeAt(0) - 65,
        0x1F1E6 + cc.charCodeAt(1) - 65,
    );
}

/** Intl.DisplayNames("zh-Hans", {type:"region"}) 惰性实例：undefined=未初始化，null=环境不可用。 */
let vpnGateRegionDisplayNames;
/**
 * 取懒加载的中文地区名显示器；运行环境不支持 Intl.DisplayNames 时返回 null（调用方回退英文名/代码）。
 * @returns {Intl.DisplayNames|null}
 */
function vpnGateRegionNames() {
    if (vpnGateRegionDisplayNames !== undefined) return vpnGateRegionDisplayNames;
    try {
        vpnGateRegionDisplayNames = new Intl.DisplayNames(["zh-Hans"], { type: "region" });
    } catch {
        vpnGateRegionDisplayNames = null;
    }
    return vpnGateRegionDisplayNames;
}

/**
 * 归一国家代码：大写、只留 [A-Z0-9]、为空用 "XX"，再应用别名映射（如 UK → GB）。
 * @param {unknown} raw 原始 CountryShort（或已归一代码）
 * @returns {string} 归一后的国家代码（至少 "XX"）
 */
function normalizeVpnGateCountryCode(raw) {
    const cc = sanitizeCountryCode(raw);
    return VPNGATE_COUNTRY_CODE_ALIASES[cc] || cc;
}

/**
 * 解析节点的展示用国家信息：国旗 emoji + 中文国家名（无任何特殊地区名覆盖）。
 * 规则：
 *   1) 两位字母代码交给 Intl.DisplayNames("zh-Hans") 翻译；返回值等于代码本身或「未知地区」视为不认识；
 *   2) 不认识 / 非两位代码 / Intl 不可用：白旗 🏳️ + 上游 CountryLong（没有则用国家代码），避免出现伪国旗；
 *      `countryLong` 内部的换行 / 行分隔符（`\r`、`\n`、U+2028、U+2029）会先折叠为空格再去除首尾空白。
 * @param {string} cc 已归一的国家代码
 * @param {unknown} countryLong 上游 CountryLong 原文（可空）
 * @returns {{cc: string, flag: string, name: string}}
 */
function resolveVpnGateCountry(cc, countryLong) {
    const longName = String(countryLong === null || countryLong === undefined ? "" : countryLong)
        .replace(/[\r\n\u2028\u2029]+/g, " ")
        .trim();
    if (/^[A-Z]{2}$/.test(cc)) {
        let localized = "";
        const display = vpnGateRegionNames();
        if (display) {
            try {
                localized = String(display.of(cc) || "").trim();
            } catch {
                localized = "";
            }
        }
        if (localized && localized !== cc && localized !== "未知地区") {
            return { cc, flag: vpnGateFlagEmoji(cc), name: localized };
        }
    }
    return { cc, flag: "🏳️", name: longName || cc };
}

/**
 * 取节点所属国家代码：优先节点上的 countryShort 字段；缺失（旧库存 / 手工构造）时从名字兜底：
 * 先试旧命名 `JP住宅-1` 的字面前缀，再试新命名的国旗 emoji 反解；都没有则 "XX"。
 * @param {object} node 落地节点
 * @returns {string} 归一后的国家代码（至少 "XX"）
 */
function vpnGateNodeCountryCode(node) {
    const rawShort = node && node.countryShort;
    if (rawShort !== null && rawShort !== undefined && String(rawShort).trim() !== "") {
        return normalizeVpnGateCountryCode(rawShort);
    }
    const name = node && typeof node.name === "string" ? node.name : "";
    const legacy = /^([A-Z0-9]+)(?:住宅|机房)-[1-9]\d*$/.exec(name);
    if (legacy) return normalizeVpnGateCountryCode(legacy[1]);
    const fromFlag = vpnGateCountryCodeFromFlag(name);
    if (fromFlag) return normalizeVpnGateCountryCode(fromFlag);
    return "XX";
}

/**
 * 取节点类别（住宅 / 机房）：优先 classRank（0=住宅，1=机房）；缺失时从名字后缀兜底。
 * @param {object} node 落地节点
 * @returns {string} VPNGATE_LABEL_HOME 或 VPNGATE_LABEL_IDC
 */
function vpnGateNodeLabel(node) {
    if (node && node.classRank === 1) return VPNGATE_LABEL_IDC;
    if (node && node.classRank === 0) return VPNGATE_LABEL_HOME;
    const name = node && typeof node.name === "string" ? node.name : "";
    const suffix = /-(住宅|机房)-[1-9]\d*$/.exec(name) || /(住宅|机房)-[1-9]\d*$/.exec(name);
    return suffix && suffix[1] === VPNGATE_LABEL_IDC ? VPNGATE_LABEL_IDC : VPNGATE_LABEL_HOME;
}

/**
 * 给选中的节点命名：`<国旗> <中文国家名>-<住宅|机房>-<n>`（国旗与国名间有一个空格），
 * 如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-1`。
 * 国旗与中文名来自节点上的 countryShort（上游 CountryShort 归一）与 countryLong（兜底英文名）；
 * 序号按 `(展示前缀 | 类别)` 维度在最终选点顺序中从 1 递增，保证唯一且可读
 * （如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-住宅-2`、`🇯🇵 日本-机房-1` 各自独立计数；
 *   兜底英文名恰好相同也能靠序号区分，节点名不会重复）。
 * @param {object[]} nodes 选中的节点
 * @returns {object[]} 带 name 字段的新节点数组（不改原对象）
 */
function nameVpnGateNodes(nodes) {
    const counters = new Map();
    return (Array.isArray(nodes) ? nodes : []).map((node) => {
        const cc = vpnGateNodeCountryCode(node);
        const country = resolveVpnGateCountry(cc, node && node.countryLong);
        const label = vpnGateNodeLabel(node);
        const prefix = `${country.flag} ${country.name}`;
        const key = `${prefix}|${label}`;
        const index = (counters.get(key) || 0) + 1;
        counters.set(key, index);
        return { ...node, name: `${prefix}-${label}-${index}` };
    });
}

/**
 * 从 VPN Gate API 的 CSV 正文构建落地节点池（解析 → 过滤 → 去重 → 排序 → 选点 → 命名）。
 * 过滤条件：.ovpn 可解码、TCP、remote 合法、内联 ca/cert/key 齐全；
 * 按 `host|port` 去重（保留 CSV 中先出现的）；最多保留 VPNGATE_MAX_NODES 个。
 * @param {string} csvText HTTP 响应正文
 * @returns {object[]} 带 name 的落地节点数组（可能为空）
 */
function buildVpnGatePool(csvText) {
    const rows = parseVpnGateCsv(csvText);
    const seen = new Set();
    const nodes = [];
    for (const fields of rows) {
        const profileText = decodeVpnGateProfile(fields[14]);
        if (!profileText) continue;
        const parsed = parseOpenVpnProfile(profileText);
        if (!parsed) continue;
        const key = `${parsed.host}|${parsed.port}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const hostName = String(fields[0] === null || fields[0] === undefined ? "" : fields[0]).trim();
        nodes.push({
            ...parsed,
            hostName,
            countryShort: String(fields[6] === null || fields[6] === undefined ? "" : fields[6]).trim(),
            // CountryLong（上游英文国名，如 "Japan"）：中文名兜底时使用，仅在 Intl 不认识该代码时生效
            countryLong: String(fields[5] === null || fields[5] === undefined ? "" : fields[5]).trim(),
            // 离线先验：public-vpn 前缀是机房（排后），其余视为家宽（排前）
            classRank: /^public-vpn/i.test(hostName) ? 1 : 0,
            score: toFiniteNumber(fields[2]),
            speed: toFiniteNumber(fields[4]),
            pingMs: toFiniteNumber(fields[3]),
        });
    }
    nodes.sort(compareVpnGateNodes);
    return nameVpnGateNodes(selectVpnGateNodes(nodes, VPNGATE_MAX_NODES));
}

/**
 * 校验一条落地节点是否还能用于渲染（KV 里可能存着旧版本 / 损坏数据）。
 * name 必须是当前展示命名格式（`🇯🇵 日本-住宅-1`）或旧版纯代码命名（`JP住宅-1`，仅用于库存迁移：
 * vpnGateStockNodes 会把旧名节点交给 nameVpnGateNodes 统一改成当前展示名）；更早的 `VPNGate-JP-1`
 * 以及任何非上述格式（含无空格展示名 `🇯🇵日本-住宅-1`）一律判不可用。
 * @param {unknown} node 待校验对象
 * @returns {boolean}
 */
function isValidVpnGateNode(node) {
    if (!node || typeof node !== "object") return false; const rec = /** @type {Record<string, any>} */ (node); // 仅类型层面收窄为可索引对象，运行时判定不变
    if (typeof rec.name !== "string" || !rec.name) return false;
    // 当前展示命名（带空格）或旧版纯代码命名（迁移兼容），两者都不匹配才丢弃
    if (!VPNGATE_NAME_RE.test(rec.name) && !VPNGATE_LEGACY_NAME_RE.test(rec.name)) return false;
    if (typeof rec.host !== "string" || !rec.host) return false;
    if (!Number.isInteger(rec.port) || rec.port < PORT_MIN || rec.port > PORT_MAX) return false;
    for (const field of ["ca", "cert", "key"]) {
        if (typeof rec[field] !== "string" || !rec[field]) return false;
    }
    return true;
}

/**
 * 把一个落地节点渲染成 mihomo YAML 列表项（首字符为 "\n"，整体缩进 2 空格）。
 * 字段顺序固定：name / type / server / port / proto / dev / [cipher] / [data-ciphers] / [auth] /
 * ca / cert / key / [tls-*] / [key-direction] / [comp-lzo] / ping / ping-restart /
 * handshake-timeout / udp / remote-dns-resolve / dns / dialer-proxy。
 * 字符串值统一 JSON.stringify（双引号 + 转义，PEM 换行保留为 \n 转义）；可选字段缺省则省略。
 * @param {object} node 落地节点（需含 name / host / port / ca / cert / key）
 * @returns {string} YAML 列表项文本
 */
function renderVpnGateProxy(node) {
    const data = node && typeof node === "object" ? node : {};
    const asText = (v) => (typeof v === "string" ? v : "");
    const name = asText(data.name);
    const host = asText(data.host);
    const port = Number.isInteger(data.port) && data.port > 0 ? data.port : VPNGATE_DEFAULT_PORT;
    const dev = asText(data.dev) || VPNGATE_DEFAULT_DEV;
    const ping = Number.isInteger(data.ping) && data.ping > 0 ? data.ping : VPNGATE_DEFAULT_PING;
    const pingRestart = Number.isInteger(data.pingRestart) && data.pingRestart > ping
        ? data.pingRestart
        : ping * VPNGATE_PING_RESTART_FACTOR;
    const ciphers = Array.isArray(data.dataCiphers)
        ? data.dataCiphers.filter((c) => typeof c === "string" && c)
        : [];
    // dev 正常是 tun / tap 这类简单词，直接裸写；含特殊字符时退回双引号避免破坏 YAML
    const devLine = /^[A-Za-z0-9_-]+$/.test(dev) ? dev : JSON.stringify(dev);

    const lines = [
        `  - name: ${JSON.stringify(name)}`,
        "    type: openvpn",
        `    server: ${JSON.stringify(host)}`,
        `    port: ${port}`,
        "    proto: tcp",
        `    dev: ${devLine}`,
    ];
    if (asText(data.cipher)) lines.push(`    cipher: ${JSON.stringify(asText(data.cipher))}`);
    if (ciphers.length) {
        lines.push(`    data-ciphers: [${ciphers.map((c) => JSON.stringify(c)).join(", ")}]`);
    }
    if (asText(data.auth)) lines.push(`    auth: ${JSON.stringify(asText(data.auth))}`);
    lines.push(`    ca: ${JSON.stringify(asText(data.ca))}`);
    lines.push(`    cert: ${JSON.stringify(asText(data.cert))}`);
    lines.push(`    key: ${JSON.stringify(asText(data.key))}`);

    // TLS 静态密钥字段名走白名单（防止 KV 里的坏数据往 YAML 里注入任意键名）
    const tlsKind = asText(data.tlsKind);
    const tlsValue = asText(data.tlsValue);
    if (VPNGATE_TLS_KIND_ORDER.includes(tlsKind) && tlsValue) {
        lines.push(`    ${tlsKind}: ${JSON.stringify(tlsValue)}`);
    }
    if (asText(data.keyDirection)) lines.push(`    key-direction: ${JSON.stringify(asText(data.keyDirection))}`);
    if (asText(data.compLzo)) lines.push(`    comp-lzo: ${JSON.stringify(asText(data.compLzo))}`);

    lines.push(`    ping: ${ping}`);
    lines.push(`    ping-restart: ${pingRestart}`);
    lines.push(`    handshake-timeout: ${VPNGATE_HANDSHAKE_TIMEOUT}`);
    lines.push("    udp: true");
    lines.push("    remote-dns-resolve: true");
    lines.push(`    dns: [ ${CFG.dns.join(", ")} ]`);
    lines.push(`    dialer-proxy: ${JSON.stringify(VPNGATE_DIALER_PROXY)}`);
    return `\n${lines.join("\n")}`;
}

/**
 * 拉取 VPN Gate API 的 CSV 正文：按 VPNGATE_API_URLS 顺序逐个尝试（镜像优先，官方 https/http 兜底），
 * 总预算 VPNGATE_TIMEOUT_MS，单次尝试最多 VPNGATE_ATTEMPT_TIMEOUT_MS；仅 2xx 且正文非空视为成功。
 * 支持流式读取：读取中断（超时 / 网络断开）时保留已完整收到的行（截到最后一个换行符），交给下游解析。
 * 任何失败（超时 / 网络异常 / 非 2xx）都返回空串，不抛错。
 * @returns {Promise<string>} CSV 正文，或空串
 */
async function fetchVpnGateCsv() {
    const deadline = Date.now() + VPNGATE_TIMEOUT_MS;
    for (const apiUrl of VPNGATE_API_URLS) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const attemptMs = Math.min(remaining, VPNGATE_ATTEMPT_TIMEOUT_MS);
        const controller = new AbortController();
        const timer = setTimeout(() => {
            try { controller.abort(); } catch { /* 忽略 */ }
        }, attemptMs);
        try {
            const res = await fetch(apiUrl, {
                method: "GET",
                headers: { "User-Agent": VPNGATE_USER_AGENT },
                signal: controller.signal,
            });
            if (!res || !res.ok) continue;
            // 无流式能力的环境（无 body / getReader）回退到一次性读取
            const reader = res.body && typeof res.body.getReader === "function" ? res.body.getReader() : null;
            let text = "";
            if (!reader) {
                text = await res.text();
            } else {
                const decoder = new TextDecoder();
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        if (value) text += decoder.decode(value, { stream: true });
                    }
                    text += decoder.decode();
                } catch {
                    // 超时 / 读取中断：保留已完整收到的行（截到最后一个换行符，丢弃半行）
                    try { Promise.resolve(reader.cancel()).catch(() => { /* 忽略 */ }); } catch { /* 忽略 */ }
                    const cut = text.lastIndexOf("\n");
                    text = cut >= 0 ? text.slice(0, cut) : "";
                }
            }
            if (text) return text;
        } catch {
            /* 本地址失败：继续尝试下一个 */
        } finally {
            clearTimeout(timer);
        }
    }
    return "";
}

/**
 * 防御性归一：只留通过 isValidVpnGateNode 的节点，再按 `host|port` 去重（保留先出现）
 * 与 `name` 去重（保留先出现）。上游产出的数组本来就是合法且唯一的，这里主要挡 KV 脏数据。
 * @param {unknown} nodes 待归一的节点列表（KV 里的 nodes 可能不是数组）
 * @returns {object[]} 归一后的新数组（不改原对象）
 */
function normalizeVpnGateNodes(nodes) {
    if (!Array.isArray(nodes)) return [];
    const seenEndpoint = new Set();
    const seenName = new Set();
    const out = [];
    for (const node of nodes) {
        if (!isValidVpnGateNode(node)) continue;
        const endpoint = `${node.host}|${node.port}`;
        if (seenEndpoint.has(endpoint) || seenName.has(node.name)) continue;
        seenEndpoint.add(endpoint);
        seenName.add(node.name);
        out.push(node);
    }
    return out;
}

/**
 * 取 KV 里的落地节点库存（覆盖前库存）。混合损坏数据只丢坏节点，不整池作废；
 * 缺失 / nodes 非数组 / 读失败（kvJson 已吞错返回 null）→ 空库存。
 * 库存最多取 VPNGATE_MAX_NODES 个（防止外来脏数据把响应撑到 48 个以上）。
 * 旧版库存里的纯代码命名（如 `JP住宅-1`，v2 键上线早期写入）
 * 在这里经 nameVpnGateNodes 统一改成当前「国旗 + 空格 + 中文国名」展示名（`🇯🇵 日本-住宅-1`），
 * 因此上游失败只回退库存时也能立刻看到新名字。
 * @param {object|null} cached KV 里读到的 {at, nodes}
 * @returns {object[]} 可用库存节点数组（可能为空；name 已是新展示格式）
 */
function vpnGateStockNodes(cached) {
    if (!cached || !Array.isArray(cached.nodes)) return [];
    const stock = normalizeVpnGateNodes(cached.nodes).slice(0, VPNGATE_MAX_NODES);
    return nameVpnGateNodes(stock);
}

/**
 * 把覆盖前的 KV 库存与本次上游最新版合并成响应用的落地节点列表：
 *   - 先按顺序纳入库存节点（`host|port` 去重，同端点只留先出现的那条），位置即库存顺序；
 *   - 再遍历最新版：端点已存在 → 在原位置用最新版节点替换（保留位置、数据取新）；
 *     端点不存在 → 追加到末尾；
 *   - 最后统一走 nameVpnGateNodes 重新编号（按 `展示前缀(国旗 + 空格 + 中文名)|类别` 从 1 递增），
 *     因此「库存里已有 `🇯🇵 日本-住宅-1`」与「最新版新端点原名也叫 `🇯🇵 日本-住宅-1`」不会重名。
 * 结果只用于渲染响应（最多 48 个），绝不回写 KV（KV 里只存最新版原样 ≤24 个）。
 * @param {object[]} stock 覆盖前库存节点（来自 vpnGateStockNodes）
 * @param {object[]} fresh 本次上游最新版节点（来自 buildVpnGatePool，已校验）
 * @returns {object[]} 合并去重并重新命名后的节点数组（新对象，不改入参）
 */
function mergeVpnGatePools(stock, fresh) {
    const merged = [];
    const indexOf = new Map();   // `host|port` -> merged 中的下标
    for (const node of normalizeVpnGateNodes(stock)) {
        const key = `${node.host}|${node.port}`;
        if (indexOf.has(key)) continue;
        indexOf.set(key, merged.length);
        merged.push(node);
    }
    for (const node of normalizeVpnGateNodes(fresh)) {
        const key = `${node.host}|${node.port}`;
        const at = indexOf.get(key);
        if (at !== undefined) {
            merged[at] = node;   // 同端点：原位置替换为最新版数据
            continue;
        }
        indexOf.set(key, merged.length);
        merged.push(node);
    }
    return nameVpnGateNodes(merged);
}

/** 节点名解析不出「国家代码 + 类别」时的兜底统计分组键（正常节点名不会落到这里）。 */
const VPNGATE_STATS_UNKNOWN_GROUP = "未知";

/**
 * 统计落地节点按「国家代码 + 类别」分组后的数量（日志用的纯函数）。
 *
 * 分组键形如 `JP住宅` / `JP机房`（日志格式与展示名解耦：展示名带国旗和中文国名，统计仍用 ASCII 代码）：
 * 国家代码取节点 `countryShort`（缺失时从名字兜底），类别取 `classRank`（缺失时从名字兜底）；
 * 非对象 / null / 数组节点统一归入 `未知`；普通对象缺 `countryShort` 时会先从名字（旧命名前缀或国旗）兜底、仍无则落到 `XX`，
 * 缺 `classRank` 时从名字后缀兜底（默认 `住宅`），仅当拼出的分组键无法匹配 `国家代码+类别` 格式时才归入 `未知`。
 * 键顺序固定，保证同一次拉取的日志可读、可逐次比对：
 *   1) 合法分组按国家代码 ASCII 升序；
 *   2) 同一国家内 `住宅` 排在 `机房` 前；
 *   3) `未知` 排在所有合法分组之后。
 * 空节点列表（或非数组）返回 `{}`。
 * @param {object[]} nodes 最终下发的落地节点数组（读 countryShort / classRank，缺失时从 name 兜底）
 * @returns {Record<string, number>} 分组键 → 节点数（普通对象，键的插入顺序即排序后的顺序）
 */
function summarizeVpnGateNodeStats(nodes) {
    const list = Array.isArray(nodes) ? nodes : [];
    const counts = new Map();   // 分组键 -> 节点数
    const meta = new Map();     // 分组键 -> {unknown, cc, rank}（排序用元数据）
    for (const node of list) {
        const group = node && typeof node === "object" && !Array.isArray(node)
            ? `${vpnGateNodeCountryCode(node)}${vpnGateNodeLabel(node)}`
            : VPNGATE_STATS_UNKNOWN_GROUP;
        const parts = /^([A-Z0-9]+)(住宅|机房)$/.exec(group);
        const key = parts ? group : VPNGATE_STATS_UNKNOWN_GROUP;
        if (!meta.has(key)) {
            meta.set(key, parts
                ? {
                    unknown: false,
                    cc: parts[1],
                    rank: parts[2] === VPNGATE_LABEL_HOME ? VPNGATE_SORT_RANK_HOME : VPNGATE_SORT_RANK_IDC,
                }
                : { unknown: true, cc: "", rank: VPNGATE_SORT_RANK_HOME });
        }
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    const ordered = [...counts.keys()].sort((a, b) => {
        const ma = meta.get(a);
        const mb = meta.get(b);
        if (ma.unknown || mb.unknown) {
            if (ma.unknown && mb.unknown) return a < b ? -1 : a > b ? 1 : 0;
            return ma.unknown ? 1 : -1;
        }
        if (ma.cc !== mb.cc) return ma.cc < mb.cc ? -1 : 1;
        if (ma.rank !== mb.rank) return ma.rank < mb.rank ? -1 : 1;
        return a < b ? -1 : a > b ? 1 : 0;
    });
    const stats = /** @type {Record<string, number>} */ ({});
    for (const group of ordered) {
        stats[group] = counts.get(group);
    }
    return stats;
}

/**
 * 输出一条 VPN Gate 落地节点拉取统计日志（每次 loadVPNGatePool 调用恰好 1 条），形如：
 *   `[vpngate] {"kv":12,"upstream":24,"merged":30,"stats":{"JP住宅":5,"JP机房":2,"US住宅":3}}`
 *
 * 四个字段：
 *   - `kv`：本次从 KV 库存读取并归一化后的有效节点数（stock.length）；
 *   - `upstream`：本次从上游实际解析并入选的有效节点数（fresh.length；上游失败为 0）；
 *   - `merged`：库存与最新版合并去重后最终下发的节点数（回退库存时为库存数）；
 *   - `stats`：最终下发节点按「国家代码 + 类别」分组的计数（见 summarizeVpnGateNodeStats），空节点为 `{}`。
 * 日志只含数量与统计分组名，不含 token / 主机 / 端口 / 凭据 / PEM / UA。
 * 本函数永不抛错（内部 try/catch 静默忽略）：日志只是观测手段，绝不能影响订阅响应。
 * @param {number} kvCount KV 库存有效节点数（stock.length）
 * @param {number} upstreamCount 上游本次有效节点数（fresh.length）
 * @param {object[]} mergedNodes 最终返回的落地节点数组
 * @returns {void}
 */
function logVpnGatePoolStats(kvCount, upstreamCount, mergedNodes) {
    try {
        const nodes = Array.isArray(mergedNodes) ? mergedNodes : [];
        const payload = {
            kv: Number.isFinite(kvCount) ? kvCount : 0,
            upstream: Number.isFinite(upstreamCount) ? upstreamCount : 0,
            merged: nodes.length,
            stats: summarizeVpnGateNodeStats(nodes),
        };
        console.log(`[vpngate] ${JSON.stringify(payload)}`);
    } catch {
        // 序列化失败 / console 不可用：静默忽略，订阅照常返回
    }
}

/**
 * 取 VPN Gate 落地节点（每次 YAML 订阅：读 KV 库存 + 实时请求上游，上游成功就更新库存）。
 * 流程：
 *   1) 并行：`kvJson(env, KV_VPNGATE)` 直读 KV 库存（该键不在内存缓存白名单，见第 3.1 节）
 *      并只保留合法节点作为 stock；`fetchVpnGateCsv()` 拉上游 CSV（流式，失败返回 ""）；
 *   2) `buildVpnGatePool(csv)` 解析 → 过滤 → 去重 → 排序 → 选点（≤24）→ 命名，得 fresh；
 *   3) fresh 非空（上游成功）：**先** `kvPutJson` 把 fresh 原样写进 KV 覆盖旧库存
 *      （不设 expirationTtl：上游故障期间库存不会过期，直到下次成功覆写；写入的是 fresh
 *      而不是合并结果，避免 KV 越写越大），**再**返回 mergeVpnGatePools(stock, fresh)；
 *   4) fresh 为空（上游失败）：不写 / 不删 KV，直接返回 stock（至少还有库存可用）。
 * 无论走哪条分支，返回前都调用 logVpnGatePoolStats 输出且仅输出一条 `[vpngate] {json}` 统计日志
 * （KV 库存数 / 上游有效数 / 最终下发数 / 分组统计，见第 8.2 节）；日志失败静默忽略。
 * 永不抛错：任一步异常都退化为「只用当前已拿到的一半」（最坏返回 []）。
 * @param {object} env Worker 环境（需含 KV）
 * @returns {Promise<object[]>} 带 name 的落地节点数组（可能为空）
 */
async function loadVPNGatePool(env) {
    // 1) 库存与上游并行；两步各自吞错，互不拖累
    const [cached, csv] = await Promise.all([
        kvJson(env, KV_VPNGATE),      // 直读 KV（不在缓存白名单），失败返回 null
        fetchVpnGateCsv(),            // 流式拉取，永远返回字符串
    ]);
    const stock = vpnGateStockNodes(cached);

    let fresh = [];
    if (csv) {
        try {
            fresh = normalizeVpnGateNodes(buildVpnGatePool(csv));
        } catch {
            fresh = [];
        }
    }

    // 4) 上游失败：不动 KV（不覆盖、不写空池），只用库存兜底
    if (!fresh.length) {
        logVpnGatePoolStats(stock.length, 0, stock);
        return stock;
    }

    // 3) 上游成功：先把最新版原样写入库存（不设 TTL、不写合并结果），再合并下发
    //    免费 KV 每天只有 1000 次 put：与库存相同、或距上次写入不足 10 分钟时跳过写（最多约 144 次/天）
    const stockAt = cached && Number.isFinite(cached.at) ? cached.at : 0;
    const freshJson = JSON.stringify(fresh);
    const stockJson = JSON.stringify(vpnGateStockNodes(cached));
    if (freshJson !== stockJson && Date.now() - stockAt >= 10 * 60 * 1000) {
        try {
            await kvPutJson(env, KV_VPNGATE, { at: Date.now(), nodes: fresh });
        } catch {
            // kvPutJson 本身已吞错；这里再兜一层，写失败不影响本次仍然下发合并结果
        }
    }
    let merged;
    try {
        merged = mergeVpnGatePools(stock, fresh);
    } catch {
        merged = stock;
    }
    logVpnGatePoolStats(stock.length, fresh.length, merged);
    return merged;
}

/* ============================================================================
 * 9. 管理页静态反代
 * ========================================================================== */

const MIME = {
    html: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8",
    mjs: "application/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    txt: "text/plain; charset=utf-8",
    map: "application/json; charset=utf-8",
};

async function serveAdminAsset(env, url) {
    const base = rawBase(env);
    let file = url.pathname.slice("/admin/".length);
    if (file === "" || file.endsWith("/")) file += "index.html";
    if (file.includes("..")) return text("路径非法", 403);

    let upstream;
    try {
        upstream = await fetch(`${base}/${file}`, { cf: { cacheEverything: true, cacheTtl: 300 } });
    } catch (e) {
        return text(`上游请求失败：${errText(e)}`, 502);
    }
    if (!upstream.ok) return text(`上游返回 ${upstream.status}`, upstream.status);

    const ext = file.split(".").pop().toLowerCase();
    // 构造全新响应头：天然丢掉 raw 的 CSP / X-Content-Type-Options / X-Frame-Options /
    // Content-Encoding / Content-Length，也不需要 ACAO（同源使用）。
    const headers = new Headers();
    headers.set("content-type", MIME[ext] || "application/octet-stream");
    headers.set("cache-control", "public, max-age=300, must-revalidate");
    return new Response(upstream.body, { status: 200, headers });
}

/* ============================================================================
 * 10. 登录页报错页（反代 ADMIN_RAW_BASE 失败时返回 502 自包含报错页，无内置登录兜底）
 * ========================================================================== */

/** HTML 文本/属性转义，防止环境变量中的特殊字符注入报错页。 */
function escapeHtml(value) {
    return String(value === null || value === undefined ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/**
 * 远端登录页拉取失败时的自包含报错页：纯内联 CSS + 原生 HTML（零脚本、零外链、零表单），
 * 禁用 JS 或源站完全不可达时也能完整阅读与点击重试。
 * @param {{base: string, isDefaultBase: boolean, reason: "network"|"http", status?: number}} info
 * @returns {string}
 */
function loginOriginErrorHtml({ base, isDefaultBase, reason, status }) {
    const safeBase = escapeHtml(base);
    const safeTarget = escapeHtml(`${base}/login.html`);
    const baseKind = isDefaultBase
        ? "默认源 DEFAULT_RAW_BASE（未自定义 ADMIN_RAW_BASE）"
        : "自定义环境变量 ADMIN_RAW_BASE";
    const reasonText = reason === "http"
        ? `远端返回 HTTP ${escapeHtml(Number.isFinite(status) ? status : 0)}：源站返回了非 2xx 状态（可能是仓库未公开、分支名错误或目录路径不存在）。`
        : "网络异常 / 请求失败：无法连接到远端源站（DNS 解析失败、连接超时、连接被重置或当前网络无法访问源站）。";

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>管理登录页加载失败 · 远端 ADMIN_RAW_BASE 拉取失败</title>
<style>
:root{color-scheme:light;--bg:#f4f6fb;--card:#ffffff;--text:#1c2333;--muted:#5a6478;--line:#e2e8f0;--accent:#2563eb;--accent-hover:#1d4ed8;--accent-soft:#eff6ff;--danger:#b91c1c;--danger-soft:#fef2f2;--danger-line:#fecaca;--warn-bg:#fffbeb;--warn-line:#fde68a;--warn-text:#92400e;--code-bg:#f1f5f9}
@media (prefers-color-scheme: dark){:root{color-scheme:dark;--bg:#0f172a;--card:#1e293b;--text:#e2e8f0;--muted:#94a3b8;--line:#334155;--accent:#60a5fa;--accent-hover:#93c5fd;--accent-soft:#172554;--danger:#fca5a5;--danger-soft:#2a1618;--danger-line:#7f1d1d;--warn-bg:#2a2110;--warn-line:#854d0e;--warn-text:#fcd34d;--code-bg:#0f172a}}
*{box-sizing:border-box}
body{margin:0;padding:32px 16px;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--text);font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
.card{width:100%;max-width:760px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:32px;box-shadow:0 10px 30px rgba(15,23,42,.08)}
.badge{display:inline-block;padding:2px 10px;border-radius:999px;background:var(--danger-soft);color:var(--danger);border:1px solid var(--danger-line);font-size:12px;font-weight:600;letter-spacing:.02em}
h1{margin:14px 0 6px;font-size:24px;line-height:1.35}
h2{margin:24px 0 10px;font-size:16px}
.lead{margin:0 0 20px;color:var(--muted)}
.code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em;background:var(--code-bg);padding:1px 5px;border-radius:4px;word-break:break-all}
.detail{margin:0;padding:16px;border:1px solid var(--line);border-radius:10px;background:var(--code-bg)}
.row{margin:0 0 10px}
.row:last-child{margin-bottom:0}
.row dt{font-weight:600;color:var(--muted);font-size:13px;margin-bottom:2px}
.row dd{margin:0}
.val{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;word-break:break-all;background:var(--card);display:inline-block;padding:2px 8px;border:1px solid var(--line);border-radius:6px}
.kind{display:inline-block;margin-top:4px;font-size:12px;color:var(--muted)}
.reason{color:var(--danger);font-weight:500}
.why{margin:18px 0 0;padding:14px 16px;border-radius:10px;background:var(--warn-bg);border:1px solid var(--warn-line);color:var(--warn-text);font-size:14px}
ol{margin:0;padding-left:22px}
li{margin-bottom:10px}
li:last-child{margin-bottom:0}
.actions{margin:24px 0 8px;display:flex;flex-wrap:wrap;align-items:center;gap:14px}
.btn{display:inline-block;padding:10px 22px;border-radius:8px;background:var(--accent);color:#ffffff;font-weight:600;text-decoration:none;font-size:15px}
.btn:hover,.btn:focus-visible{background:var(--accent-hover);color:#ffffff;outline:2px solid var(--accent);outline-offset:2px}
@media (prefers-color-scheme: dark){.btn,.btn:hover,.btn:focus-visible{color:#0f172a}}
.hint{margin:0;font-size:13px;color:var(--muted)}
@media (max-width:560px){.card{padding:22px 18px}h1{font-size:21px}}
</style>
</head>
<body>
<main class="card">
    <span class="badge">HTTP 502 · Bad Gateway</span>
    <h1>管理登录页加载失败</h1>
    <p class="lead">远端 <code>ADMIN_RAW_BASE</code> 拉取失败，无法从源站获取管理登录页。</p>

    <dl class="detail">
        <div class="row">
            <dt>当前生效的远端源（ADMIN_RAW_BASE）</dt>
            <dd><span class="val">${safeBase}</span><br><span class="kind">来源：${escapeHtml(baseKind)}</span></dd>
        </div>
        <div class="row">
            <dt>请求的目标地址</dt>
            <dd><span class="val">${safeTarget}</span></dd>
        </div>
        <div class="row">
            <dt>失败原因</dt>
            <dd class="reason">${reasonText}</dd>
        </div>
    </dl>

    <div class="why">
        <strong>为什么不提供内置登录框？</strong><br>
        管理面板的 HTML、CSS、JS 同样从 <code>ADMIN_RAW_BASE</code> 反代。源站不可达时，即使现在能提交密码登录上去，后续也加载不出管理页面。因此这里不再回退到内置精简登录页，本页也不包含任何密码输入框或登录表单。
    </div>

    <h2>如何排查与更换源地址</h2>
    <ol>
        <li><strong>检查路径与仓库可见性</strong>：确认 <code>ADMIN_RAW_BASE</code> 指向包含 <code>login.html</code>、<code>index.html</code> 的 <code>admin/</code> 目录，格式如 <code>https://raw.githubusercontent.com/&lt;owner&gt;/&lt;repo&gt;/refs/heads/&lt;branch&gt;/admin</code>；确认仓库是公开的，分支名与目录拼写正确。</li>
        <li><strong>修改 / 更换环境变量</strong>：前往 Cloudflare Workers / Pages 的「设置 → 环境变量」（或项目 <code>wrangler.toml</code> 的 <code>[vars]</code>）修改或更换 <code>ADMIN_RAW_BASE</code>，保存后重新部署 / 等待配置生效。</li>
        <li><strong>默认源网络问题</strong>：若当前使用默认源，请检查本机/Cloudflare 节点到 GitHub Raw（<code>raw.githubusercontent.com</code>）的网络连通性；必要时在 <code>ADMIN_RAW_BASE</code> 配置自己的公开镜像仓库或自建源地址。</li>
        <li><strong>生效后重试</strong>：源站修复或新 <code>ADMIN_RAW_BASE</code> 生效后，点击下方「重新加载 / 重试」；本页响应已禁用缓存（<code>no-store</code>），若仍见旧页面可强制刷新（Ctrl+F5 / Cmd+Shift+R）。</li>
    </ol>

    <div class="actions">
        <a class="btn" href="/">重新加载 / 重试</a>
        <span class="hint">重试会重新请求上方的目标地址，不会缓存本次失败结果。</span>
    </div>
</main>
</body>
</html>`;
}

/* ============================================================================
 * 11. 接口实现
 * ========================================================================== */

/* ------------------ 11.1 登录失败计数（isolate 级纯内存） ------------------
 *
 * 为什么不是 KV：公开 demo 模板会被扫，登录接口的失败计数全部落 KV 意味着攻击者
 * 可以靠爆破请求刷掉每日 KV 读写额度（免费额度 10 万次/天），把整个实例拖进 500。
 * 防爆破是「尽力而为」的附加防线，真正的安全底线是足够强的 ADMIN 密码，所以这里
 * 用 isolate 级内存计数：零 KV 读写、零网络开销。
 *
 * 语义
 *   - 按 IP（CF-Connecting-IP）计数，同一 IP 累计失败达到 LOGIN_FAIL_LIMIT（5）后，
 *     在窗口内一律 429，即使密码正确也拒绝（防爆破优先于认证）。
 *   - 滑动窗口：每次失败都把 expireAt 重置为 now + LOGIN_FAIL_TTL（600s），与旧 KV
 *     实现的 expirationTtl 每次写刷新语义一致。过期条目视为不存在，读取时顺手删。
 *   - 容量上限：CF 下攻击者可伪造大量来源 IP，因此条目数上限 LOGIN_FAIL_STORE_MAX
 *     （4096）。新增条目越界时先全量清理过期条目，仍越界则按 Map 插入顺序淘汰最旧。
 *   - 单 isolate：跨 isolate 不同步、实例重启即清空，只作为尽力限流。
 * ------------------------------------------------------------------------- */

/**
 * 登录失败计数存储：ip -> { fails: number, expireAt: number }（expireAt 为绝对毫秒时间戳）。
 * 只在本 isolate 内有效，从不持久化，也从不同 KV 交换数据。
 * @type {Map<string, {fails: number, expireAt: number}>}
 */
const LOGIN_FAIL_STORE = new Map();

/**
 * 全量清理已过期条目（惰性清理的批量版，只在容量越界时调用）。
 * @param {number} [now] 当前毫秒时间戳，默认 Date.now()
 * @returns {number} 被删除的条目数
 */
function sweepLoginFailures(now = Date.now()) {
    let removed = 0;
    for (const [ip, entry] of LOGIN_FAIL_STORE) {
        if (!entry || now >= entry.expireAt) {
            LOGIN_FAIL_STORE.delete(ip);
            removed += 1;
        }
    }
    return removed;
}

/**
 * 读取某 IP 当前失败次数：过期条目视为不存在并顺手删除（惰性清理）。
 * @param {string} ip 来源 IP
 * @param {number} [now] 当前毫秒时间戳，默认 Date.now()
 * @returns {number} 当前失败次数，无有效条目时为 0
 */
function readLoginFailures(ip, now = Date.now()) {
    const entry = LOGIN_FAIL_STORE.get(ip);
    if (!entry) return 0;
    if (now >= entry.expireAt) {
        LOGIN_FAIL_STORE.delete(ip);
        return 0;
    }
    return entry.fails;
}

/**
 * 容量保护：条目数超过 LOGIN_FAIL_STORE_MAX 时，先全量清过期，再按插入顺序淘汰最旧条目。
 * @param {string} ip 当前正在写入的 IP（保护它不被刚插入就淘汰）
 */
function enforceLoginFailStoreLimit(ip) {
    if (LOGIN_FAIL_STORE.size <= LOGIN_FAIL_STORE_MAX) return;
    sweepLoginFailures();
    while (LOGIN_FAIL_STORE.size > LOGIN_FAIL_STORE_MAX) {
        const oldest = LOGIN_FAIL_STORE.keys().next().value;
        if (oldest === undefined || oldest === ip) break;   // 只剩当前条目时不再淘汰
        LOGIN_FAIL_STORE.delete(oldest);
    }
}

/**
 * 记一次登录失败：过期或缺失则插入新条目（fails = 1），否则原地递增。
 * 会在同一段同步代码里完成「取旧值 → 递增 → 写回」，因此并发请求不会丢计数。
 * 原地递增不改变 Map 的插入顺序，存活条目的淘汰顺序保持稳定。
 * @param {string} ip 来源 IP
 * @returns {number} 递增后的失败次数
 */
function recordLoginFailure(ip) {
    const now = Date.now();
    const expireAt = now + LOGIN_FAIL_TTL * 1000;
    const entry = LOGIN_FAIL_STORE.get(ip);
    if (entry && now < entry.expireAt) {
        entry.fails += 1;                 // 原地更新，插入顺序不变
        entry.expireAt = expireAt;        // 滑动窗口：每次失败都往后推 TTL
        return entry.fails;
    }
    if (entry) LOGIN_FAIL_STORE.delete(ip);   // 过期条目按「不存在」处理，重新排到队尾
    LOGIN_FAIL_STORE.set(ip, { fails: 1, expireAt });
    enforceLoginFailStoreLimit(ip);
    return 1;
}

/**
 * 清空整份登录失败计数（供测试 / 自检使用，HTTP 路由不调用）。
 * 等价于「重启 isolate」后的干净状态。
 * @returns {void}
 */
function clearLoginFailures() {
    LOGIN_FAIL_STORE.clear();
}

/**
 * POST /api/login：校验管理员密码，成功则下发会话 Cookie。
 * 防爆破计数全部走 isolate 级内存（第 11.1 节），此函数内不访问 env.KV。
 * @param {Request} request 原始请求
 * @param {object} env 环境绑定（仅用于 authKey 派生）
 * @param {string} host 请求主机名
 * @param {string} ua User-Agent
 * @returns {Promise<Response>}
 */
async function handleLogin(request, env, host, ua) {
    if (request.method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);

    const ip = request.headers.get("cf-connecting-ip") || "unknown";

    // 防爆破：先看失败次数（同步读内存，顺带惰性清理过期条目）
    if (readLoginFailures(ip) >= LOGIN_FAIL_LIMIT) {
        return json({ ok: false, error: "尝试次数过多，请 10 分钟后再试" }, 429);
    }

    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    const password = payload && typeof payload.password === "string" ? payload.password : "";
    const username = payload && typeof payload.username === "string" ? payload.username.trim() : "";

    const expect = authKey(env, host, ua);
    const __login = await onboardingLoginSecret(env, username, password);
    const candidate = md5(__login.secret + host + ua);
    if (!password || !__login.okUser || !safeEqual(candidate, expect)) {
        // await request.json() 期间同 IP 的并发请求可能已经改过计数，这里重新取一次并判限。
        // 下面整段（取计数 → 判限 → 递增写回）没有任何 await，JS 单线程下不会被别的请求穿插。
        if (readLoginFailures(ip) >= LOGIN_FAIL_LIMIT) {
            return json({ ok: false, error: "尝试次数过多，请 10 分钟后再试" }, 429);
        }
        recordLoginFailure(ip);
        await appendAccessLog(env, { type: "login", ok: false, user: username, ip: requestClientIp(request) || ip, ua: requestUa(request) });
        return json({ ok: false, error: "账号或密码不正确" }, 401);
    }

    LOGIN_FAIL_STORE.delete(ip);
    await appendAccessLog(env, { type: "login", ok: true, user: username, ip: requestClientIp(request) || ip, ua: requestUa(request) });
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie(expect, COOKIE_MAX_AGE));
    return new Response(JSON.stringify({ ok: true, key: expect }), { status: 200, headers });
}

function handleLogout() {
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie("", 0));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

async function handleStatus(env, url, host, ua) {
    const token = await ensureSubToken(env, host, ua);
    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    const masked = maskToken(token);
    return json({
        ok: true,
        initialized: !!(wg && masque),
        kv: !!(env && env.KV),
        admin: !!(env && env.ADMIN),
        rawBase: rawBase(env),
        subTokenMasked: masked,
        subUrlMasked: `${url.origin}/sub?token=${masked}&interval=24`,
        wg: wgSummary(wg),
        masque: masqueSummary(masque),
    });
}

async function handleSubToken(env, url, host, ua) {
    const token = await ensureSubToken(env, host, ua);
    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}&interval=24` });
}

async function handleSubTokenReset(env, url, host, ua) {
    // 重置链接同时轮换主订阅的 WARP 设备凭证：旧链接立即 404，旧配置（即使不更新订阅）也立即失效
    // 旧设备必须直读 KV（绕过 5 分钟内存缓存），否则别的 isolate 刚换过设备时会注销错对象、漏注销真旧设备
    const oldWg = await kvReadJsonDirect(env, KV_WG).catch(() => null);
    const oldMasque = await kvReadJsonDirect(env, KV_MASQUE).catch(() => null);
    let creds = null;
    try {
        creds = await registerSubCredentials();
    } catch (e) {
        return json({ ok: false, error: `重置失败：新凭证注册失败（${errText(e)}）` }, 502);
    }
    const wroteWg = await kvPutJson(env, KV_WG, creds.wg);
    const wroteMasque = await kvPutJson(env, KV_MASQUE, creds.masque);
    if (!wroteWg || !wroteMasque) {
        try {
            await revokeDeviceCred(creds.wg);
            await revokeDeviceCred(creds.masque);
        } catch { /* 回滚新设备失败不影响报错 */ }
        return json({ ok: false, error: "重置失败：写入 KV 失败" }, 500);
    }
    const revokedWg = await revokeReplacedDevice(env, oldWg, creds.wg, "wg");
    const revokedMasque = await revokeReplacedDevice(env, oldMasque, creds.masque, "masque");
    // 先取当前记录，确保新 token 与旧值不同（同一毫秒内连续重置也成立）
    // readSubTokenRecord 直读 KV（token 不在内存缓存白名单），这里的 kvPutJson 也不需要
    // 失效任何缓存：别的 isolate 下一次 /sub 直读 KV 就会拿到新 token，旧 token 立刻失效。
    const previous = await readSubTokenRecord(env);
    const next = uniqueSubToken(env, host, ua, previous);
    await kvPutJson(env, KV_SUB_TOKEN, next);
    const token = next.token;
    await appendAuditLog(env, "subtoken.reset", "重置主订阅链接（轮换 WARP 设备）", "", ua);
    return json({ ok: true, token, subUrl: `${url.origin}/sub?token=${token}&interval=24`, revoked: { wg: revokedWg, masque: revokedMasque } });
}

async function handleKeys(env) {
    const wg = await kvJson(env, KV_WG);
    const masque = await kvJson(env, KV_MASQUE);
    return json({ ok: true, wg: wg || null, masque: masque || null });
}

/**
 * 按请求 UA 判断是否为 Shadowrocket（小火箭）客户端。
 * 判定规则：UA 全小写后包含 "shadowrocket"（小火箭拉订阅时的 UA 含该词）。
 * 其它任何 UA（空 UA、浏览器、mihomo、curl 等）一律按 Clash/mihomo 订阅返回。
 * @param {string} ua 请求 User-Agent 原文（可为空串）
 * @returns {boolean} true 表示应返回 Shadowrocket 订阅正文
 */
function isShadowrocketUa(ua) {
    return String(ua === null || ua === undefined ? "" : ua).toLowerCase().includes("shadowrocket");
}

/**
 * 按请求 UA 判断是否应启用 Clash Mi 启动测速保护（缩小 url-test 自动组候选集）。
 * 两种形态需要识别：
 *   1) 显式 UA：`ClashMi/<version> platform/ios ClashMeta/<core>; mihomo/<core>`；
 *   2) Clash Mi 实际拉取/更新订阅时使用的默认 UA（源码 SettingConfig.userAgent()）：
 *      `ClashMeta/<core>; mihomo/<core>`。它不带 ClashMi 与 platform 字样，早期只匹配形态 1
 *      会漏判，导致 iOS 仍拿到全量自动测速组。
 * 桌面版 Clash Mi 默认也用形态 2，因此会一并进入保护模式；保护只缩小自动组，全部节点仍在
 * proxies 与手选组里，不影响可用性。显式 platform/macos、platform/android 等其它 UA 不启用。
 * @param {string} ua 请求 User-Agent 原文（可为空串）
 * @returns {boolean} true 表示启用启动测速保护
 */
function isClashMiIosUa(ua) {
    const text = String(ua === null || ua === undefined ? "" : ua).trim().toLowerCase();
    if (text.includes("clashmi/") && text.includes("platform/ios")) return true;
    return /^clashmeta\/[^\s;]+;\s*mihomo\/[^\s;]+$/.test(text);
}

/**
 * 取访问者来源 IP（用于判断订阅请求是否来自 IPv6）。
 * 优先 Cloudflare 的 `CF-Connecting-IP`；本地/测试环境可回退 `X-Forwarded-For` 首项或 `X-Real-IP`。
 * @param {Request} request 访问请求
 * @returns {string} 来源 IP 文本（未知时为空串）
 */
function requestClientIp(request) {
    const headers = request && request.headers;
    if (!headers) return "";
    const cf = headers.get("CF-Connecting-IP");
    if (cf && cf.trim()) return cf.trim();
    const xff = headers.get("X-Forwarded-For");
    if (xff && xff.trim()) return xff.split(",")[0].trim();
    const real = headers.get("X-Real-IP");
    return real && real.trim() ? real.trim() : "";
}

/**
 * 是否为 IPv6 来源请求：来源 IP 是合法 IPv6 字面量即为 true；缺失 / IPv4 / 非法一律 false。
 * @param {Request} request 访问请求
 * @returns {boolean}
 */
function isIpv6Request(request) {
    return isIpv6Address(requestClientIp(request));
}

async function handleSub(env, url, ua, includeIpv6 = false, clientIp = "", ctx = null) {
    if (!env || !env.KV) return subNotFound();
    // 必须先出现非空的 token 参数，才允许读取 KV，避免被爬虫爆破 KV 空间
    if (!url.searchParams.has("token")) return subNotFound();
    const token = url.searchParams.get("token") || "";
    if (!token) return subNotFound();
    // 直读 KV 取当前 token（不走内存缓存）：重置后旧链接立刻 404，不受 300s 缓存影响
    const subMatch = await matchSubscription(env, token);
    if (!subMatch) return subNotFound();
    await runInBackground(ctx, recordSubPull(env, subMatch, typeof clientIp === "string" ? clientIp : "", ua));

    const ownCreds = subMatch.kind === "extra" && subMatch.wg && subMatch.masque;
    const [wg, masque] = ownCreds
        ? [subMatch.wg, subMatch.masque]
        : await Promise.all([kvJson(env, KV_WG), kvJson(env, KV_MASQUE)]);
    if (!wg || !masque) return subNotFound();

    // UA 分流：小火箭返回 wg:// / masque:// 链接的 Base64 列表；其余一律 mihomo YAML
    const shadowrocket = isShadowrocketUa(ua);
    let body = "";
    try {
        if (shadowrocket) {
            // 小火箭订阅不含落地节点：不请求 VPN Gate、也不读 / 不写 vpngate:pool:v2，
            // 但同样实时拉一次 admin/ips.json 决定节点端点
            const [endpoints, nodeOptions] = await Promise.all([resolveEndpoints(env, ua), loadNodeOptions(env)]);
            body = 生成Shadowrocket订阅(wg, masque, endpoints, includeIpv6, effectiveNodeExclude(subMatch, nodeOptions));
        } else {
            // YAML 订阅：并行取 VPN Gate 落地节点（库存 + 上游最新版合并）、在线端点配置与
            // 链式落地节点（直读 KV）。三者都永不抛错：落地节点为空时「🏠 落地家宽」只剩
            // ["🚀 节点选择"]；resolveEndpoints 失败时回退内置 CFG.endpoints；链式节点读失败
            // 按空列表处理。订阅照常 200。
            const [vpnGateNodes, endpoints, chainNodes, customRules, tunnelIpv6, nodeOptions] = await Promise.all([
                loadVPNGatePool(env),
                resolveEndpoints(env, ua),
                readChainNodes(env),
                loadCustomRules(env),
                loadTunnelIpv6(env),
                loadNodeOptions(env),
            ]);
            body = 生成完整配置(wg, masque, vpnGateNodes, endpoints, includeIpv6, chainNodes, customRules, tunnelIpv6, effectiveNodeExclude(subMatch, nodeOptions), isClashMiIosUa(ua));
        }
    } catch {
        // 凭证损坏同样不给提示，避免暴露内部状态
        return subNotFound();
    }
    if (shadowrocket) {
        return new Response(body, { status: 200, headers: TEXT_HEADERS });
    }
    return new Response(body, {
        status: 200,
        headers: {
            "content-type": "application/x-yaml; charset=utf-8",
            "content-disposition": 'attachment; filename="Warp.yaml"',
            "Profile-web-page-url": url.protocol + "//" + url.host,
            "Cache-Control": "no-store",
            "profile-update-interval": String(parseSubInterval(url)),
        },
    });
}

/**
 * 公开统计接口（`/stats`，别名 `/api/stats`）：免鉴权、不读 KV、不写 KV。
 *
 * 实时解析本次请求的端点配置（内置 `CFG.endpoints` + 在线 `admin/ips.json` 合并，
 * 与 `/sub` 生成订阅时用的是同一套解析），输出 JSON：
 *   `{"ok":true,"AmneziaWG":60,"MASQUE_H2":14,"MASQUE_H3":28,"total":102}`
 * 字段名即协议原名（AmneziaWG / MASQUE_H2 / MASQUE_H3）为各协议节点数，`total` 为三者之和；
 * `application/json; charset=utf-8` + `Cache-Control: no-store`。
 * HEAD 返回同样的响应头但不带正文；其它方法由路由返回 405。
 * @param {object} env Worker 环境
 * @param {string} [method] 已大写的请求方法（GET / HEAD）
 * @param {string} [ua] 访问者请求的 User-Agent（原样透传给上游；空串则上游请求不设置 UA 头）
 * @returns {Promise<Response>} 统计响应（JSON；HEAD 无正文）
 */
async function handleStats(env, method = "GET", ua = "") {
    const endpoints = await resolveEndpoints(env, ua);
    const stats = 统计节点数(endpoints);
    if (method === "HEAD") return new Response(null, { status: 200, headers: JSON_HEADERS });
    return json(stats);
}

/* ============================================================================
 * 12. 链式代理落地节点（链式管理）
 *
 * 数据模型（KV chain:nodes:v1，JSON 数组，每次直读直写、不进内存缓存）：
 *   {id, name, protocol("socks5"|"http"|"https"), host, port(1..65535),
 *    username, password, source("custom"|"cm"), createdAt}
 *   - username/password 要么都填、要么都空（只填一个直接拒绝）；
 *   - 节点名全局唯一，且不得与保留名 / WARP 节点名 / VPN Gate 落地节点名形态冲突；
 *   - 同一 protocol + host + port + username 的代理只允许添加一次；
 *   - host 为 IPv6 时统一存**规范化形态**（见 normalizeChainHost：小写、去前导零、零段压缩），
 *     去重与验证凭据都按同一形态比较；读 KV 时 normalizeChainNode 会顺带把历史非规范写法归一；
 *   - 添加前必须通过代理可用性验证（经代理 CONNECT speed.cloudflare.com:443 后查询出口信息），
 *     或携带由 /api/check 签发且仍在有效期内的验证凭据（verifyToken，见 12.2）；
 *     source 只影响命名，不再决定是否跳过验证。
 * 订阅渲染：YAML 分支里渲染为 mihomo socks5 / http 节点（https => http + tls + skip-cert-verify +
 *   alpn: ["http/1.1"]，强制只协商 HTTP/1.1 以防客户端回落到 h2），
 *   均带 dialer-proxy: "🚀 节点选择"；按 KV 数组顺序（默认添加顺序，PATCH /api/chain 可重排）排在
 *   VPN Gate 节点之前进入「🏠 落地家宽」分组与「🤖 AI智能体」分组（两组成员列表一致）。
 *   小火箭订阅不含链式节点。
 * ========================================================================== */

const CHAIN_PROTOCOLS = ["socks5", "http", "https"];
const CHAIN_SOURCE_CUSTOM = "custom";
const CHAIN_SOURCE_CM = "cm";
const CHAIN_DIALER_PROXY = "🚀 节点选择";
/** 节点名最大长度（防止异常超长名称把订阅撑爆）。 */
const CHAIN_NAME_MAX_LEN = 120;
/** 校验 / 连接常量（沿用 demo/check socks5.js 的取值）。 */
const CHAIN_CHECK_TIMEOUT_MS = 12000;
const CHAIN_CONNECT_TIMEOUT_MS = 9999;
const CHAIN_READ_TIMEOUT_MS = 8000;
const CHAIN_MAX_RESPONSE_BYTES = 96 * 1024;
const CHAIN_CHECK_TARGET_HOST = "speed.cloudflare.com";
const CHAIN_CHECK_TARGET_PORT = 443;
/** mihomo 内置策略组 / 保留名称（链式节点不得与之重名）。 */
const CHAIN_RESERVED_NAMES = new Set([
    "🚀 节点选择",
    "⚡ 自动选择",
    "🤖 AI智能体",
    "🏠 落地家宽",
    "🏠 落地自动",
    "DIRECT",
    "REJECT",
    "GLOBAL",
    "PASS",
]);

/** 正则元字符转义（只用于固定协议标签构造正则，天然安全）。 */
function escapeRegExpText(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** WARP 节点名形态：<协议标签>-<序号>（uniqueNodeName 冲突时还会追加 -2 / -3 ...）。 */
const CHAIN_WARP_NAME_RE = new RegExp(
    "^(?:" + [PROTOCOL_AWG, PROTOCOL_H2, PROTOCOL_H3].map(escapeRegExpText).join("|") + ")(?:-\\d+)+$"
);

/** VPN Gate 落地节点名形态：以 -住宅-<n> / -机房-<n> 结尾。 */
const CHAIN_VPNGATE_NAME_RE = /-(?:住宅|机房)-\d+$/;

/**
 * 解析协议字段：统一小写并限定 socks5 / http / https。
 * @param {unknown} value 原始值
 * @returns {string} 合法协议，或空串表示非法
 */
function parseChainProtocol(value) {
    const text = typeof value === "string" ? value.trim().toLowerCase() : "";
    return CHAIN_PROTOCOLS.includes(text) ? text : "";
}

/**
 * 解析端口：只接受 1..65535 的整数（number 或纯数字字符串），其余返回 0。
 * @param {unknown} value 原始值
 * @returns {number} 合法端口，或 0 表示非法
 */
function parseChainPort(value) {
    if (typeof value === "number") {
        return Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX ? value : 0;
    }
    if (typeof value === "string") {
        const text = value.trim();
        if (!/^\d{1,5}$/.test(text)) return 0;
        const port = Number(text);
        return port >= PORT_MIN && port <= PORT_MAX ? port : 0;
    }
    return 0;
}

/**
 * 归一化代理主机：去首尾空白、去 IPv6 方括号；只允许域名 / IPv4 / IPv6 字面量，拒绝空白与符号注入。
 * IPv6 统一返回**规范化形态**（小写、去前导零、最长零段压缩为 `::`，如 `2001:0DB8:0:0:0:0:0:1` → `2001:db8::1`、
 * `0:0:0:0:0:0:0:1` → `::1`），因此同一地址的不同写法会落到同一个字符串上，去重（`chainProxyKey`）与
 * 验证凭据（`chainVerifySigningString`）都按同一形态比较，无法再用等价写法绕过。
 * 读 KV 时 `normalizeChainNode` 复用本函数，历史遗留的非规范写法会被顺带归一。
 * 域名统一小写并去掉末尾一个根点（`EXAMPLE.COM.` → `example.com`），与 IPv6 一样落到同一字符串上；
 * 空标签、连字符开头 / 结尾的标签、纯数字但不是严格点分四段的写法一律拒绝。
 * @param {unknown} value 原始值
 * @returns {string} 归一化后的主机（IPv6 为规范形态），或空串表示非法
 */
function normalizeChainHost(value) {
    if (typeof value !== "string") return "";
    let host = value.trim();
    if (!host) return "";
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1).trim();
    if (!host || host.length > 253) return "";
    if (!/^[A-Za-z0-9._:\-]+$/.test(host)) return "";
    if (host.includes(":")) {
        // IPv6 必须能被解析（非法字面量直接拒绝），并取解析器给出的规范形态
        let canonical = "";
        try {
            const parsed = new URL(`http://[${host}]/`);
            const name = parsed.hostname;
            canonical = name.startsWith("[") && name.endsWith("]") ? name.slice(1, -1) : name;
        } catch {
            return "";
        }
        if (!canonical) return "";
        host = canonical;
        return host;
    }
    // 域名 / IPv4 规范化：小写 + 去掉末尾一个根点，等价写法（example.com. / EXAMPLE.COM）
    // 落到同一字符串，去重与验证凭据不再被等价拼写绕过；历史 KV 里的旧写法读时顺带归一。
    host = host.toLowerCase();
    if (host.endsWith(".")) host = host.slice(0, -1);
    if (!host || host.length > 253) return "";
    const labels = host.split(".");
    for (const label of labels) {
        if (!label || label.length > 63 || label.startsWith("-") || label.endsWith("-")) return "";
    }
    // 纯数字主机只能是严格点分四段 IPv4（四段、无前导零、每段 <= 255），
    // 否则 999.999.999.999 / 010.0.0.1 / 1.2.3 这类写法会混过校验、渲染进订阅。
    if (labels.every((label) => /^\d+$/.test(label))) {
        if (labels.length !== 4) return "";
        for (const label of labels) {
            if ((label.length > 1 && label.startsWith("0")) || Number(label) > 255) return "";
        }
    }
    return host;
}

/**
 * 归一化用户名 / 密码：要么都填、要么都空；用户名会 trim，密码保持原样（仅做长度保护）。
 * @param {unknown} usernameRaw 用户名原值
 * @param {unknown} passwordRaw 密码原值
 * @returns {{ok: boolean, username?: string, password?: string, error?: string}}
 */
function normalizeChainCredentials(usernameRaw, passwordRaw) {
    const username = typeof usernameRaw === "string" ? usernameRaw.trim() : "";
    const password = typeof passwordRaw === "string" ? passwordRaw : "";
    if ((username.length > 0) !== (password.length > 0)) {
        return { ok: false, error: "用户名与密码必须同时填写或同时留空" };
    }
    if (username.length > 255 || password.length > 255) {
        return { ok: false, error: "用户名或密码过长" };
    }
    return { ok: true, username, password };
}

/**
 * 校验 /api/check 请求体里的代理字段。
 * @param {Record<string, any>} payload 请求体
 * @returns {{ok: boolean, proxy?: {protocol: string, host: string, port: number, username: string, password: string}, error?: string}}
 */
function parseChainProxyFields(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        return { ok: false, error: "请求体必须是 JSON 对象" };
    }
    const protocol = parseChainProtocol(payload.protocol);
    if (!protocol) return { ok: false, error: "protocol 必须是 socks5 / http / https 之一" };
    const host = normalizeChainHost(payload.host);
    if (!host) return { ok: false, error: "host 不能为空，且必须是合法的 IP 或域名" };
    const port = parseChainPort(payload.port);
    if (!port) return { ok: false, error: "port 必须是 1–65535 的整数" };
    const creds = normalizeChainCredentials(payload.username, payload.password);
    if (!creds.ok) return { ok: false, error: creds.error || "用户名或密码非法" };
    return {
        ok: true,
        proxy: { protocol, host, port, username: creds.username || "", password: creds.password || "" },
    };
}

/**
 * 校验 POST /api/chain 请求体（在 parseChainProxyFields 基础上加 source 与名称规则）。
 * source 只影响命名（custom 用 name、cm 用 baseName 自动编号），不影响是否执行添加前验证；
 * 请求体里的 verifyToken 不在此校验，由 handleChainAdd 单独判定。
 * @param {Record<string, any>} payload 请求体
 * @returns {{ok: boolean, source?: string,
 *            proxy?: {protocol: string, host: string, port: number, username: string, password: string},
 *            input?: Record<string, any>, error?: string}}
 */
function parseChainAddPayload(payload) {
    const base = parseChainProxyFields(payload);
    if (!base.ok) return base;
    const source = typeof payload.source === "string" ? payload.source.trim().toLowerCase() : "";
    if (source !== CHAIN_SOURCE_CUSTOM && source !== CHAIN_SOURCE_CM) {
        return { ok: false, error: "source 必须是 custom 或 cm" };
    }
    if (source === CHAIN_SOURCE_CUSTOM) {
        const rawName = typeof payload.name === "string" ? payload.name : "";
        const name = rawName.trim();
        if (!name) return { ok: false, error: "节点名称不能为空" };
        if (name.length > CHAIN_NAME_MAX_LEN) {
            return { ok: false, error: `节点名称不能超过 ${CHAIN_NAME_MAX_LEN} 个字符` };
        }
        if (/[\u0000-\u001f\u007f]/.test(name)) {
            return { ok: false, error: "节点名称不能包含换行或控制字符" };
        }
        return { ok: true, source, proxy: base.proxy, input: { ...base.proxy, name } };
    }
    const rawBaseName = typeof payload.baseName === "string" ? payload.baseName : "";
    const baseName = rawBaseName.trim();
    if (!baseName) return { ok: false, error: "baseName 不能为空" };
    if (/[\u0000-\u001f\u007f]/.test(baseName)) {
        return { ok: false, error: "baseName 不能包含换行或控制字符" };
    }
    if (baseName.length > CHAIN_NAME_MAX_LEN) {
        return { ok: false, error: `baseName 不能超过 ${CHAIN_NAME_MAX_LEN} 个字符` };
    }
    return { ok: true, source, proxy: base.proxy, input: { ...base.proxy, baseName } };
}

/**
 * 仅按命名形态判断冲突（不看现有节点列表）：保留名 / WARP 节点名 / VPN Gate 节点名。
 * @param {string} name 节点名（已 trim）
 * @returns {string} 冲突原因；无冲突返回空串
 */
function chainNameShapeConflict(name) {
    const text = typeof name === "string" ? name.trim() : "";
    if (!text) return "节点名称不能为空";
    if (CHAIN_RESERVED_NAMES.has(text)) return `节点名称与 mihomo 保留名「${text}」冲突`;
    if (text === PROTOCOL_AWG || text === PROTOCOL_H2 || text === PROTOCOL_H3 || CHAIN_WARP_NAME_RE.test(text)) {
        return "节点名称与 WARP 节点命名规则冲突（不得为 <协议>-<序号> 形态）";
    }
    if (CHAIN_VPNGATE_NAME_RE.test(text)) {
        return "节点名称与 VPN Gate 落地节点命名规则冲突（不得以 -住宅-序号 / -机房-序号 结尾）";
    }
    return "";
}

/**
 * 判断一个节点名能否添加到当前链式节点列表：形态冲突或与现有节点重名都拒绝。
 * @param {string} name 待检查名称
 * @param {object[]} nodes 现有链式节点列表
 * @returns {string} 冲突原因；可用返回空串
 */
function chainNameConflictReason(name, nodes) {
    const text = typeof name === "string" ? name.trim() : "";
    const shape = chainNameShapeConflict(text);
    if (shape) return shape;
    const list = Array.isArray(nodes) ? nodes : [];
    for (const node of list) {
        if (node && typeof node.name === "string" && node.name === text) {
            return `节点名称「${text}」已存在`;
        }
    }
    return "";
}

/**
 * 为 CM 代理池的自动命名计算下一个可用序号名：<baseName>-<n>。
 * 规则：扫描所有现有链式节点里形如 `<baseName>-<正整数>` 的名字取最大序号 +1；
 * 没有同前缀节点从 -1 开始；空洞不复用（有 -1、-3 时新增 -4）；
 * 同名无后缀不占序号，但最终名字不得与任何已有节点名 / 保留命名冲突（冲突则继续递增）。
 * 用字符串前缀比较而非动态拼接未转义正则，baseName 含 emoji / 中文 / 连字符都安全。
 * @param {object[]} nodes 现有链式节点列表
 * @param {string} baseName 基础名（如 "🇺🇸 美国-HTTP"）
 * @returns {string} 可用节点名；无法分配时返回空串
 */
function nextChainNodeName(nodes, baseName) {
    const base = typeof baseName === "string" ? baseName.trim() : "";
    if (!base) return "";
    const list = Array.isArray(nodes) ? nodes : [];
    const prefix = `${base}-`;
    let max = 0;
    for (const node of list) {
        const name = node && typeof node.name === "string" ? node.name : "";
        if (!name.startsWith(prefix)) continue;
        const rest = name.slice(prefix.length);
        if (!/^[1-9]\d*$/.test(rest)) continue;
        const num = Number(rest);
        if (Number.isFinite(num) && num > max) max = num;
    }
    let seq = max + 1;
    for (let attempt = 0; attempt < 1000; attempt += 1, seq += 1) {
        const candidate = `${base}-${seq}`;
        if (candidate.length > CHAIN_NAME_MAX_LEN) return "";
        if (!chainNameConflictReason(candidate, list)) return candidate;
    }
    return "";
}

/**
 * 链式代理去重键：protocol + host(小写) + port + username。
 * @param {{protocol?: string, host?: string, port?: number, username?: string}} proxy 代理字段
 * @returns {string} 去重键
 */
function chainProxyKey(proxy) {
    const protocol = String(proxy && proxy.protocol ? proxy.protocol : "").trim().toLowerCase();
    const host = String(proxy && proxy.host ? proxy.host : "").trim().toLowerCase();
    const port = Number(proxy && proxy.port ? proxy.port : 0);
    const username = String(proxy && proxy.username ? proxy.username : "");
    return `${protocol}|${host}|${port}|${username}`;
}

/**
 * 在现有链式节点里查找同 protocol + host + port + username 的节点。
 * @param {object[]} nodes 现有链式节点列表
 * @param {{protocol: string, host: string, port: number, username: string}} proxy 待查代理
 * @returns {object|null} 命中的节点，或 null
 */
function findDuplicateChainNode(nodes, proxy) {
    const list = Array.isArray(nodes) ? nodes : [];
    const key = chainProxyKey(proxy);
    for (const node of list) {
        if (chainProxyKey(node) === key) return node;
    }
    return null;
}

/**
 * 把 KV / 请求里的原始对象归一化成链式节点；非法字段返回 null（读 KV 时用于丢弃脏数据）。
 * @param {unknown} raw 原始对象
 * @returns {{id: string, name: string, protocol: string, host: string, port: number,
 *            username: string, password: string, source: string, createdAt: number}|null}
 */
function normalizeChainNode(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rec = /** @type {Record<string, any>} */ (raw);
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    const protocol = parseChainProtocol(rec.protocol);
    const host = normalizeChainHost(rec.host);
    const port = parseChainPort(rec.port);
    if (!id || !name || !protocol || !host || !port) return null;
    if (name.length > CHAIN_NAME_MAX_LEN) return null;
    const creds = normalizeChainCredentials(rec.username, rec.password);
    if (!creds.ok) return null;
    const source = rec.source === CHAIN_SOURCE_CM ? CHAIN_SOURCE_CM : CHAIN_SOURCE_CUSTOM;
    const createdAt = typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt) && rec.createdAt > 0
        ? rec.createdAt
        : 0;
    return {
        id,
        name,
        protocol,
        host,
        port,
        username: creds.username || "",
        password: creds.password || "",
        source,
        createdAt,
    };
}

/** 生成链式节点 id（crypto.randomUUID 优先，运行环境不支持时回退随机 hex）。 */
function newChainNodeId() {
    try {
        if (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function") {
            return crypto.randomUUID();
        }
    } catch {
        /* 回退随机 hex */
    }
    const bytes = randomBytes(16);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, "0");
    return `chain-${hex}`;
}

/**
 * 直读链式节点列表（KV chain:nodes:v1，不走内存缓存）。
 * KV 缺失 / JSON 损坏 / 读失败 / 非数组一律返回 []；数组内非法节点逐条丢弃。
 * @param {object} env Worker 环境
 * @returns {Promise<object[]>} 链式节点数组（KV 数组顺序，默认添加顺序，可由 PATCH /api/chain 重排）
 */
async function readChainNodes(env) {
    if (!env || !env.KV) return [];
    let raw = null;
    try {
        raw = await env.KV.get(KV_CHAIN);
    } catch {
        return [];
    }
    if (!raw) return [];
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return [];
    }
    if (!Array.isArray(parsed)) return [];
    const out = [];
    for (const item of parsed) {
        const node = normalizeChainNode(item);
        if (node) out.push(node);
    }
    return out;
}

/**
 * 写路径专用：读取链式节点列表并严格区分「KV 读失败 / 数据损坏」与「空列表」。
 * 只读路径（GET /api/chain、/sub 渲染）继续用容错的 readChainNodes；写路径（添加 / 删除 / 重排）
 * 绝不能把读失败或损坏的 KV 当成空数组回写，否则会覆盖 / 清空存量节点。
 * 规则：键不存在 → {ok:true, nodes:[]}；KV.get 抛错 → {ok:false}；JSON 非法 / 非数组 → {ok:false}；
 * 数组内存在无法通过 normalizeChainNode 的条目 → {ok:false}（拒绝写入：若像只读路径那样静默过滤，
 * 后续整表回写会把损坏条目永久删掉，与「数据损坏时拒绝写入」的约定相悖）。
 * @param {object} env Worker 环境
 * @returns {Promise<{ok: boolean, nodes?: object[], error?: string}>}
 */
async function loadChainNodesForWrite(env) {
    if (!env || !env.KV) return { ok: false, error: "未绑定 KV 命名空间" };
    let raw = null;
    try {
        raw = await env.KV.get(KV_CHAIN);
    } catch {
        return { ok: false, error: "读取链式节点失败，请稍后重试" };
    }
    if (raw === null || raw === undefined) return { ok: true, nodes: [] };
    let parsed = null;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return { ok: false, error: "链式节点数据已损坏（JSON 无法解析），已拒绝写入以免覆盖存量" };
    }
    if (!Array.isArray(parsed)) {
        return { ok: false, error: "链式节点数据格式非法（不是数组），已拒绝写入以免覆盖存量" };
    }
    const nodes = [];
    for (let i = 0; i < parsed.length; i += 1) {
        const node = normalizeChainNode(parsed[i]);
        if (!node) {
            return {
                ok: false,
                error: `链式节点数据存在损坏条目（第 ${i + 1} 条），已拒绝写入以免丢失存量；请先在 KV 中修复 ${KV_CHAIN}`,
            };
        }
        nodes.push(node);
    }
    return { ok: true, nodes };
}

/**
 * 直写链式节点列表到 KV（不进内存缓存，写后立即生效）。
 * @param {object} env Worker 环境
 * @param {object[]} nodes 链式节点数组
 * @returns {Promise<boolean>} 是否写入成功
 */
async function writeChainNodes(env, nodes) {
    try {
        await env.KV.put(KV_CHAIN, JSON.stringify(Array.isArray(nodes) ? nodes : []));
        return true;
    } catch {
        return false;
    }
}

/**
 * isolate 级写互斥：把「读列表 → 计算名称 / 查重 → 写 KV」串成 Promise 链，
 * 避免同一 isolate 内并发添加时出现重名或后写覆盖先写。不同 isolate 之间的并发
 * 仍由 KV 最终一致语义兜底（单管理员低频操作，可接受）。
 *
 * 注意：链式写路径是「直读整表 → 修改 → 整表写回」，队列只保证**同一 isolate 内**串行；
 * 不同 isolate 的并发写存在极低概率互相覆盖（后写覆盖先写）。单管理员低频操作下可接受，
 * 若需要强一致需改用 Durable Object 或按节点分键存储。
 * @template T
 * @param {() => Promise<T>} fn 临界区逻辑
 * @returns {Promise<T>}
 */
/** @type {Promise<any>} */ let chainWriteQueue = Promise.resolve();
function withChainLock(fn) {
    const run = chainWriteQueue.then(fn, fn);
    chainWriteQueue = run.then(() => undefined, () => undefined);
    return run;
}

/* ---------------------------------------------------------------------------
 * 12.0 验证凭据（verifyToken）
 *
 * 目的：让「面板里刚刚验证通过」的条目在添加时免于重复发一次 12 秒的代理验证，
 *       但**不能**让客户端凭一个字段就跳过验证（source 完全由客户端控制）。
 * 做法：/api/check 验证成功时用 ADMIN 派生密钥签发一个短期凭据，绑定
 *       协议 | 地址 | 端口 | 用户名 | 密码 与过期时间；POST /api/chain 携带该凭据且
 *       校验通过（未过期、未超长、签名匹配）才免验证，否则一律由后端重新验证。
 * ------------------------------------------------------------------------- */

/** 验证凭据有效期（15 分钟）。 */
const CHAIN_VERIFY_TOKEN_TTL_MS = 15 * 60 * 1000;
/** 签名域标签（与其它用途的 HMAC 隔离）。 */
const CHAIN_VERIFY_SIGN_DOMAIN = "chain-verify-v1";

/**
 * 由 ADMIN 派生验证凭据的 HMAC-SHA256 密钥。
 * @param {object} env Worker 环境（需含 ADMIN）
 * @returns {Promise<CryptoKey|null>} 密钥；env / ADMIN 缺失或派生失败时返回 null
 */
async function chainVerifyKey(env) {
    if (!env || env.ADMIN === undefined || env.ADMIN === null || String(env.ADMIN) === "") return null;
    try {
        return await crypto.subtle.importKey(
            "raw",
            te.encode("chain-verify|" + String(env.ADMIN)),
            { name: "HMAC", hash: "SHA-256" },
            false,
            ["sign"],
        );
    } catch {
        return null;
    }
}

/**
 * 验证凭据的签名原文：域标签与各字段组成 JSON 数组后序列化。
 * 用 JSON 数组而非 `|` 拼接：用户名 / 密码允许包含任意字符（含 `|`），拼接会产生歧义——
 * 例如 username="a|b", password="c" 与 username="a", password="b|c" 会拼出同一串；
 * JSON.stringify 对字符串做转义并保留字段边界，不存在分隔符碰撞。
 * proxy 必须已由 parseChainProxyFields 归一化（host 已是规范形态），否则同一代理的
 * 不同写法会得到不同签名。
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 代理字段
 * @param {number} exp 过期时间戳（毫秒）
 * @returns {string} 签名原文
 */
function chainVerifySigningString(proxy, exp) {
    return JSON.stringify([
        CHAIN_VERIFY_SIGN_DOMAIN,
        proxy.protocol,
        proxy.host,
        proxy.port,
        proxy.username,
        proxy.password,
        exp,
    ]);
}

/**
 * 为一个已通过验证的代理签发验证凭据（形如 `<exp>.<base64 签名>`）。
 * 任何异常 / 无密钥时返回空串——宁可没有凭据，让添加时回退为重新验证。
 * @param {object} env Worker 环境
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 已归一化的代理字段
 * @returns {Promise<string>} 凭据文本，或空串表示签发失败
 */
async function issueChainVerifyToken(env, proxy) {
    try {
        const key = await chainVerifyKey(env);
        if (!key) return "";
        const exp = Date.now() + CHAIN_VERIFY_TOKEN_TTL_MS;
        const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(chainVerifySigningString(proxy, exp))));
        return `${exp}.${b64(sig)}`;
    } catch {
        return "";
    }
}

/**
 * 校验验证凭据：格式、有效期（未过期且不得超出 TTL + 60s 容差，防止伪造超长有效期）
 * 与签名（常数时间比较）。本函数绝不抛错，任何不满足都返回 false。
 * @param {object} env Worker 环境
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 已归一化的代理字段
 * @param {string} token 凭据文本
 * @returns {Promise<boolean>} 是否有效
 */
async function verifyChainVerifyToken(env, proxy, token) {
    try {
        if (typeof token !== "string") return false;
        const text = token.trim();
        if (!text) return false;
        const parts = text.split(".");
        if (parts.length !== 2) return false;
        const expRaw = parts[0];
        const sigRaw = parts[1];
        if (!/^\d{1,16}$/.test(expRaw) || !sigRaw) return false;
        const exp = Number(expRaw);
        if (!Number.isFinite(exp) || !Number.isInteger(exp) || String(exp) !== expRaw) return false;
        const now = Date.now();
        if (exp <= now) return false;
        if (exp > now + CHAIN_VERIFY_TOKEN_TTL_MS + 60000) return false;
        const key = await chainVerifyKey(env);
        if (!key) return false;
        const expected = new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(chainVerifySigningString(proxy, exp))));
        let provided = null;
        try {
            provided = ub64(sigRaw);
        } catch {
            return false;
        }
        return constantTimeEqual(provided, expected);
    } catch {
        return false;
    }
}

/**
 * 把一个链式落地节点渲染成 mihomo YAML 列表项（首字符 "\n"，整体缩进 2 空格）。
 * 字段：name / type / server / port / [tls / skip-cert-verify / alpn] / [username / password] / dialer-proxy。
 * https 代理写成 http + tls: true + skip-cert-verify: true + alpn: ["http/1.1"]；
 *   alpn 强制限制为 http/1.1：落地代理是 HTTP/1.1 代理，客户端若协商到 h2 (HTTP/2) 会连不上；
 *   仅 https 分支输出 alpn，socks5 / http 节点不受影响。不写 udp 字段。
 * @param {object} node 链式节点（需含 name / protocol / host / port）
 * @returns {string} YAML 列表项文本
 */
function renderChainProxy(node) {
    const name = JSON.stringify(String(node.name));
    const protocol = node.protocol;
    const type = protocol === "socks5" ? "socks5" : "http";
    const lines = [
        `  - name: ${name}`,
        `    type: ${type}`,
        `    server: ${yamlEndpointHost(node.host)}`,
        `    port: ${node.port}`,
    ];
    if (protocol === "https") {
        lines.push("    tls: true");
        lines.push("    skip-cert-verify: true");
        // 强制 ALPN 只协商 http/1.1：落地代理本身是 HTTP/1.1 代理，回落到 h2 会连不上。
        lines.push('    alpn: ["http/1.1"]');
    }
    if (node.username && node.password) {
        lines.push(`    username: ${JSON.stringify(String(node.username))}`);
        lines.push(`    password: ${JSON.stringify(String(node.password))}`);
    }
    lines.push(`    dialer-proxy: ${JSON.stringify(CHAIN_DIALER_PROXY)}`);
    return `\n${lines.join("\n")}`;
}

/* ---------------------------------------------------------------------------
 * 12.1 代理可用性验证（移植自 demo/check socks5.js，只保留 socks5 / http / https）
 * 流程：经代理 CONNECT speed.cloudflare.com:443 → TlsClient 握手 → GET /meta → 解析出口信息。
 * 说明：
 *   - TlsClient 的 acceptCertificate 只检查证书非空、记录 sawCert，不校验证书链
 *     （链式代理均为管理员自有 / 可信来源，此处不校验证书链为有意取舍：最坏只影响可用性判定与出口信息展示，不传输敏感数据）；
 *   - https 代理连接时显式传 insecure: true（跳过证书校验），避免自签 / 过期证书导致不可用；
 *   - 错误文案只保留可读原因，不回传用户名 / 密码等凭据。
 * ------------------------------------------------------------------------- */

/** 文本编解码器（TLS 与代理连接共用）。 */
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 把各种二进制形态统一成 Uint8Array。 */
function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (!data) return new Uint8Array(0);
    return new Uint8Array(data);
}

/** 取二进制数据的字节长度（空值返回 0）。 */
function dataLength(data) {
    if (!data) return 0;
    if (typeof data.byteLength === "number") return data.byteLength;
    if (typeof data.length === "number") return data.length;
    return 0;
}

/** 去掉 IPv6 方括号。 */
function stripIPv6Brackets(hostname) {
    const host = String(hostname === null || hostname === undefined ? "" : hostname).trim();
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** 是否为点分十进制 IPv4。 */
function isIPv4Host(value) {
    const parts = String(value || "").split(".");
    return parts.length === 4 && parts.every((part) => {
        if (!/^\d{1,3}$/.test(part)) return false;
        const num = Number(part);
        return num >= 0 && num <= 255;
    });
}

/** 是否为 IP 字面量（IPv4 或可被 URL 解析的 IPv6）。 */
function isIPHostname(hostname) {
    const host = stripIPv6Brackets(hostname);
    if (isIPv4Host(host)) return true;
    if (!host.includes(":")) return false;
    try {
        new URL(`http://[${host}]/`);
        return true;
    } catch {
        return false;
    }
}

/**
 * 给 Promise 加超时（超时抛带 message 的 Error，原 Promise 仍在后台但结果被丢弃）。
 * @template T
 * @param {Promise<T>} promise 原 Promise
 * @param {number} timeoutMs 超时毫秒
 * @param {string} message 超时错误文案
 * @returns {Promise<T>}
 */
async function withChainTimeout(promise, timeoutMs, message) {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(message)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

/** 在缓冲区里找 HTTP 头结束位置（\r\n\r\n 之后的下标）；找不到返回 -1。 */
function indexOfHeaderEnd(buffer) {
    for (let i = 0; i < buffer.byteLength - 3; i += 1) {
        if (buffer[i] === 0x0d && buffer[i + 1] === 0x0a && buffer[i + 2] === 0x0d && buffer[i + 3] === 0x0a) {
            return i + 4;
        }
    }
    return -1;
}

/** 文本的 UTF-8 Base64（避免 btoa 对非 Latin-1 字符抛错）。 */
function base64OfText(text) {
    const bytes = textEncoder.encode(String(text));
    let binary = "";
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

/** 生成代理 Basic 认证头（无认证返回空串）。 */
function chainBasicAuthHeader(proxy) {
    if (!proxy.username || !proxy.password) return "";
    return `Proxy-Authorization: Basic ${base64OfText(`${proxy.username}:${proxy.password}`)}\r\n`;
}

/**
 * 建立到目标主机的 SOCKS5 隧道（RFC 1928，支持无认证与用户名 / 密码认证）。
 * TCP 是字节流：所有握手应答都按「长度精确读取」（带内部缓冲）重组，允许代理把应答拆成任意分片；
 * 若 CONNECT 应答之后缓冲里还有多余字节（代理提前发来的隧道数据），返回带前置缓冲的 readable，
 * 保证这些字节不会丢失（与 chainHttpConnect 的处理方式一致）。
 * @param {{host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @param {string} targetHost 目标主机（域名）
 * @param {number} targetPort 目标端口
 * @returns {Promise<any>} 隧道 socket（readable / writable / close）
 */
async function chainSocks5Connect(proxy, targetHost, targetPort) {
    const socket = connect({ hostname: stripIPv6Brackets(proxy.host), port: proxy.port });
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    // 已读入但尚未消费的字节缓冲（分片重组 + CONNECT 应答后的残留隧道数据）
    let buffered = new Uint8Array(0);
    /**
     * 精确读取 count 个字节（不足时持续读；支持一次 read 返回多个/半个字段）。
     * @param {number} count 需要的字节数
     * @param {string} timeoutMessage 超时错误文案
     * @param {string} closedMessage 连接提前关闭时的错误文案
     * @returns {Promise<Uint8Array>}
     */
    const readExact = async (count, timeoutMessage, closedMessage) => {
        while (buffered.byteLength < count) {
            const { done, value } = await withChainTimeout(reader.read(), CHAIN_CONNECT_TIMEOUT_MS, timeoutMessage);
            if (done || !value) throw new Error(closedMessage || timeoutMessage);
            buffered = concatBytes(buffered, value);
        }
        const out = buffered.slice(0, count);
        buffered = buffered.slice(count);
        return out;
    };
    try {
        await withChainTimeout(socket.opened, CHAIN_CONNECT_TIMEOUT_MS, "SOCKS5 proxy connection timed out");
        const hasAuth = Boolean(proxy.username) && Boolean(proxy.password);
        const authMethods = hasAuth
            ? new Uint8Array([0x05, 0x02, 0x00, 0x02])
            : new Uint8Array([0x05, 0x01, 0x00]);
        await writer.write(authMethods);

        const methodReply = await readExact(
            2,
            "SOCKS5 authentication negotiation timed out",
            "SOCKS5 method selection failed",
        );
        if (methodReply[0] !== 0x05) throw new Error("SOCKS5 method selection failed");
        const selectedMethod = methodReply[1];

        if (selectedMethod === 0x02) {
            if (!hasAuth) throw new Error("SOCKS5 requires authentication");
            const userBytes = textEncoder.encode(proxy.username);
            const passBytes = textEncoder.encode(proxy.password);
            if (userBytes.byteLength > 255 || passBytes.byteLength > 255) {
                throw new Error("SOCKS5 username/password is too long");
            }
            await writer.write(new Uint8Array([0x01, userBytes.length, ...userBytes, passBytes.length, ...passBytes]));
            const authReply = await readExact(
                2,
                "SOCKS5 username/password authentication timed out",
                "SOCKS5 authentication failed",
            );
            if (authReply[1] !== 0x00) throw new Error("SOCKS5 authentication failed");
        } else if (selectedMethod !== 0x00) {
            throw new Error(`SOCKS5 unsupported auth method: ${selectedMethod}`);
        }

        const hostBytes = textEncoder.encode(targetHost);
        if (hostBytes.byteLength > 255) throw new Error("Target hostname is too long for SOCKS5");
        const connectPacket = new Uint8Array([
            0x05, 0x01, 0x00, 0x03, hostBytes.length, ...hostBytes, targetPort >> 8, targetPort & 0xff,
        ]);
        await writer.write(connectPacket);

        // CONNECT 应答：VER REP RSV ATYP + BND.ADDR + BND.PORT，按 ATYP 决定后续长度
        const connectHead = await readExact(
            4,
            "SOCKS5 CONNECT timed out",
            "SOCKS5 connection failed: closed",
        );
        if (connectHead[0] !== 0x05) throw new Error("SOCKS5 connection failed: invalid reply version");
        if (connectHead[1] !== 0x00) throw new Error(`SOCKS5 connection failed: ${connectHead[1]}`);
        const addressType = connectHead[3];
        let remainder = 0;
        if (addressType === 0x01) {
            remainder = 4 + 2;                     // IPv4 + PORT
        } else if (addressType === 0x04) {
            remainder = 16 + 2;                    // IPv6 + PORT
        } else if (addressType === 0x03) {
            const lengthByte = await readExact(
                1,
                "SOCKS5 CONNECT timed out",
                "SOCKS5 connection failed: closed",
            );
            remainder = lengthByte[0] + 2;         // DOMAIN + PORT
        } else {
            throw new Error(`SOCKS5 connection failed: unsupported address type ${addressType}`);
        }
        if (remainder > 0) {
            await readExact(remainder, "SOCKS5 CONNECT timed out", "SOCKS5 connection failed: closed");
        }

        writer.releaseLock();
        reader.releaseLock();
        if (buffered.byteLength > 0) {
            // CONNECT 应答后已提前收到的隧道数据：通过包装的 readable 先输出，再透传 socket 可读流
            const leftover = buffered;
            const readable = new ReadableStream({
                async start(controller) {
                    try {
                        controller.enqueue(leftover);
                        const tailReader = socket.readable.getReader();
                        try {
                            while (true) {
                                const { done, value } = await tailReader.read();
                                if (done) break;
                                if (value && value.byteLength) controller.enqueue(value);
                            }
                            controller.close();
                        } finally {
                            try { tailReader.releaseLock(); } catch { /* 忽略 */ }
                        }
                    } catch (error) {
                        try { controller.error(error); } catch { /* 忽略 */ }
                    }
                },
                cancel() {
                    try { socket.close(); } catch { /* 忽略 */ }
                },
            });
            return {
                readable,
                writable: socket.writable,
                close: () => socket.close(),
            };
        }
        return socket;
    } catch (error) {
        try { writer.releaseLock(); } catch { /* 忽略 */ }
        try { reader.releaseLock(); } catch { /* 忽略 */ }
        try { socket.close(); } catch { /* 忽略 */ }
        throw error;
    }
}

/**
 * 通过 HTTP / HTTPS 代理建立到目标主机的 CONNECT 隧道。
 * secureProxy 为 true 时用 cloudflare:sockets 的 secureTransport 直连 TLS 代理（仅 httpConnect 旧路径用）。
 * 注意：当前检查流程里 https 代理走 chainHttpsConnect（TlsClient + skip cert verify），本函数只处理 http。
 * @param {{host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @param {string} targetHost 目标主机
 * @param {number} targetPort 目标端口
 * @param {boolean} [secureProxy] 是否以 TLS 连接代理
 * @returns {Promise<any>} 隧道（readable / writable / close）
 */
async function chainHttpConnect(proxy, targetHost, targetPort, secureProxy = false) {
    const label = secureProxy ? "HTTPS" : "HTTP";
    const socket = secureProxy
        ? connect({ hostname: stripIPv6Brackets(proxy.host), port: proxy.port }, { secureTransport: "on", allowHalfOpen: false })
        : connect({ hostname: stripIPv6Brackets(proxy.host), port: proxy.port });
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    try {
        await withChainTimeout(socket.opened, CHAIN_CONNECT_TIMEOUT_MS, `${label} proxy connection timed out`);
        const auth = chainBasicAuthHeader(proxy);
        const request = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}User-Agent: Mozilla/5.0\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n`;
        await writer.write(textEncoder.encode(request));
        writer.releaseLock();

        let responseBuffer = new Uint8Array(0);
        let headerEndIndex = -1;
        while (headerEndIndex === -1 && responseBuffer.byteLength < 8192) {
            const { done, value } = await withChainTimeout(
                reader.read(),
                CHAIN_CONNECT_TIMEOUT_MS,
                `${label} proxy CONNECT response timed out`,
            );
            if (done || !value) throw new Error(`${label} proxy closed before returning CONNECT response`);
            responseBuffer = concatBytes(responseBuffer, value);
            headerEndIndex = indexOfHeaderEnd(responseBuffer);
        }

        if (headerEndIndex === -1) throw new Error("Proxy CONNECT response headers are too large or invalid");
        const statusLine = textDecoder.decode(responseBuffer.slice(0, headerEndIndex)).split("\r\n")[0] || "";
        const statusMatch = statusLine.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/i);
        const statusCode = statusMatch ? Number(statusMatch[1]) : NaN;
        if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
            throw new Error(`CONNECT failed: ${statusLine || statusCode}`);
        }

        reader.releaseLock();
        // 某些 HTTP 代理会先回 200 再异步连接上游（就绪前可能丢弃紧随其后的客户端首包）。
        // 这里让出极短窗口，避免立即发送的 TLS ClientHello 被这类代理吞掉；对正常代理无副作用。
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (responseBuffer.byteLength > headerEndIndex) {
            const bufferedData = responseBuffer.slice(headerEndIndex);
            const readable = new ReadableStream({
                async start(controller) {
                    try {
                        controller.enqueue(bufferedData);
                        const bufferedReader = socket.readable.getReader();
                        try {
                            while (true) {
                                const { done, value } = await bufferedReader.read();
                                if (done) break;
                                if (value && value.byteLength) controller.enqueue(value);
                            }
                            controller.close();
                        } finally {
                            try { bufferedReader.releaseLock(); } catch { /* 忽略 */ }
                        }
                    } catch (error) {
                        controller.error(error);
                    }
                },
                cancel() {
                    try { socket.close(); } catch { /* 忽略 */ }
                },
            });
            return {
                readable,
                writable: socket.writable,
                close: () => socket.close(),
            };
        }
        return socket;
    } catch (error) {
        try { writer.releaseLock(); } catch { /* 忽略 */ }
        try { reader.releaseLock(); } catch { /* 忽略 */ }
        try { socket.close(); } catch { /* 忽略 */ }
        throw error;
    }
}

/**
 * 通过 HTTPS 代理（TLS 隧道里的 HTTP CONNECT）建立到目标主机的隧道。
 * 代理侧 TLS 用 TlsClient（insecure: true，显式跳过证书校验；先 AES-GCM 优先，失败回退 ChaCha20）。
 * @param {{host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @param {string} targetHost 目标主机
 * @param {number} targetPort 目标端口
 * @returns {Promise<any>} 隧道（readable / writable / close）
 */
async function chainHttpsConnect(proxy, targetHost, targetPort) {
    let tlsSocket = null;
    const proxyHost = stripIPv6Brackets(proxy.host);
    const tlsServerName = isIPHostname(proxy.host) ? "" : proxyHost;
    const openProxyTls = async (allowChacha) => {
        const proxySocket = connect({ hostname: proxyHost, port: proxy.port });
        try {
            await withChainTimeout(proxySocket.opened, CHAIN_CONNECT_TIMEOUT_MS, "HTTPS proxy TCP connection timed out");
            const socket = new TlsClient(proxySocket, {
                serverName: tlsServerName,
                timeout: CHAIN_READ_TIMEOUT_MS,
                allowChacha,
                insecure: true,
            });
            await withChainTimeout(socket.handshake(), CHAIN_CHECK_TIMEOUT_MS, "HTTPS proxy TLS handshake timed out");
            return socket;
        } catch (error) {
            try { proxySocket.close(); } catch { /* 忽略 */ }
            throw error;
        }
    };

    try {
        try {
            tlsSocket = await openProxyTls(false);
        } catch (error) {
            const message = error && error.message ? error.message : String(error);
            if (!/cipher|handshake|TLS Alert|ServerHello|Finished|Unsupported|Missing TLS/i.test(message)) throw error;
            tlsSocket = await openProxyTls(true);
        }

        const auth = chainBasicAuthHeader(proxy);
        const request = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}User-Agent: Mozilla/5.0\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive\r\n\r\n`;
        await tlsSocket.write(textEncoder.encode(request));

        let responseBuffer = new Uint8Array(0);
        let headerEndIndex = -1;
        while (headerEndIndex === -1 && responseBuffer.byteLength < 8192) {
            const value = await withChainTimeout(tlsSocket.read(), CHAIN_CONNECT_TIMEOUT_MS, "HTTPS proxy CONNECT response timed out");
            if (!value) throw new Error("HTTPS proxy closed before returning CONNECT response");
            responseBuffer = concatBytes(responseBuffer, value);
            headerEndIndex = indexOfHeaderEnd(responseBuffer);
        }

        if (headerEndIndex === -1) throw new Error("Proxy CONNECT response headers are too large or invalid");
        const statusLine = textDecoder.decode(responseBuffer.slice(0, headerEndIndex)).split("\r\n")[0] || "";
        const statusMatch = statusLine.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/i);
        const statusCode = statusMatch ? Number(statusMatch[1]) : NaN;
        if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
            throw new Error(`CONNECT failed: ${statusLine || statusCode}`);
        }

        const bufferedData = responseBuffer.byteLength > headerEndIndex
            ? responseBuffer.slice(headerEndIndex)
            : new Uint8Array(0);
        const close = () => {
            try { tlsSocket.close(); } catch { /* 忽略 */ }
        };
        const readable = new ReadableStream({
            async start(controller) {
                try {
                    if (dataLength(bufferedData) > 0) controller.enqueue(toUint8Array(bufferedData));
                    while (true) {
                        const data = await tlsSocket.read();
                        if (!data) break;
                        if (data.byteLength > 0) controller.enqueue(data);
                    }
                    controller.close();
                } catch (error) {
                    try { controller.error(error); } catch { /* 忽略 */ }
                }
            },
            cancel() {
                close();
            },
        });
        const writable = new WritableStream({
            async write(chunk) {
                await tlsSocket.write(toUint8Array(chunk));
            },
            close() {
                close();
            },
            abort() {
                close();
            },
        });
        return { readable, writable, close };
    } catch (error) {
        try { tlsSocket?.close?.(); } catch { /* 忽略 */ }
        throw error;
    }
}

/** 从目标接口返回的 JSON 里取第一个非空文本。 */
function chainFirstText() {
    for (let i = 0; i < arguments.length; i += 1) {
        const value = arguments[i];
        if (value === undefined || value === null) continue;
        if (typeof value === "object") continue;
        const text = String(value).trim();
        if (text) return text;
    }
    return "";
}

/**
 * 从 Cloudflare /meta 的响应 JSON 提取出口信息（country 为两位国家码，city 缺失时回退 colo.city）。
 * @param {object|null} exit 解析后的 JSON
 * @returns {{ip: string|null, country: string|null, countryCode: string|null, city: string|null}}
 */
function chainExitSummary(exit) {
    const obj = exit && typeof exit === "object" ? exit : {};
    const colo = obj.colo && typeof obj.colo === "object" ? obj.colo : {};
    const ip = chainFirstText(obj.clientIp);
    const country = chainFirstText(obj.country);
    let countryCode = chainFirstText(obj.country);
    if (countryCode && /^[a-z]{2}$/i.test(countryCode)) countryCode = countryCode.toUpperCase();
    const city = chainFirstText(obj.city, colo.city);
    return {
        ip: ip || null,
        country: country || null,
        countryCode: countryCode || null,
        city: city || null,
    };
}

/** 把验证异常整理成可读、脱敏（不含凭据）、限长的错误文案。 */
function chainCheckErrorText(error) {
    let text = "";
    if (error && typeof error.message === "string") text = error.message;
    else if (error !== undefined && error !== null) text = String(error);
    text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (!text) text = "Proxy check failed";
    return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

/**
 * 验证一个链式代理：经代理 CONNECT speed.cloudflare.com:443，TLS 握手后 GET /meta 取出口信息。
 * 永不抛错：成功 / 失败都返回统一结构（失败时 ip/country/countryCode/city/meta 为 null）。
 * @param {{protocol: string, host: string, port: number, username: string, password: string}} proxy 已归一化代理
 * @returns {Promise<{success: boolean, ip: string|null, country: string|null,
 *                    countryCode: string|null, city: string|null, meta: object|null,
 *                    responseTime: number, error: string|null}>}
 */
async function checkChainProxy(proxy) {
    const startedAt = Date.now();
    let tunnel = null;
    try {
        let tunnelPromise;
        if (proxy.protocol === "socks5") tunnelPromise = chainSocks5Connect(proxy, CHAIN_CHECK_TARGET_HOST, CHAIN_CHECK_TARGET_PORT);
        else if (proxy.protocol === "http") tunnelPromise = chainHttpConnect(proxy, CHAIN_CHECK_TARGET_HOST, CHAIN_CHECK_TARGET_PORT, false);
        else tunnelPromise = chainHttpsConnect(proxy, CHAIN_CHECK_TARGET_HOST, CHAIN_CHECK_TARGET_PORT);

        tunnel = await withChainTimeout(tunnelPromise, CHAIN_CHECK_TIMEOUT_MS, "Proxy connection timed out");
        const tlsSocket = new TlsClient(tunnel, {
            serverName: CHAIN_CHECK_TARGET_HOST,
            timeout: CHAIN_READ_TIMEOUT_MS,
            allowChacha: true,
        });
        let summary = null;
        let meta = null;
        try {
            await withChainTimeout(tlsSocket.handshake(), CHAIN_CHECK_TIMEOUT_MS, "Target TLS handshake timed out");
            await tlsSocket.write(textEncoder.encode([
                "GET /meta HTTP/1.1",
                `Host: ${CHAIN_CHECK_TARGET_HOST}`,
                "Referer: https://speed.cloudflare.com/",
                "User-Agent: Mozilla/5.0 WarpYaml-ChainCheck/1.0",
                "Accept: application/json",
                "Connection: close",
                "",
                "",
            ].join("\r\n")));

            let responseBuffer = new Uint8Array(0);
            while (responseBuffer.byteLength < CHAIN_MAX_RESPONSE_BYTES) {
                const value = await withChainTimeout(tlsSocket.read(), CHAIN_READ_TIMEOUT_MS, "Reading target response timed out");
                if (!value) break;
                if (!value.byteLength) continue;
                responseBuffer = concatBytes(responseBuffer, value);

                const currentHeaderEndIndex = indexOfHeaderEnd(responseBuffer);
                if (currentHeaderEndIndex === -1) continue;
                const currentHeaderText = textDecoder.decode(responseBuffer.slice(0, currentHeaderEndIndex));
                const currentLengthMatch = currentHeaderText.match(/\r\ncontent-length:\s*(\d+)/i);
                if (currentLengthMatch) {
                    if (responseBuffer.byteLength >= currentHeaderEndIndex + Number(currentLengthMatch[1])) break;
                } else if (/\r\ntransfer-encoding:\s*chunked/i.test(currentHeaderText)
                    && textDecoder.decode(responseBuffer).includes("\r\n0\r\n\r\n")) {
                    break;
                }
            }
            if (!responseBuffer.byteLength) throw new Error("Target returned no data");

            const headerEndIndex = indexOfHeaderEnd(responseBuffer);
            if (headerEndIndex === -1) throw new Error("Invalid target response headers");
            const headerText = textDecoder.decode(responseBuffer.slice(0, headerEndIndex));
            const statusLine = headerText.split("\r\n")[0] || "";
            const statusMatch = statusLine.match(/HTTP\/\d(?:\.\d)?\s+(\d+)/i);
            const statusCode = statusMatch ? Number(statusMatch[1]) : NaN;
            if (!Number.isFinite(statusCode) || statusCode < 200 || statusCode >= 300) {
                throw new Error(`Target /meta request failed: ${statusLine || "invalid status"}`);
            }

            let bodyBytes = responseBuffer.slice(headerEndIndex);
            const lengthMatch = headerText.match(/\r\ncontent-length:\s*(\d+)/i);
            if (lengthMatch) bodyBytes = bodyBytes.slice(0, Number(lengthMatch[1]));

            let bodyText = textDecoder.decode(bodyBytes);
            if (/\r\ntransfer-encoding:\s*chunked/i.test(headerText)) {
                let cursor = 0;
                let output = "";
                while (cursor < bodyText.length) {
                    const lineEnd = bodyText.indexOf("\r\n", cursor);
                    if (lineEnd === -1) break;
                    const sizeText = bodyText.slice(cursor, lineEnd).split(";")[0].trim();
                    const size = parseInt(sizeText, 16);
                    if (!Number.isFinite(size)) break;
                    cursor = lineEnd + 2;
                    if (size === 0) break;
                    output += bodyText.slice(cursor, cursor + size);
                    cursor += size + 2;
                }
                bodyText = output || bodyText;
            }

            let exit;
            try {
                exit = JSON.parse(bodyText.trim());
            } catch {
                throw new Error("Target /meta did not return valid JSON");
            }
            summary = chainExitSummary(exit);
            if (!summary.ip) throw new Error("Target /meta returned no IP address");
            meta = exit && typeof exit === "object" ? exit : null;
        } finally {
            try { tlsSocket.close(); } catch { /* 忽略 */ }
        }

        return {
            success: true,
            ip: summary.ip,
            country: summary.country,
            countryCode: summary.countryCode,
            city: summary.city,
            meta,
            responseTime: Date.now() - startedAt,
            error: null,
        };
    } catch (error) {
        return {
            success: false,
            ip: null,
            country: null,
            countryCode: null,
            city: null,
            meta: null,
            responseTime: Date.now() - startedAt,
            error: chainCheckErrorText(error),
        };
    } finally {
        try { tunnel?.close?.(); } catch { /* 忽略 */ }
    }
}

/* ---------------------------------------------------------------------------
 * 12.2 API 处理函数（均在 /api/* 鉴权之后调用）
 * ------------------------------------------------------------------------- */

/**
 * POST /api/check：验证一个代理的可用性与出口信息。
 * 请求体非法返回 400 {ok:false, error}；验证结果一律 HTTP 200（成功 / 失败看 success 字段）。
 * 验证成功时额外返回 `verifyToken`（绑定该代理字段的短期 HMAC 凭据，签发失败为空串），
 * 供 POST /api/chain 免重复验证使用。
 * @param {object} env Worker 环境
 * @param {Request} request 原始请求
 * @returns {Promise<Response>}
 */
async function handleChainCheck(env, request) {
    let payload;
    try {
        payload = await request.json();
    } catch {
        return json({ ok: false, error: "请求体必须是 JSON" }, 400);
    }
    const parsed = parseChainProxyFields(payload);
    if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
    const result = await checkChainProxy(parsed.proxy);
    if (result && result.success === true) {
        const verifyToken = await issueChainVerifyToken(env, parsed.proxy);
        return json({ ...result, verifyToken });
    }
    return json(result);
}

/**
 * GET /api/chain：列出全部链式落地节点（含代理字段，仅管理员可见；前端不展示密码明文）。
 * @param {object} env Worker 环境
 * @returns {Promise<Response>}
 */
async function handleChainList(env) {
    const nodes = await readChainNodes(env);
    return json({ ok: true, nodes });
}

/**
 * POST /api/chain：添加一个链式落地节点。
 * 顺序：校验字段 → 轻量查重（不发网络）→ 验证（携带有效 verifyToken 则免重复验证，否则后端重新验证）
 * → 互斥区重读 KV / 定名 / 查重 / 写入。
 * source 只影响命名（custom 用 name，cm 用 baseName 自动编号），**不再决定是否跳过验证**：
 * 没有 / 无效 / 过期的 verifyToken 一律由后端重新执行代理可用性验证；
 * 例外：撤回删除（restore=true）属于恢复已存在节点，跳过验证直接写回 KV。
 * @param {object} env Worker 环境
 * @param {Request} request 原始请求
 * @returns {Promise<Response>}
 */
async function handleChainAdd(env, request) {
    let payload;
    try {
        payload = await request.json();
    } catch {
        return json({ ok: false, error: "请求体必须是 JSON" }, 400);
    }
    const parsed = parseChainAddPayload(payload);
    if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
    const proxy = parsed.proxy;
    const input = parsed.input;
    const isCustom = parsed.source === CHAIN_SOURCE_CUSTOM;

    // 轻量预检：能立刻判定的冲突不必等 12 秒的代理验证；
    // 同时先用写路径读取确认 KV 可读且数据合法（读失败 / 损坏时直接 500，绝不当空列表覆盖存量）
    const snapshotLoad = await loadChainNodesForWrite(env);
    if (!snapshotLoad.ok) return json({ ok: false, error: snapshotLoad.error || "读取链式节点失败" }, 500);
    const snapshot = snapshotLoad.nodes;
    if (findDuplicateChainNode(snapshot, proxy)) {
        return json({ ok: false, code: "DUPLICATE_PROXY", error: "该代理已存在（协议、地址、端口、用户名均相同）" }, 409);
    }
    if (isCustom) {
        const conflict = chainNameConflictReason(input.name, snapshot);
        if (conflict) return json({ ok: false, code: "NAME_CONFLICT", error: conflict }, 409);
    } else if (chainNameShapeConflict(`${input.baseName}-1`)) {
        return json({ ok: false, code: "NAME_CONFLICT", error: "baseName 展开后的名称与保留命名规则冲突" }, 409);
    }

    // 添加前验证：只有服务端签发且仍在有效期内的 verifyToken 才能免重复验证；
    // 没有 / 无效 / 过期一律由后端重新验证（custom 与 cm 走同一段逻辑，source 不再是开关）。
    // 撤回删除（restore=true）：恢复的是删除前已存在的节点，跳过代理可用性验证直接写回 KV。
    const rawToken = typeof payload.verifyToken === "string" ? payload.verifyToken.trim() : "";
    let verified = payload.restore === true;
    if (!verified && rawToken && rawToken.length <= 512) {
        verified = await verifyChainVerifyToken(env, proxy, rawToken);
    }
    if (!verified) {
        const check = await checkChainProxy(proxy);
        if (!check.success) {
            return json({
                ok: false,
                code: "CHECK_FAILED",
                error: `代理验证未通过：${check.error || "未知原因"}`,
            }, 400);
        }
    }

    // 临界区：重读 KV → 定名 / 查重 → 写入（同一 isolate 内串行，避免并发重名或覆盖）
    return await withChainLock(async () => {
        const loaded = await loadChainNodesForWrite(env);
        if (!loaded.ok) return json({ ok: false, error: loaded.error || "读取链式节点失败" }, 500);
        const nodes = loaded.nodes;
        if (findDuplicateChainNode(nodes, proxy)) {
            return json({ ok: false, code: "DUPLICATE_PROXY", error: "该代理已存在（协议、地址、端口、用户名均相同）" }, 409);
        }
        let name = "";
        if (isCustom) {
            const conflict = chainNameConflictReason(input.name, nodes);
            if (conflict) return json({ ok: false, code: "NAME_CONFLICT", error: conflict }, 409);
            name = input.name;
        } else {
            if (chainNameShapeConflict(`${input.baseName}-1`)) {
                return json({ ok: false, code: "NAME_CONFLICT", error: "baseName 展开后的名称与保留命名规则冲突" }, 409);
            }
            name = nextChainNodeName(nodes, input.baseName);
            if (!name) {
                return json({ ok: false, code: "NAME_CONFLICT", error: "无法分配唯一节点名称（名称过长或与保留命名冲突）" }, 409);
            }
        }
        const node = {
            id: newChainNodeId(),
            name,
            protocol: proxy.protocol,
            host: proxy.host,
            port: proxy.port,
            username: proxy.username,
            password: proxy.password,
            source: parsed.source,
            createdAt: Date.now(),
        };
        nodes.push(node);
        const saved = await writeChainNodes(env, nodes);
        if (!saved) return json({ ok: false, error: "写入 KV 失败" }, 500);
        return json({ ok: true, node }, 200);
    });
}

/**
 * DELETE /api/chain?id=<id>：删除指定链式落地节点。
 * @param {object} env Worker 环境
 * @param {URL} url 请求 URL
 * @returns {Promise<Response>}
 */
async function handleChainDelete(env, url) {
    const id = String(url.searchParams.get("id") || "").trim();
    if (!id) return json({ ok: false, error: "缺少 id 参数" }, 400);
    return await withChainLock(async () => {
        const loaded = await loadChainNodesForWrite(env);
        if (!loaded.ok) return json({ ok: false, error: loaded.error || "读取链式节点失败" }, 500);
        const nodes = loaded.nodes;
        const index = nodes.findIndex((node) => node.id === id);
        if (index < 0) return json({ ok: false, error: "节点不存在" }, 404);
        nodes.splice(index, 1);
        const saved = await writeChainNodes(env, nodes);
        if (!saved) return json({ ok: false, error: "写入 KV 失败" }, 500);
        return json({ ok: true });
    });
}

/**
 * PATCH /api/chain：按 `{order: [id, ...]}` 重排全部链式落地节点（写回 KV 数组顺序，
 * 订阅 YAML 直接按该顺序渲染 proxies 与「🏠 落地家宽」）。
 * 校验：请求体必须是 JSON；`order` 必须是非空字符串数组、无重复，且与当前 KV 中的
 * 全部节点 id 集合完全一致（缺失 / 多余 / 未知 id 一律 409 `ORDER_MISMATCH`，不写 KV）。
 * 写路径同样走 isolate 互斥队列 + 写路径读取：KV 读失败或已有数据损坏返回 500 且不覆盖存量。
 * 空列表时只接受 `order: []`（返回 ok 但不写脏数据）。
 * @param {object} env Worker 环境
 * @param {Request} request 原始请求
 * @returns {Promise<Response>}
 */
async function handleChainReorder(env, request) {
    let payload;
    try {
        payload = await request.json();
    } catch {
        return json({ ok: false, code: "INVALID_ORDER", error: "请求体必须是 JSON" }, 400);
    }
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.order)) {
        return json({ ok: false, code: "INVALID_ORDER", error: "order 必须是节点 id 数组" }, 400);
    }
    const order = payload.order;
    for (const rawId of order) {
        if (typeof rawId !== "string" || rawId.trim() === "") {
            return json({ ok: false, code: "INVALID_ORDER", error: "order 只能包含非空的节点 id 字符串" }, 400);
        }
    }
    return await withChainLock(async () => {
        const loaded = await loadChainNodesForWrite(env);
        if (!loaded.ok) return json({ ok: false, error: loaded.error || "读取链式节点失败" }, 500);
        const nodes = loaded.nodes;
        const byId = new Map();
        for (const node of nodes) {
            if (byId.has(node.id)) {
                // KV 里出现重复 id（脏数据）：拒绝重排，避免丢掉其中一条或覆盖存量
                return json({ ok: false, code: "ORDER_MISMATCH", error: "链式节点数据存在重复 id，已拒绝重排" }, 500);
            }
            byId.set(node.id, node);
        }
        if (order.length !== nodes.length) {
            return json({
                ok: false,
                code: "ORDER_MISMATCH",
                error: `order 必须包含当前全部链式节点 id（期望 ${nodes.length} 个，实际 ${order.length} 个）`,
            }, 409);
        }
        const seen = new Set();
        const next = [];
        for (const id of order) {
            if (seen.has(id)) {
                return json({ ok: false, code: "ORDER_MISMATCH", error: "order 中存在重复 id" }, 409);
            }
            const node = byId.get(id);
            if (!node) {
                return json({ ok: false, code: "ORDER_MISMATCH", error: "order 包含未知的节点 id" }, 409);
            }
            seen.add(id);
            next.push(node);
        }
        if (next.length !== nodes.length) {
            return json({ ok: false, code: "ORDER_MISMATCH", error: "order 与现有节点集合不一致" }, 409);
        }
        const saved = await writeChainNodes(env, next);
        if (!saved) return json({ ok: false, error: "写入 KV 失败" }, 500);
        return json({ ok: true, nodes: next }, 200);
    });
}

/* ---------------------------------------------------------------------------
 * 12.3 TLSClientMini（移植自 demo/check socks5.js 的 TlsClient，供 https 代理与目标 HTTPS 使用）
 * 支持 TLS 1.3（AES-128/256-GCM、ChaCha20-Poly1305）与 TLS 1.2（ECDHE），X25519 / P-256。
 * 证书：acceptCertificate 只检查非空并记录，不校验证书链（与 demo 行为一致）；
 *       https 代理调用时显式传 insecure: true（本实现下同样跳过）。
 * ------------------------------------------------------------------------- */

const TLS_VERSION_10 = 769;
const TLS_VERSION_12 = 771;
const TLS_VERSION_13 = 772;
const CONTENT_TYPE_CHANGE_CIPHER_SPEC = 20;
const CONTENT_TYPE_ALERT = 21;
const CONTENT_TYPE_HANDSHAKE = 22;
const CONTENT_TYPE_APPLICATION_DATA = 23;
const HANDSHAKE_TYPE_CLIENT_HELLO = 1;
const HANDSHAKE_TYPE_SERVER_HELLO = 2;
const HANDSHAKE_TYPE_NEW_SESSION_TICKET = 4;
const HANDSHAKE_TYPE_ENCRYPTED_EXTENSIONS = 8;
const HANDSHAKE_TYPE_CERTIFICATE = 11;
const HANDSHAKE_TYPE_SERVER_KEY_EXCHANGE = 12;
const HANDSHAKE_TYPE_CERTIFICATE_REQUEST = 13;
const HANDSHAKE_TYPE_SERVER_HELLO_DONE = 14;
const HANDSHAKE_TYPE_CERTIFICATE_VERIFY = 15;
const HANDSHAKE_TYPE_CLIENT_KEY_EXCHANGE = 16;
const HANDSHAKE_TYPE_FINISHED = 20;
const HANDSHAKE_TYPE_KEY_UPDATE = 24;
const EXT_SERVER_NAME = 0;
const EXT_SUPPORTED_GROUPS = 10;
const EXT_EC_POINT_FORMATS = 11;
const EXT_SIGNATURE_ALGORITHMS = 13;
const EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION = 16;
const EXT_SUPPORTED_VERSIONS = 43;
const EXT_PSK_KEY_EXCHANGE_MODES = 45;
const EXT_KEY_SHARE = 51;
const ALERT_CLOSE_NOTIFY = 0;
const ALERT_LEVEL_WARNING = 1;
const ALERT_UNRECOGNIZED_NAME = 112;
const shouldIgnoreTlsAlert = (fragment) => fragment?.[0] === ALERT_LEVEL_WARNING && fragment?.[1] === ALERT_UNRECOGNIZED_NAME;
const EMPTY_BYTES = new Uint8Array(0);
const TLS_MAX_PLAINTEXT_FRAGMENT = 16 * 1024;

const CIPHER_SUITES_BY_ID = new Map([
    [4865, { id: 4865, keyLen: 16, ivLen: 12, hash: "SHA-256", tls13: true }],
    [4866, { id: 4866, keyLen: 32, ivLen: 12, hash: "SHA-384", tls13: true }],
    [4867, { id: 4867, keyLen: 32, ivLen: 12, hash: "SHA-256", tls13: true, chacha: true }],
    [49199, { id: 49199, keyLen: 16, ivLen: 4, hash: "SHA-256", kex: "ECDHE" }],
    [49200, { id: 49200, keyLen: 32, ivLen: 4, hash: "SHA-384", kex: "ECDHE" }],
    [52392, { id: 52392, keyLen: 32, ivLen: 12, hash: "SHA-256", kex: "ECDHE", chacha: true }],
    [49195, { id: 49195, keyLen: 16, ivLen: 4, hash: "SHA-256", kex: "ECDHE" }],
    [49196, { id: 49196, keyLen: 32, ivLen: 4, hash: "SHA-384", kex: "ECDHE" }],
    [52393, { id: 52393, keyLen: 32, ivLen: 12, hash: "SHA-256", kex: "ECDHE", chacha: true }],
]);
const GROUPS_BY_ID = new Map([[29, "X25519"], [23, "P-256"]]);
const SUPPORTED_SIGNATURE_ALGORITHMS = [2052, 2053, 2054, 1025, 1281, 1537, 1027, 1283, 1539];

/** 用任意嵌套数组 / Uint8Array 拼接出 Uint8Array。 */
function tlsBytes() {
    const flatten = (values) => Array.from(values).flatMap((value) => {
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return flatten(value);
        return typeof value === "number" ? [value] : [];
    });
    return new Uint8Array(flatten(arguments));
}
const uint16be = (value) => [(value >> 8) & 255, value & 255];
const readUint16 = (buffer, offset) => (buffer[offset] << 8) | buffer[offset + 1];
const readUint24 = (buffer, offset) => (buffer[offset] << 16) | (buffer[offset + 1] << 8) | buffer[offset + 2];

/** 拼接若干 Uint8Array（空块自动跳过）。 */
function concatBytes() {
    const list = Array.from(arguments).filter((chunk) => chunk && chunk.length > 0);
    const total = list.reduce((sum, chunk) => sum + chunk.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of list) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

/** 密码学安全随机字节。 */
function randomBytes(length) {
    return crypto.getRandomValues(new Uint8Array(length));
}

/** 常数时间比较。 */
function constantTimeEqual(left, right) {
    if (!left || !right || left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
    return diff === 0;
}

/** 哈希输出长度。 */
function hashByteLength(hash) {
    if (hash === "SHA-512") return 64;
    if (hash === "SHA-384") return 48;
    return 32;
}

/** HMAC。 */
async function hmac(hash, key, data) {
    const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash }, false, ["sign"]);
    return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, data));
}

/** 摘要。 */
async function digestBytes(hash, data) {
    return new Uint8Array(await crypto.subtle.digest(hash, data));
}

/** TLS 1.2 PRF。 */
async function tls12Prf(secret, label, seed, length, hash = "SHA-256") {
    const labelSeed = concatBytes(textEncoder.encode(label), seed);
    let output = new Uint8Array(0);
    let currentA = labelSeed;
    while (output.length < length) {
        currentA = await hmac(hash, secret, currentA);
        const block = await hmac(hash, secret, concatBytes(currentA, labelSeed));
        output = concatBytes(output, block);
    }
    return output.slice(0, length);
}

/** HKDF-Extract。 */
async function hkdfExtract(hash, salt, inputKeyMaterial) {
    let realSalt = salt;
    if (!realSalt || !realSalt.length) realSalt = new Uint8Array(hashByteLength(hash));
    return hmac(hash, realSalt, inputKeyMaterial);
}

/** HKDF-Expand（TLS 1.3 的 HKDF-Expand-Label）。 */
async function hkdfExpandLabel(hash, secret, label, context, length) {
    const fullLabel = textEncoder.encode(`tls13 ${label}`);
    const info = tlsBytes(
        uint16be(length),
        fullLabel.length,
        fullLabel,
        context.length,
        context,
    );
    const hashLen = hashByteLength(hash);
    const roundCount = Math.ceil(length / hashLen);
    let output = new Uint8Array(0);
    let previousBlock = new Uint8Array(0);
    for (let round = 1; round <= roundCount; round += 1) {
        previousBlock = await hmac(hash, secret, concatBytes(previousBlock, info, [round]));
        output = concatBytes(output, previousBlock);
    }
    return output.slice(0, length);
}

/** 生成 ECDH 密钥对与原始公钥。 */
async function generateKeyShare(group = "P-256") {
    const algorithm = group === "X25519" ? { name: "X25519" } : { name: "ECDH", namedCurve: group };
    const keyPair = /** @type {CryptoKeyPair} */ (await crypto.subtle.generateKey(algorithm, true, ["deriveBits"]));
    const publicKeyRaw = /** @type {ArrayBuffer} */ (await crypto.subtle.exportKey("raw", keyPair.publicKey));
    return { keyPair, publicKeyRaw: new Uint8Array(publicKeyRaw) };
}

/** 派生共享密钥。 */
async function deriveSharedSecret(privateKey, peerPublicKey, group = "P-256") {
    const algorithm = group === "X25519" ? { name: "X25519" } : { name: "ECDH", namedCurve: group };
    const peerKey = await crypto.subtle.importKey("raw", peerPublicKey, algorithm, false, []);
    const bits = group === "P-384" ? 384 : group === "P-521" ? 528 : 256;
    return new Uint8Array(await crypto.subtle.deriveBits(
        /** @type {any} */ ({ name: algorithm.name, public: peerKey }),
        privateKey,
        bits,
    ));
}

/** 导入 AES-GCM 密钥。 */
async function importAesGcmKey(key, usages) {
    return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, usages);
}

/** AES-GCM 加密。 */
async function aesGcmEncryptWithKey(cryptoKey, initializationVector, plaintext, additionalData) {
    return new Uint8Array(await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: initializationVector, additionalData, tagLength: 128 },
        cryptoKey,
        plaintext,
    ));
}

/** AES-GCM 解密。 */
async function aesGcmDecryptWithKey(cryptoKey, initializationVector, ciphertext, additionalData) {
    return new Uint8Array(await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: initializationVector, additionalData, tagLength: 128 },
        cryptoKey,
        ciphertext,
    ));
}

/** 32 位循环左移。 */
function rotateLeft32(value, bits) {
    return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

/** ChaCha20 四分之一轮函数。 */
function chachaQuarterRound(state, indexA, indexB, indexC, indexD) {
    state[indexA] = (state[indexA] + state[indexB]) >>> 0;
    state[indexD] = rotateLeft32(state[indexD] ^ state[indexA], 16);
    state[indexC] = (state[indexC] + state[indexD]) >>> 0;
    state[indexB] = rotateLeft32(state[indexB] ^ state[indexC], 12);
    state[indexA] = (state[indexA] + state[indexB]) >>> 0;
    state[indexD] = rotateLeft32(state[indexD] ^ state[indexA], 8);
    state[indexC] = (state[indexC] + state[indexD]) >>> 0;
    state[indexB] = rotateLeft32(state[indexB] ^ state[indexC], 7);
}

/** ChaCha20 块函数（64 字节）。 */
function chacha20Block(key, counter, nonce) {
    const state = new Uint32Array(16);
    state[0] = 1634760805;
    state[1] = 857760878;
    state[2] = 2036477234;
    state[3] = 1797285236;
    const keyView = new DataView(key.buffer, key.byteOffset, key.byteLength);
    for (let wordIndex = 0; wordIndex < 8; wordIndex += 1) {
        state[4 + wordIndex] = keyView.getUint32(4 * wordIndex, true);
    }
    state[12] = counter;
    const nonceView = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
    state[13] = nonceView.getUint32(0, true);
    state[14] = nonceView.getUint32(4, true);
    state[15] = nonceView.getUint32(8, true);
    const workingState = new Uint32Array(state);
    for (let round = 0; round < 10; round += 1) {
        chachaQuarterRound(workingState, 0, 4, 8, 12);
        chachaQuarterRound(workingState, 1, 5, 9, 13);
        chachaQuarterRound(workingState, 2, 6, 10, 14);
        chachaQuarterRound(workingState, 3, 7, 11, 15);
        chachaQuarterRound(workingState, 0, 5, 10, 15);
        chachaQuarterRound(workingState, 1, 6, 11, 12);
        chachaQuarterRound(workingState, 2, 7, 8, 13);
        chachaQuarterRound(workingState, 3, 4, 9, 14);
    }
    for (let wordIndex = 0; wordIndex < 16; wordIndex += 1) {
        workingState[wordIndex] = (workingState[wordIndex] + state[wordIndex]) >>> 0;
    }
    return new Uint8Array(workingState.buffer.slice(0));
}

/** ChaCha20 流加密 / 解密。 */
function chacha20Xor(key, nonce, data) {
    const output = new Uint8Array(data.length);
    let counter = 1;
    for (let offset = 0; offset < data.length; offset += 64) {
        const block = chacha20Block(key, counter, nonce);
        counter += 1;
        const blockLength = Math.min(64, data.length - offset);
        for (let index = 0; index < blockLength; index += 1) {
            output[offset + index] = data[offset + index] ^ block[index];
        }
    }
    return output;
}

/** Poly1305 MAC。 */
function poly1305Mac(key, message) {
    const clamped = new Uint8Array(key.slice(0, 16));
    clamped[3] &= 15;
    clamped[7] &= 15;
    clamped[11] &= 15;
    clamped[15] &= 15;
    clamped[4] &= 252;
    clamped[8] &= 252;
    clamped[12] &= 252;
    const sKey = key.slice(16, 32);
    const rKey = clamped;
    let accumulator = [0n, 0n, 0n, 0n, 0n];
    const rLimbs = [
        0x3ffffffn & BigInt((rKey[0] | (rKey[1] << 8) | (rKey[2] << 16) | (rKey[3] << 24)) >>> 0),
        0x3ffffffn & BigInt(((rKey[3] >> 2) | (rKey[4] << 6) | (rKey[5] << 14) | (rKey[6] << 22)) >>> 0),
        0x3ffffffn & BigInt(((rKey[6] >> 4) | (rKey[7] << 4) | (rKey[8] << 12) | (rKey[9] << 20)) >>> 0),
        0x3ffffffn & BigInt(((rKey[9] >> 6) | (rKey[10] << 2) | (rKey[11] << 10) | (rKey[12] << 18)) >>> 0),
        0x3ffffffn & BigInt((rKey[13] | (rKey[14] << 8) | (rKey[15] << 16)) >>> 0),
    ];
    for (let offset = 0; offset < message.length; offset += 16) {
        const chunk = message.slice(offset, offset + 16);
        const paddedChunk = new Uint8Array(17);
        paddedChunk.set(chunk);
        paddedChunk[chunk.length] = 1;
        accumulator[0] += BigInt((paddedChunk[0] | (paddedChunk[1] << 8) | (paddedChunk[2] << 16) | ((3 & paddedChunk[3]) << 24)) >>> 0);
        accumulator[1] += BigInt(((paddedChunk[3] >> 2) | (paddedChunk[4] << 6) | (paddedChunk[5] << 14) | ((15 & paddedChunk[6]) << 22)) >>> 0);
        accumulator[2] += BigInt(((paddedChunk[6] >> 4) | (paddedChunk[7] << 4) | (paddedChunk[8] << 12) | ((63 & paddedChunk[9]) << 20)) >>> 0);
        accumulator[3] += BigInt(((paddedChunk[9] >> 6) | (paddedChunk[10] << 2) | (paddedChunk[11] << 10) | (paddedChunk[12] << 18)) >>> 0);
        accumulator[4] += BigInt((paddedChunk[13] | (paddedChunk[14] << 8) | (paddedChunk[15] << 16) | (paddedChunk[16] << 24)) >>> 0);
        const product = [0n, 0n, 0n, 0n, 0n];
        for (let accIndex = 0; accIndex < 5; accIndex += 1) {
            for (let rIndex = 0; rIndex < 5; rIndex += 1) {
                const limbIndex = accIndex + rIndex;
                if (limbIndex < 5) product[limbIndex] += accumulator[accIndex] * rLimbs[rIndex];
                else product[limbIndex - 5] += accumulator[accIndex] * rLimbs[rIndex] * 5n;
            }
        }
        let carry = 0n;
        for (let index = 0; index < 5; index += 1) {
            product[index] += carry;
            accumulator[index] = 0x3ffffffn & product[index];
            carry = product[index] >> 26n;
        }
        accumulator[0] += 5n * carry;
        carry = accumulator[0] >> 26n;
        accumulator[0] &= 0x3ffffffn;
        accumulator[1] += carry;
    }
    let tagValue = accumulator[0]
        | (accumulator[1] << 26n)
        | (accumulator[2] << 52n)
        | (accumulator[3] << 78n)
        | (accumulator[4] << 104n);
    const sInt = sKey.reduce((total, byte, index) => total + (BigInt(byte) << BigInt(8 * index)), 0n);
    tagValue = (tagValue + sInt) & ((1n << 128n) - 1n);
    const tag = new Uint8Array(16);
    for (let index = 0; index < 16; index += 1) tag[index] = Number((tagValue >> BigInt(8 * index)) & 0xffn);
    return tag;
}

/** ChaCha20-Poly1305 加密（返回 ciphertext + tag）。 */
function chacha20Poly1305Encrypt(key, nonce, plaintext, additionalData) {
    const polyKey = chacha20Block(key, 0, nonce).slice(0, 32);
    const ciphertext = chacha20Xor(key, nonce, plaintext);
    const aadPadding = (16 - (additionalData.length % 16)) % 16;
    const ciphertextPadding = (16 - (ciphertext.length % 16)) % 16;
    const macData = new Uint8Array(additionalData.length + aadPadding + ciphertext.length + ciphertextPadding + 16);
    macData.set(additionalData, 0);
    macData.set(ciphertext, additionalData.length + aadPadding);
    const lengthView = new DataView(macData.buffer, additionalData.length + aadPadding + ciphertext.length + ciphertextPadding);
    lengthView.setBigUint64(0, BigInt(additionalData.length), true);
    lengthView.setBigUint64(8, BigInt(ciphertext.length), true);
    const tag = poly1305Mac(polyKey, macData);
    return concatBytes(ciphertext, tag);
}

/** ChaCha20-Poly1305 解密（校验 tag）。 */
function chacha20Poly1305Decrypt(key, nonce, ciphertext, additionalData) {
    if (ciphertext.length < 16) throw new Error("Ciphertext too short");
    const tag = ciphertext.slice(-16);
    const encryptedData = ciphertext.slice(0, -16);
    const polyKey = chacha20Block(key, 0, nonce).slice(0, 32);
    const aadPadding = (16 - (additionalData.length % 16)) % 16;
    const ciphertextPadding = (16 - (encryptedData.length % 16)) % 16;
    const macData = new Uint8Array(additionalData.length + aadPadding + encryptedData.length + ciphertextPadding + 16);
    macData.set(additionalData, 0);
    macData.set(encryptedData, additionalData.length + aadPadding);
    const lengthView = new DataView(macData.buffer, additionalData.length + aadPadding + encryptedData.length + ciphertextPadding);
    lengthView.setBigUint64(0, BigInt(additionalData.length), true);
    lengthView.setBigUint64(8, BigInt(encryptedData.length), true);
    const expectedTag = poly1305Mac(polyKey, macData);
    let diff = 0;
    for (let index = 0; index < 16; index += 1) diff |= tag[index] ^ expectedTag[index];
    if (diff !== 0) throw new Error("ChaCha20-Poly1305 authentication failed");
    return chacha20Xor(key, nonce, encryptedData);
}

/** 构造 TLS 记录。 */
function buildTlsRecord(contentType, fragment, version = TLS_VERSION_12) {
    const data = toUint8Array(fragment);
    const record = new Uint8Array(5 + data.byteLength);
    record[0] = contentType;
    record[1] = (version >> 8) & 255;
    record[2] = version & 255;
    record[3] = (data.byteLength >> 8) & 255;
    record[4] = data.byteLength & 255;
    record.set(data, 5);
    return record;
}

/** 构造握手消息（1 字节类型 + 3 字节长度 + body）。 */
function buildHandshakeMessage(handshakeType, body) {
    const length = body.length;
    return tlsBytes(handshakeType, [length >> 16 & 255, (length >> 8) & 255, length & 255], body);
}

/** TLS 记录解析器。 */
class TlsRecordParser {
    constructor() {
        this.buffer = new Uint8Array(0);
    }

    feed(chunk) {
        const bytes = toUint8Array(chunk);
        this.buffer = this.buffer.length ? concatBytes(this.buffer, bytes) : bytes;
    }

    next() {
        if (this.buffer.length < 5) return null;
        const contentType = this.buffer[0];
        const version = readUint16(this.buffer, 1);
        const length = readUint16(this.buffer, 3);
        if (this.buffer.length < 5 + length) return null;
        const fragment = this.buffer.subarray(5, 5 + length);
        this.buffer = this.buffer.subarray(5 + length);
        return { type: contentType, version, length, fragment };
    }
}

/** TLS 握手消息解析器。 */
class TlsHandshakeParser {
    constructor() {
        this.buffer = new Uint8Array(0);
    }

    feed(chunk) {
        const bytes = toUint8Array(chunk);
        this.buffer = this.buffer.length ? concatBytes(this.buffer, bytes) : bytes;
    }

    next() {
        if (this.buffer.length < 4) return null;
        const handshakeType = this.buffer[0];
        const length = readUint24(this.buffer, 1);
        if (this.buffer.length < 4 + length) return null;
        const body = this.buffer.subarray(4, 4 + length);
        const raw = this.buffer.subarray(0, 4 + length);
        this.buffer = this.buffer.subarray(4 + length);
        return { type: handshakeType, length, body, raw };
    }
}

/** 解析 ServerHello（含 supported_versions / key_share / ALPN 扩展）。 */
function parseServerHello(body) {
    let offset = 0;
    const legacyVersion = readUint16(body, offset);
    offset += 2;
    const serverRandom = body.slice(offset, offset + 32);
    offset += 32;
    const sessionIdLength = body[offset];
    offset += 1;
    const sessionId = body.slice(offset, offset + sessionIdLength);
    offset += sessionIdLength;
    const cipherSuite = readUint16(body, offset);
    offset += 2;
    const compression = body[offset];
    offset += 1;
    let selectedVersion = legacyVersion;
    let keyShare = null;
    let alpn = null;
    if (offset < body.length) {
        const extensionsLength = readUint16(body, offset);
        offset += 2;
        const extensionsEnd = offset + extensionsLength;
        while (offset + 4 <= extensionsEnd) {
            const extensionType = readUint16(body, offset);
            offset += 2;
            const extensionLength = readUint16(body, offset);
            offset += 2;
            const extensionData = body.slice(offset, offset + extensionLength);
            offset += extensionLength;
            if (extensionType === EXT_SUPPORTED_VERSIONS && extensionLength >= 2) {
                selectedVersion = readUint16(extensionData, 0);
            } else if (extensionType === EXT_KEY_SHARE && extensionLength >= 4) {
                const group = readUint16(extensionData, 0);
                const keyLength = readUint16(extensionData, 2);
                keyShare = { group, key: extensionData.slice(4, 4 + keyLength) };
            } else if (extensionType === EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION && extensionLength >= 3) {
                alpn = textDecoder.decode(extensionData.slice(3, 3 + extensionData[2]));
            }
        }
    }
    const helloRetryRequestRandom = new Uint8Array([
        207, 33, 173, 116, 229, 154, 97, 17, 190, 29, 140, 2, 30, 101, 184, 145,
        194, 162, 17, 22, 122, 187, 140, 94, 7, 158, 9, 226, 200, 168, 51, 156,
    ]);
    return {
        version: legacyVersion,
        serverRandom,
        sessionId,
        cipherSuite,
        compression,
        selectedVersion,
        keyShare,
        alpn,
        isHRR: constantTimeEqual(serverRandom, helloRetryRequestRandom),
        isTls13: selectedVersion === TLS_VERSION_13,
    };
}

/** 解析 TLS 1.2 ServerKeyExchange（ECDHE）。 */
function parseServerKeyExchange(body) {
    let offset = 1;
    const namedCurve = readUint16(body, offset);
    offset += 2;
    const keyLength = body[offset];
    offset += 1;
    return { namedCurve, serverPublicKey: body.slice(offset, offset + keyLength) };
}

/** 从 Certificate 消息里取叶子证书（原始 DER）。 */
function extractLeafCertificate(body, hasContext = 0) {
    let offset = 0;
    if (hasContext) {
        const contextLength = body[offset];
        offset += 1 + contextLength;
    }
    if (offset + 3 > body.length) return null;
    const certificateListLength = readUint24(body, offset);
    offset += 3;
    if (!certificateListLength || offset + 3 > body.length) return null;
    const certificateLength = readUint24(body, offset);
    offset += 3;
    return certificateLength ? body.slice(offset, offset + certificateLength) : null;
}

/** 解析 EncryptedExtensions（只取 ALPN）。 */
function parseEncryptedExtensions(body) {
    const parsed = { alpn: null };
    let offset = 2;
    const extensionsEnd = 2 + readUint16(body, 0);
    while (offset + 4 <= extensionsEnd) {
        const extensionType = readUint16(body, offset);
        offset += 2;
        const extensionLength = readUint16(body, offset);
        offset += 2;
        if (extensionType === EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION && extensionLength >= 3) {
            const protocolLength = body[offset + 2];
            if (protocolLength > 0 && offset + 3 + protocolLength <= offset + extensionLength) {
                parsed.alpn = textDecoder.decode(body.slice(offset + 3, offset + 3 + protocolLength));
            }
        }
        offset += extensionLength;
    }
    return parsed;
}

/** 构造 ClientHello。 */
function buildClientHello(clientRandom, serverName, keyShares, {
    tls13: enableTls13 = true,
    tls12: enableTls12 = true,
    alpn = null,
    chacha = true,
} = {}) {
    const cipherIds = [];
    if (enableTls13) cipherIds.push(4865, 4866, ...(chacha ? [4867] : []));
    if (enableTls12) cipherIds.push(49199, 49200, 49195, 49196, ...(chacha ? [52392, 52393] : []));
    const cipherBytes = tlsBytes(...cipherIds.flatMap(uint16be));
    const extensions = [tlsBytes(255, 1, 0, 1, 0)];
    if (serverName) {
        const serverNameBytes = textEncoder.encode(serverName);
        const serverNameList = tlsBytes(0, uint16be(serverNameBytes.length), serverNameBytes);
        extensions.push(tlsBytes(uint16be(EXT_SERVER_NAME), uint16be(serverNameList.length + 2), uint16be(serverNameList.length), serverNameList));
    }
    extensions.push(tlsBytes(uint16be(EXT_EC_POINT_FORMATS), 0, 2, 1, 0));
    extensions.push(tlsBytes(uint16be(EXT_SUPPORTED_GROUPS), 0, 6, 0, 4, 0, 29, 0, 23));
    const signatureBytes = tlsBytes(...SUPPORTED_SIGNATURE_ALGORITHMS.flatMap(uint16be));
    extensions.push(tlsBytes(uint16be(EXT_SIGNATURE_ALGORITHMS), uint16be(signatureBytes.length + 2), uint16be(signatureBytes.length), signatureBytes));
    const protocols = Array.isArray(alpn) ? alpn.filter(Boolean) : alpn ? [alpn] : [];
    if (protocols.length) {
        const alpnBytes = concatBytes(...protocols.map((protocol) => {
            const protocolBytes = textEncoder.encode(protocol);
            return tlsBytes(protocolBytes.length, protocolBytes);
        }));
        extensions.push(tlsBytes(uint16be(EXT_APPLICATION_LAYER_PROTOCOL_NEGOTIATION), uint16be(alpnBytes.length + 2), uint16be(alpnBytes.length), alpnBytes));
    }
    if (enableTls13 && keyShares) {
        let keyShareBytes;
        extensions.push(enableTls12
            ? tlsBytes(uint16be(EXT_SUPPORTED_VERSIONS), 0, 5, 4, 3, 4, 3, 3)
            : tlsBytes(uint16be(EXT_SUPPORTED_VERSIONS), 0, 3, 2, 3, 4));
        extensions.push(tlsBytes(uint16be(EXT_PSK_KEY_EXCHANGE_MODES), 0, 2, 1, 1));
        if (keyShares.x25519 && keyShares.p256) {
            keyShareBytes = concatBytes(
                tlsBytes(0, 29, uint16be(keyShares.x25519.length), keyShares.x25519),
                tlsBytes(0, 23, uint16be(keyShares.p256.length), keyShares.p256),
            );
        } else if (keyShares.x25519) {
            keyShareBytes = tlsBytes(0, 29, uint16be(keyShares.x25519.length), keyShares.x25519);
        } else if (keyShares.p256) {
            keyShareBytes = tlsBytes(0, 23, uint16be(keyShares.p256.length), keyShares.p256);
        } else {
            if (!(keyShares instanceof Uint8Array)) throw new Error("Invalid keyShares");
            keyShareBytes = tlsBytes(0, 23, uint16be(keyShares.length), keyShares);
        }
        extensions.push(tlsBytes(uint16be(EXT_KEY_SHARE), uint16be(keyShareBytes.length + 2), uint16be(keyShareBytes.length), keyShareBytes));
    }
    const extensionsBytes = concatBytes(...extensions);
    return buildHandshakeMessage(
        HANDSHAKE_TYPE_CLIENT_HELLO,
        tlsBytes(
            uint16be(TLS_VERSION_12),
            clientRandom,
            0,
            uint16be(cipherBytes.length),
            cipherBytes,
            1,
            0,
            uint16be(extensionsBytes.length),
            extensionsBytes,
        ),
    );
}

/** 64 位大端序列号字节。 */
const uint64be = (sequenceNumber) => {
    const bytes = new Uint8Array(8);
    new DataView(bytes.buffer).setBigUint64(0, sequenceNumber, false);
    return bytes;
};

/** 把序列号异或进 IV 末尾 8 字节（TLS 1.3 nonce）。 */
const xorSequenceIntoIv = (initializationVector, sequenceNumber) => {
    const nonce = initializationVector.slice();
    const sequenceBytes = uint64be(sequenceNumber);
    for (let index = 0; index < 8; index += 1) {
        nonce[nonce.length - 8 + index] ^= sequenceBytes[index];
    }
    return nonce;
};

/** 由流量密钥派生 key / iv。 */
const deriveTrafficKeys = (hash, secret, keyLen, ivLen) => Promise.all([
    hkdfExpandLabel(hash, secret, "key", EMPTY_BYTES, keyLen),
    hkdfExpandLabel(hash, secret, "iv", EMPTY_BYTES, ivLen),
]);

/**
 * 极简 TLS 客户端（TLS 1.3 / 1.2）。socket 需提供 readable / writable / close。
 * options: {serverName, tls13, tls12, alpn, allowChacha, timeout, insecure}
 * 证书处理：acceptCertificate 只检查非空并记录，不校验证书链；insecure 仅标记调用方意图。
 */
class TlsClient {
    constructor(socket, options = {}) {
        this.socket = socket;
        this.serverName = options.serverName || "";
        this.supportTls13 = options.tls13 !== false;
        this.supportTls12 = options.tls12 !== false;
        if (!this.supportTls13 && !this.supportTls12) throw new Error("At least one TLS version must be enabled");
        this.alpnProtocols = Array.isArray(options.alpn) ? options.alpn : options.alpn ? [options.alpn] : null;
        this.allowChacha = options.allowChacha !== false;
        this.timeout = options.timeout ?? 30000;
        this.insecure = options.insecure === true;
        this.clientRandom = randomBytes(32);
        this.serverRandom = null;
        this.handshakeChunks = [];
        this.handshakeComplete = false;
        this.negotiatedAlpn = null;
        this.cipherSuite = null;
        this.cipherConfig = null;
        this.isTls13 = false;
        this.masterSecret = null;
        this.handshakeSecret = null;
        this.clientWriteKey = null;
        this.serverWriteKey = null;
        this.clientWriteIv = null;
        this.serverWriteIv = null;
        this.clientHandshakeKey = null;
        this.serverHandshakeKey = null;
        this.clientHandshakeIv = null;
        this.serverHandshakeIv = null;
        this.clientAppKey = null;
        this.serverAppKey = null;
        this.clientAppIv = null;
        this.serverAppIv = null;
        this.clientWriteCryptoKey = null;
        this.serverWriteCryptoKey = null;
        this.clientHandshakeCryptoKey = null;
        this.serverHandshakeCryptoKey = null;
        this.clientAppCryptoKey = null;
        this.serverAppCryptoKey = null;
        this.clientSeqNum = 0n;
        this.serverSeqNum = 0n;
        this.recordParser = new TlsRecordParser();
        this.handshakeParser = new TlsHandshakeParser();
        this.keyPairs = new Map();
        this.ecdhKeyPair = null;
        this.sawCert = false;
    }

    recordHandshake(chunk) {
        this.handshakeChunks.push(chunk);
    }

    transcript() {
        return this.handshakeChunks.length === 1 ? this.handshakeChunks[0] : concatBytes(...this.handshakeChunks);
    }

    getCipherConfig(cipherSuite) {
        return CIPHER_SUITES_BY_ID.get(cipherSuite) || null;
    }

    async readChunk(reader) {
        if (!this.timeout) return reader.read();
        let timer = null;
        try {
            return await Promise.race([
                reader.read(),
                new Promise((_, reject) => {
                    timer = setTimeout(() => reject(new Error("TLS read timeout")), this.timeout);
                }),
            ]);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    async readRecordsUntil(reader, predicate, closedError) {
        while (true) {
            let record;
            while ((record = this.recordParser.next())) {
                if (await predicate(record)) return;
            }
            const { value, done } = await this.readChunk(reader);
            if (done) throw new Error(closedError);
            this.recordParser.feed(value);
        }
    }

    async readHandshakeUntil(reader, predicate, closedError) {
        let message;
        while ((message = this.handshakeParser.next())) {
            if (await predicate(message)) return;
        }
        return this.readRecordsUntil(reader, async (record) => {
            if (record.type === CONTENT_TYPE_ALERT) {
                if (shouldIgnoreTlsAlert(record.fragment)) return;
                throw new Error(`TLS Alert: ${record.fragment[1]}`);
            }
            if (record.type === CONTENT_TYPE_HANDSHAKE) {
                this.handshakeParser.feed(record.fragment);
                let inner;
                while ((inner = this.handshakeParser.next())) {
                    if (await predicate(inner)) return 1;
                }
            }
        }, closedError);
    }

    /**
     * 接收并“接受”证书：只检查非空并记录 sawCert，不校验证书链。
     * 本实现始终不校验证书链（与 demo 行为一致）；this.insecure 仅反映调用方意图。
     */
    async acceptCertificate(certificate) {
        if (!certificate || !certificate.length) throw new Error("Empty certificate");
        this.sawCert = true;
    }

    async handshake() {
        const [p256Share, x25519Share] = await Promise.all([
            generateKeyShare("P-256"),
            generateKeyShare("X25519"),
        ]);
        this.keyPairs = new Map([[23, p256Share], [29, x25519Share]]);
        this.ecdhKeyPair = p256Share.keyPair;
        const reader = this.socket.readable.getReader();
        const writer = this.socket.writable.getWriter();
        try {
            const clientHello = buildClientHello(
                this.clientRandom,
                this.serverName,
                { x25519: x25519Share.publicKeyRaw, p256: p256Share.publicKeyRaw },
                {
                    tls13: this.supportTls13,
                    tls12: this.supportTls12,
                    alpn: this.alpnProtocols,
                    chacha: this.allowChacha,
                },
            );
            this.recordHandshake(clientHello);
            await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, clientHello, TLS_VERSION_10));
            const serverHello = await this.receiveServerHello(reader);
            if (serverHello.isHRR) throw new Error("HelloRetryRequest is not supported by TLSClientMini");
            if (serverHello.keyShare?.group && this.keyPairs.has(serverHello.keyShare.group)) {
                const selectedKeyPair = this.keyPairs.get(serverHello.keyShare.group);
                this.ecdhKeyPair = selectedKeyPair.keyPair;
            }
            if (serverHello.isTls13) await this.handshakeTls13(reader, writer, serverHello);
            else await this.handshakeTls12(reader, writer);
            this.handshakeComplete = true;
        } finally {
            reader.releaseLock();
            writer.releaseLock();
        }
    }

    async receiveServerHello(reader) {
        while (true) {
            const { value, done } = await this.readChunk(reader);
            if (done) throw new Error("Connection closed waiting for ServerHello");
            this.recordParser.feed(value);
            let record;
            while ((record = this.recordParser.next())) {
                if (record.type === CONTENT_TYPE_ALERT) {
                    if (shouldIgnoreTlsAlert(record.fragment)) continue;
                    throw new Error(`TLS Alert: level=${record.fragment[0]}, desc=${record.fragment[1]}`);
                }
                if (record.type !== CONTENT_TYPE_HANDSHAKE) continue;
                this.handshakeParser.feed(record.fragment);
                let message;
                while ((message = this.handshakeParser.next())) {
                    if (message.type !== HANDSHAKE_TYPE_SERVER_HELLO) continue;
                    this.recordHandshake(message.raw);
                    const serverHello = parseServerHello(message.body);
                    this.serverRandom = serverHello.serverRandom;
                    this.cipherSuite = serverHello.cipherSuite;
                    this.cipherConfig = this.getCipherConfig(serverHello.cipherSuite);
                    this.isTls13 = serverHello.isTls13;
                    this.negotiatedAlpn = serverHello.alpn || null;
                    if (!this.cipherConfig) throw new Error(`Unsupported cipher suite: 0x${serverHello.cipherSuite.toString(16)}`);
                    return serverHello;
                }
            }
        }
    }

    async handshakeTls12(reader, writer) {
        /** @type {{ namedCurve: number, serverPublicKey: Uint8Array } | null} */
        let serverKeyExchange = null;
        let clientCertRequested = false;
        await this.readHandshakeUntil(reader, async (message) => {
            switch (message.type) {
                case HANDSHAKE_TYPE_CERTIFICATE: {
                    this.recordHandshake(message.raw);
                    const certificate = extractLeafCertificate(message.body, 1);
                    if (!certificate) throw new Error("Missing TLS 1.2 certificate");
                    await this.acceptCertificate(certificate);
                    break;
                }
                case HANDSHAKE_TYPE_SERVER_KEY_EXCHANGE:
                    this.recordHandshake(message.raw);
                    serverKeyExchange = parseServerKeyExchange(message.body);
                    break;
                case HANDSHAKE_TYPE_SERVER_HELLO_DONE:
                    this.recordHandshake(message.raw);
                    return 1;
                case HANDSHAKE_TYPE_CERTIFICATE_REQUEST:
                    this.recordHandshake(message.raw);
                    clientCertRequested = true;
                    break;
                default:
                    this.recordHandshake(message.raw);
            }
            return undefined;
        }, "Connection closed during TLS 1.2 handshake");
        if (!this.sawCert) throw new Error("Missing TLS 1.2 leaf certificate");
        const serverKeyExchangeData = /** @type {{ namedCurve: number, serverPublicKey: Uint8Array } | null} */ (serverKeyExchange);
        if (!serverKeyExchangeData) throw new Error("Missing TLS 1.2 ServerKeyExchange");
        const curveName = GROUPS_BY_ID.get(serverKeyExchangeData.namedCurve);
        if (!curveName) throw new Error(`Unsupported named curve: 0x${serverKeyExchangeData.namedCurve.toString(16)}`);
        const keyShare = this.keyPairs.get(serverKeyExchangeData.namedCurve);
        if (!keyShare) throw new Error(`Missing key pair for curve: 0x${serverKeyExchangeData.namedCurve.toString(16)}`);
        const preMasterSecret = await deriveSharedSecret(keyShare.keyPair.privateKey, serverKeyExchangeData.serverPublicKey, curveName);
        const clientKeyExchange = buildHandshakeMessage(
            HANDSHAKE_TYPE_CLIENT_KEY_EXCHANGE,
            tlsBytes(keyShare.publicKeyRaw.length, keyShare.publicKeyRaw),
        );
        if (clientCertRequested) {
            const emptyCertificate = buildHandshakeMessage(HANDSHAKE_TYPE_CERTIFICATE, tlsBytes(0, 0, 0));
            this.recordHandshake(emptyCertificate);
            await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, emptyCertificate));
        }
        this.recordHandshake(clientKeyExchange);
        const hashName = this.cipherConfig.hash;
        this.masterSecret = await tls12Prf(preMasterSecret, "master secret", concatBytes(this.clientRandom, this.serverRandom), 48, hashName);
        const keyLen = this.cipherConfig.keyLen;
        const ivLen = this.cipherConfig.ivLen;
        const keyBlock = await tls12Prf(
            this.masterSecret,
            "key expansion",
            concatBytes(this.serverRandom, this.clientRandom),
            2 * keyLen + 2 * ivLen,
            hashName,
        );
        this.clientWriteKey = keyBlock.slice(0, keyLen);
        this.serverWriteKey = keyBlock.slice(keyLen, 2 * keyLen);
        this.clientWriteIv = keyBlock.slice(2 * keyLen, 2 * keyLen + ivLen);
        this.serverWriteIv = keyBlock.slice(2 * keyLen + ivLen, 2 * keyLen + 2 * ivLen);
        if (!this.cipherConfig.chacha) {
            [this.clientWriteCryptoKey, this.serverWriteCryptoKey] = await Promise.all([
                importAesGcmKey(this.clientWriteKey, ["encrypt"]),
                importAesGcmKey(this.serverWriteKey, ["decrypt"]),
            ]);
        }
        await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, clientKeyExchange));
        await writer.write(buildTlsRecord(CONTENT_TYPE_CHANGE_CIPHER_SPEC, tlsBytes(1)));
        const clientVerifyData = await tls12Prf(this.masterSecret, "client finished", await digestBytes(hashName, this.transcript()), 12, hashName);
        const finishedMessage = buildHandshakeMessage(HANDSHAKE_TYPE_FINISHED, clientVerifyData);
        this.recordHandshake(finishedMessage);
        await writer.write(buildTlsRecord(CONTENT_TYPE_HANDSHAKE, await this.encryptTls12(finishedMessage, CONTENT_TYPE_HANDSHAKE)));
        let sawChangeCipherSpec = false;
        await this.readRecordsUntil(reader, async (record) => {
            if (record.type === CONTENT_TYPE_ALERT) {
                if (shouldIgnoreTlsAlert(record.fragment)) return;
                throw new Error(`TLS Alert: ${record.fragment[1]}`);
            }
            if (record.type === CONTENT_TYPE_CHANGE_CIPHER_SPEC) {
                sawChangeCipherSpec = true;
                return;
            }
            if (record.type !== CONTENT_TYPE_HANDSHAKE || !sawChangeCipherSpec) return;
            const decrypted = await this.decryptTls12(record.fragment, CONTENT_TYPE_HANDSHAKE);
            if (decrypted[0] !== HANDSHAKE_TYPE_FINISHED) return;
            const verifyLength = readUint24(decrypted, 1);
            const verifyData = decrypted.slice(4, 4 + verifyLength);
            const expectedVerifyData = await tls12Prf(this.masterSecret, "server finished", await digestBytes(hashName, this.transcript()), 12, hashName);
            if (!constantTimeEqual(verifyData, expectedVerifyData)) throw new Error("TLS 1.2 server Finished verify failed");
            return 1;
        }, "Connection closed waiting for TLS 1.2 Finished");
    }

    async handshakeTls13(reader, writer, serverHello) {
        const groupName = GROUPS_BY_ID.get(serverHello.keyShare?.group);
        if (!groupName || !serverHello.keyShare?.key?.length) throw new Error("Missing TLS 1.3 key_share");
        const hashName = this.cipherConfig.hash;
        const hashLen = hashByteLength(hashName);
        const keyLen = this.cipherConfig.keyLen;
        const ivLen = this.cipherConfig.ivLen;
        const sharedSecret = await deriveSharedSecret(this.ecdhKeyPair.privateKey, serverHello.keyShare.key, groupName);
        const earlySecret = await hkdfExtract(hashName, null, new Uint8Array(hashLen));
        const derivedSecret = await hkdfExpandLabel(hashName, earlySecret, "derived", await digestBytes(hashName, EMPTY_BYTES), hashLen);
        this.handshakeSecret = await hkdfExtract(hashName, derivedSecret, sharedSecret);
        const transcriptHash = await digestBytes(hashName, this.transcript());
        const clientHandshakeTrafficSecret = await hkdfExpandLabel(hashName, this.handshakeSecret, "c hs traffic", transcriptHash, hashLen);
        const serverHandshakeTrafficSecret = await hkdfExpandLabel(hashName, this.handshakeSecret, "s hs traffic", transcriptHash, hashLen);
        [this.clientHandshakeKey, this.clientHandshakeIv] = await deriveTrafficKeys(hashName, clientHandshakeTrafficSecret, keyLen, ivLen);
        [this.serverHandshakeKey, this.serverHandshakeIv] = await deriveTrafficKeys(hashName, serverHandshakeTrafficSecret, keyLen, ivLen);
        if (!this.cipherConfig.chacha) {
            [this.clientHandshakeCryptoKey, this.serverHandshakeCryptoKey] = await Promise.all([
                importAesGcmKey(this.clientHandshakeKey, ["encrypt"]),
                importAesGcmKey(this.serverHandshakeKey, ["decrypt"]),
            ]);
        }
        const serverFinishedKey = await hkdfExpandLabel(hashName, serverHandshakeTrafficSecret, "finished", EMPTY_BYTES, hashLen);
        let serverFinishedReceived = false;
        let clientCertRequested = false;
        const handleHandshakeMessage = async (message) => {
            switch (message.type) {
                case HANDSHAKE_TYPE_ENCRYPTED_EXTENSIONS: {
                    const encryptedExtensions = parseEncryptedExtensions(message.body);
                    if (encryptedExtensions.alpn) this.negotiatedAlpn = encryptedExtensions.alpn;
                    this.recordHandshake(message.raw);
                    break;
                }
                case HANDSHAKE_TYPE_CERTIFICATE: {
                    const certificate = extractLeafCertificate(message.body);
                    if (!certificate) throw new Error("Missing TLS 1.3 certificate");
                    await this.acceptCertificate(certificate);
                    this.recordHandshake(message.raw);
                    break;
                }
                case HANDSHAKE_TYPE_CERTIFICATE_REQUEST:
                    this.recordHandshake(message.raw);
                    clientCertRequested = true;
                    break;
                case HANDSHAKE_TYPE_CERTIFICATE_VERIFY:
                    this.recordHandshake(message.raw);
                    break;
                case HANDSHAKE_TYPE_FINISHED: {
                    const expectedVerifyData = await hmac(hashName, serverFinishedKey, await digestBytes(hashName, this.transcript()));
                    if (!constantTimeEqual(expectedVerifyData, message.body)) throw new Error("TLS 1.3 server Finished verify failed");
                    this.recordHandshake(message.raw);
                    serverFinishedReceived = true;
                    break;
                }
                default:
                    this.recordHandshake(message.raw);
            }
        };
        await this.readRecordsUntil(reader, async (record) => {
            if (record.type === CONTENT_TYPE_CHANGE_CIPHER_SPEC || record.type === CONTENT_TYPE_HANDSHAKE) return;
            if (record.type === CONTENT_TYPE_ALERT) {
                if (shouldIgnoreTlsAlert(record.fragment)) return;
                throw new Error(`TLS Alert: ${record.fragment[1]}`);
            }
            if (record.type !== CONTENT_TYPE_APPLICATION_DATA) return;
            const decrypted = await this.decryptTls13Handshake(record.fragment);
            const innerType = decrypted[decrypted.length - 1];
            const plaintext = decrypted.slice(0, -1);
            if (innerType === CONTENT_TYPE_HANDSHAKE) {
                this.handshakeParser.feed(plaintext);
                let message;
                while ((message = this.handshakeParser.next())) {
                    await handleHandshakeMessage(message);
                    if (serverFinishedReceived) return 1;
                }
            }
        }, "Connection closed during TLS 1.3 handshake");
        const applicationTranscriptHash = await digestBytes(hashName, this.transcript());
        const masterDerivedSecret = await hkdfExpandLabel(hashName, this.handshakeSecret, "derived", await digestBytes(hashName, EMPTY_BYTES), hashLen);
        const masterSecret = await hkdfExtract(hashName, masterDerivedSecret, new Uint8Array(hashLen));
        const clientAppTrafficSecret = await hkdfExpandLabel(hashName, masterSecret, "c ap traffic", applicationTranscriptHash, hashLen);
        const serverAppTrafficSecret = await hkdfExpandLabel(hashName, masterSecret, "s ap traffic", applicationTranscriptHash, hashLen);
        [this.clientAppKey, this.clientAppIv] = await deriveTrafficKeys(hashName, clientAppTrafficSecret, keyLen, ivLen);
        [this.serverAppKey, this.serverAppIv] = await deriveTrafficKeys(hashName, serverAppTrafficSecret, keyLen, ivLen);
        if (!this.cipherConfig.chacha) {
            [this.clientAppCryptoKey, this.serverAppCryptoKey] = await Promise.all([
                importAesGcmKey(this.clientAppKey, ["encrypt"]),
                importAesGcmKey(this.serverAppKey, ["decrypt"]),
            ]);
        }
        let clientFlightHandshake = EMPTY_BYTES;
        if (clientCertRequested) {
            clientFlightHandshake = buildHandshakeMessage(HANDSHAKE_TYPE_CERTIFICATE, tlsBytes(0, 0, 0, 0));
            this.recordHandshake(clientFlightHandshake);
        }
        const clientFinishedKey = await hkdfExpandLabel(hashName, clientHandshakeTrafficSecret, "finished", EMPTY_BYTES, hashLen);
        const clientFinishedVerifyData = await hmac(hashName, clientFinishedKey, await digestBytes(hashName, this.transcript()));
        const clientFinishedMessage = buildHandshakeMessage(HANDSHAKE_TYPE_FINISHED, clientFinishedVerifyData);
        this.recordHandshake(clientFinishedMessage);
        const encryptedFlight = await this.encryptTls13Handshake(concatBytes(clientFlightHandshake, clientFinishedMessage, [CONTENT_TYPE_HANDSHAKE]));
        await writer.write(buildTlsRecord(CONTENT_TYPE_APPLICATION_DATA, encryptedFlight));
        this.clientSeqNum = 0n;
        this.serverSeqNum = 0n;
    }

    async encryptTls12(plaintext, contentType) {
        const sequenceNumber = this.clientSeqNum;
        this.clientSeqNum += 1n;
        const sequenceBytes = uint64be(sequenceNumber);
        const additionalData = concatBytes(sequenceBytes, [contentType], uint16be(TLS_VERSION_12), uint16be(plaintext.length));
        if (this.cipherConfig.chacha) {
            const nonce = xorSequenceIntoIv(this.clientWriteIv, sequenceNumber);
            return chacha20Poly1305Encrypt(this.clientWriteKey, nonce, plaintext, additionalData);
        }
        const explicitNonce = randomBytes(8);
        if (!this.clientWriteCryptoKey) this.clientWriteCryptoKey = await importAesGcmKey(this.clientWriteKey, ["encrypt"]);
        return concatBytes(
            explicitNonce,
            await aesGcmEncryptWithKey(this.clientWriteCryptoKey, concatBytes(this.clientWriteIv, explicitNonce), plaintext, additionalData),
        );
    }

    async decryptTls12(ciphertext, contentType) {
        const sequenceNumber = this.serverSeqNum;
        this.serverSeqNum += 1n;
        const sequenceBytes = uint64be(sequenceNumber);
        if (this.cipherConfig.chacha) {
            const nonce = xorSequenceIntoIv(this.serverWriteIv, sequenceNumber);
            return chacha20Poly1305Decrypt(
                this.serverWriteKey,
                nonce,
                ciphertext,
                concatBytes(sequenceBytes, [contentType], uint16be(TLS_VERSION_12), uint16be(ciphertext.length - 16)),
            );
        }
        const explicitNonce = ciphertext.subarray(0, 8);
        const encryptedData = ciphertext.subarray(8);
        if (!this.serverWriteCryptoKey) this.serverWriteCryptoKey = await importAesGcmKey(this.serverWriteKey, ["decrypt"]);
        return aesGcmDecryptWithKey(
            this.serverWriteCryptoKey,
            concatBytes(this.serverWriteIv, explicitNonce),
            encryptedData,
            concatBytes(sequenceBytes, [contentType], uint16be(TLS_VERSION_12), uint16be(encryptedData.length - 16)),
        );
    }

    async encryptTls13Handshake(plaintext) {
        const sequenceNumber = this.clientSeqNum;
        this.clientSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.clientHandshakeIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(plaintext.length + 16));
        if (this.cipherConfig.chacha) return chacha20Poly1305Encrypt(this.clientHandshakeKey, nonce, plaintext, additionalData);
        if (!this.clientHandshakeCryptoKey) this.clientHandshakeCryptoKey = await importAesGcmKey(this.clientHandshakeKey, ["encrypt"]);
        return aesGcmEncryptWithKey(this.clientHandshakeCryptoKey, nonce, plaintext, additionalData);
    }

    async decryptTls13Handshake(ciphertext) {
        const sequenceNumber = this.serverSeqNum;
        this.serverSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.serverHandshakeIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(ciphertext.length));
        let decrypted;
        if (this.cipherConfig.chacha) {
            decrypted = await chacha20Poly1305Decrypt(this.serverHandshakeKey, nonce, ciphertext, additionalData);
        } else {
            if (!this.serverHandshakeCryptoKey) {
                this.serverHandshakeCryptoKey = await importAesGcmKey(this.serverHandshakeKey, ["decrypt"]);
            }
            decrypted = await aesGcmDecryptWithKey(this.serverHandshakeCryptoKey, nonce, ciphertext, additionalData);
        }
        let innerTypeIndex = decrypted.length - 1;
        while (innerTypeIndex >= 0 && !decrypted[innerTypeIndex]) innerTypeIndex -= 1;
        return innerTypeIndex < 0 ? EMPTY_BYTES : decrypted.slice(0, innerTypeIndex + 1);
    }

    async encryptTls13(data) {
        const plaintext = concatBytes(data, [CONTENT_TYPE_APPLICATION_DATA]);
        const sequenceNumber = this.clientSeqNum;
        this.clientSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.clientAppIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(plaintext.length + 16));
        if (this.cipherConfig.chacha) return chacha20Poly1305Encrypt(this.clientAppKey, nonce, plaintext, additionalData);
        if (!this.clientAppCryptoKey) this.clientAppCryptoKey = await importAesGcmKey(this.clientAppKey, ["encrypt"]);
        return aesGcmEncryptWithKey(this.clientAppCryptoKey, nonce, plaintext, additionalData);
    }

    async decryptTls13(ciphertext) {
        const sequenceNumber = this.serverSeqNum;
        this.serverSeqNum += 1n;
        const nonce = xorSequenceIntoIv(this.serverAppIv, sequenceNumber);
        const additionalData = tlsBytes(CONTENT_TYPE_APPLICATION_DATA, 3, 3, uint16be(ciphertext.length));
        let plaintext;
        if (this.cipherConfig.chacha) {
            plaintext = await chacha20Poly1305Decrypt(this.serverAppKey, nonce, ciphertext, additionalData);
        } else {
            if (!this.serverAppCryptoKey) this.serverAppCryptoKey = await importAesGcmKey(this.serverAppKey, ["decrypt"]);
            plaintext = await aesGcmDecryptWithKey(this.serverAppCryptoKey, nonce, ciphertext, additionalData);
        }
        let innerTypeIndex = plaintext.length - 1;
        while (innerTypeIndex >= 0 && !plaintext[innerTypeIndex]) innerTypeIndex -= 1;
        if (innerTypeIndex < 0) return { data: EMPTY_BYTES, type: 0 };
        return { data: plaintext.slice(0, innerTypeIndex), type: plaintext[innerTypeIndex] };
    }

    async write(data) {
        if (!this.handshakeComplete) throw new Error("Handshake not complete");
        const plaintext = toUint8Array(data);
        if (!plaintext.byteLength) return;
        const writer = this.socket.writable.getWriter();
        try {
            const records = [];
            for (let offset = 0; offset < plaintext.byteLength; offset += TLS_MAX_PLAINTEXT_FRAGMENT) {
                const chunk = plaintext.subarray(offset, Math.min(offset + TLS_MAX_PLAINTEXT_FRAGMENT, plaintext.byteLength));
                const encrypted = this.isTls13
                    ? await this.encryptTls13(chunk)
                    : await this.encryptTls12(chunk, CONTENT_TYPE_APPLICATION_DATA);
                records.push(buildTlsRecord(CONTENT_TYPE_APPLICATION_DATA, encrypted));
            }
            await writer.write(records.length === 1 ? records[0] : concatBytes(...records));
        } finally {
            writer.releaseLock();
        }
    }

    async read() {
        while (true) {
            let record;
            while ((record = this.recordParser.next())) {
                if (record.type === CONTENT_TYPE_ALERT) {
                    if (record.fragment[1] === ALERT_CLOSE_NOTIFY) return null;
                    throw new Error(`TLS Alert: ${record.fragment[1]}`);
                }
                if (record.type !== CONTENT_TYPE_APPLICATION_DATA) continue;
                if (!this.isTls13) return this.decryptTls12(record.fragment, CONTENT_TYPE_APPLICATION_DATA);
                const { data, type } = await this.decryptTls13(record.fragment);
                if (type === CONTENT_TYPE_APPLICATION_DATA) return data;
                if (type === CONTENT_TYPE_ALERT) {
                    if (data[1] === ALERT_CLOSE_NOTIFY) return null;
                    throw new Error(`TLS Alert: ${data[1]}`);
                }
                if (type !== CONTENT_TYPE_HANDSHAKE) continue;
                this.handshakeParser.feed(data);
                let message;
                while ((message = this.handshakeParser.next())) {
                    if (message.type !== HANDSHAKE_TYPE_NEW_SESSION_TICKET && message.type === HANDSHAKE_TYPE_KEY_UPDATE) {
                        throw new Error("TLS 1.3 KeyUpdate is not supported by TLSClientMini");
                    }
                }
            }
            const reader = this.socket.readable.getReader();
            try {
                const { value, done } = await this.readChunk(reader);
                if (done) return null;
                this.recordParser.feed(value);
            } finally {
                reader.releaseLock();
            }
        }
    }

    close() {
        this.socket.close();
    }
}

/* ============================================================================
 * 14. 路由总入口
 * ========================================================================== */

/* ==== ONBOARDING_START ==== */
/* 首次部署引导（由 scripts/apply-onboarding.mjs 注入，勿在 _worker.js 里手改）
 *
 * 首次部署（未配置 env.ADMIN，且 KV 里没有 auth:admin:v1）时，访问 / 或 /setup
 * 显示引导页：设置管理员账号、密码与后台入口路径（可随机生成）。
 * 配置写入 KV：auth:admin:v1 = { v:1, user, salt, secret, path, createdAt }
 *   secret = SHA-256(salt + ":" + password + ":warp-admin-v1") 的十六进制（不存明文密码）
 * 之后以 secret 作为 env.ADMIN 的有效值（Object.create 包装，不改原 env 对象），
 * 原有鉴权 / 会话 / 订阅 token 推导全部沿用原逻辑。
 * 已通过环境变量 ADMIN 配置的旧部署保持原样（KV 引导配置优先于 env.ADMIN）。
 * 初始化完成后 / 与 /setup 由原有路由返回 404，只保留隐藏入口路径可进入后台。
 */
const KV_ONBOARDING_ADMIN = "auth:admin:v1";
const ONBOARDING_PATH_PREFIX = "warp-panel-";
const ONBOARDING_RESERVED_PATHS = new Set(["sub", "stats", "admin", "api", "setup", "index.html", "favicon.ico", "robots.txt"]);

async function readOnboardingConfig(env) {
    if (!env || !env.KV) return null;
    const cfg = await kvJson(env, KV_ONBOARDING_ADMIN);
    if (!cfg || typeof cfg !== "object") return null;
    if (typeof cfg.user !== "string" || !cfg.user) return null;
    if (typeof cfg.secret !== "string" || !cfg.secret) return null;
    if (typeof cfg.salt !== "string" || !cfg.salt) return null;
    if (typeof cfg.path !== "string" || !cfg.path) return null;
    return cfg;
}

/** 以引导配置包装 env：ADMIN=secret、ADMIN_USER、ADMIN_SALT、ADMIN_PATH，其余属性经原型链透传。 */
function withOnboardingAdmin(env, cfg) {
    if (!cfg) return env;
    const wrapped = Object.create(env);
    const props = { ADMIN: cfg.secret, ADMIN_USER: cfg.user, ADMIN_SALT: cfg.salt, ADMIN_PATH: cfg.path };
    for (const key of Object.keys(props)) {
        Object.defineProperty(wrapped, key, { value: props[key], enumerable: true, configurable: true, writable: true });
    }
    return wrapped;
}

function onboardingHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
    return out;
}

function onboardingRandomHex(byteLen) {
    const buf = new Uint8Array(byteLen);
    crypto.getRandomValues(buf);
    return onboardingHex(buf);
}

async function onboardingHashPassword(password, salt) {
    const data = te.encode(String(salt) + ":" + String(password) + ":warp-admin-v1");
    const digest = await crypto.subtle.digest("SHA-256", data);
    return onboardingHex(new Uint8Array(digest));
}

/** 登录时的口令换算：引导配置（有 salt）走加盐哈希 + 账号校验；旧 env.ADMIN 部署原样返回明文口令。 */
async function onboardingLoginSecret(env, username, password) {
    if (env && typeof env.ADMIN_SALT === "string" && env.ADMIN_SALT) {
        const expectUser = typeof env.ADMIN_USER === "string" ? env.ADMIN_USER : "";
        const okUser = expectUser ? safeEqual(String(username || "").trim(), expectUser) : true;
        if (!okUser || !password) return { okUser: false, secret: "" };
        const secret = await onboardingHashPassword(password, env.ADMIN_SALT);
        return { okUser: true, secret };
    }
    return { okUser: true, secret: password };
}

function onboardingNormalizePath(raw) {
    return String(raw === null || raw === undefined ? "" : raw).trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

function onboardingValidateUser(user) {
    if (!user) return "请填写管理员账号";
    if (user.length < 2 || user.length > 32) return "管理员账号长度需为 2–32 个字符";
    if (/\s/.test(user)) return "管理员账号不能包含空白字符";
    return "";
}

function onboardingValidatePassword(password) {
    if (!password || password.length < 8) return "密码至少 8 个字符";
    if (password.length > 128) return "密码不能超过 128 个字符";
    return "";
}

function onboardingValidatePath(p) {
    if (!p) return "请填写后台入口路径";
    if (p.length < 4 || p.length > 64) return "入口路径长度需为 4–64 个字符";
    if (!/^[A-Za-z0-9._~-]+$/.test(p)) return "入口路径只能包含字母、数字和 - _ . ~";
    if (ONBOARDING_RESERVED_PATHS.has(p.toLowerCase())) return "该入口路径为系统保留，请更换";
    return "";
}

function onboardingEscapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function onboardingPageHtml(initialPath, origin, kvMissing) {
    const safePath = onboardingEscapeHtml(initialPath || "");
    const safeOrigin = onboardingEscapeHtml(origin || "");
    const kvNote = kvMissing
        ? '<div class="note danger">当前 Worker 未绑定 KV 命名空间（变量名 <code>KV</code>），请先在 Cloudflare 控制台绑定后刷新本页。</div>'
        : "";
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="robots" content="noindex,nofollow">
<title>初始化 · 管理员引导</title>
<style>
:root{color-scheme:light dark;--bg:#f1ede4;--card:#fffdf8;--ink:#151a20;--muted:#535e68;--line:#e4dccd;--accent:#bf4515;--on-accent:#fffaf5;--danger:#b3261e;--ok:#1f6f43;--ok-bg:rgba(31,111,67,.10);--err-bg:rgba(179,38,30,.09);--code-bg:#f8f3e9}
@media (prefers-color-scheme: dark){:root{--bg:#0b0f14;--card:#11171e;--ink:#eef3f6;--muted:#9aa8b5;--line:rgba(255,255,255,.10);--accent:#ff7f4d;--on-accent:#1d0c05;--danger:#ff7b72;--ok:#6fd39a;--ok-bg:rgba(111,211,154,.12);--err-bg:rgba(255,123,114,.12);--code-bg:#161e27}}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:var(--bg);color:var(--ink);font-family:"Inter","SF Pro Text",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.6;-webkit-font-smoothing:antialiased}
.wrap{width:100%;max-width:460px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:28px 24px;box-shadow:0 28px 70px -40px rgba(52,34,12,.42)}
.eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:var(--accent);font-weight:700}
h1{margin:6px 0 8px;font-size:22px;line-height:1.3}
.lede{margin:0 0 18px;color:var(--muted);font-size:13px}
.note{border-radius:10px;padding:10px 12px;margin:0 0 14px;font-size:13px}
.note.danger{background:var(--err-bg);color:var(--danger)}
.field-label{display:block;margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--muted)}
input[type=text],input[type=password]{width:100%;height:42px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:transparent;color:var(--ink);font:inherit;font-size:14px;outline:none}
input[type=text]:focus,input[type=password]:focus{border-color:var(--accent);box-shadow:0 0 0 3px rgba(191,69,21,.15)}
.path-row{display:flex;align-items:center;gap:6px}
.path-prefix{color:var(--muted);font-family:ui-monospace,Consolas,monospace;font-size:15px}
.path-row input{flex:1;min-width:0;font-family:ui-monospace,Consolas,monospace}
.btn-ghost{flex:none;height:42px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:transparent;color:var(--ink);font:inherit;font-size:13px;cursor:pointer;white-space:nowrap}
.btn-ghost:hover{border-color:var(--accent);color:var(--accent)}
.hint{margin:8px 0 0;font-size:12px;color:var(--muted);word-break:break-all}
.hint code{font-family:ui-monospace,Consolas,monospace;background:var(--code-bg);padding:1px 5px;border-radius:5px;color:var(--ink)}
.form-error,.form-ok{border-radius:10px;padding:10px 12px;margin:14px 0 0;font-size:13px;word-break:break-all}
.form-error{background:var(--err-bg);color:var(--danger)}
.form-ok{background:var(--ok-bg);color:var(--ok)}
.btn-primary{width:100%;height:44px;margin-top:18px;border:0;border-radius:10px;background:var(--accent);color:var(--on-accent);font:inherit;font-size:14px;font-weight:700;cursor:pointer}
.btn-primary:disabled{opacity:.6;cursor:default}
</style>
</head>
<body>
<main class="wrap">
  <div class="eyebrow">First Run Setup</div>
  <h1>初始化你的 WARP 面板</h1>
  <p class="lede">首次部署需要设置管理员账号与后台入口路径。入口路径是之后进入管理后台的唯一地址，请妥善保存。</p>
  ${kvNote}
  <form id="setup-form" novalidate>
    <label class="field-label" for="setup-user">管理员账号</label>
    <input id="setup-user" name="username" type="text" autocomplete="username" maxlength="32" placeholder="2–32 个字符" required>

    <label class="field-label" for="setup-pass">管理员密码</label>
    <input id="setup-pass" name="password" type="password" autocomplete="new-password" maxlength="128" placeholder="至少 8 个字符" required>

    <label class="field-label" for="setup-pass2">确认密码</label>
    <input id="setup-pass2" name="password2" type="password" autocomplete="new-password" maxlength="128" placeholder="再次输入密码" required>

    <label class="field-label" for="setup-path">后台入口路径</label>
    <div class="path-row">
      <span class="path-prefix">/</span>
      <input id="setup-path" name="path" type="text" autocomplete="off" spellcheck="false" maxlength="64" value="${safePath}" placeholder="warp-panel-xxxxxxxx" required>
      <button type="button" id="setup-random" class="btn-ghost">随机生成</button>
    </div>
    <p class="hint">完整入口：<code id="entry-preview">${safeOrigin}/${safePath}</code></p>

    <div class="form-error" id="setup-error" role="alert" hidden></div>
    <div class="form-ok" id="setup-ok" role="status" hidden></div>

    <button class="btn-primary" id="setup-submit" type="submit">完成初始化</button>
  </form>
</main>
<script>
(function () {
  var form = document.getElementById("setup-form");
  if (!form) return;
  var user = document.getElementById("setup-user");
  var pass = document.getElementById("setup-pass");
  var pass2 = document.getElementById("setup-pass2");
  var pathInput = document.getElementById("setup-path");
  var preview = document.getElementById("entry-preview");
  var errBox = document.getElementById("setup-error");
  var okBox = document.getElementById("setup-ok");
  var btn = document.getElementById("setup-submit");
  var rand = document.getElementById("setup-random");
  var origin = location.origin;

  function randomPath() {
    var bytes = new Uint8Array(8);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    var hex = "";
    for (var j = 0; j < bytes.length; j++) hex += ("0" + bytes[j].toString(16)).slice(-2);
    return "warp-panel-" + hex;
  }
  function normPath(v) {
    return String(v || "").trim().replace(/^\\/+/, "").replace(/\\/+$/, "");
  }
  function updatePreview() {
    preview.textContent = origin + "/" + normPath(pathInput.value);
  }
  function showError(msg) {
    okBox.hidden = true;
    errBox.textContent = msg;
    errBox.hidden = false;
  }
  if (rand) rand.addEventListener("click", function () {
    pathInput.value = randomPath();
    updatePreview();
    errBox.hidden = true;
  });
  pathInput.addEventListener("input", updatePreview);
  updatePreview();

  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    if (btn.disabled) return;
    var u = user.value.trim();
    var p = pass.value;
    var p2 = pass2.value;
    var path = normPath(pathInput.value);
    if (!u) { showError("请填写管理员账号"); user.focus(); return; }
    if (p.length < 8) { showError("密码至少 8 个字符"); pass.focus(); return; }
    if (p !== p2) { showError("两次输入的密码不一致"); pass2.focus(); return; }
    if (!path) { showError("请填写后台入口路径"); pathInput.focus(); return; }
    errBox.hidden = true;
    btn.disabled = true;
    btn.textContent = "正在初始化…";
    fetch("/setup", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: u, password: p, path: path })
    }).then(function (res) {
      return res.json().catch(function () {
        return { ok: false, error: "响应解析失败（HTTP " + res.status + "）" };
      }).then(function (body) {
        return { status: res.status, body: body };
      });
    }).then(function (r) {
      if (r.status === 200 && r.body && r.body.ok) {
        okBox.textContent = "初始化完成，正在进入后台：" + r.body.entry;
        okBox.hidden = false;
        btn.textContent = "初始化完成";
        setTimeout(function () { location.replace(r.body.entry); }, 600);
        return;
      }
      btn.disabled = false;
      btn.textContent = "完成初始化";
      showError((r.body && r.body.error) || ("初始化失败（HTTP " + r.status + "）"));
    }).catch(function (e) {
      btn.disabled = false;
      btn.textContent = "完成初始化";
      showError("网络错误：" + (e && e.message ? e.message : e));
    });
  });
})();
</script>
</body>
</html>`;
}

async function handleOnboardingSetup(request, env, url, host, ua) {
    const existing = await readOnboardingConfig(env);
    if (existing) return text("Not Found", 404);
    let payload = {};
    try { payload = await request.json(); } catch { payload = {}; }
    const user = String(payload && typeof payload.username === "string" ? payload.username : "").trim();
    const password = payload && typeof payload.password === "string" ? payload.password : "";
    let path = onboardingNormalizePath(payload && payload.path);
    if (!path) path = ONBOARDING_PATH_PREFIX + onboardingRandomHex(8);

    const userErr = onboardingValidateUser(user);
    if (userErr) return json({ ok: false, error: userErr }, 400);
    const pwErr = onboardingValidatePassword(password);
    if (pwErr) return json({ ok: false, error: pwErr }, 400);
    const pathErr = onboardingValidatePath(path);
    if (pathErr) return json({ ok: false, error: pathErr }, 400);

    const salt = onboardingRandomHex(16);
    const secret = await onboardingHashPassword(password, salt);
    const cfg = { v: 1, user: user, salt: salt, secret: secret, path: path, createdAt: Date.now() };
    const saved = await kvPutJson(env, KV_ONBOARDING_ADMIN, cfg);
    if (!saved) return json({ ok: false, error: "写入 KV 失败，请检查 KV 命名空间绑定" }, 500);

    const effective = withOnboardingAdmin(env, cfg);
    const key = authKey(effective, host, ua);
    const headers = new Headers(JSON_HEADERS);
    headers.set("set-cookie", sessionCookie(key, COOKIE_MAX_AGE));
    return new Response(JSON.stringify({ ok: true, entry: `${url.origin}/${path}`, path: path, key: key }), { status: 200, headers });
}

/** 未初始化时接管 / 与 /setup 展示引导页；已初始化（或旧 env.ADMIN 部署）返回 null 交回原路由。 */
async function handleOnboarding(request, env, url, host, ua, method) {
    const pathname = url.pathname;
    const isPage = pathname === "/" || pathname === "/index.html" || pathname === "/setup" || pathname === "/setup/";
    if (!isPage) return null;

    if (!env || !env.KV) {
        if (method !== "GET" && method !== "HEAD") return json({ ok: false, error: "未绑定 KV 命名空间，无法完成初始化" }, 500);
        const body = onboardingPageHtml("", url.origin, true);
        return new Response(method === "HEAD" ? null : body, { status: 200, headers: HTML_HEADERS });
    }

    const existing = await readOnboardingConfig(env);
    if (existing || (env && env.ADMIN)) return null;

    if (method === "GET" || method === "HEAD") {
        const initialPath = ONBOARDING_PATH_PREFIX + onboardingRandomHex(8);
        const body = onboardingPageHtml(initialPath, url.origin, false);
        return new Response(method === "HEAD" ? null : body, { status: 200, headers: HTML_HEADERS });
    }
    if (method === "POST" && (pathname === "/setup" || pathname === "/setup/")) {
        return await handleOnboardingSetup(request, env, url, host, ua);
    }
    return text("请用 GET", 405);
}
/* ==== ONBOARDING_END ==== */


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

export default {
    async scheduled(event, env, ctx) {
        try {
            await recordCronRun(env);
            await sweepExpiredExtraSubs(env);
        } catch { /* 定时清理失败不影响下次触发 */ }
    },
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const pathname = url.pathname;
        const host = url.hostname;
        const ua = requestUa(request);
        const method = request.method.toUpperCase();

        try {
            /* ONBOARDING_HOOK */
            const __skipOnboard = pathname === "/sub" || pathname === "/stats";
            const __onboardCfg = __skipOnboard ? null : await readOnboardingConfig(env);
            if (!__skipOnboard && !__onboardCfg && !(env && env.ADMIN)) {
                const __onboard = await handleOnboarding(request, env, url, host, ua, method);
                if (__onboard) return __onboard;
            }
            if (__onboardCfg) env = withOnboardingAdmin(env, __onboardCfg);
            /* HIDDEN_ADMIN_HOOK */
            const __hiddenAdmin = await handleHiddenAdmin(request, env, url, host, ua, method);
            if (__hiddenAdmin) return __hiddenAdmin;
            if (pathname === "/version") {
                if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                return new Response(JSON.stringify({ Version: Version + "." + Number(String(Build).replace(/\D+/g, '')) }), { status: 200, headers: { 'Content-Type': 'application/json;charset=utf-8' } });
            }

            /* ---- 订阅：唯一免鉴权但需要 token ---- */
            if (pathname === "/sub") {
                if (method !== "GET" && method !== "HEAD") return subNotFound();
                return await handleSub(env, url, ua, isIpv6Request(request), requestClientIp(request), ctx);
            }

            /* ---- 公开统计：免鉴权、不读 KV（必须排在 /api 前缀鉴权块之前） ---- */
            if (pathname === "/stats" || pathname === "/api/stats") {
                if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
                return await handleStats(env, method, ua);
            }

            /* ---- 登录页 / ---- */
            if (pathname === "/" || pathname === "/index.html") {
                if (method !== "GET" && method !== "HEAD") return text("请用 GET", 405);
                // 已持有有效会话（Cookie / X-Auth-Key / Bearer 任一）时直接进面板，不再重复输入密码。
                // 未配置 ADMIN（或 env 缺失）时没人能通过鉴权，照常展示登录页。
                if (env && env.ADMIN && requireAuth(request, env, host, ua)) {
                    return new Response(null, { status: 302, headers: LOGIN_REDIRECT_HEADERS });
                }
                const base = rawBase(env);
                // 登录页与报错页一律 no-store：响应取决于请求方的会话状态与上游可用性，
                // 一旦被浏览器缓存，已登录用户可能绕过上面的会话判定又看到登录页。
                // 上游缓存键含完整 ${base}/login.html（换源后 URL 自然变化）；仅 2xx 上游响应缓存 300 秒，
                // 非 2xx 一律不缓存（TTL=-1），避免源站路径修好后仍被旧的 404/5xx 缓存卡住。
                let failureReason = "network";
                let upstreamStatus = 0;
                try {
                    const r = await fetch(`${base}/login.html`, {
                        cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 300, "100-199": -1, "300-599": -1 } },
                    });
                    if (r.ok) {
                        const body = await r.text();
                        return new Response(method === "HEAD" ? null : body, {
                            status: 200,
                            headers: HTML_HEADERS,
                        });
                    }
                    failureReason = "http";
                    upstreamStatus = r.status;
                } catch { /* 网络异常 -> 下方返回 502 报错页 */ }
                const customRaw = Boolean(env && typeof env.ADMIN_RAW_BASE === "string" && env.ADMIN_RAW_BASE.trim());
                const errorHtml = loginOriginErrorHtml({
                    base,
                    isDefaultBase: !customRaw,
                    reason: failureReason,
                    status: upstreamStatus,
                });
                return new Response(method === "HEAD" ? null : errorHtml, { status: 502, headers: HTML_HEADERS });
            }

            /* ---- /admin：先鉴权，再重定向到 /admin/ ---- */
            if (pathname === "/admin" || pathname.startsWith("/admin/")) {
                if (!env || !env.ADMIN) return text("未配置 ADMIN", 503);
                if (!requireAuth(request, env, host, ua)) {
                    const accept = request.headers.get("accept") || "";
                    if (accept.includes("text/html")) {
                        return new Response(null, { status: 302, headers: { location: "/" } });
                    }
                    return text("未授权", 401);
                }
                if (pathname === "/admin") {
                    return new Response(null, { status: 301, headers: { location: "/admin/" } });
                }
                return await serveAdminAsset(env, url);
            }

            /* ---- /api 前缀 ---- */
            if (pathname === "/api" || pathname.startsWith("/api/")) {
                if (!env || !env.ADMIN) return json({ ok: false, error: "未配置 ADMIN" }, 503);
                if (!env.KV) return json({ ok: false, error: "未绑定 KV 命名空间" }, 500);

                if (pathname === "/api/login") {
                    return await handleLogin(request, env, host, ua);
                }

                if (!requireAuth(request, env, host, ua)) {
                    return json({ ok: false, error: "未授权" }, 401);
                }

                if (pathname === "/api/logout") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return handleLogout();
                }
                if (pathname === "/api/status") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleStatus(env, url, host, ua);
                }
                if (pathname === "/api/subtoken") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleSubToken(env, url, host, ua);
                }
                if (pathname === "/api/subtoken/reset") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleSubTokenReset(env, url, host, ua);
                }
                if (pathname === "/api/reg") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleReg(env, request);
                }
                if (pathname === "/api/keys") {
                    if (method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
                    return await handleKeys(env);
                }
                if (pathname === "/api/check") {
                    if (method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
                    return await handleChainCheck(env, request);
                }
                if (pathname === "/api/chain") {
                    if (method === "GET") return await handleChainList(env);
                    if (method === "POST") return await handleChainAdd(env, request);
                    if (method === "PATCH") return await handleChainReorder(env, request);
                    if (method === "DELETE") return await handleChainDelete(env, url);
                    return json({ ok: false, error: "请用 GET / POST / PATCH / DELETE" }, 405);
                }
                return json({ ok: false, error: "未知接口" }, 404);
            }

            /* ---- 其余 ---- */
            return text("Not Found", 404);
        } catch (e) {
            if (e && e.code === "RATE_LIMITED") {
                return json({ ok: false, error: errText(e) }, 429);
            }
            return json({ ok: false, error: `内部错误：${errText(e)}` }, 500);
        }
    },
};

import { connect } from "cloudflare:sockets";

// 供本机自检脚本复用（不参与线上路由）
export {
    md5,
    生成完整配置,
    renderMihomoConfig,
    safeEqual,
    // Shadowrocket（小火箭）订阅：供自检 / 测试复用，与 /sub 的 UA 分流共用同一份实现
    生成Shadowrocket订阅,
    生成Shadowrocket链接,
    // 节点生成与端点解析：供自检脚本直接验证 IP / 端口导入能力
    GetAmneziaWG,
    GetMASQUEH3,
    GetMASQUEH2,
    parseEndpoint,
    // KV 内存缓存：清空缓存（强制回源），供自检 / 测试复用
    clearKvCache,
    // 登录失败计数（isolate 内存）：清空整份存储，供自检 / 测试复用
    clearLoginFailures,
    // 链式落地节点：纯函数供自检 / 测试复用（路由入口仍走上面的默认导出）
    parseChainProxyFields,
    parseChainAddPayload,
    normalizeChainNode,
    chainNameShapeConflict,
    chainNameConflictReason,
    nextChainNodeName,
    findDuplicateChainNode,
    chainProxyKey,
    renderChainProxy,
    renderLandingProxies,
    normalizeProxyBlock,
    // 链式落地节点验证凭据（verifyToken）签发 / 校验：供自检 / 测试复用
    issueChainVerifyToken,
    verifyChainVerifyToken,
};
