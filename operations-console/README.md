# 经营控制台

统一入口 `/assessment/`，本端构建输出 `dist-web/`。运行 `npm test`、`npm run typecheck` 与 `npm run package`。制品运行与隔离验证见 [运行手册](deploy/DEPLOY-V2.md)。

## 经营中枢 S4（2026-12-21）

- 正式应用默认首页为独立「经营首页」（`/assessment/`），保留旧版业绩看板独立入口 `/assessment/performance` 与原样可视化；统一浅色 Apple 风格导航/登录并保留任务盯办、经理日报（仅总监）、社媒管理、电视大屏、体测入口等全部原功能。
- 总监专属 Sales 28 简报、证据快照、页面追问异步队列（202 + 轮询）、本机 Pull Worker 签名桥、超时/失败重试、确认后幂等入草稿与另行下发、回访对照跟踪（对照观察，非因果归因）。
- 交付报告：`docs/S4-DELIVERY.md`；上线/备份/回滚：`deploy/S4-RELEASE.md`；隔离实测：`docs/s4/results-summary.json` 与 `docs/s4/results-webkit.json`、`docs/s4/screenshots/`。
- 隔离预览（合成数据，不连接线上）：`http://100.100.1.1:45896/`（私网）、`http://127.0.0.1:45896/`（本机），托管脚本 `scripts/s4-preview-host.mjs`；实测脚本 `scripts/verify-s4-webkit.mjs`。

## 营销增长中心 S7（2026-12-23 · P1 首版）

- 新菜单/路由 `/assessment/marketing`「营销增长」（admin / manager / marketing）：工作台、选题库、对标账号、内容模板、宣传任务、业务知识 6 Tab；`/social-media` 麦田发布台为营销闭环放行市场部同事（桌面 iframe / 手机引导卡）。
- 新增 `marketing` 角色白名单 `WEB_MARKETING_PHONES` 与经理部门映射 `WEB_MANAGER_DEPARTMENTS`（`<手机号>=huiji|yongxun|general`）；低粉高赞硬门禁（缺粉丝/约数→待核永不判低粉）、六维评分（圆桌权重待对齐）、服务端行级切片、CSV/JSON 导出。
- 持久化（S7 P2 上线准备，未部署）：`MARKETING_STORE_MODE=postgrest` + 独立令牌 `MARKETING_UPSTREAM_TOKEN`（JWT `role=marketing_bff`）经 Supabase/PostgREST 最小权限 RPC 持久化 8 类营销表；缺配置失败关闭不回退内存；迁移草案 `sql/20261223_marketing_pilot_schema.sql`（`marketing_private` schema、`marketing_bff` 仅 9 个 RPC、RLS 默认 deny、未执行）与回滚 `deploy/marketing-rollback.sql`；上线/备份/回滚/停用清单见 `docs/S7-MARKETING-LAUNCH.md`。
- 隔离预览（合成数据，内存 store）：`npm run build:web && node scripts/mock-server.mjs 45882`，访问 `http://127.0.0.1:45882/assessment/`；合成市场部账号 `13800000006 / 000006`，演示经理 `13800000004`（会籍）、`13800000005`（泳训），首次登录须改密。交付说明见 `docs/S7-MARKETING-P1.md` 与 `docs/S7-MARKETING-LAUNCH.md`。

## 客户 CRM 系统（2026-12-27 · P0）

- 经营中枢一级菜单统一「客户 CRM 系统」，企业微信内展示标题「28度客户CRM」（`/crm-pool` 路由文档标题，含登录页与旧深链）；页面路由保持 `/assessment/crm-pool/`，未登录直接打开先显示登录页、登录后停在统一工作台默认「今日待跟进」；旧链接（物理路径 / 尾斜杠 / Hash 深链 / `?crmTab=today|pool|mine`）继续兼容。
- 统一工作台默认「今日待跟进」，主分区为「今日待跟进 / 逾期 / 我的客户」；「客户公海」收为工作台内部入口（不占一级菜单与主分区）。管理看板、领取归属、跟进、退回、角色权限与现有数据均不变（未改 SQL、CRM API、权限口径或数据模型；服务端仅新增 `/crm-pool` 未登录 HTML 导航返回登录壳）。
- 交付说明、截图与验证记录、企微旧试点切换主页/改名与回退步骤见 `docs/CRM-P0-DELIVERY.md`；只读合成预览可用 `node scripts/s4-preview-host.mjs <端口>`（内存 store + mock-server，不连接线上），合成账号见 `scripts/mock-server.mjs`。
- 自动化回归双模式（合成数据）：模拟模式 `mock-server.mjs --allow-reset` 与拆分模式 `split-local.mjs "$LOCAL_COACHMATE_CONSOLE" <端口> --allow-reset`（Playwright webServer 仅在 E2E 显式传参）均支持 `e2e/crm-p0.spec.ts` / `e2e/crm-pool.spec.ts` 每例重置与任意顺序执行；普通启动、`test:split` 与正式 `server.mjs` 不开放重置端点（404）。
