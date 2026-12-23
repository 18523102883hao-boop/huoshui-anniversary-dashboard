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
