# 🛰️ WARP.yaml（个人增强 fork）

> 基于上游 [CMToolbox/WARP.yaml](https://github.com/CMToolbox/WARP.yaml) 的增强 fork：**修复 DNS 泄露、隐藏后台入口、加固 VPN Gate 落地节点拉取、敏感流量分流走住宅落地（默认自动选优）/ 普通流量直走 WARP、每天自动同步上游并自动重打补丁**。
>
> - Fork 仓库：https://github.com/ybd156/WARP.yaml
> - 上游仓库：https://github.com/CMToolbox/WARP.yaml

把 Cloudflare WARP 变成一条能直接粘进 **Mihomo / Clash Meta**（以及 Shadowrocket）的订阅链接。后端是单个 `_worker.js`（ESM，零外部依赖），管理面板是纯原生 HTML / CSS / JS。

---

## ✨ 这个 fork 改了什么

相对上游 `main`，其余逻辑与上游一致：

- **DNS 防泄露**：mihomo 模板 `dns.listen` 改为 `127.0.0.1:53`，默认与海外 DoH 统一走 `#🚀 节点选择`，国内域名仍走国内 DoH。
- **隐藏后台入口**：`/`、`/admin`、`/api` 全部 404，后台只在 `/warp-panel-7f3c9a2e`（可用 `ADMIN_PATH` 改）；`/sub`、`/stats` 保持公开；面板源码链接指向本 fork。
- **首次部署引导**：新部署（KV 里没有管理员配置、也没设 `ADMIN` 环境变量）访问 `/` 或 `/setup` 进入引导页，设置管理员用户名/密码和后台入口路径（可随机生成）；账号加盐哈希存 KV `auth:admin:v1`，完成后 `/`、`/setup` 恢复 404，只认入口路径；老的 `ADMIN` 环境变量方式继续兼容，KV 配置优先。
- **自动同步上游**：每天 UTC 03:17 拉取 `upstream/main`，放回 `scripts/` 与 `README.md` 后重跑全部补丁并推送；失败自动开 `sync-conflict` Issue。
- **/sub 热路径优化**：拉取记录（访问日志 + 拉取计数）改为 `ctx.waitUntil` 后台执行，不阻塞订阅响应（无 ctx 的测试调用仍同步等待）；订阅匹配的 token / 到期 / 附加列表三次 KV 读、以及 wg / masque 凭证两次 KV 读合并为一轮并行。由 `scripts/apply-perf.mjs` 注入，应用顺序固定在 `apply-sub-stats.mjs` 之后。
- **VPN Gate 落地拉取加固**：总超时 6s → 15s，按「本仓库 `vpngate-data` 镜像 → jsDelivr → 官方 https → http」逐个重试（保留上游流式读取：超时 / 中断时保留已完整收到的行），缓存键换成 `vpngate:pool:v3`。
- **敏感流量分流 + 落地自动选优**：流媒体 / 支付等 9 类敏感规则走「🏠 落地家宽」，默认经「🏠 落地自动」url-test 选优；上游新增的国外 AI 服务规则走「🤖 AI智能体」，默认跟随「🏠 落地家宽」的出口；其余流量走 WARP；国内、局域网、网络探测与时间同步直连（内联规则 + geodata 兜底，不依赖规则集下载）。
- **AI 智能体分组（上游同步）**：上游新增的 `🤖 AI智能体`（select）已合并，默认首项为 `🏠 落地家宽`，自动跟随落地出口；也可单独为 AI 流量选择特定落地节点。
- **管理面板「规则」页**：约 130 项预设开关（含「直连 · 国内 / 内网」分类）+ 专家模式手写规则，最多 200 条，存 KV `custom:rules:v1`，优先于内置分流规则。
- **节点下发过滤**：面板可勾选不下发的节点类型（AmneziaWG / MASQUE_H2 / MASQUE_H3 / VPN Gate 落地节点），存 KV `setting:nodes:v1`，对 mihomo 与 Shadowrocket 订阅同时生效。
- **客户端下载引导**：面板按系统给出一个推荐客户端（Windows / macOS / Linux / Android / iOS / OpenWrt）。
- **订阅自动更新间隔**：订阅链接自带 `&interval=24`（小时，可在链接里改成 1–168），`/sub` 按它回 `profile-update-interval` 响应头。
- **多订阅**：最多 20 条附加订阅，可自定义 token、改期、撤销；每条一套独立 WARP 设备凭证，到期或撤销即注销设备、真正断连；主订阅与附加订阅都可设置失效时间（最长 3650 天，面板提供 30 / 180 / 360 天快捷选项）；主订阅到期后 `/sub` 返回 404、续期即恢复（不注销其 WARP 凭证），有效期在重置链接 / 固定 token 后保留。
- **隧道 IPv6 开关**：默认关闭；打开后订阅节点带 `addressV6/128` 并放行 `::/0`。
- **左侧分类标签**：面板改为左侧八类切换（订阅分发 / 节点下发 / 多订阅 / 隧道 IPv6 / WARP 凭证 / 自定义规则 / 运行日志 / 客户端下载），支持方向键切换并记住上次停留的分类。
- **重新初始化 / 重置链接 = 注销旧设备**：覆盖凭证或换链接时注销旧 WARP 设备，旧配置即使不更新订阅也失效；注销失败进待注销队列，由 Cron 每分钟重试。
- **固定订阅 token**：面板可把主订阅 token 设为 6–64 位自定义值（字母、数字、`-`、`_`），旧链接立即 404，不轮换 WARP 凭证。
- **访问日志增强**：每条记录附带客户端类型识别（Shadowrocket / Clash / v2rayN / sing-box / Surge / 浏览器 / curl / 脚本）；同一订阅 token 10 分钟内出现不同 IP 会标记「多 IP」；日志保留期可设 1–30 天（默认 7 天，写入时自动清理过期条目，上限仍为 100 条）；可一键开启 IP 脱敏（IPv4 保留前两段 `a.b.*.*`，IPv6 保留前两组 `xxxx:xxxx::*`）。
- **拉取统计面板**：访问日志区顶部显示今日拉取（同 token + IP 10 分钟去重）、今日独立 IP、今日登录失败、活跃订阅数，以及最近 7 天拉取趋势柱状图（存 KV `warp:accessStats:v1`）。
- **日志面板操作**：按类型筛选（全部 / 拉取 / 登录 / 登录失败）、关键字搜索（IP / 名称 / 标签 / UA / 账号 / 客户端）、二次确认清空（`DELETE /api/logs`）、导出 CSV（带 BOM，Excel 直接打开不乱码）、15 秒自动刷新开关。
- **操作审计**：修改自定义规则、节点下发过滤、隧道 IPv6、固定 token、重置主订阅链接、新建 / 改期 / 撤销附加订阅、清空日志等敏感操作写入 `warp:audit:v1`（最多 100 条），面板「运行日志」下方可展开查看（`GET /api/audit`）。
- **系统自检**：一键检查 KV 绑定、管理员口令、主订阅 token、WARP 凭证、Cron 最近 48 小时是否运行、待注销队列（`GET /api/diag`，加 `?net=1` 追加注册 API 连通性探测）。
- **附加订阅标签与节点覆盖**：每条附加订阅可设标签（最多 24 字，用于分组展示与日志标注），并可单独覆盖节点类型（默认跟随全局；可排除 AmneziaWG / MASQUE_H2 / MASQUE_H3，至少保留一类），覆盖值优先于全局设置。
- **到期分级提示**：剩余 ≤7 天显示黄色「即将到期」，≤1 天显示红色「紧急」，已过期保持虚线标红，主订阅与附加订阅一致。

---

### 🚀 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CMToolbox/WARP.yaml)

1. 设置变量并绑定 KV 命名空间：
  - 变量名称填写**ADMIN**，值则为你的管理员密码，后点击 `保存`即可。
  - 在 `绑定`选项卡中选择 `添加绑定 +` > `KV 命名空间` > `添加绑定`，然后选择一个已有的命名空间或创建一个新的命名空间进行绑定。
  - `变量名称`填写**KV**，然后点击 `添加绑定`即可。

2. 点 **Deploy**，等 1–2 分钟。完成后会给你 `https://warp-yaml.<你的子域>.workers.dev` 这样的地址。

3. 访问后台：
   - 访问 `https://warp-yaml.<你的子域>.workers.dev` 输入管理员密码即可登录后台。

---

### ⚙️ Worker 手动部署

1. 部署 CF Worker：
   - 在 CF Worker 控制台中创建一个新的 Worker。
   - 将 [worker.js](https://github.com/CMToolbox/Warp.yaml/blob/main/_worker.js) 的内容粘贴到 Worker 编辑器中。
   - 在 `设置`选项卡中，选择 `+ 添加变量`。
     变量名称填写**ADMIN**，值则为你的管理员密码，后点击 `保存`即可。
   - 在 `设置`选项卡中，选择 `+ 添加绑定` > `KV 命名空间` > `添加绑定`，然后选择一个已有的命名空间或创建一个新的命名空间进行绑定。
     `变量名称`填写**KV**，然后点击 `添加绑定`即可。

2. 给 Workers绑定 自定义域： 
   - 在 workers控制台的 `域`选项卡，下方点击 `添加域名`。
   - 填入你已转入 CF 域名解析服务的次级域名，例如:`warp.google.com`后 点击`添加自定义域`，等待证书生效即可。

3. 访问后台：
   - 访问 `https://warp.google.com` 输入管理员密码即可登录后台。

---

### 🛠 Pages 上传 部署方法 

1. 部署 CF Pages：
   - 下载 [main.zip](https://github.com/CMToolbox/Warp.yaml/archive/refs/heads/main.zip) 文件，并点上 Star !!!
   - 点击前往 [CF Pages 部署页](https://dash.cloudflare.com/?to=/:account/workers-and-pages/create/pages)，选择 `上传资产`后，为你的项目取名后点击 `创建项目`，然后上传你下载好的 [main.zip](https://github.com/CMToolbox/Warp.yaml/archive/refs/heads/main.zip) 文件后点击 `部署站点`。
   - 部署完成后点击 `继续处理站点` 后，选择 `设置` > `+ 添加`。
     变量名称填写**ADMIN**，值则为你的管理员密码，后点击 `保存`即可。

2. 绑定 KV 命名空间：
   - 在 `设置`选项卡中选择 `绑定` > `+ 添加` > `KV 命名空间`，然后选择一个已有的命名空间或创建一个新的命名空间进行绑定。
   - `变量名称`填写**KV**，然后点击 `保存`。
   - 点击右上角 `创建新部署` 后，重新上传 [main.zip](https://github.com/CMToolbox/Warp.yaml/archive/refs/heads/main.zip) 文件后点击 `保存并部署` 即可。

3. 访问后台：
   - 访问 `https://warp.pages.dev` 输入管理员密码即可登录后台。

---

## 📖 使用教程

### 1. 打开并登录

访问你的 Worker 地址（`https://<你的域名>/`），输入 `ADMIN` 的密码 → 点「登录并进入面板」。
登录态是 30 天有效的 Cookie；同一 IP 连续输错 5 次会被锁 10 分钟。
登录页实时请求公开接口 `/stats`（免鉴权、不读 KV），管理面板实时请求同义别名
`/api/stats`（同路由、免鉴权）；读取失败时保留页面内置默认值。

### 2. 初始化（第一次必须做）

在「**WARP 凭证**」卡片底部点 **「初始化注册」** → 确认。弹窗会自动走完 2 步：

1. 注册 WireGuard 凭证
2. 注册 MASQUE 凭证


### 3. 复制订阅链接

「**订阅分发**」面板里的「订阅地址」就是你的订阅链接：

- **复制链接**：粘到客户端里
- **右侧二维码**：手机扫一下直接导入
- **导入 Clash**：尝试用 `clash://install-config?...` 唤起本机 Clash 客户端
- **导入小火箭**：尝试用 `shadowrocket://add/sub://...` 唤起 Shadowrocket（小火箭）添加订阅

### 4. 可选：换成住宅 IP 出口（🏠 落地家宽）

> Fork 说明：当订阅中存在任意落地节点（VPN Gate 或链式代理）时，「🏠 落地家宽」首项是 `🏠 落地自动`（url-test 延迟最低的落地节点），第二项才是 `🚀 节点选择`；没有任何落地节点时才退化为仅 `🚀 节点选择`。

订阅里的「**🏠 落地家宽**」分组在没有落地节点时默认首项是「**🚀 节点选择**」——不套任何落地，出口就是 WARP，
行为和以前完全一样。其余成员按「国家代码升序 → `住宅` 优先于 `机房` → 序号数值升序」排好序再列出
（同一国家的节点连在一起，序号按数值递增），方便在同一国家里挑；每个落地节点名都带**国旗 emoji +
空格 + 中文国家名**，并把国家和属性分开（如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-1`、`🇺🇸 美国-住宅-1`），
一眼就能按国家和线路类型分辨。把「🏠 落地家宽」切到某个 `🇯🇵 日本-住宅-1` 这样的落地节点，就变成两跳链式出口：

```
客户端 → 🏠 落地家宽（选 🇯🇵 日本-住宅-1）→ 🚀 节点选择（WARP 载体）→ 目标站点
```

#### 4.1 可选：AI 服务单独分流（🤖 AI智能体）

订阅还内置了「**🤖 AI智能体**」分组（`type: select`），统一承接国外 AI 服务流量（由在线规则集 `ai` 分流）。
它的成员为 `🏠 落地家宽` + 全部链式落地节点（按添加顺序）+ 全部 VPN Gate 落地节点（与「🏠 落地家宽」的落地/链式成员及排序完全相同），
**默认第一项是 `🏠 落地家宽`**（自动跟随「🏠 落地家宽」的选择结果；本身不直接列 `🚀 节点选择`，需要 WARP 时由「🏠 落地家宽」的默认首项承接）。

- **默认行为（两组都不动）**：`🤖 AI智能体` 默认 `🏠 落地家宽`。若存在落地节点，`🏠 落地家宽` 默认 `🏠 落地自动`（选延迟最低的落地）；若没有任何落地节点，则回退 `🚀 节点选择` 直出 WARP：
  `客户端 → 🤖 AI智能体（默认 🏠 落地家宽）→ 🏠 落地家宽（有落地时默认 🏠 落地自动，否则 🚀 节点选择）→ 🚀 节点选择（WARP 载体）→ 目标站点`。
- **场景 A（全局使用住宅 IP）**：只需在「🏠 落地家宽」里选一个住宅落地节点，`🤖 AI智能体` **保持默认 `🏠 落地家宽` 不动**即可自动跟随同一落地出口
  ——**非 AI 与 AI 流量都走该住宅落地**，不会出现「其它流量走住宅、AI 漏走 WARP」的情况，不需要手动同步两个分组：
  `客户端 → 🤖 AI智能体（默认 🏠 落地家宽）→ 🏠 落地家宽（选 🇯🇵 日本-住宅-1）→ 🚀 节点选择（WARP 载体）→ 落地节点 → 目标站点`。
- **场景 B（只为 AI 单独分流）**：「🏠 落地家宽」切到 `🚀 节点选择`（不套落地），只在「🤖 AI智能体」里直接选某个住宅 / VPN Gate / 自定义链式落地节点。
  这样只有命中 AI 规则（`RULE-SET,ai,🤖 AI智能体`）的流量走该落地节点，其余境外流量仍走「🏠 落地家宽」（WARP）：
  `客户端 → 🤖 AI智能体（选 🇯🇵 日本-住宅-1）→ 🚀 节点选择（WARP 载体）→ 落地节点 → 目标站点`
  （链式代理与 VPN Gate 节点本身带 `dialer-proxy: "🚀 节点选择"`）。

### 5. 可选：链式落地代理（链式管理）

除了内置的 VPN Gate 落地节点，管理面板还支持自己添加**链式落地代理**（SOCKS5 / HTTP / HTTPS 代理）：
在「链式管理」面板点「添加代理」，可以**自定义代理**（填名称、协议、服务器、端口、可选用户名密码）
或从 **CM 代理池**（项目自有代理列表仓库）里挑选已通过验证的代理一键添加。

### ❓ 常见问题

- **提示「注册服务暂时不可用，请稍后重试」**：上游注册服务偶发不可用或被限流（`error code: 1015`），
  等一会儿再点一次即可；面板里会显示本次已尝试的次数，方便判断是否真的发出过请求。
- **打开 `/` 显示「管理登录页加载失败」（502）或面板样式全没了**：登录页与管理面板的页面/样式/脚本
  都是从 `ADMIN_RAW_BASE` 反代下来的，raw 拉不到时 `/` 会直接返回 502 报错页（不再提供内置精简登录页），
  报错页会给出当前源地址、失败原因和换源步骤。按提示确认仓库公开、`admin/` 路径正确，
  或在 Cloudflare 环境变量（`wrangler.toml` 的 `[vars]`）里把 `ADMIN_RAW_BASE` 换成可访问的仓库源后重试。
- **登录一直 401 / 429**：401 是密码错，429 是失败太多被限流 10 分钟。
- **订阅返回 404**：`token` 不对（或刚被重置过），回面板重新复制链接。

---

## ⚙️ 环境变量与绑定

| 名称 | 是否必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ADMIN` | ✅ **必填**（机密 / Secret） | — | 管理员密码，一切鉴权的根基。没配时所有 `/api/*` 返回 `503 未配置 ADMIN`。请用强密码，**不要**写进 `wrangler.toml` |
| `KV` | ✅ **必需**（KV 绑定） | — | KV 命名空间，**变量名必须叫 `KV`**。存凭证与订阅 token。没绑时 `/api/*` 返回 `500 未绑定 KV 命名空间`，`/sub` 直接 404 |

---

<details>
<summary>🔧 实现原理与技术细节（想深入的同学点开）</summary>

### 一个文件的后端

后端只有一个 `_worker.js`（ESM，零外部依赖），管理面板是纯原生 HTML / CSS / JS，没有框架也没有打包。

```
_worker.js         后端唯一入口（Worker 与 Pages 高级模式共用），含 mihomo 订阅模板
wrangler.toml      Workers 部署配置（KV 绑定 + 默认环境变量）
admin/login.html   登录页（反代自 ADMIN_RAW_BASE，拉不到时返回 502 报错页）
admin/index.html   管理面板
admin/app.css      面板与登录页共用样式
admin/app.js       面板逻辑（原生 JS）
admin/qr.js        订阅链接二维码生成
.dev.vars.example  机密模板：一键部署时用于提示填 ADMIN，本地 wrangler dev 打底
README.md          本文档
```

`demo/`、`tools/`、`test/`、`api/` 是本地参考资料与本机脚本，不参与线上运行（已在 `.gitignore` 里）。

### 订阅是怎么生成的

`CFG.endpoints` 给每个协议配一组 `ips` 和一组 `ports`，生成时**交叉展开（笛卡尔积：IP 外层、端口内层）**，
节点名格式是 `协议-序号`（序号按协议各自从 1 递增，节点名不含端点，端点写在节点的 `server` / `port` 里）。
H2 与 H3 的可用 IP / 端口只有小部分重合，因此两者分别配置：新增 `MASQUE_H2` 单独控制 H2；**老字段 `MASQUE` 保持原值不动**，
继续作为 H3 的缺省与旧部署 / 旧 `ips.json` 的兼容兜底（某个协议没有自己的同名配置块时才会回落到 `MASQUE`）：

| 协议 | `CFG.endpoints` 配置 | IP × 端口 | 节点数 | 节点类型 |
| --- | --- | --- | --- | --- |
| `AmneziaWG` | 15 个 CIDR（`8.6.112.0/24`、`8.34.70.0/24`、`8.34.146.0/24`、`8.35.211.0/24`、`8.39.125.0/24`、`8.39.204.0/24`、`8.39.214.0/24`、`8.47.69.0/24`、`162.159.192.0/24`、`162.159.193.0/24`、`162.159.195.0/24`、`188.114.96.0/24`、`188.114.97.0/24`、`188.114.98.0/24`、`188.114.99.0/24`，每次生成订阅时在各自网段内随机取 1 个主机地址，排除 `.0` 与 `.255`）× 4 个端口（`2408, 500, 1701, 4500`） | 15 × 4 | 60 | `wireguard` + `amnezia-wg-option` 混淆参数 |
| `MASQUE_H2` | 新字段 `MASQUE_H2`：2 个 CIDR（`162.159.198.0/24`、`162.159.199.0/24`，每次随机取 1 个主机地址；`.1` 在 H2 不可用，重拉订阅换一个即可）× 7 个端口（`443, 500, 1701, 4500, 4443, 8443, 8095`） | 2 × 7 | 14 | `masque` + `network: h2`（TCP） |
| `MASQUE_H3` | 回落老字段 `MASQUE`：4 个 IP（`162.159.198.1/.2`、`162.159.199.1/.2`）× 7 个端口（`443, 500, 1701, 4500, 4443, 8443, 8095`） | 4 × 7 | 28 | `masque` + `network: quic`（QUIC） |

WARP 系合计 **102 个节点**。缺省端口：AmneziaWG `2408`、MASQUE `443`；配置缺失或端口非法时自动回退缺省值。
节点名冲突时会追加 `-2` / `-3`（mihomo 不允许重名节点）。

> **端口核对**：H2 与 H3 的端口号集合相同，都是 `443, 500, 1701, 4500, 4443, 8443, 8095`（Cloudflare 官方防火墙文档：
> 默认 UDP 443，回落 UDP 500 / 1701 / 4500 / 4443 / 8443 / 8095 与 TCP 443）。差异在传输层与地址池/SNI
> （H2 = TCP，H3 = UDP），不在端口号；两边 `ports` 仍各自独立配置，后续某端口单边失效直接改对应块即可。
> 验证覆盖度：H2 的 TCP 443 对 `198/199` 两段 510 个 IP 全量通过，其余 6 个 TCP 端口为 4 个抽样 IP 通过；
> H3 的 7 个 UDP 端口在 `.198.1/.2`、`.199.1` 稳定通过，`.199.2` 早期 7 端口通过但后续 QUIC 443 偶发超时。

此外，YAML 订阅还会附带 VPN Gate OpenVPN 落地节点（`🇯🇵 日本-住宅-1` 这类命名，见下方「住宅落地」）：
**响应里最多 48 个**（上一次成功拉取留下的 KV 库存 ≤24 + 本次上游最新版 ≤24，按 `host|port`
去重合并；上游拉取失败时只有库存，最多 24 个），
所以一份完整 YAML 订阅的 `proxies` 通常是 **102 个 WARP 节点 + 最多 48 个落地节点 = 最多 150 个节点**；
一个落地节点都没有时（首次部署且上游不可达）就是 102 个节点（与是否带落地节点无关，WARP 节点数不变）。
链式落地节点（「链式管理」面板添加）与 VPN Gate 落地节点都属于追加到 `proxies:` 的落地节点，不计入
`/stats` 的 WARP 节点统计（`/stats` 只统计基础 IPv4 的 WARP 节点）。

端点也可以在线更新：**每次生成订阅**（YAML 与小火箭两条分支都会）实时 `fetch` 一次上游 `ips.json`
（`${ADMIN_RAW_BASE}/ips.json`，默认 `https://raw.githubusercontent.com/CMToolbox/Warp.yaml/refs/heads/main/admin/ips.json`，
透传访问者请求的 `User-Agent`（请求未带 UA 时不主动设置），**3 秒超时**）。该文件与 `_worker.js` 内置的 `CFG.endpoints` 同结构：
`{"AmneziaWG":{"ips":[...],"ipv6s":[...],"ports":[...]},"MASQUE":{"ips":[...],"ipv6s":[...],"ports":[...]},"MASQUE_H2":{"ips":[...],"ipv6s":[...],"ports":[...]}}`。
合法协议的配置块按 key 覆盖内置同名项（改 `MASQUE_H2` 只影响 H2，`MASQUE` 继续作为共享兜底与 H3 缺省），
可选 `ipv6s` 字段为非空数组时一并保留（端口复用该块的 `ports`；远程块省略 `ipv6s` 时该协议不追加 IPv6 补充节点），
拉取失败（网络异常 / 超时 / 非 2xx / 非 JSON / 结构非法）或某个 key 非法时一律回退内置 `CFG.endpoints`，
**不会导致订阅失败**（和 VPN Gate 一样，不是生成订阅的前置条件）；并发请求各自解析，不修改全局内置配置。
**向下兼容**：仓库的 `ips.json` 保留老键 `MASQUE` 原样不动，只新增 `MASQUE_H2`；旧部署代码只会读 `MASQUE`，
忽略新键，因此照常可用。反过来，新版代码读取只含 `MASQUE` 的旧 `ips.json` 时，仍按老语义让 `MASQUE` 同时控制 H2 / H3
（不会被内置的 `MASQUE_H2` 抢占）；远程显式写了 `MASQUE_H2`（或 `MASQUE_H3`）时，对应协议才改用远程单独键。
所以节点数会随上游 `ips.json` 变化，内置默认配置是上面的 **102 个节点**
（`AmneziaWG: 60` / `MASQUE_H2: 14` / `MASQUE_H3: 28`）；仓库自带 `admin/ips.json` 的
AmneziaWG 额外含一个不带端口的 `engage.cloudflareclient.com` 条目（与该块 4 个端口交叉展开），
走在线配置时是 **106 个节点**（`AmneziaWG: 64` / `MASQUE_H2: 14` / `MASQUE_H3: 28`）。
当前生效的数量可直接看公开 JSON 统计接口 `GET /stats`（它始终统计基础 IPv4 配置）。

`ips` 的每个条目既可以是普通 IP（如 `162.159.198.1`，原样使用），也可以是 IPv4 CIDR（如
`162.159.192.0/24`）：CIDR 条目在**每次请求 `/sub` 时**于该网段内随机取 1 个主机地址（prefix ≤ 30
排除网络地址与广播地址，`/31`、`/32` 不过滤，`/32` 即该地址本身），但仍然只算 1 个 IP，节点数与
展开顺序不变；所以用 CIDR 配置的节点每次拉订阅拿到的 `server` 会不一样。非法 CIDR
（如 `999.1.1.1/24`、`1.2.3.4/33`）不会把带 `/` 的原始串写进节点，而是回退该协议缺省 IP。

**`ips` 条目自带端口时只出 1 个节点**：如果某个 `ips` 条目自己带了合法端口（`211.47.66.131:50044`、
`你的节点域名:4500`，以及 IPv6 带端口写法 `[2001:db8::1]:4500`，或 `{"ip":..,"port":..}`
对象），生成时**只使用该条目预设的端口、只生成 1 个节点**，**不再与 `ports` 列表交叉展开**；
不带端口的条目（普通 IP / 域名 / 裸 IPv6 / IPv4 CIDR）仍按上面的规则与 `ports` 交叉展开
（IP 外层、端口内层）；端口部分非法的条目（如 `host:abc`、`host:70000`、`host:`）按「没有显式端口」
处理，照旧与 `ports` 展开。CIDR 条目也可以带端口（如 `162.159.192.0/24:4500`）：随机取到的 IP +
固定 4500，同样只算 1 个节点。这条规则对 YAML 订阅、小火箭订阅、`/stats` 统计**完全一致**
（`expandEndpoints` 与 `统计节点数` 共用同一套判定）：例如仓库 `admin/ips.json` 的 AmneziaWG 为
15 个 CIDR + 不带端口的 `engage.cloudflareclient.com`（共 16 个条目，全部与 4 个端口交叉），
而 `MASQUE_H2` / `MASQUE_H3` 都为纯 IP / CIDR 条目，节点数就是 `AmneziaWG: 16×4 = 64`、
`MASQUE_H2: 2×7 = 14`、`MASQUE_H3: 4×7 = 28`、`total: 106`
（内置 `CFG.endpoints` 不含该域名条目，是 102 个节点）。

**IPv6 补充节点（按订阅请求来源 IP 决定）**：`ips.json` 的协议块新增可选的 `ipv6s` 字段（字符串数组），
端口直接复用该协议原有的 `ports` 字段：

- `/sub` 会按来源 IP 判断：优先 `CF-Connecting-IP`，缺失时回退 `X-Forwarded-For` 首项 / `X-Real-IP`；
  仅当来源是合法 IPv6 字面量时，在**该协议 IPv4 节点之后**追加 `ipv6s × ports` 的补充节点，
  YAML 与 Shadowrocket 小火箭两条分支一致。
- 来源是 IPv4、请求头缺失或非法时完全不读取 `ipv6s` 字段，输出与以前逐字节一致（不含 `2606:` 端点）。
- 命名沿用同协议连续序号（IPv4 在前、IPv6 在后）：内置配置下 IPv6 请求会得到
  `AmneziaWG-61..68`、`MASQUE_H2-15..28`、`MASQUE_H3-29..56`，共追加 50 个节点；
  总数 152（`AmneziaWG: 68` / `MASQUE_H2: 28` / `MASQUE_H3: 56`），非 IPv6 请求仍是 102。
  仓库在线 `admin/ips.json` 下 IPv4 请求 106、IPv6 请求 156（`AmneziaWG: 72` / `MASQUE_H2: 28` / `MASQUE_H3: 56`）。
- `ipv6s` 里的 CIDR 每次生成订阅时随机取地址（`/128` 原样使用，避开全零主机位）；非法 IPv6 条目跳过。
  远程旧 `ips.json` 的协议块没有 `ipv6s` 字段时，该协议不追加 IPv6 节点（不回填内置 ipv6s，向后兼容）。
- **IPv6 导出格式合法**：合法 IPv6 端点统一规范化为 RFC 5952 文本（小写、去前导零、最长零段压缩为 `::`、
  去掉方括号；对象写法 `{"ip":"[2001:db8::1]"}` 也按同一规则处理），YAML 与小火箭两条分支输出一致。
  mihomo YAML 的 `server` 对以冒号开头/结尾的 IPv6（`::`、`::1`、`2001:db8::`）加双引号（否则被当成映射分隔符），
  对规范形仍为「纯数字 + 单冒号」的 IPv6（如 `1:2:3:4:5:6:7:8`）也加双引号（避免 YAML 1.1 解析器误判为六十进制整数），
  其余 IPv6 与 IPv4/域名保持裸写；Shadowrocket 链接里的 IPv6 host 始终单层 `[...]` 包裹。
- 当前内置与 `admin/ips.json` 的 IPv6 内容来自验证报告的候选来源（本机无 IPv6 出口，未逐项实测）：
  - `AmneziaWG.ipv6s`：`2606:4700:d0::/48`、`2606:4700:d1::/48`（复用 4 端口）
  - `MASQUE.ipv6s`（H3）：`2606:4700:103::1`、`2606:4700:103::2`、`2606:4700:104::1`、`2606:4700:104::2`（复用 7 端口）
  - `MASQUE_H2.ipv6s`：`2606:4700:103::/48`、`2606:4700:104::/48`（复用 7 端口）

策略组共 **4~5 个**（组名均以 emoji 开头，便于在客户端里一眼区分用途；「🏠 落地自动」只在存在落地节点时生成）：

| 分组 | 类型 | 内容 |
| --- | --- | --- |
| `🚀 节点选择` | `select` | `⚡ 自动选择` + 全部 102 个 WARP 节点 + `DIRECT`（共 104 项） |
| `⚡ 自动选择` | `url-test` | 全部 102 个 WARP 节点（`interval: 150`、`tolerance: 50`、`url: https://www.gstatic.com/generate_204`；Clash Mi iOS 下按协议各取少量代表节点，避免启动测速卡死） |
| `🤖 AI智能体` | `select` | `🏠 落地家宽` + 全部链式落地节点（按添加顺序）+ 全部 VPN Gate 落地节点（与 `🏠 落地家宽` 的落地/链式成员及排序完全相同），**默认第一项是 `🏠 落地家宽`**（自动跟随 `🏠 落地家宽` 的选择结果；本身不直接列 `🚀 节点选择`，需要 WARP 时由 `🏠 落地家宽` 的默认首项承接），专门承接国外 AI 流量 |
| `🏠 落地家宽` | `select` | 存在落地节点时首项为 `🏠 落地自动`、第二项为 `🚀 节点选择`（无落地节点时仅 `🚀 节点选择`），随后是全部链式落地节点（「链式管理」面板添加的 SOCKS5 / HTTP / HTTPS 代理，按添加顺序）+ 全部 VPN Gate 落地节点（最多 48 个：KV 库存 + 上游最新版去重合并；上游拉取失败时只有库存），**默认第一项是 `🚀 节点选择`**（不套落地）；链式节点按添加顺序排在 VPN Gate 之前，VPN Gate 成员**先排序再添加**：国家代码升序 → `住宅` 优先于 `机房` → 序号数值升序（`🇯🇵 日本-住宅-2` 在 `🇯🇵 日本-住宅-10` 前），`proxies:` 里落地节点的定义顺序不受影响 |

`rules:` 顺序为：内联直连规则 → `GEOIP,CN,DIRECT,no-resolve` → 面板自定义规则（`__CUSTOM_RULES__`，最多 200 条）→ `RULE-SET,ai,🤖 AI智能体` → 落地敏感规则（流媒体 / 支付 / 社交等，指向 `🏠 落地家宽`）→ `RULE-SET,proxy-domain,🚀 节点选择` → `GEOIP,CN,DIRECT` → `MATCH,🚀 节点选择`。其中 `RULE-SET,ai,🤖 AI智能体` 位于 `RULE-SET,proxy-domain,🏠 落地家宽` 之前：命中 AI 规则集的国外 AI 流量
先走 `🤖 AI智能体` 分组；`RULE-SET,proxy-domain,...` 与兜底 `MATCH,...` 仍指向 `🏠 落地家宽`，其余规则不变
（内网 / 私有域名 / 国内域名 / 国内 IP / `GEOIP,CN` 一律 `DIRECT`，广告 `REJECT`）。
AI 规则集 `ai` 使用社区在线维护的 `category-ai-!cn`：
`https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/geosite/category-ai-!cn.yaml`（`interval: 86400`，24h 自动更新），
覆盖 OpenAI/ChatGPT、Claude、Gemini、Copilot、Grok 等常见国外 AI 网站、API、模型与开发辅助服务。
所以两个分组都保持默认且有落地节点时，AI 流量走「🤖 AI智能体 → 🏠 落地家宽 → 🏠 落地自动 → 落地节点」，普通代理流量走「🏠 落地家宽 → 🏠 落地自动 → 落地节点」，命中落地敏感规则的流量也走 `🏠 落地家宽`；没有落地节点时两者都回退 WARP 直出。在「🏠 落地家宽」里手动选某个 `🇯🇵 日本-住宅-1` 这类节点则全局住宅（AI 自动跟随），只在「🤖 AI智能体」里直接选这类节点则只为 AI 单独套链式落地。

订阅正文由 `_worker.js` 内嵌的 `MIHOMO_TEMPLATE` 渲染，占位符包括：`__PROXIES__`（WARP 节点列表）、
`__NODE_NAMES__`（分组里的 WARP 节点名）、`__AUTO_NODE_NAMES__`（自动选择测速候选；Clash Mi iOS 下缩减）、
`__CHAIN_PROXIES__`（链式落地节点列表，无节点时整行删除）、`__VPNGATE_PROXIES__`（落地节点列表，无节点时整行删除）、
`__LANDING_PROXIES__`（注入 `🏠 落地家宽` 的成员：无落地节点时为 `["🚀 节点选择"]`，有落地节点时为 `["🏠 落地自动", "🚀 节点选择", 链式节点..., 排序后的 VPN Gate 节点...]`）、
`__LANDING_AUTO_GROUP__`（`🏠 落地自动` url-test 分组，无落地节点时整段删除）、
`__AI_PROXIES__`（注入 `🤖 AI智能体` 的成员：首项固定 `🏠 落地家宽`，随后是链式与排序后的 VPN Gate 节点，且过滤与 AI 组 / 落地组同名的脏数据；空落地/链式时退化为 `["🏠 落地家宽"]`）、
`__CUSTOM_RULES__`（面板自定义规则，按顺序插在 `GEOIP,CN,DIRECT,no-resolve` 之后；无自定义规则时为 0 行）、以及 DNS / IPv6 开关相关占位符，
**按行替换、注释行不动**；渲染完还会自检一遍，若仍有 `__XXX__` 残留会直接报错。
MASQUE 节点的 `sni` 从内置的域名池随机取（`随机SNI域名()`），所以每次拉订阅拿到的 `sni` 会不一样，属正常现象。
MASQUE 节点的 `ip-stack.mode` 统一输出 `auto`，不再硬编码 `gvisor`，因此没有 `with_gvisor` 构建标签的 mihomo 内核也能加载整份配置。

AmneziaWG 节点的 `amnezia-wg-option` 不写死全局值：`jc`（4–6）、`jmin`（10–50）、`jmax`（`jmin+20`–100）
与 `i1`（伪装 DNS A 应答；域名池为 Cloudflare 托管且国内可访问的站点，如 cloudflare / ifanr / made-in-china /
shopify / canva / udemy / paypal / digitalocean / namecheap / gitlab / shein，TTL 取常见档位）
按「设备私钥 + 端点」做 md5 派生——同一节点每次生成稳定，不同节点、不同账号各不相同，避免全网共用一套固定混淆指纹。
`s1/s2` 固定 0、`h1..h4` 固定 1–4，保持标准 WireGuard 握手类型字（改了 WARP 服务端不认）。

订阅响应头：

```
content-type: application/x-yaml; charset=utf-8
content-disposition: attachment; filename="Warp.yaml"
Profile-web-page-url: https://<当前请求的 host>
Cache-Control: no-store
profile-update-interval: 24
```

### 住宅落地（VPN Gate OpenVPN）

YAML 订阅在生成时同步取一份 VPN Gate 的公共中继列表，渲染成 mihomo **原生 openvpn 出站**节点
（`.ovpn` 里的 `ca` / `cert` / `key` 全部内联，所以不需要额外进程或 sidecar），放进「🏠 落地家宽」与「🤖 AI智能体」分组（两组含同一批 VPN Gate 成员，首项分别为 `🚀 节点选择` 与 `🏠 落地家宽`）：

- **来源**：`https://www.vpngate.net/api/iphone/` 的 CSV（第 14 列是整份 `.ovpn` 的 base64），请求带
  `User-Agent: Warp.yaml`，**6 秒超时**，只认 2xx 响应；**流式读取**响应体，超时 / 读取中断时保留已完整收到的
  CSV 行继续解析（丢弃末尾半行），避免上游慢响应时住宅落地节点整池消失；CSV 最多解析 600 行。
- **解析与过滤**：解 base64 → 解析 `.ovpn`（行级指令 + 内联块 `ca/cert/key/tls-auth/tls-crypt/tls-crypt-v2`）。
  只保留 **TCP**（`proto` 归一：`tcp` / `tcp-client` / `tcp4` / `tcp6` 按 TCP；`udp` / `udp4` / `udp6` 直接丢弃；
  未知或缺失按 TCP）且 **`ca` / `cert` / `key` 三个内联块齐全** 的节点；`remote` 的第一条为落地地址
  （没写端口按 1194，写了非法端口则丢弃该节点）。按 `host|port` 去重。
- **分类与排序**：离线先验——`HostName` 以 `public-vpn` 开头视为**机房**（排后），其余按**家宽**（排前）；
  再按 `Score` 降序 → `Speed` 降序 → `Ping` 升序（≤0 / 缺失视为无穷）→ host 升序 → port 升序。
- **选点与命名**：最多 24 个。先按排序顺序取**每个国家的第一个**（保证国家覆盖），再按排序顺序补满；
  命名 `<国旗> <中文国家名>-<住宅|机房>-<序号>`（国旗与国名间有一个空格，国家与线路属性分开），如 `🇯🇵 日本-住宅-1`、`🇯🇵 日本-机房-1`、
  `🇺🇸 美国-住宅-1`；家宽（`住宅`）与 `public-vpn` 机房（`机房`）各自按「展示前缀（国旗 + 空格 + 中文名）+ 类别」独立从 1 递增：
  - **国旗**：取上游 CSV 的 `CountryShort`（ISO 3166-1 alpha-2，如 `JP` / `US` / `GB`），按区域指示符转成
    emoji（`JP` → 🇯🇵）；`CountryShort` 大写后只留 `[A-Z0-9]`，为空则按 `XX` 处理，常见非 ISO 写法 `UK` 归一为 `GB`。
  - **中文国家名**：统一由运行时 `Intl.DisplayNames("zh-Hans", { type: "region" })` 翻译，不做任何特殊地区名覆盖
    （`JP` → 日本、`US` → 美国、`GB` → 英国、`KR` → 韩国、`HK` → 中国香港特别行政区、`TW` → 台湾…，以运行时 Intl 返回为准）。
  - **兜底（不伪造国旗）**：非 ISO 两位码 / 非法代码 / Intl 不认识时，用白旗 🏳️ + 空格 + 上游 `CountryLong`
    （英文国名，如 `ZZ` + `Testland` → `🏳️ Testland-住宅-1`；没有 `CountryLong` 则用国家代码，如 `🏳️ Q9-住宅-1`）。
  - 分组排序仍按反解出的 ISO 国家代码 ASCII 升序（`🇦🇺 澳大利亚` 在 `🇯🇵 日本` 前）→ `住宅` 先于 `机房` →
    序号数值升序（白旗节点排在所有真实国家之后），与中文名的显示顺序无关。
- **节点字段**：`type: openvpn`、`server`、`port`、`proto: tcp`、`dev: tun`（缺省）、`cipher`、`data-ciphers`
  （flow 列表）、`auth`、`ca`、`cert`、`key`、可选的 `tls-auth` / `tls-crypt` / `tls-crypt-v2`（三者互斥，按
  `tls-crypt-v2` > `tls-crypt` > `tls-auth` 只输出一个）、`key-direction`、`comp-lzo`（`no` 或缺省则不写）、
  `ping` / `ping-restart`（缺省 10 / 60；若 `ping-restart <= ping` 则取 `ping*6`）、`handshake-timeout: 30`、
  `udp: true`、以及固定指向「🚀 节点选择」的 `dialer-proxy`。字符串值一律双引号转义，PEM 的换行保留为 `\n`。
- **库存 + 最新版（每次订阅都拉上游）**：KV `vpngate:pool:v2` 存 `{at, nodes}` 作为**库存**（`nodes` 是某次上游
  结果的原样快照，最多 24 个，**不设过期时间**）。每次 YAML `/sub` 都直读库存（该键不进 KV 内存缓存）并**实时请求
  上游**：上游成功（解析出 ≥1 个有效节点）→ **先把最新版原样覆写进 KV**（写的是最新版而不是合并结果，避免 KV 越写越大），
  再把「覆盖前库存 + 本次最新版」按 `host|port` 去重合并下发（库存在前、新端点追加在后；同端点用最新版数据替换原位置；
  合并后统一按「展示前缀（国旗 + 空格 + 中文名）+ 类别」重新从 1 编号，所以两边都叫 `🇯🇵 日本-住宅-1` 也不会重名）；上游失败（拉取异常 / 非 2xx /
  只有表头 / 0 个有效节点）→ **不覆盖也不清空 KV**，本次只下发库存。旧 key `vpngate:pool:v1` 不再读取；
  库存里的坏节点（字段不全、名字既不是当前展示格式 `🇯🇵 日本-住宅-1` 也不是旧版纯代码 `JP住宅-1`）逐个丢弃，不会整池作废；
  v2 键早期写入的旧版纯代码命名库存读入时会自动迁移成当前展示名（上游失败只回退库存时同样显示 `🇯🇵 日本-住宅-1`，KV 里的旧数据本身不覆写）。
- **降级**：拉取 / 解析 / KV 读写任何一步失败都不会让订阅失败——响应仍是 200 的正常 YAML；上游失败时用库存兜底，
  库存也没有（首次部署且上游不可达）时落地分组里只剩 `🚀 节点选择`。
- **KV 额度**：因为每次 YAML 订阅都要读真实库存并可能覆写，`vpngate:pool:v2` 每请求 1 次 get、上游成功时再 1 次 put
  （这是「上游失败仍有库存」的代价；WARP 凭证仍走 KV 内存缓存，订阅 token 每次直读 KV）。
- **拉取日志**：每次 YAML `/sub` 拉取落地节点，Worker 会在返回前打**一条** `[vpngate] ` 前缀的 JSON 日志，方便排查
  「KV 里读到了多少、上游拉下来多少、去重后剩多少、各国住宅/机房各几个」：

  ```
  [vpngate] {"kv":12,"upstream":24,"merged":30,"stats":{"JP住宅":5,"JP机房":2,"US住宅":3}}
  ```

  四个字段：`kv` = 本次从 KV 库存读到并归一化后的有效节点数；`upstream` = 本次从上游实际解析并入选的有效节点数
  （上游失败 / 无可解析行为 `0`）；`merged` = 库存与上游最新版按 `host|port` 去重合并后最终下发的节点数
  （上游失败或合并异常回退库存时等于 `kv`）；`stats` = 最终下发节点按「国家代码 + 类别」分组的计数
  （键序固定：国家代码升序、同国 `住宅` 在 `机房` 前，空节点为 `{}`；分组键仍用 ASCII 的 `JP住宅` / `JP机房`，
  与带上国旗和中文名的节点展示名解耦）。日志**只含数量与分组名**，不含 token、
  凭证、`host`/端口、PEM、UA，也不改变 KV 读写次数与响应内容；**仅 YAML `/sub`** 拉落地时输出
  （小火箭分支不拉 VPN Gate，不产生该日志）。查看方式：`wrangler tail`，或 Cloudflare 控制台对应 Worker 的
  Workers Logs / 「日志」实时流。
- **仅 YAML**：小火箭订阅分支不请求 VPN Gate，也不读取 / 不写入 `vpngate:pool:v2`，也不含落地节点。
- **链路**：落地节点的 `dialer-proxy` 指向「🚀 节点选择」，所以选中某个落地节点后是
  「🚀 节点选择（WARP 载体）→ VPN Gate OpenVPN 出口」两跳；「🏠 落地家宽」保持默认首项 `🚀 节点选择` 时不套落地。
- **限制（都是上游事实，不是配置问题）**：mihomo 的 openvpn 出站**只有 TCP**（UDP 中继一律不可用；节点块里的
  `udp: true` 只是 mihomo outbound 的能力宣告，不代表能走 UDP）；**只支持 IPv4**（VPN Gate 只发 v4，订阅里
  `ipv6: false`）；公共中继由志愿者提供，随时可能下线、限速或拒绝握手，列表本身也会几小时换一批，
  所以不要把它当稳定专线；分类靠 `HostName` 先验（`public-vpn` 前缀判机房），不排除任何节点、只影响排序。

### 链式落地代理（链式管理）

「链式管理」面板（`admin/index.html` + `app.js`，需后端 `Version` 最后一段 ≥ `20261227160310` 才展示，
低版本后端保持隐藏且不发任何链式请求）用于管理自定义落地代理：

- **数据**：KV 键 `chain:nodes:v1`，JSON 数组（**数组顺序即节点顺序**，默认添加顺序，可由 `PATCH /api/chain` 重排），元素为
  `{id, name, protocol("socks5"|"http"|"https"), host, port, username, password, source("custom"|"cm"), createdAt}`；
  读取直连 KV（不进 300s 内存缓存）、写入立即生效；只读路径（`GET /api/chain`、`/sub`）对 KV 缺失 / JSON 损坏 /
  读失败按空列表容错；写路径（`POST /api/chain`、`PATCH /api/chain`、`DELETE /api/chain`）遇到 KV 读失败或已有数据损坏会返回 500、
  拒绝写入，避免把存量节点覆盖或清空。
- **验证**：`POST /api/check` 与添加前校验共用同一实现——经代理 CONNECT `speed.cloudflare.com:443`，
  用内置 TLS 客户端（TLS 1.3 / 1.2，支持 AES-GCM 与 ChaCha20-Poly1305）握手后 `GET /meta`
  （带请求头 `Host: speed.cloudflare.com`、`Referer: https://speed.cloudflare.com/`、`Accept: application/json`）
  取出口 IP / 国家 / 城市，超时 12 秒；HTTPS 代理连接显式 `insecure: true` **跳过证书校验**
  （`acceptCertificate` 本来也不校验证书链）。返回 `{success, ip, country, countryCode, city, meta, responseTime, error}`：
  `ip` 来自 `/meta` 的 `clientIp`，`country` 与 `countryCode` 均来自 `country`（两位国家码，`countryCode` 转大写），
  `city` 来自 `city`（缺失时回退 `colo.city`）；`meta` 成功时为 Cloudflare `/meta` 返回的完整 JSON 对象，失败时为 `null`。
  失败同样 HTTP 200（`success: false` + 可读 `error`），只有请求体非法才返回 400 `{ok:false, error}`；
  验证成功时额外返回 `verifyToken`（见下）。
- **添加**：`POST /api/chain` 先做命名 / 去重检查，再做添加前验证：请求体可携带 `verifyToken`
  （由 `/api/check` 签发，HMAC-SHA256，绑定 `协议 / 地址 / 端口 / 用户名 / 密码`，JSON 数组编码签名原文，15 分钟内有效），
  凭据校验通过则免于重复验证；**没有、无效或已过期的 `verifyToken` 一律由后端重新执行一次代理验证**
  （失败返回 `400 {ok:false, code:"CHECK_FAILED", ...}`）。`source` 字段只影响命名
  （`custom` 用 `name`，`cm` 用 `baseName` 自动编号），**不再决定是否跳过验证**；
  随后在 isolate 级互斥队列里重读 KV、定名并写入。
  自定义名称与现有节点重名、撞 WARP 节点名形态、撞 VPN Gate 节点名形态或 mihomo 保留名一律
  `409 {ok:false, code:"NAME_CONFLICT"}`；同 `protocol + host + port + username` 返回
  `409 {ok:false, code:"DUPLICATE_PROXY"}`（IPv6 按规范化形态比较，等价写法无法绕过；
  内嵌 IPv4 的 IPv6 字面量如 `::ffff:1.2.3.4` 统一存成十六进制形态 `::ffff:102:304`，地址语义与连接目标不变）。
- **并发**：写路径是「直读整表 → 修改 → 整表写回」，只在单 isolate 内用 Promise 队列串行；
  **不同 isolate 的并发写存在极低概率互相覆盖**（后写覆盖先写），单管理员低频操作下可接受；
  若需要强一致，需改用 Durable Object 或按节点分键存储。
- **CM 代理池**：前端自动并发拉取 `EDT-Pages/Proxy-List` 的 socks5 / http / https 三种列表
  （每个列表都是原始 GitHub raw + 3 个镜像并发抢占，`Promise.any` 取先成功者并中止其余），
  合并去重后统一按地区聚合（不让用户选协议；某一种列表失败时用其余列表继续，并在汇总里提示）。
  真实列表有数百到上千条，地区键取 `country_cn`，缺失回退 `country` / 未知地区；顶部显示
  「共 N 个代理 · M 个地区」，地区下拉框首项固定是「请选择地区」占位项（默认不预选、不自动验证），
  其余选项按大洲（亚洲 / 欧洲 / 北美洲 / …）用 `optgroup` 分组；选择地区后只对该地区条目并发调用
  `/api/check` 验证（并发 6），明细里展示每个代理的协议（SOCKS5 / HTTP / HTTPS）与脱敏地址，
  切换地区会自动丢弃旧结果并验证新地区；勾选「仅显示可用」时未通过的条目用 hidden 隐藏，
  验证过程中测出的可用项会立即出现，无需反复勾选。验证通过的条目会保存该次 `/api/check` 签发的
  `verifyToken`，添加时带上它可免于重复验证（凭据无效或过期时后端会重新验证一次）。添加时
  `baseName = "<国旗> <中文国名>-<协议大写>"`（如 `🇺🇸 美国-HTTP`），
  后端自动编号 `<baseName>-<序号>`：扫描所有链式节点里该前缀的最大序号 +1，无则从 -1 开始，空洞不复用。
- **测试容错与缓存（面板）**：单节点测试失败自动重试，最多 3 次（任一次成功即判可用；三次都失败才 `fail`，
  错误取最后一次失败原因；HTTP 异常与网络拒绝同样算一次失败；请求体非法 400 会话失效 401 这类确定性失败不重试），
  重试间隔 400ms，状态文案带进度（`测试中（2/3）…`）。首次打开面板会对没有有效缓存的节点自动测试一次（并发 ≤ 4，
  只在本次页面生命周期首次加载执行，不弹 toast、仅写运行日志）；测试结果缓存在浏览器
  `localStorage` 的 `warp.chain.test.cache.v1`（`{id: {ts, status}}`，**5 分钟**有效，不缓存 `testing` 状态），
  刷新 / 再次进入时有效缓存直接回填展示并跳过测试，全部节点都有有效缓存时不发任何 `/api/check`；
  手动「测试」与「全部测试」（忽略缓存强制重测）都会刷新缓存，删除节点时同步清理其缓存项。
  `localStorage` 不可用或数据损坏时自动降级为无缓存，不影响面板。
- **排序（拖拽）**：`PATCH /api/chain` 请求体 `{order: ["id1","id2",...]}`，在 isolate 写互斥队列内重读 KV，
  校验 `order` 必须恰好是当前全部节点 id 的**完整无重复集合**，按 `order` 重排后写回 `chain:nodes:v1`，
  成功返回 `{ok:true, nodes:[...]}`；`order` 缺失 / 非数组 / 含非字符串 → 400 `INVALID_ORDER`，
  数量不符 / 重复 / 未知 id → 409 `ORDER_MISMATCH`（不写 KV），KV 读失败或数据损坏 → 500（不覆盖存量）。
  面板上前端拖拽成功后立即按新顺序重渲染并提交完整 id 顺序，失败则回滚为旧顺序并 toast / 日志提示；
  测试进行中与保存进行中禁止拖拽。
- **渲染**：链式节点块（`socks5` → `type: socks5`；`http` → `type: http`；`https` → `type: http` +
  `tls: true` + `skip-cert-verify: true` + `alpn: ["http/1.1"]`，强制只协商 HTTP/1.1，防止客户端回落到 h2）
  带 `dialer-proxy: "🚀 节点选择"`，可选 `username` / `password`
  （仅两者都非空时输出），不输出 `udp`；按当前节点顺序（KV 数组顺序，默认添加顺序，可在面板拖拽调整）排在
  VPN Gate 节点之前进入「🏠 落地家宽」与「🤖 AI智能体」（两组共享这批链式与 VPN Gate 成员，首项分别为 `🚀 节点选择` 与 `🏠 落地家宽`）。
  未添加任何链式节点时 YAML 输出与未启用该功能时等价（占位行整行删除、不留空行）。
- **不改动的部分**：小火箭（Shadowrocket）订阅分支不含链式节点；`/stats` 不统计链式落地节点；
  链式节点不进入「🚀 节点选择」「⚡ 自动选择」分组。

### 接口一览

| 方法 | 路径 | 鉴权 | 作用 |
| --- | --- | --- | --- |
| GET | `/` | 否 | 登录页（反代 raw，失败返回 502 报错页并提示检查/更换 `ADMIN_RAW_BASE`）；已持有有效会话时 302 → `/admin/` |
| POST | `/api/login` | 否 | `{"password":"..."}`，成功下发 Cookie 并返回 `key` |
| POST | `/api/logout` | 是 | 清除 Cookie |
| GET | `/api/status` | 是 | 面板状态（缺订阅 token 时自动创建，幂等） |
| GET | `/api/subtoken` | 是 | `{ok, token, subUrl}`（明文） |
| POST | `/api/subtoken/reset` | 是 | 重新生成订阅 token |
| POST | `/api/reg` | 是 | 注册凭证（`stage`: `wg` / `masque` / `all`） |
| GET | `/api/keys` | 是 | 导出完整凭证（**唯一含私钥的接口**） |
| POST | `/api/check` | 是 | 验证链式代理可用性：请求 `{protocol, host, port, username?, password?}`，返回 `{success, ip, country, countryCode, city, meta, responseTime, error}`（`ip`/`country`/`countryCode`/`city` 取自 `speed.cloudflare.com/meta` 的 `clientIp`/`country`/`country`/`city`，`meta` 成功为 `/meta` 完整 JSON 对象、失败为 `null`；失败也 200，请求体非法 400）；验证成功时额外返回 `verifyToken`（HMAC-SHA256，绑定 协议 / 地址 / 端口 / 用户名 / 密码，15 分钟内有效，签发失败为空串） |
| GET | `/api/chain` | 是 | 列出全部链式落地节点：`{ok:true, nodes:[...]}` |
| POST | `/api/chain` | 是 | 添加链式落地节点：自定义 `{source:"custom", name, protocol, host, port, username?, password?, verifyToken?}`；CM 代理池 `{source:"cm", baseName, protocol, host, port, username?, password?, verifyToken?}`（自动编号）。携带有效 `verifyToken` 时免重复验证，**没有 / 无效 / 过期的 `verifyToken` 一律由后端重新执行代理验证**（`source` 只影响命名）；成功 `{ok:true, node}`，冲突 409（`NAME_CONFLICT` / `DUPLICATE_PROXY`），验证失败 400（`CHECK_FAILED`） |
| PATCH | `/api/chain` | 是 | 重排链式落地节点顺序：请求 `{order:["id1","id2",...]}`（必须是当前全部节点 id 的完整无重复集合），按该顺序写回 `chain:nodes:v1`；成功 `{ok:true, nodes:[...]}`，非法入参 400 `INVALID_ORDER`，集合不完整 / 重复 / 未知 id 409 `ORDER_MISMATCH`，KV 读失败或损坏 500（不覆盖存量） |
| DELETE | `/api/chain?id=<id>` | 是 | 删除指定链式落地节点：成功 `{ok:true}`，不存在 404 |
| GET | `/sub?token=...` | token | 订阅配置；token 缺失/错误一律 404，不返回任何提示。按请求 UA 分流：UA 小写包含 `shadowrocket` 返回小火箭订阅（`wg://` / `masque://` 链接的 Base64 列表，`text/plain`），其余 UA 返回 mihomo YAML；来源 IP 为 IPv6（优先 `CF-Connecting-IP`，缺失回退 `X-Forwarded-For` 首项 / `X-Real-IP` 判定）时追加各协议 `ipv6s` 补充节点，否则保持原 IPv4 输出不变 |
| GET | `/stats` | 否 | 公开统计（免鉴权、不读 KV）：实时拉取 `ips.json`（透传访问者请求的 `User-Agent`，请求未带 UA 时不主动设置）后返回 JSON，示例 `{"ok":true,"AmneziaWG":60,"MASQUE_H2":14,"MASQUE_H3":28,"total":102}` —— `AmneziaWG` / `MASQUE_H2` / `MASQUE_H3` 为各协议节点数（字段名即协议原名），`total` 为合计（`application/json; charset=utf-8`、`Cache-Control: no-store`）；`/api/stats` 为同义别名，只接受 GET / HEAD（HEAD 同头无正文），其它方法 405 |
| GET | `/admin` | 是 | 301 → `/admin/` |
| GET | `/admin/*` | 是 | 反代 `ADMIN_RAW_BASE` 的静态资源（缓存 300s） |

除 `/api/keys` 外，任何响应体都不会出现 `privateKey` 或设备 `token`，`deviceId` 一律脱敏成「前 8 位 + `...`」。

### 鉴权与订阅 token

- 会话标记 `AUTH_KEY = md5(ADMIN + hostname + User-Agent)`，登录时比较 `md5(输入密码 + hostname + UA)`，
  用**常数时间比较**（逐字符异或累加，不提前返回）。
- 会话可从三处任取其一：`Cookie: warp_auth`（`HttpOnly; Secure; SameSite=Strict; Max-Age=2592000`）、
  `X-Auth-Key` 头、`Authorization: Bearer <key>`。后两者是给脚本 / curl 用的。
- 防爆破：同一 `CF-Connecting-IP` 连续失败 5 次后，接下来 10 分钟内一律 429（窗口滑动，每次失败重新计时）。
  计数存在 **Worker isolate 的纯内存 Map** 里，不读不写 KV（10 万次/天的 KV 额度不会被登录扫描刷爆）。
  因此它是**单 isolate 尽力限流**：跨 isolate 不同步、实例重启即清零；安全底线仍是足够强的 `ADMIN` 密码。
- `/admin*` 未鉴权且 `Accept` 含 `text/html` 时 302 回 `/`，其余返回 401；`/api*`（除 `/api/login`）未鉴权一律 401。
- `/` 与 `/index.html`（登录页）在已持有有效会话时直接 `302` 到 `/admin/`，不再重复要求输入密码；
  该跳转与登录页响应均为 `Cache-Control: no-store`，不会被浏览器 / CDN 缓存后误发给未登录用户。

订阅 token 与管理员会话**解耦**：

```
token = md5(md5(ADMIN + host + UA) + String(Date.now()))   // 32 位小写 hex
```

所以 `/sub?token=...` 不需要 Cookie，可以喂给任意客户端；重置后旧链接立即 404。
`auth:subToken` 不走 KV 内存缓存：`/api/status`、`/api/subtoken`、`/sub` 每次都直读 KV，
所以重置后旧 token 不会被其他 isolate 的 300s 内存缓存继续接受（KV 自身跨节点传播仍由
Cloudflare 最终一致机制决定，通常很快）。

### KV 键名

| Key | 值 | 说明 |
| --- | --- | --- |
| `warp:wg:v1` | JSON | AmneziaWG 设备凭证（含私钥） |
| `warp:masque:v1` | JSON | MASQUE 设备凭证（含私钥） |
| `auth:subToken` | `{token, ts}` | 订阅 token；每次直读 KV，不进内存缓存（`/api/status`、`/api/subtoken`、`/sub` 各 1 次 get），重置后旧 token 立即失效，不受 300s isolate 缓存影响 |
| `auth:fail:<IP>`（已废弃） | — | 旧版本的登录失败计数键，现已不再读 / 写 / 删；计数改为 isolate 级纯内存（按 IP、10 分钟滑动窗口、容量上限 4096 条） |
| `vpngate:pool:v2` | `{at, nodes}` | VPN Gate 落地节点库存（`nodes` ≤24 个，不设过期）：每次 YAML `/sub` 先读它；上游成功则先原样覆写为最新版，再与覆盖前库存合并下发（响应最多 48 个）；上游失败保留原值，只用库存兜底 |
| `chain:nodes:v1` | JSON 数组 | 链式落地节点列表（`{id, name, protocol, host, port, username, password, source, createdAt}`）；每次读取直连 KV，不进 300s 内存缓存，写入后立即生效；包含代理凭据（含密码）：管理接口仅返回给已鉴权的管理员，但订阅 YAML（`/sub?token=...`）会把用户名 / 密码写入链式节点以便客户端连接，因此持有订阅 token 等同于可获取这些凭据 |

### 注册链路

1. 注册请求通过项目在 `_worker.js` 中配置的注册入口发出，全部 `fetch()` 直连
   （入口地址属内部实现细节，不在文档中列出）。
2. **每次**注册 API 调用（WireGuard 的 `POST /reg`（以及可能需要的 `PATCH /reg/{id}`）、MASQUE 的 `POST /reg` + `PATCH /reg/{id}`）
   前都会先用 `crypto.getRandomValues` 做 Fisher-Yates 打乱入口顺序，先试第一个，让请求尽量分散。
3. 入口内部按 4 个版本端点依次降级（`/v0a4471`、`/v0a2158`、`/v0a1922`、`/v0i1909051800`，`CF-Client-Version` 与路径严格对应）：
   遇 429 / `error code: 1015`、其它非 2xx 或响应不是 JSON 就换下一个版本端点；
   网络异常（该入口当前整体不可达）则直接换下一个入口；一个入口的全部版本都失败后才换下一个入口。
4. 所有入口都失败则抛 `RegError`（被限流过是 `RATE_LIMITED`，返回 429；否则是 `FAILED`，返回 502），
   对外只给出中性文案（被限流：`注册服务繁忙，请稍后重试（已尝试 N 次）`；其它：`注册服务暂时不可用，请稍后重试（已尝试 N 次）`），
   不包含入口地址、路径与上游响应正文；响应里带 `tried`（上游请求次数）与 `tries`（各阶段失败记录）。
5. 同一 isolate 内重复点击会去重（`PENDING.wg` / `PENDING.masque`）。

### 已知限制

1. **注册依赖上游注册服务的可用性**。上游偶发不可用或被 Cloudflare 限流（`error code: 1015`）；
   代码会在多个入口间随机切换并在入口内降级版本，但仍需要接受偶发失败并重试。
2. **私钥保存在 KV 里**。`GET /api/keys` 会明文返回私钥，仅限管理员自用导出；请确保 `ADMIN` 足够强，并只在可信网络下调用。
3. **登录页与管理页静态资源都依赖 `ADMIN_RAW_BASE`**。仓库未公开或 raw 不可达时，登录页和完整面板都加载不出来
   （`/` 返回 502 报错页提示检查/更换 `ADMIN_RAW_BASE`），请确认仓库公开或改用可访问的源地址。
4. **订阅 token 没有过期时间**，只随「重置链接」变化；泄露后请立即重置。
5. **VPN Gate 落地节点是公共中继，不保证可用**。中继由志愿者提供、列表几小时换一批，节点可能随时下线、
   限速、端口不可达或握手被拒（`AUTH_FAILED`）。拉不到列表时改用 KV 里的旧库存兜底（最多 24 个），订阅照常可用；
   库存也没有时落地分组里只剩 `🚀 节点选择`；
   分组默认首项就是 `🚀 节点选择`（不套落地），所以不选落地节点时完全不受影响。
6. **落地端点只支持 TCP，且只支持 IPv4**。mihomo 的 openvpn 出站只有 TCP 拨号路径，UDP 中继不会入池；
   VPN Gate 只发 IPv4 地址，订阅里 `ipv6: false`。
7. **家宽 / 机房只是按 `HostName` 做的离线先验**：`HostName` 以 `public-vpn` 开头判为机房（排序靠后），
   其余按家宽（排序靠前）。没有做 IP 画像交叉验证，也不排除机房节点，只影响排序。
8. **落地节点依赖 VPN Gate 公共 API**（`www.vpngate.net`），它的可用性、限流与字段变更不受本项目控制；
   流式读取，请求超时 6 秒，超时会保留已完整收到的行继续解析（避免慢响应时住宅落地节点整池消失）；
   拉不到有效节点时保留 KV 里的旧库存并只下发库存，不会清空已有节点。
9. **FlClash 0.9.6+（Concord 内核）暂不兼容落地节点**。VPN Gate 发的是 **X.509 v1** 客户端证书，
   Concord 的 TLS 路径会报 `UnsupportedCertVersion` 并把全部落地节点 set aside，
   表现就是落地分组里只剩 `🚀 节点选择`——这属于内核兼容性问题，**不是订阅本身有问题**
   （同一份配置用 mihomo v1.19.35 `-t` 校验通过，含落地节点在内的全部节点都被接受）。
   在 Concord 修复前请用 mihomo 内核客户端（Clash Verge Rev / Clash Party / FlClash ≤ 0.9.5）。
   另外内核最低版本要求为 **v1.19.25**（`type: openvpn` 自该版本引入，低版本会拒绝整份配置），
   建议 **≥ v1.19.29**。
10. **链式代理验证依赖 `speed.cloudflare.com` 与 Cloudflare TCP sockets**。`/api/check` 与自定义代理的添加前校验
    都要经代理 CONNECT `speed.cloudflare.com:443` 后请求 `GET /meta`（带 `Host: speed.cloudflare.com`、
    `Referer: https://speed.cloudflare.com/`）查询出口信息，并依赖 Worker 的 `cloudflare:sockets` 能力
    （`connect()`）；CM 代理池条目在面板里验证通过后，添加时会带上 `/api/check` 签发的 `verifyToken` 免重复验证，
    没有、无效或过期的 `verifyToken` 一律由后端重新校验；目标站点不可达、被限流、
    代理不支持 CONNECT / 认证失败 / 超时（12 秒）都会判定为不可用。
    `wrangler.toml` 的 `compatibility_date = 2024-11-06` 已支持该模块，本地 Node 环境无法直接运行。
11. **链式代理的凭据保存在 KV**。`chain:nodes:v1` 里的代理地址、用户名与密码为明文（面板不展示密码明文，
    但 `GET /api/chain` 仅限已鉴权管理员访问）；请保管好 `ADMIN` 密码。订阅 YAML（`/sub?token=...`）为让客户端
    连上认证代理，会把链式节点的用户名与密码原样写入 `proxies:`，**持有订阅 token 等同于可获取这些代理凭据**，
    请像保管密码一样保管订阅链接，泄露后立即在面板重置订阅 token。CM 代理池列表由项目自有代理列表仓库
    （`EDT-Pages/Proxy-List`）维护，代理本身由自有代理池提供；节点可用性仍可能随网络状况变化，失效时请重新测试或更换。
12. **链式落地节点不计入 `/stats`**，也不进入「🚀 节点选择」「⚡ 自动选择」分组，只追加到 `proxies:`
    以及「🏠 落地家宽」「🤖 AI智能体」（两组共享这批链式成员，首项分别为 `🚀 节点选择` 与 `🏠 落地家宽`）；小火箭订阅不包含链式节点。链式节点的「全部测试」（含首次访问自动测试，单项最多尝试 3 次）
    与 CM 代理池验证都由浏览器并发调用 `/api/check`（每个代理一次请求）；CM 池按地区验证（每次只验证当前选中的地区，并发 6），
    避免一次性对上千条代理发起验证与渲染。测试结果缓存只在浏览器本机 `localStorage`（5 分钟有效），
    不写入 KV、不影响订阅内容；节点顺序保存在 `chain:nodes:v1` 的数组顺序里（面板拖拽排序 → `PATCH /api/chain`）。
13. **MASQUE 节点的 `ip-stack.mode` 统一输出 `auto`（不再硬编码 `gvisor`）**，不依赖 `with_gvisor` 构建标签，精简内核也能加载整份配置。
    `auto` 的实际落点随 mihomo 版本变化：**v1.19.30–v1.19.31** 的出站 `ip-stack.mode: auto` 在带 `with_gvisor`
    构建时仍走 gVisor、否则走 MIPS，**v1.19.32 起**固定走 MIPS。`ip-stack` 字段自 **v1.19.30** 引入，没有 `with_gvisor` 的第三方 / 精简内核
    需要 ≥ v1.19.30 才能解析该字段，建议 **≥ v1.19.33**（MIPS 栈修复更完整；MIPS 单条 TCP 大文件下载卡死问题
    #3325 已在 2026-12-17 关闭，v1.19.33 起内置修复后的 mipstack）。
    模板默认 `tun.enable: false`，不受影响；手动开启 TUN 时 `tun.stack: mixed` 仍要求带 `with_gvisor` 的构建，
    需要时可把 `tun.stack` 改为 `system` 或 `mips`。

</details>

---

## 🙏 致谢

- [Cloudflare](https://www.cloudflare.com/) / [Cloudflare WARP](https://1.1.1.1/)
- [VPN Gate](https://www.vpngate.net/) 及其公共中继志愿者（含家宽节点提供者）
- [mihomo（Clash Meta）](https://github.com/MetaCubeX/mihomo)
- [AmneziaWG](https://github.com/amnezia-vpn/amneziawg-go)
- [WireGuard](https://www.wireguard.com/)

本 fork（[ybd156/WARP.yaml](https://github.com/ybd156/WARP.yaml)）仅在上游基础上叠加 DNS 防泄露、隐藏后台入口、敏感流量分流、自定义规则等增强，遵循上游仓库的许可条款。

---

## ⚠️ 免责声明

1. 本项目仅供**教育、科学研究及个人安全测试**之目的。
2. 使用者在下载或使用本项目代码时，必须严格遵守所在地区的法律法规。
3. 作者 **cmliu** 对任何滥用本项目代码导致的行为或后果均不承担任何责任。
4. 本项目不对因使用代码引起的任何直接或间接损害负责。
5. 建议在测试完成后 24 小时内删除本项目相关部署。
