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
