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
- **敏感流量分流 + 落地自动选优**：AI / 流媒体 / 支付等 9 类规则走「🏠 落地家宽」，默认经「🏠 落地自动」url-test 选优；其余流量走 WARP；国内、局域网、网络探测与时间同步直连（内联规则 + geodata 兜底，不依赖规则集下载）。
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

## 🙏 致谢与许可

- 上游项目：[CMToolbox/WARP.yaml](https://github.com/CMToolbox/WARP.yaml)（订阅生成、注册、面板等核心逻辑均来自上游）。
- 本 fork 仅在上游基础上叠加 DNS 防泄露、隐藏后台入口、敏感流量分流与自动同步工作流，遵循上游仓库的许可条款；使用与分发请遵守上游约定及当地法律法规。
