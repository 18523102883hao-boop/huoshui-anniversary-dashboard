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

## 任务盯办 · 会议纪要与持久化白板图（事项 86，2026-12-27）

- `/assessment/tasks` 整合每日会议纪要与文稿（整场会议全貌：官方智能总结、持久化白板配图点击放大、章节时间线、金句精选、默认折叠的完整录音逐字文稿抽屉与关键词筛选；自动剥离得到大脑待办事项）与既有任务盯办闭环（草稿箱 / 拆单下发 / 提交凭据 / 验收 / 硬脱敏 / 来源会议跳回）。
- 可见角色：`admin`、`manager` 与 `WEB_TASKS_VIEWER_PHONES` 白名单命中的市场部负责人（仅记录 `tasksViewerWhitelist` 数量，不打印手机号；未命中白名单的 marketing 与教练一律 403）。
- **默认仅总监可见策略（第九轮，取代自动公开）**：所有新会与历史回填自动同步一律默认 `visibility='director_only'`，分类结果（`auto_team/sensitive/external/unclear`）仅供提示，不构成公开依据；预检、同步脚本、core payload 与 SQL 均禁止按文本、元数据或同步载荷自动公开（同步载荷 `visibility='team'`、`forceVisibility=true` 与 `--force-visibility` 均被忽略）。仅经鉴权的总监（BFF admin 会话 + `assessment_director_reader`）可逐场「向经理公开」/「撤回为仅总监可见」，覆盖纪要、章节、逐字稿与白板图；总监列表/详情返回内容版本，公开请求必须携带当前实际展示版本并由 SQL 在单条 UPDATE 中原子比对（缺失 400、过期 409 并提示重新查看确认、前端不自动重试），旧 RPC 无旁路；撤回无需版本匹配、立即执行；会议同步 SQL 在任何写入前按实际解码图片字节用内置 `decode`/`octet_length`/`sha256` 重算长度与摘要并核对声明值（不一致整笔拒绝保旧，版本指纹使用实际解码值），存在既有会议时先 `SELECT ... FOR UPDATE` 锁行再判定，保证并发同步不覆盖撤回、变更同步与公开交错不留下未审公开内容；经理端 SQL 层硬性只返回 `visibility='team'`，两位经理与白名单市场部负责人仅见已公开内容，任务与草稿权限不变。总监人工决定以 `visibility_locked_by_director` 记录，SQL 以 `content_hash` 识别内容版本：同版本重跑保留决定，内容变化重置为 `director_only` 待总监重新确认（人工撤回锁定保留），失败/不完整同步原子保旧；迁移将旧自动公开记录（未锁定 `team`）转为待审并回填内容指纹，保留人工公开/撤回决定。
- 同步与分类提示：`scripts/sync-getnote-meetings.mjs`（`--note-id` / `--since` / `--dry-run` / `--env`；`--force-visibility` 已废弃仅兼容解析），私人内容 skip 不落库；`--dry-run` 固定输出 `visibility=director_only`、`publishable=no`（含白名单配图仅额外显示 `images=.../unverified:N`），绝不出现 `visibility=team`/`publishable=yes`；改用可解释的正向主体证据（归属元数据 `venue/organization/store/metadata.*` 等显式字段，或明确本馆作为会议主体的句首 `28度晨会/28度活水馆…`、主题归属标签、明确围绕/在本馆召开）独立命中常规业务场景词、无敏感/外部词时仅给出 `triage_status='auto_team'` 分类提示；主办声明识别独立于会议名词，统一处理简写标签（`主办：X` 等）、主动/被动句（`X主办`、`由X主办`、`X主持召开…`）与标题文档主体（`X工作总结`），并列主办拆分；每个来源保留原文并额外仅在该来源内部扫描折叠软换行的文本（绝不跨字段拼接），每个主办或会议归属标记须完整解析且主体唯一指向本馆，否则失败关闭——其他机构/并列/省略等判主体冲突，不明/待定/空标签/悬空标记/代词或通用部门判 `unresolvedOrganizer` 待审；元数据、标题、摘要、章节、逐字稿五类来源分别抽取明确主办方并做双向冲突判定（不依赖具体馆名黑名单）；单纯提及、参考/对标/学习等引用位置、温度数值、否定、他馆主体、联合主体冲突及不确定表述均仅提示待审；归属元数据来自同步输入、非密码学可信，详见交付文档「元数据可信度限制」；`success=true` 空 data/空串/纯空白文稿或摘要、逐字稿/配图失败与部分失败在脚本、core 与 SQL 多层判不完整，首次与恢复均默认仅总监可见，失败原子保旧。
- 增量迁移 `sql/20261227_tasks_meeting_notes.sql`（`assessment_private.meeting_notes` 含 `content_hash` 内容指纹与旧自动公开转待审/人工决定保留 / `meeting_note_assets`，RLS 零 policy，复用既有 3 个最小权限角色）与无损回滚 `deploy/tasks-meeting-notes-rollback.sql`；配图仅允许 `*.umiwi.com` / `*.biji.com` HTTPS 下载并按魔数/3 MiB 校验后 base64 入库，无匿名桶、无 Nginx 变更。
- 验证（第十一轮仅离线合成数据，未接入 GetNote/真实数据/生产）：`npm run typecheck`、`npm test`（277）、PGlite 723 checks、原生 PostgreSQL 17 集成 730 checks（含独立双连接受控交错 7 项）、`npm run test:e2e:meeting-notes`（双端 8 passed）；历史只读预览记录因含真实会议标题已按脱敏要求移除、本版未重跑，详见 `docs/MEETING-NOTES-DELIVERY.md`。

## 客户 CRM 系统（2026-12-27 · P0）

- 经营中枢一级菜单统一「客户 CRM 系统」，企业微信内展示标题「28度客户CRM」（`/crm-pool` 路由文档标题，含登录页与旧深链）；页面路由保持 `/assessment/crm-pool/`，未登录直接打开先显示登录页、登录后停在统一工作台默认「今日待跟进」；旧链接（物理路径 / 尾斜杠 / Hash 深链 / `?crmTab=today|pool|mine`）继续兼容。
- 统一工作台默认「今日待跟进」，主分区为「今日待跟进 / 逾期 / 我的客户」；「客户公海」收为工作台内部入口（不占一级菜单与主分区）。管理看板、领取归属、跟进、退回、角色权限与现有数据均不变（未改 SQL、CRM API、权限口径或数据模型；服务端仅新增 `/crm-pool` 未登录 HTML 导航返回登录壳）。
- 交付说明、截图与验证记录、企微旧试点切换主页/改名与回退步骤见 `docs/CRM-P0-DELIVERY.md`；只读合成预览可用 `node scripts/s4-preview-host.mjs <端口>`（内存 store + mock-server，不连接线上），合成账号见 `scripts/mock-server.mjs`。
- 自动化回归双模式（合成数据）：模拟模式 `mock-server.mjs --allow-reset` 与拆分模式 `split-local.mjs "$LOCAL_COACHMATE_CONSOLE" <端口> --allow-reset`（Playwright webServer 仅在 E2E 显式传参）均支持 `e2e/crm-p0.spec.ts` / `e2e/crm-pool.spec.ts` 每例重置与任意顺序执行；普通启动、`test:split` 与正式 `server.mjs` 不开放重置端点（404）。
