# 业务上下文与口径（CONTEXT）

仅覆盖本仓（周年庆静态大屏 + `operations-console` 经营中枢 + `operations-sync` / `scripts` 同步）。体测、泳训小程序等专有口径不在本仓范围。

## 1. 核心术语与统计口径

| 术语 | 硬口径 | 依据 |
|---|---|---|
| 企微智能表格原表逐单重算 | 数据源只取两张日报原表 `泳训日报数据` / `会籍日报数据` 的逐单槽位（每人每天最多 10 单），逐单累加得 `daily_amount`，与原表日报合计 `reported_amount` 对账，差额进 `daily_variance` 清单；公式汇总页/看板页损坏公式不作数据源、不采信 | `operations-sync/sync_deals.py` |
| 锁版目标（2026-12 锁版 / 2027 锁版目标待批） | 经理单部门 100% 123,100 / 130% 160,030 / 140% 172,340 元；总监单部门基准 114,300 / 140% 160,020 元（总监内部参考线，不混入经理核账）。2027-01-01 起不沿用 2026-12 常量：经理日报按 `('year','month')` 取 2027 期间快照且 `referenceTargets=null`；2027 锁版目标尚未发布（待批），`accepting_2027` 默认关闭，2027 月度目标与正式收单启用另需审批 | `manager-reports-core.mjs`、`performance-core.mjs`、`manager-reports-upstream.mjs`、`report-upstream.sql`、`operations-sync/LOCAL-CONFIG.md` |
| 会籍「到访」与泳训「体验课」 | 智能表格会籍列 `今日到访` 映射为工作量指标存储键 **`到访`**；泳训列 `今日体验课` 映射为存储键 **`体验课`**。两者是不同部门的独立指标键，不得混填。兼容边界：旧大屏/旧文档曾把会籍到访按「体验课」作为历史显示标签或口语；读取历史数据时按部门区分键名（会籍读 `到访`，泳训读 `体验课`），新写入一律会籍 `到访`、泳训 `体验课`；会籍原表无「明日预约」列 | `sync_workload.py`、`operations-sync/sync_workload.py`、`operations-console/src/manager-reports-core.mjs`、`operations-console/src/tv-core.mjs`、`同步运维说明.md` |
| 经理日报文档定位符 | 公开仓库不保存企微智能表格文档定位符。发版/定时运行前须先在受控环境配置 `WECOM_MANAGER_REPORT_DOC_ID`（或显式传 `--docid`）；缺省时同步脚本清晰报错并以非零状态退出 | `scripts/sync_manager_reports.py`、`deploy/s4-prod/RUNBOOK.md` |
| 0 元空单防复发 | 教练未开单时会在第一单金额填 0（产品/属性/来源为空）：同步层跳过该槽位、不计入逐单成交表，但保留该行日报参与日合计对账；经营首页、业绩看板、电视大屏与参谋事实包一律过滤 `amount <= 0` 与测试账号，0 元占位行不得进入统计、排行或大屏 | `operations-sync/sync_deals.py`、`web/src/lib/s4-model.ts`、`tv/assets/tv-app.js`、`advisor-core.mjs` |
| 报单 400 天会话 | 企微内用账号密码登录后签发持久 `report_only` 会话 Cookie：400 天有效并可在报单时续期，权限仅限本人报单；账号停用、角色资格失效或 `tokenVersion` 变更即撤销。访问管理 API 一律 403 | `server-core.mjs`、`http-app.mjs` |
| 管理后台 12 小时会话 | 管理中枢普通登录会话 12 小时；经理与市场部首次登录必须改密后才能进入受限业务页；角色由服务端按会话与白名单实时判定 | `server-core.mjs`、`rbac-core.mjs`、`http-app.mjs` |
| 双仓拆分 4179 / 4178 | 经营端 `operations-console` 为 4179，承接 `/assessment/` 根与经营路径（业绩、任务、经理日报、营销、社媒、电视、报单、企微回调）；体测端 CoachMate 为 4178，承接 `/overview`、`/assessment`（体测中心）、`/students`、`/coaches`。统一入口 `edge.mjs`（4180 回环，可选 TLS）按 `routeOwner` 分流，生产 nginx 同口径 | `src/route-owner.mjs`、`src/edge.mjs`、`deploy/s4-prod/RUNBOOK.md` |
| 角色与部门 | `admin` 总监（全馆）；`manager` 经理（本部门 + 通用，部门映射 `WEB_MANAGER_DEPARTMENTS`：`huiji` / `yongxun` / `general`）；`marketing` 市场部；`coach` 教练。行级切片在服务端完成，忽略前端传入 role/scope | `rbac-core.mjs` |

## 2. 关键历史架构决定

1. **停用企微自动免登**：企微静默 OAuth 免登入口默认关闭（仅 `WECOM_REPORT_SSO_ENABLED=1` 且企微配置齐全时才装配）；企微 H5 报单使用账号密码建立 `report_only` 持久会话。停用/回滚脚本保留于 `deploy/report-wecom-sso-disable.sql`。
2. **服务端 HTTPS 桥接**：报单经 Supabase Edge Function `assessment-report-bridge` 的 HTTPS 桥（`ASSESSMENT_REPORT_BRIDGE_URL` + `ASSESSMENT_REPORT_BRIDGE_KEY`）或隔离专用测试库访问数据库；BFF 不持有 `service_role`，密钥只在服务端环境变量，不下发浏览器。
3. **28water.cn 既有 HTTPS 与证书**：对外域名沿用现网 HTTPS（TrustAsia RSA 证书由运维在服务器维护，仓库不保存证书、私钥）；`wecom-verify` 探针与入口只经 nginx 443 反向代理到回环端口，不直接暴露后端端口。
4. **同步直连 Supabase、绕开代理**：根 `sync_workload.py` 使用 `build_opener(ProxyHandler({}))` 直连 PostgREST，不受本机 `HTTP(S)_PROXY` 影响；同步逻辑不得隐式依赖本地代理。
5. **服务端口径唯一权威**：业绩看板、经营首页、电视快照与 Sales 28 参谋共用服务端快照与固定映射（admin=总监口径 / manager=经理口径）；电视固定展示目标 344,680（部门各 172,340），隐藏档位名称。
6. **PUBLIC 仓库脱敏**：本仓库为公开仓库，禁止写入真实手机号、密码、私钥、密钥、JWT/Bearer token、本机绝对路径与内部文档定位符；测试仅可使用窄白名单内的合成占位数据。

## 3. 代码与文档地图

- `index.html` / `report.html` / `admin.html` / `cloud.js`：周年庆静态大屏（旧站，保留不扩展）。
- `operations-console/`：经营中枢源码、TV4 大屏、企微报单、测试与部署手册（`docs/S4-DELIVERY.md`、`docs/S7-MARKETING-*.md`、`deploy/REPORT-RELEASE.md`、`deploy/DEPLOY-V2.md`）。
- `operations-sync/`、`scripts/`、`sync_workload.py`：企微智能表格 → Supabase 同步、逐单对账与 Sales 28 每日事实/经理日报刷新。
- `wecom-verify/`：企微 OAuth 第 3 步最小验收探针与 nginx 片段。
- `PRODUCT.md`（产品边界与成功指标）、`AGENTS.md`（工程与验收规则）、`.agents/skills/verify/SKILL.md`（验收技能）。
- 外部归档草案（体测/通用部分）只作背景参考：经营口径以本仓代码、测试与上述文档为准。
