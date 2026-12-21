# 经营中枢 S4 全项目 · 隔离开发与交付报告

> **交付日期**：2026-12-21（Asia/Shanghai）  
> **工作树**：`/Users/Zhuanz/orca/workspaces/anniversary-dashboard/dragonfish`（分支 `18523102883hao-boop/dragonfish`，独立 worktree）  
> **基线**：`origin/main` = `490a1abd841b`（与开发起点一致，未推送、未合并、未发布）  
> **范围声明**：全部改动仅存在于 `operations-console/`；未修改线上数据库、生产配置、既有 Orca 自动化、电视大屏（`tv/`）、企微报单（`report/`、`operations-sync/`、`deploy/report-*`）与体测/CoachMate 模块；未将任何真实数据或密钥外发；未改变旧版业绩看板静态资产与原 CSP。

---

## 一、基线核对与运行引擎

| 项目 | 实测结果 |
| --- | --- |
| 实际运行引擎 | Node `v22.23.1`（`/Users/Zhuanz/.local/bin/node`）、npm `10.9.8`；Orca `1.4.316` |
| Git 起始状态 | `git status` 干净；`origin/main = 490a1abd841b`；开发始于独立 worktree `dragonfish` |
| 既有预览保护 | 45894 静态原型（PID 31003，绑定 `100.100.1.1 / 192.168.68.213 / 192.168.8.42 / 127.0.0.1`）全程存活并返回 200，未重启、未改动 |
| 既有 Orca 自动化（只读核实） | `Sales 28 每周经营复盘（周一 09:00）` id `943aac4e-128c-4639-8ae7-c82fb82eaa72`，`rrule 0 9 * * 1`，`enabled:true`，`agentId:claude`，`lastRunAt` 非空；`Sales 28 每日作战简报（周二至周日 08:30）` id `29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94`，`rrule 30 8 * * 0,2-6`，`enabled:true`，`lastRunAt:null`（首跑计划 2026-12-22 08:30，尚未到达） |
| 基线测试 | `npm run typecheck` 通过；`npm test` 119/119 通过；本轮交付结束时 129/129 通过（含验收后修订新增路由分流测试） |

---

## 二、功能盘点与拆单（完成情况）

| # | 拆单 | 交付内容 | 状态 |
| --- | --- | --- | --- |
| 1 | 经营首页（A1 桌面 / A2 手机 / A3 大字留白 / 平板横竖） | 新增 `web/src/pages/HomePage.tsx`、`web/src/lib/s4-model.ts`、`web/src/components/S4Charts.tsx`、`web/src/styles/s4.css`；正式应用默认首页改为 `/`（`/assessment/`），`/performance` 保留为独立菜单与深链 | ✅ 完成并双端实测 |
| 2 | 决策雷达、未开单预警、全员结构摘要、今日待办、跨页联动 | 雷达 3 卡（核账待核优先 / 昨日实绩 / 双线差距，同一对象时如实标注）、五档缺口明细、单日与累计分图（避免双轴）、产品/卡型结构、昨日对照、全员表/移动卡片、未开单预警、真实任务摘要；下钻 Sheet 覆盖 staff/dept/day/product/tier/audit/nodays；URL 保留 `view/range/dept/tab`；待办携带 `?focus=drafts|pending_review|overdue|my_open|done` 跳转任务盯办并滚动/筛选 | ✅ 完成并实测 |
| 3 | 统计口径与旧看板同源对照 | 前端 BigInt 精确计算与旧版 `/api/performance/snapshot` 完全同源；测试账号、零元占位行过滤；定金计入总实绩/个人、不计入部门卡片；经理无「双部门合计」；金额与笔数双配平在页面与 `window.__S4_AUDIT__` 暴露 | ✅ 实测一致（见第五节） |
| 4 | 旧版业绩看板保留 | `/assessment/performance` 保留原 iframe 四端页面与静态资产（`boss.html` / `boss-m.html` / `boss-mgr/`）、原样深色可视化、原 CSP、角色隔离与深链；未改动 `performance/`、`performance-static.mjs`、`performance-core.mjs` | ✅ 实测 200/同数据 |
| 5 | 统一登录导航与全站浅色 Apple 设计语言 | `AppLayout.tsx` 重写为固定浅色侧栏（桌面）/ 顶部胶囊（平板）/ 顶栏 + 四格底栏 + 侧滑抽屉（手机，安全区仿真通过）；`LoginPage` 浅色门户；任务盯办、经理日报、社媒外壳、电视控制等保留全部原功能并统一浅色主题；仅含 404 防护的点文件静态拦截为通用安全加固 | ✅ 完成；既有用例回归通过 |
| 6 | Sales 28 总监专属简报与证据快照 | `advisor_briefs` 受限存表 + `GET /api/advisor/briefs/latest?kind=morning|weekly`（`resolveDirectorActor`）；严格绑定 `as_of_date / generated_at / schema_version / overall_status / is_green / manager_sync_status / source_errors`；`is_green=false` 强制 `needsVerification=true` 与顶部警示；简报只读预览（`previewMode:'read_only'`） | ✅ 单测 + 真实 PGlite + WebKit 实测 |
| 7 | 页面追问队列、本机 Pull Worker 拉取回写 | `advisor_jobs` 状态机（`queued→leased→running→succeeded|failed|timed_out|canceled`）、`POST /api/advisor/ask` 202 Accepted + `GET /api/advisor/jobs/:jobId`；本机桥 HMAC-SHA256 短时效签名（60s 窗口）接口 `claim/complete/fail/briefs/effects`；`scripts/advisor-bridge.mjs` 主动轮询、脱敏事实包二次校验、快照绑定回写；不暴露任何浏览器直连 Orca | ✅ CLI 桥实测全链路 |
| 8 | 超时/失败保留原问题重试 | 租约到期自动重排一次（`attempt<=2`），总过期标记 `timed_out`；UI 错误卡保留原问题、区间/部门/快照上下文，提供「保留原问题与上下文重试」；重试使用新幂等键、复用原快照绑定 | ✅ 短 TTL 隔离服务实测超时与失败两路径 |
| 9 | 确认后幂等入草稿 → 另行下发 + 效果跟踪 | 复用首选单路径 `POST /api/tasks`（`status='draft'`, `sourceType='chat'`, `createdBy=actor.id`），新增 `sourceDedupeKey` 复用 `source_dedupe_key` 唯一索引并 `ON CONFLICT DO NOTHING` 返回既有草稿；另行下发仍走 `PATCH /api/tasks/:id` 或 `/batch`；不新建第二草稿表、不自动外发、不新建调度器；回访效果采用 BigInt 前后快照差值并固定标注「对照观察，非因果归因」 | ✅ 并发/重复确认、取消零写入、显式下发实测 |
| 10 | 最小权限 SQL 迁移与回退脚本 | `sql/20261222_advisor_bridge_and_task_idempotency.sql`（3 张受限表 + RLS 无放开策略 + 独立 `assessment_advisor_bridge` 角色 + 8 个 RPC + 任务 mutate 幂等扩展）；`deploy/s4-advisor-rollback.sql`（撤销全部新增对象并还原 mutate 原实现） | ✅ PGlite 61/61（含回退后行为） |
| 11 | 隔离预览与实测交付 | 新端口 45896 私网 + 回环可靠托管（自动拉起后端与本机桥）；`scripts/verify-s4-webkit.mjs` 真实 WebKit 全量验收；`docs/s4/screenshots/` 截图与 `results-webkit.json`；e2e 规格更新与新增 | ✅ 204/204 WebKit（验收后修订） |

**未触碰清单（已核对 diff）**：`operations-console/tv/`、`operations-console/report/`、`operations-console/performance/`、`operations-sync/`、`scripts/sync_manager_reports.py`、`scripts/build_sales28_daily_facts.py`、`scripts/run_sales28_refresh.py`、`supabase-migration/`、orchestration 自动化配置、`server.mjs` 中既有 TV/报单/企微/业绩配置逻辑（仅新增参谋上游与桥密钥字段）。

---

## 三、正式接口、数据与安全边界

### 3.1 复用的既有正式接口（未引入模拟数据到正式逻辑）

| 用途 | 接口 | 鉴权 |
| --- | --- | --- |
| 经营首页快照 | `GET /api/performance/snapshot?view=month|year&range=month|week|yesterday` | `resolvePerformanceActor(fresh)`；服务端固定口径（总监/经理） |
| 待办摘要与跨页流转 | `GET /api/tasks`、`POST /api/tasks`、`PATCH /api/tasks/:id`、`PATCH /api/tasks/batch` | `resolveTasksActor(fresh)`；新建/下发/验收仅总监 |
| 经理日报管理动作 | `GET /api/manager-reports/overview` | `resolveDirectorActor(fresh)` |
| 旧版业绩看板 | `/assessment/performance` 及静态资产 | 既有 `servePerformanceStatic` 角色白名单 + 原 CSP |

### 3.2 新增接口（全部仅总监或本机桥签名）

| 方法与路径 | 鉴权 | 行为 |
| --- | --- | --- |
| `GET /api/advisor/briefs/latest?kind=morning|weekly` | 总监 `resolveDirectorActor(fresh)` | 返回最新受限简报（只读预览）、绑定快照引用、回访对照；经理/教练/`report_only`/未登录一律 401/403 |
| `POST /api/advisor/ask` | 总监 `resolveDirectorActor(fresh)` | 校验问题/幂等键/上下文/快照一致性；构造脱敏聚合事实包；入队返回 **202** `{jobId,status,idempotentReplay,needsVerification,expiresAt}`；同一幂等键不同上下文 409 |
| `GET /api/advisor/jobs/:jobId` | 总监 `resolveDirectorActor(fresh)` | 仅返回本人任务视图（无 `factPack`/租约/actor 字段）；`succeeded` 携带答复/证据/预览建议；`failed/timed_out` 返回可重试错误 |
| `POST /api/advisor/bridge/{claim,complete,fail,briefs,effects}` | 无 Cookie 会话；HMAC-SHA256（`timestamp\nnonce\nMETHOD\npath\nbodyHash`，60s 时间窗，独立共享密钥）+ 独立桥令牌 `ADVISOR_BRIDGE_TOKEN`；生产 `server.mjs` 只连真实 Supabase RPC，绝不导入 Mock | `claim` 领取 queued 并租约 150s（覆盖真实 Orca/Claude responder 延迟）；`complete` 校验答复/证据/预览结构、快照绑定一致、`is_green=false` 禁全绿误导；`fail` 标记可重试；`briefs` 以 `run_key` 幂等写入；`effects` 以 `(task_id,issued_date)` 幂等写入 |

### 3.3 数据库迁移（最小权限）

迁移文件：`operations-console/sql/20261222_advisor_bridge_and_task_idempotency.sql`；回退：`operations-console/deploy/s4-advisor-rollback.sql`。

- **新增受限表**（均在 `assessment_private`，开启 RLS，默认零 policy，`REVOKE ALL` 对 `PUBLIC/anon/authenticated/service_role/` 业务角色）：
  - `advisor_briefs`：`run_key UNIQUE`、`snapshot_ref` 一致性 CHECK（`is_green = (overall_status='正常')`）。
  - `advisor_jobs`：`UNIQUE(actor_id, idempotency_key)`、状态 CHECK、快照一致性 CHECK、租约/过期字段。
  - `advisor_effect_observations`：`UNIQUE(task_id, issued_date)`，金额整数分。
- **新增角色**：`assessment_advisor_bridge`（`NOLOGIN NOINHERIT`，仅 EXECUTE 5 个桥 RPC）；`assessment_director_reader` 仅新增 3 个总监参谋 RPC 的 EXECUTE（不授予任何表直读权）。
- **任务幂等扩展**：重定义 `public.assessment_director_task_mutate(text,jsonb)` 的 `create` 分支，接受可选 `sourceDedupeKey`/`dedupeKey`（仅 `status='draft'`），草稿路径 `INSERT ... ON CONFLICT (source_dedupe_key) DO NOTHING`，冲突时返回既有草稿 ID、`count=0, deduped=true`；其他动作/参数行为与原来一致。回退脚本还原原函数体。
- **校验**：`test/advisor-db.mjs` 在 PGlite（真实 PostgreSQL WASM）上执行全部既有迁移 + 新迁移两次（幂等）+ `SET ROLE` 真实切换验证权限矩阵、RLS、状态机、租约超时重排/超时、快照不一致拒绝、全绿误导拒绝（放行「未全绿/需核对」否定式）、简报与回访幂等、任务确认幂等与显式发布、回退脚本撤销与还原，**61/61 通过**。

### 3.4 脱敏防火墙与门禁

- `advisor-core.mjs`：11 位手机号统一脱敏/检测；`raw_record`、`actor_id`、`manager_wecom_id`、`input`、`password/token/secret/cookie` 等字段递归拦截；Bearer/API Key/口令形态拒绝入库；证据引用按类型白名单构造；事实包仅含聚合指标与证据 ID，不含逐单原始行、账号或凭据；`containsFalseGreenClaim` 正向识别「数据全绿/快照已核平/is_green=true」且放行否定式；桥的 HMAC 校验使用常数时间比较。
- 三段式门禁：未点「人工确认入草稿」前零写入（取消/关闭/Esc 均无 API 写调用）；确认后仅 `status='draft'`，须另行在任务盯办下发才转 `open`；全程无外发通道。

### 3.5 复用既有定时（不新建调度器）

- 简报 `automation_id` 绑定既有 ID（`943aac4e…` 周复盘、`29f0b7b9…` 晨报）；本机桥提供 HMAC 受限写入端点与脚本：
  `node scripts/advisor-bridge.mjs --base <BFF/assessment> --secret <HMAC> --ingest-brief <facts.json> --kind morning|weekly --automation-id <id>`，
  由 `facts` 包确定性生成合规简报（强制快照字段，来源异常与 `is_green=true` 冲突直接拒绝），`run_key` 幂等。**未修改既有 Orca 自动化配置**——生产接线需另行审批（见 `deploy/S4-RELEASE.md`）。

---

## 四、隔离环境与私网预览

- **预览端口**：`45896`，可靠托管进程 `scripts/s4-preview-host.mjs`（脱离终端 `PPID=1`，后端/本机桥子进程退出后 600ms 自动重启）。
- **访问地址（电脑与同一私网 iPhone）**：
  - Tailscale 私网：`http://100.100.1.1:45896/`
  - 同 Wi-Fi 局域网：`http://192.168.68.213:45896/`
  - 有线网段：`http://192.168.8.42:45896/`
  - 本机回环：`http://127.0.0.1:45896/`
  - 旧版看板深链：`http://100.100.1.1:45896/assessment/performance`
  - 已有原型：`http://100.100.1.1:45894/`（保持可用，未改动）
- **合成账号（全部虚构）**：总监 `13800000000 / 000000`；经理 `13800000004 / 000004`、`13800000005 / 000005`（首次网页登录必须改密，仅影响内存预览状态，重启托管进程即恢复初始）；教练 `13800000001 / 000001`（管理接口 403）。
- **数据**：内存合成夹具（`test/support/demo-seed.mjs`、`performance-seed.mjs`、`tasks-mock.mjs`、`manager-reports-mock.mjs`、`advisor-mock.mjs`），每次重启清空；与生产无任何连接。正式 `server.mjs` 不导入任何 mock（由 `test/advisor-sql.test.mjs` 静态断言）。
- **日志/PID**：`/tmp/s4-preview-45896/{host,server,bridge}.log`、`host.pid`。停止：`kill $(cat /tmp/s4-preview-45896/host.pid)`；重启：见 `scripts/s4-preview-host.mjs` 头部。
- **本机 Pull Worker**：预览托管同时常驻 `scripts/advisor-bridge.mjs --interval 350 --worker-id local-preview-45896`，通过 HMAC 主动拉取，不开放监听端口。

---

## 五、实测结果（全部在本机隔离环境执行）

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `npm run typecheck` | ✅ 通过 |
| 单元/接口测试 | `npm test`（含 `test/advisor.test.mjs` 6 项、`test/s4-routing.test.mjs` 1 项） | ✅ **129/129** |
| 真实 SQL 隔离库 | `PGLITE_MODULE=… node test/advisor-db.mjs` | ✅ **61/61**（含回退还原） |
| WebKit 全量验收 | `node scripts/verify-s4-webkit.mjs`（对私网 `100.100.1.1:45896` + 进程内隔离服务） | ✅ **204/204**（验收后修订新增 23 项），结果 `docs/s4/results-webkit.json` |
| Chromium e2e（mock-server） | `E2E_USE_MOCK_SERVER=1 E2E_PORT=45902 npx playwright test --config e2e/playwright.config.ts e2e/s4-home.spec.ts e2e/manager-reports.spec.ts e2e/tasks.spec.ts` | ✅ **10 passed / 8 skipped**（跳过项为跨端/非目标视口） |
| 浏览器引擎 | Playwright **WebKit 27.2**（`webkit-2388`，与本仓 `@playwright/test 1.65.1` 匹配；机器同时保留原型使用的 `webkit-2215`）与 Chromium | 均为真实引擎无头实测 |

### 5.1 WebKit 多设备矩阵（只读私网预览，总监）

| 设备 | 视口 | 结果要点 |
| --- | --- | --- |
| 桌面 1280 / 1440 / 1920 | 1280×800 / 1440×900 / 1920×1080 | 固定侧栏 184px（验收后由 216px 收窄）、3 个雷达卡、五档表、≥4 个非空 ECharts canvas、零横向溢出、零错误、BigInt 配平 |
| 平板竖/横 | 768×1024 / 1024×768 | 顶部胶囊导航、单列工作区、表格保留、零溢出（WebKit 桌面滚动条下 768 视口内部宽度 758 仍命中平板断点） |
| 手机 | 375×667 / 390×844 / 430×932 | 顶部栏 + 四格底栏 + 分区 Tab + 移动卡片；注入 `--sim-sat:59px; --sim-sab:34px` 后顶栏 paddingTop≥65px、底栏 paddingBottom≥38px、底栏与部门胶囊触控高度均 ≥44px；输入框字号 16px 防 iOS 聚焦缩放 |

### 5.2 新旧同源口径对照（同一快照、同一账号角色）

| 角色 | 新经营首页（`window.__S4_AUDIT__`） | 旧版 `/assessment/performance` iframe | 结论 |
| --- | --- | --- | --- |
| 总监 | `allActual=19,900.95`、`allGoal=228,600`、`completion=8.7%`、差额 1 条、`moneyOk/countOk=true`、`tierGroupNames=[双部门合计,泳训部,会籍部]` | 旧看板正文包含 `19,900.95`、`228,600`、`8.7%`（同源 `/api/performance/snapshot`） | 一致 |
| 经理 | `scope=manager`、`allActual=17,500.9`、`completion=7.1%`、`allGoal=246,200`（隔离夹具含两部门；生产经理快照由上游按 `staff_scope` 切片）、无「双部门合计」 | `boss-mgr/boss.html` 正文包含 `17,500.9`、`7.1%` | 一致且隔离 |

> 说明：隔离夹具的 `performanceSeed` 为最小合成样本，最大欠额与最低完成率归一为同一人，雷达已如实显示「双线差距 · 同一对象」；`advisor-core` 单测用可区分样本验证了双线不同对象分支。

### 5.3 Sales 28 链路、门禁与防重实测

- 晨报 `is_green=false · 需核对` 与 `is_green=true · 快照核平`（周复盘）双路径均实测；`needsVerification` 警示条与顶部标记正确。
- `POST /api/advisor/ask`：202 + `jobId`；同幂等键同上下文重放返回同一 `jobId`；同键异上下文 409；经理/教练/未登录 401/403。
- 本机桥 CLI 实际进程拉取并回写：响应含 `需核对 / 数据未全绿（is_green=false）`、证据引用、只读预览建议；无手机号/原始行下发（脱敏单测 + 事实包断言）。
- 超时：短 TTL 隔离服务无 Worker 响应 → `timed_out`，错误卡保留原问题与上下文，一键重试成功；Worker 失败回写 → `failed`，同样保留并重试成功。
- 三段式：预览后取消草稿数 4→4；首次确认 4→5（`createdBy=demo_admin`、`sourceType=chat`）；重复确认 5→5 且提示幂等去重；任务盯办 `?focus=drafts` 定位该草稿并经「确认下发」转 `open`（责任人周经理）。并发两次 POST `/api/tasks` 同 `sourceDedupeKey` 最终仅 1 条（接口测试）。
- 回访效果：种子 `+7,160 / +2 笔` 与 `+5,600` 展示；经桥写入新对照后刷新出现 `+500.5`（BigInt 差值）且固定标注「对照观察，非因果归因」。
- 受限简报写入：带 HMAC 的 `bridge/briefs` 写入 `sales28:weekly:2026-12-20` 后，UI 最新周复盘切换为 `is_green=true` 新标题；重复写入返回 `duplicate:true`。
- 隔离数据库（PGlite）：快照不一致回写、`is_green=false` 宣称「数据全绿」、`is_green=true` 但 `overall_status=需核对` 的简报、`open` 任务携带去重键、重复回写/重复简报/重复对照均按预期拒绝或幂等；桥角色调用总监 RPC 被拒。

### 5.4 权限隔离

- 经理桌面/手机：DOM 零 `Sales 28 / 今日晨报 / 本周复盘 / 待审草稿箱 / 经理日报 / 总监合成 / 双部门合计`；不请求 `Sales28Panel`、`ManagerReportsPage` chunk 或 `/api/advisor/*`、`/api/manager-reports/*`；直访 `/assessment/manager-reports` 与 `/api/advisor/briefs/latest`、`/api/advisor/ask`、`/api/manager-reports/overview` 均 403；`/api/tasks`、`/api/performance/snapshot` 返回 200 且为经理口径。
- 教练：`/api/advisor/*`、`/api/manager-reports/overview`、`/api/tasks`、`/api/performance/snapshot` 均 403。
- 经理手机底栏 `首页/盯办/业绩/更多`、首页分区 `首页/待办/预警/更多`；总监手机底栏 `首页/盯办/日报/更多`、首页分区 `首页/Sales 28/待办/更多`。

### 5.5 截图索引（`operations-console/docs/s4/screenshots/`）

- 首页矩阵：`home-desktop_1440.png`（整页）、`home-desktop_1280.png`、`home-desktop_1920.png`、`home-tablet_768_portrait.png`、`home-tablet_1024_landscape.png`、`home-iphone_se_375.png`、`home-iphone_15pro_390.png`、`home-iphone_15promax_430.png`
- 手机流程：`mobile-390-home.png`、`mobile-390-sales28.png`、`mobile-390-more.png`、`mobile-390-drawer.png`、`mobile-sales28-panel.png`、`mobile-sales28-timeout-error.png`、`manager-mobile-home.png`
- 桌面流程：`flow-sales28-reply-desktop.png`、`flow-draft-preview-desktop.png`、`flow-staff-sheet-desktop.png`、`flow-tasks-after-publish.png`
- 子页双端：`page-login-desktop/mobile.png`、`page-tasks-desktop/mobile.png`、`page-manager-reports-desktop/mobile.png`、`page-social-media-desktop/mobile.png`、`page-tv-control-desktop/mobile.png`
- 旧看板保留：`legacy-performance-desktop.png`、`manager-legacy-performance.png`

### 5.6 实测中观察到的既有非阻断现象（未改旧逻辑）

1. 旧版业绩看板 iframe 在 WebKit 加载时会输出一条既有 CSP 样式表控制台提示（`/performance/boss.html`，其严格 `style-src 'self'` 未变）；测试单独记录为 `legacyPerformanceCspNotices`（本轮 2 次），不计入新代码错误，也未改动旧看板或其 CSP。
2. 社媒管理页既有 `127.0.0.1:8787` 探测在私网 IP（100.100.1.1）访问时被 WebKit 本机访问控制拦截，页面按原设计降级显示「本机服务 · 状态未知」；原逻辑与桌面回环行为未改动。

---

## 六、遗留差异与待审批项

1. **生产未部署**：未应用迁移、未改生产库/配置/环境变量、未重启线上服务、未推送/合并/发布；上线步骤见 `deploy/S4-RELEASE.md`。
2. **生产参谋上游需启用**：正式 `server.mjs` 仅在 `PERFORMANCE_UPSTREAM_BASE/API_KEY/DIRECTOR_TOKEN` 存在时创建参谋 RPC 上游，并读取 `ADVISOR_BRIDGE_TOKEN`、`ADVISOR_BRIDGE_HMAC_SECRET`。未配置时前端按设计显示「经营参谋数据源尚未配置 · 待接入」，不会展示任何模拟简报或模拟答复。
3. **真实 Orca 参谋调用适配**：`scripts/advisor-bridge.mjs` 当前内置确定性、基于脱敏事实包的本地参谋 responder，并保留 `runBridgeOnce({responder})` 注入点；将其替换为实际 Orca/Claude CLI 调用需生产审批与凭据托管，未在本次隔离交付中接入外部模型。
4. **既有自动化接线**：按约束未修改两项 Orca 自动化；受限写入端点和 `--ingest-brief` 脚本已就绪。晨报自动化首跑时间为 2026-12-22 08:30（`lastRunAt` 仍为 `null`），首跑实证需到点后观察；周复盘此前仅聊天产出，尚未写入结构化简报。
5. **SQL 验证介质**：使用 PGlite 与既有迁移链做真实 PostgreSQL 语义验证（角色切换、RLS、RPC、回退）；上线前仍建议在预发 Supabase 实例重放同一脚本与 `advisor-db.mjs` 并检查 PostgREST schema reload（迁移末尾含 `NOTIFY pgrst, 'reload schema'`）。
6. **真机与外设**：WebKit 27.2 桌面仿真已覆盖 iPhone 15 Pro/Pro Max/SE 视口、安全区变量与软键盘场景；真实 iPhone Safari（Tailscale、Dynamic Island、原生软键盘与惯性滚动）需真机确认。社媒麦田真实本机服务、真实电视配对与喜报硬件、企微报单回调未在本轮实测（相关代码未改）。
7. **完整 CoachMate 拆分组合 e2e**：当前工作区未提供 CoachMate 隔离目录，`LOCAL_COACHMATE_CONSOLE` 全量组合回归未跑；已更新受影响的 `e2e/` 规格并在 mock-server 下跑通 `s4-home`、`manager-reports`、`tasks`（10 passed / 8 skipped）。
8. **预览状态提示**：预览为内存合成数据；经理首次网页登录改密会变更内存口令，重启托管进程即恢复初始（`13800000004/000004`）。

---

## 七、上线备份与回滚

完整步骤见 **`operations-console/deploy/S4-RELEASE.md`**（备份对象与命令、迁移与验证查询、环境变量与独立桥令牌、本机桥启动方式、灰度与回退顺序、回退 SQL、应急预案）。要点：
- 上线前备份 `assessment_private` 相关对象与环境变量，保留当前发布制品/提交；
- 先应用幂等迁移并验证权限矩阵，再配置 `ADVISOR_BRIDGE_TOKEN` / `ADVISOR_BRIDGE_HMAC_SECRET` 并发布前端与 BFF；
- 回退：移除 `ADVISOR_*` 环境变量并停桥 → 回退应用制品 → 必要时执行 `deploy/s4-advisor-rollback.sql`（会删除新增三表数据并还原任务 mutate 原实现，执行前先导出简报/追问/对照数据）。

---

## 八、交付文件清单

**新增**
- 后端/桥：`src/advisor-core.mjs`、`src/advisor-upstream.mjs`、`src/advisor-mock.mjs`、`scripts/advisor-bridge.mjs`、`scripts/s4-preview-host.mjs`
- SQL：`sql/20261222_advisor_bridge_and_task_idempotency.sql`、`deploy/s4-advisor-rollback.sql`
- 前端：`web/src/pages/HomePage.tsx`、`web/src/lib/s4-model.ts`、`web/src/components/S4Charts.tsx`、`web/src/components/s4/{Sales28Panel,S4Sheet}.tsx`、`web/src/styles/s4.css`
- 测试/验收：`test/advisor.test.mjs`、`test/advisor-sql.test.mjs`、`test/advisor-db.mjs`、`test/s4-routing.test.mjs`、`scripts/verify-s4-webkit.mjs`、`e2e/s4-home.spec.ts`
- 文档与产物：`docs/S4-DELIVERY.md`、`deploy/S4-RELEASE.md`、`docs/s4/results-webkit.json`、`docs/s4/screenshots/*.png`

**修改**
- `server.mjs`（仅新增参谋上游与桥配置）、`src/http-app.mjs`（参谋路由、点文件 404 防护）、`src/tasks-core.mjs`（`sourceDedupeKey` 校验）、`src/route-owner.mjs`（`/api/advisor` 归属）、`scripts/mock-server.mjs` / `scripts/split-local.mjs`（隔离入口装配参谋 Mock 与多宿主绑定，支持 `S4_BIND_HOSTS`）、`test/support/tasks-mock.mjs`（幂等去重模拟）
- 前端：`web/src/App.tsx`、`web/src/components/AppLayout.tsx`、`web/src/pages/TasksPage.tsx`（`?focus=` 跨页定位）、`web/src/lib/api.ts`、`web/src/lib/types.ts`、`web/src/main.tsx`、`web/index.html`（浅色首屏内联背景）、`web/src/styles/s4.css`
- 依赖：`package.json` / `package-lock.json` 新增 `echarts@^5.6.0`
- e2e：`e2e/helpers.ts`、`e2e/admin.spec.ts`、`e2e/mobile.spec.ts`、`e2e/manager-reports.spec.ts`、`e2e/performance.spec.ts`、`e2e/tasks.spec.ts`、`e2e/playwright.config.ts`（`E2E_PORT` 可配，避免占用既有 45892 预览）

---

## 九、验收后修订记录（2026-12-21 · 桌面预览三项反馈）

> 针对浩哥查看桌面预览 `http://127.0.0.1:45896/` 后反馈的三项问题完成修订，追加在同一分支 `feat/sales28-s4-home-advisor-bridge` 并更新 PR #3；未触碰生产、既有自动化与 45894/45896 约束保持（仅按流程重启 45896 托管进程加载新构建）。

### 9.1 布局失衡（左右两栏高度差与下方空白）

- **定位（修改前实测）**：桌面主栏与右侧 Inspector 底部差距：`1440×900` 主栏 2067px vs 右栏 2840px（差 **773px**）、`1280×800` 差 **852px**、`1920×1080` 差 **900px**。根因：右侧栏堆叠了 Sales 28（1506px）+ 今日待办（569px）+ 未开单预警（126px）+ 导航与更多入口（510px），而左栏主分析区约 1860–2100px，导致左栏结束后下方出现大块空白。
- **整改**：
  1. 右侧栏精简为「Sales 28 经营参谋 + 今日待办（桌面展示前 5 条，保留全部任务入口）」；
  2. 新增全宽下方辅助区 `.s4-support-row`：未开单预警 + 导航与更多入口并排（快捷入口桌面 2 列栅格、手机单列），位于主/右栏之后；
  3. 右栏宽度自适应：1440 为 400px、1080–1380 为 370px、≥1700 为 450px；1080–1380 紧凑表格字号/内边距并禁止档位标签折行；
  4. 经理视图（无 Sales 28）桌面改为单列主区 + 辅助区并排，避免另一侧空白；
  5. 平板（752–1079）维持单列顺排、手机维持原分区 Tab（首页 / Sales 28 或预警 / 待办 / 更多），`alerts`/`more` 面板 CSS 选择器同步适配新容器。
- **修订后实测**：左右栏底部差 `1440×900` **4px**、`1280×800` **43px**、`1920×1080` **63px**；整页高度降低至 2428 / 2513 / 2249px（原 2876 / 3068 / 2876px）；无横向溢出，图表 4 个 canvas 正常，平板/手机回归通过。
- **前后对比截图**：
  - `docs/s4/screenshots/home-desktop_1440_before.png` → `docs/s4/screenshots/home-desktop_1440_after.png`
  - `docs/s4/screenshots/home-desktop_1280_before.png` → `docs/s4/screenshots/home-desktop_1280_after.png`
  - `docs/s4/screenshots/home-desktop_1920_before.png` → `docs/s4/screenshots/home-desktop_1920_after.png`

### 9.2 体测入口无法打开

- **生产分流核实（无误）**：`src/route-owner.mjs` 将 `/overview`、`/assessment`、`/students`、`/coaches` 及 `/assessment/...` 同前缀路径判归 `assessment`（CoachMate，`edge.mjs` 转发至 `ASSESSMENT_PORT=4178`）；经营路径与 `/api/advisor/*`、`/api/performance|tasks|manager-reports/*` 归 `operations`。新增 `test/s4-routing.test.mjs` 固化断言。
- **隔离预览根因（已修复）**：45896 为独立经营预览，未挂载 CoachMate（4178），请求 `/assessment/overview` 等路径由经营端 SPA 自身返回；原 `CrossSurface` 对同一 URL 执行 `window.location.replace('/assessment/overview')` 造成整页重载打转、页面空白（实测 `body` 无内容）。菜单链接本身路径正确，无需改动生产分流。
- **修复**：`web/src/App.tsx` 新增 `CoachmateUnavailable` 友好降级页（`data-testid="coachmate-unavailable"`）与 `CrossSurface` sessionStorage 防循环守卫；当经营端 SPA 自行承载 CoachMate 路径时显示「隔离预览 · CoachMate 体测服务未挂载」、当前入口名、生产分流说明与「返回经营首页 / 查看业绩看板」按钮；样式见 `s4.css` `.s4-cross-fallback`。图片：`docs/s4/screenshots/fitness-unavailable-desktop.png`。
- **覆盖**：体测总览 `/assessment/overview`、体测中心 `/assessment/assessment`、学员名册 `/assessment/students`、教练团队 `/assessment/coaches` 及 hash 深链 `#/overview` 均不再白屏/循环；`e2e/s4-home.spec.ts` 与 WebKit 各新增回归。

### 9.3 左侧菜单栏收窄

- CSS 变量 `--s4-sidebar-w: 184px`（176–192px 区间）；同步收窄内边距与图标间距；10 个中文菜单全部单行、无截断（`scrollWidth <= clientWidth + 1`，项高 40px），选中态白底圆角保持舒适；主内容区相应增宽（1440 左栏 750→772px、1920 左栏 1230→1252px）。
- 新增自动断言：`vp_desktop_{1280,1440,1920}_sidebar_narrow_184`、`vp_desktop_*_nav_single_line`、`vp_desktop_*_columns_balanced`、`vp_desktop_*_support_row_below`。

### 9.4 修订后验证汇总

- `npm run typecheck`：通过；`npm test`：**129/129**（新增 `test/s4-routing.test.mjs`）；PGlite `node test/advisor-db.mjs`：**61/61**。
- WebKit 27.2 全量：**204/204**（原 181 项 + 布局平衡/侧栏/体测降级/经理辅助区 23 项）；`docs/s4/results-webkit.json` 已更新。
- Chromium e2e（mock-server）：`s4-home`、`manager-reports`、`tasks` 共 **10 passed / 8 skipped**。
- 45896 预览已重启托管进程（加载最新构建）：`127.0.0.1 / 100.100.1.1 / 192.168.68.213 / 192.168.8.42:45896` 均 HTTP 200；45894 未触碰并保持 200。
- 截图：`docs/s4/screenshots/` 共 38 张 PNG（约 12MB，全部为脱敏合成夹具截图），新增 6 张 before/after 对比与 `fitness-unavailable-desktop.png`。

