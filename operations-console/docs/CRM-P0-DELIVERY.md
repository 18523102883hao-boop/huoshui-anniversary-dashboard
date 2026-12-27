# 客户 CRM 系统 · P0 交付说明

> 日期：2026-12-27｜工作区：`<本地工作区>`｜分支：`18523102883hao-boop/lingcod`（本地提交：首轮 P0 `9128117` + 复核整改 `d8edbc3` + 第二轮独立复核修复最新本地提交；均未 push、未开 PR）｜基线：`6a514289b9f2a1722349b4ac5a0d3caa660cac0f`（`origin/main` 已合入 PR #9，含 CRM 客户公海全部 R1–R10 整改）。
> 红线遵守：**仅 P0；未改生产配置/部署/生产库、未改企微后台、未接触真实客户数据或真实外呼/外发**；全部验证使用 mock-server 合成夹具与合成账号；未改任何 SQL 迁移、数据模型或角色权限口径。

---

## 1. 基线核验与本地提交

1. 已执行 `git fetch origin main`：`FETCH_HEAD` / `origin/main` 为 `6a514289b9f2a1722349b4ac5a0d3caa660cac0f`（Merge pull request #9），`git merge-base --is-ancestor 6a51428 FETCH_HEAD` 成功，确认远端 main 已包含 PR #9；起点工作树干净，未覆盖任何已有改动。
2. 首轮本地提交 `9128117`：统一命名 / 统一工作台默认今日待跟进 / 逾期 / 客户公海内部入口 / 旧链接兼容 / 单测与双端回归 / 交付文档。
3. 复核整改本地提交 `d8edbc3`：企微入口未登录默认页服务端壳修复、共享合成夹具顺序依赖消除与 P0 用例独立成文件、双端复跑、截图与结果交付汇总。
4. 第二轮独立复核修复本地提交（本分支最新提交）：按 `<外置盘证据目录>/crm-blind-47e3185/review.md` 先复现再修复拆分模式两套 CRM 用例无条件重置 404；模拟/拆分两套本地合成夹具按环境隔离、各自仅显式 `--allow-reset` 开启重置，拆分联调补全同源合成 CRM 人员夹具；正式服务本地复核匿名 HTML 200 / API 401 / 重置 404（详见 §4.1、§4.4）。

---

## 2. P0 范围与实现

| 要求 | 实现 | 位置 |
|---|---|---|
| 经营中枢一级菜单统一「客户 CRM 系统」 | 侧栏、平板胶囊、手机抽屉统一「客户 CRM 系统」；教练手机底栏简称由「公海」改为「客户」；页面一级标题同步「客户 CRM 系统」；旧一级菜单名「客户公海」不再出现于菜单/页面标题 | `web/src/lib/crm-workbench.ts`、`web/src/components/AppLayout.tsx`、`web/src/pages/CrmPoolPage.tsx` |
| 企微展示「28度客户CRM」 | `/crm-pool` 路由（含物理路径、尾斜杠、Hash 深链、登录页、旧 `?crmTab=` 深链）文档标题统一设为「28度客户CRM」，离开 CRM 路由恢复「28° 活水泳训 · 管理中枢」；页面副标题同步展示「28度客户CRM」；企微应用显示名改名与主页切换见 §6（待审批，未执行） | `web/src/App.tsx`、`web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx` |
| 企微入口默认页（未登录直开 `/assessment/crm-pool/`） | 浏览器/企微 WebView 未登录以 HTML 导航直接打开 `/crm-pool`（含尾斜杠、旧深链查询串）时，服务端返回 SPA 壳（200 HTML）而非 401 JSON；前端展示登录页（标题「28度客户CRM」），登录后停留在 `/assessment/crm-pool/` 并默认「今日待跟进」。已登录角色仍经 `resolveCrmPoolActor` 校验（市场部等 403）；非 HTML 请求（curl/脚本）与全部 `/api/*` 未登录仍 401；壳文件不含任何客户数据 | `src/http-app.mjs`（`serveStatic`）、`web/src/App.tsx`、`web/src/pages/LoginPage.tsx`（未改） |
| 统一工作台默认「今日待跟进」 | 工作台主分区固定为「今日待跟进 / 逾期 / 我的客户」，无参数或未知参数默认选中「今日待跟进」（含管理看板切回统一工作台后）；视图切换按钮「员工工作台」统一为「统一工作台」；今日待跟进分区标题、空态与计数保留并更名 | `web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx` |
| 显示「逾期」 | 新增「逾期」主分区（Tab 计数 + 服务端既有 `overdue` 字段）：列出当前在库逾期客户，展示逾期原因（24 小时内未首跟 / 连续 7 天未跟进）、领取/最近跟进/下次跟进时间、脱敏手机号、来源与意向；点击进入客户详情并可返回；逾期提醒条新增「查看逾期 ›」直达按钮；页面内旧「超期」文案统一为「逾期」 | `web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx` |
| 显示「我的客户」 | 保留既有「我的客户」主分区、跟进中列表、已成交/无效停联历史与分页，计数显示在 Tab 上 | `web/src/pages/CrmPoolPage.tsx` |
| 客户公海收为内部入口 | 客户公海不再占用一级菜单与工作台主分区；在统一工作台内以二级入口卡片「客户公海 · 内部入口」呈现（显示在库 `X/20` 与脱敏提示），点击进入既有公海脱敏列表/筛选/分页/领取/详情，提供「‹ 返回统一工作台」回到进入前分区（默认今日待跟进）；`?crmTab=pool` 仍直接进入公海内部视图 | `web/src/pages/CrmPoolPage.tsx`、`web/src/styles/crm-pool.css` |
| 兼容旧链接 | 路由保持 `/crm-pool`（`/assessment/crm-pool`、`/assessment/crm-pool/`、`/assessment/#/crm-pool`、`/console/crm-pool` 不变）；`?crmTab=today|pool|mine` 兼容物理路径查询串与 Hash 深链查询串 `#/crm-pool?crmTab=pool`；未知值回落「今日待跟进」；新增 `?crmTab=overdue`；未登录深链 `/assessment/crm-pool/?crmTab=pool` 与 `/assessment/#/crm-pool?crmTab=mine` 登录后保留分区；`/assessment/crm-pilot/` 仍不归本仓库 `route-owner` 接管，旧四人试点与回退路径零改动 | `web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx`、`src/http-app.mjs`、`test/s4-routing.test.mjs` |
| 兼容领取归属、跟进、退回、角色权限与现有数据 | BFF `/api/crm-pool/*`、12 个最小权限 RPC、4 张表、RLS、原子领取/库容 20/冷却/回收/主管回池与转交、admin/manager/coach 权限与 marketing 403、部门隔离与失败关闭全部沿用；前端保留原 `data-testid` 与交互（领取、模拟拨号、跟进、预约、成交、退回、停联、时间线、管理看板、模拟导入）。服务端仅新增 `/crm-pool` 未登录 HTML 导航返回登录壳（见上），不改变任何数据/权限规则 | 未改 `sql/`、`deploy/`、`src/crm-pool-*`、`src/rbac-core.mjs`；`e2e/crm-pool.spec.ts` 与 `npm test` 回归通过 |
| 正式服务与合成夹具分环境隔离 | 正式 `server.mjs`/`src/http-app.mjs` 不提供任何合成夹具重置端点（本地实跑重置 404）；`mock-server.mjs`（模拟模式）与 `split-local.mjs`（拆分模式）仅在 E2E 显式 `--allow-reset`（或 `E2E_ALLOW_RESET=1`）时开放本地测试重置，常规预览/`test:split` 默认关闭且仅绑定 `127.0.0.1`；拆分联调补全与 mock 同源的合成 CRM 部门映射/在职目录/合成拨号策略，支持拆分模式完整运行 CRM 用例 | `scripts/mock-server.mjs`、`scripts/split-local.mjs`、`e2e/playwright.config.ts`、`e2e/helpers.ts`、`test/crm-pool.test.mjs` |

说明：
- 「逾期」视图完全使用服务端 `bootstrap` 已下发的 `myLeads[].overdue / overdue_kind` 与 `overdue / overdueLeadIds`，不新增接口、不新增字段、不改存储。
- 「客户公海」内部入口不改变脱敏与权限规则：公海列表仍只显示脱敏姓名/手机号，领取后才解锁明文，并发领取仍由服务端原子锁保证。
- 仅 P0：未做企业微信自动登录/SSO 接入、未做真实数据导入、未改真实拨号策略（`CRM_POOL_SYNTHETIC_ONLY` 默认开启，合成客户一律仅走模拟拨号弹层）。

---

## 3. 修改文件清单

| 文件 | 说明 |
|---|---|
| `operations-console/web/src/lib/crm-workbench.ts`（新增） | P0 统一命名常量（菜单/企微标题/公海内部入口）、工作台分区定义、`resolveCrmTab` 旧链接解析、`overdueReasonLabel`、`documentTitleForRoute` |
| `operations-console/web/src/App.tsx` | 按规范化路由设置 `document.title`（`/crm-pool` → 「28度客户CRM」，其余恢复原标题） |
| `operations-console/web/src/components/AppLayout.tsx` | 一级菜单「客户 CRM 系统」+ 底栏简称「客户」 |
| `operations-console/web/src/pages/CrmPoolPage.tsx` | 统一工作台三主分区（今日待跟进/逾期/我的客户）+ 公海内部入口与返回 + 逾期视图 + 页面标题/副标题/「统一工作台」按钮 + 逾期文案统一 + 退回后返回分区记录 |
| `operations-console/web/src/styles/crm-pool.css` | Tab 计数徽标与公海内部入口卡片样式（双端响应式） |
| `operations-console/src/http-app.mjs` | `/crm-pool` 未登录 HTML 导航返回 SPA 登录壳（仅 `AUTH_REQUIRED` 401 + HTML 导航/`Sec-Fetch-Mode: navigate`）；已登录角色、非 HTML 请求与全部 API 不变 |
| `operations-console/scripts/mock-server.mjs` | 模拟模式本地合成夹具：仅 E2E `--allow-reset` 开启重置端点（重建内存 store/handler），隔离预览/常规演示不开启，只绑定回环 |
| `operations-console/scripts/split-local.mjs` | 拆分模式本地合成夹具：仅 E2E `--allow-reset`（或 `E2E_ALLOW_RESET=1`）在回环边缘重建 CoachMate+经营端内存后端（新共享 store 与 mock 上游）；补全同源合成 CRM 部门映射/在职目录/合成拨号策略，使拆分模式双端 CRM 全流程可跑 |
| `operations-console/test/crm-workbench.test.mjs`（新增） | P0 命名、默认分区、逾期原因、旧链接解析、文档标题与页面源码契约单测 |
| `operations-console/test/s4-routing.test.mjs` | 断言 CRM 旧链接仍归经营端、`/assessment/crm-pilot/` 不被本仓库接管 |
| `operations-console/test/crm-pool.test.mjs` | 新增「P0 企微入口与壳保护」单测：未登录 HTML 导航 200 壳（不含客户数据）/ 非 HTML 与 API 401 / 市场部壳与 API 403 / 已登录教练与总监 200 / 正式 BFF 重置端点 404 |
| `operations-console/e2e/crm-p0.spec.ts`（新增，独立 P0 套件） | P0 双端回归：菜单/企微标题/统一工作台默认今日待跟进/逾期/内部入口/旧链接/权限/领取归属-跟进-退回/手机端/企微入口默认页/旧深链未登录；每用例前重置合成夹具，顺序无关；拆分布局下手机端先进入经营端 CRM 再断言 S4 底栏/抽屉 |
| `operations-console/e2e/crm-pool.spec.ts` | 适配公海改为内部入口后的入口点击与三 Tab + 内部入口断言；新增每用例前合成夹具重置（不再包含 P0 用例） |
| `operations-console/e2e/helpers.ts` | 新增 `resetSyntheticState`（调用 mock-server / split-local 仅在 `--allow-reset` 下开放的本地重置端点，404 即失败不吞错） |
| `operations-console/e2e/playwright.config.ts` | mock-server 与 split-local 的 E2E webServer 启动均显式追加 `--allow-reset`；桌面/手机 testMatch 纳入 `crm-p0.spec.ts` |
| `operations-console/e2e/admin.spec.ts`、`e2e/mobile.spec.ts` | 一级菜单/抽屉菜单顺序断言同步「客户 CRM 系统」 |
| `operations-console/README.md` | 新增「客户 CRM 系统（P0）」说明与本文档链接 |

---

## 4. 验证结果（全部隔离 / 合成数据）

| 验证 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 退出 0，0 error；日志 `<外置盘证据目录>/crm-p0-fix-20261227/typecheck.log` |
| 全量单测 + 接口测试（含 build:web） | `npm test` | **265 / 265 通过**（0 失败 0 跳过；含 `crm-workbench.test.mjs` 5 项、`crm-pool.test.mjs` 企微入口壳保护与正式重置 404 等；既有 CRM/营销/路由/权限测试全部通过）；日志 `crm-p0-fix-20261227/unit.log` |
| 模拟模式合并全量（admin + crm-p0 + crm-pool + mobile + s4-home） | `E2E_USE_MOCK_SERVER=1 E2E_PORT=<空闲端口> LOCAL_CHROME="<本机 Chrome>" ASSESSMENT_SCREENSHOT_DIR="<外置盘证据目录>/crm-p0-e2e-shots-20261227" npx playwright test --config e2e/playwright.config.ts e2e/admin.spec.ts e2e/crm-p0.spec.ts e2e/crm-pool.spec.ts e2e/mobile.spec.ts e2e/s4-home.spec.ts` | **25 passed / 19 skipped / 0 failed（44 tests，1.8m）**；日志 `crm-p0-fix-20261227/playwright-mock-merged.log` |
| 拆分模式合并全量（同上，`LOCAL_COACHMATE_CONSOLE=<CoachMate 隔离夹具>`） | 同上命令改为设置 `LOCAL_COACHMATE_CONSOLE`（不设 `E2E_USE_MOCK_SERVER`），由 `split-local.mjs --allow-reset` 承载模拟混合后端 | **32 passed / 12 skipped / 0 failed（44 tests，2.1m）**；日志 `crm-p0-fix-20261227/playwright-split-merged.log` |
| 拆分模式修复前复现（d8edbc3） | 拆分模式单跑 `e2e/crm-p0.spec.ts -g "企微入口默认页"` 与 `e2e/crm-pool.spec.ts -g "路由一致"` | 分别 **2 failed（desktop+mobile）**，均为 `合成夹具重置失败 HTTP 404`；日志 `crm-p0-fix-20261227/split-repro-before.log`、`split-repro-before-crmpool.log`（修复前复现）→ 修复后对应入口/深链用例拆分双端 4 passed（`split-after-smoke.log`） |
| 正式服务与普通本地夹具端点核对 | 本地清空环境启动正式 `server.mjs`（仅端口+本地会话密钥）；普通 `mock-server.mjs` / `split-local.mjs` 不带 `--allow-reset` | 正式服务：匿名 HTML `/assessment/crm-pool/` **200 text/html**、匿名 API `/assessment/api/crm-pool/bootstrap` **401**、重置 `POST /assessment/api/__e2e/reset` / `POST /api/__e2e/reset` / `GET` 均 **404**；普通 mock 与普通 split-local 重置均 **404**；日志 `crm-p0-fix-20261227/public-endpoints-check.log` |

### 4.1 分环境合成夹具隔离与顺序独立（第二轮独立复核修复）

- **复核问题先复现（d8edbc3）**：拆分模式（`LOCAL_COACHMATE_CONSOLE` 启动 `split-local.mjs`）下，`crm-p0.spec.ts` 与 `crm-pool.spec.ts` 的 `test.beforeEach` 无条件调用 `resetSyntheticState` 请求 `POST /assessment/api/__e2e/reset`，而拆分边缘无此路由 → 双端 404、测试正文未执行（`split-repro-before.log` 2 failed、`split-repro-before-crmpool.log` 2 failed）。
- **修复方式（不跳过用例、不吞错、不给正式服务开放重置）**：
  - 正式服务 `server.mjs` / `src/http-app.mjs` 不新增任何重置路由；本地实跑正式服务重置 404（§4 表）。
  - 模拟模式 `scripts/mock-server.mjs` 与拆分模式 `scripts/split-local.mjs` 各自独立承载本地合成夹具，仅在显式 `--allow-reset`（或 `E2E_ALLOW_RESET=1`）时开放测试专用 `POST /assessment/api/__e2e/reset`（及 `/api/__e2e/reset`）；普通启动、隔离预览、`test:split` 均不开启（实测 404）；两者均只绑定 `127.0.0.1`。
  - 拆分模式重置时重建 CoachMate 与经营端两个内存后端（新的共享 `demoSeed` store 与 mock 上游，等价每例全新内存后端）；`split-local.mjs` 补齐与 mock-server 同源的合成 CRM 部门映射、在职员工目录与合成拨号策略（仅本地合成演示数据，真实人员配置仍只走生产 root-only env），使拆分模式能够完整运行 CRM 领取/跟进/退回/看板用例。
  - Playwright webServer 仅在 E2E 启动时向 mock-server 或 split-local 显式传 `--allow-reset`；`resetSyntheticState` 对 404/非预期响应直接失败，无吞错、无跳过。
  - 正式 BFF 重置 404 断言已加入 `test/crm-pool.test.mjs` 单测。
  - 测试适配：拆分模式下教练从 `/assessment/` 登录默认落地真实 CoachMate `/overview`（mock 模式为经营端降级壳），`crm-p0.spec.ts` 手机端用例先进入经营端 CRM 页面再断言 S4 手机底栏/抽屉（未跳过任何用例，两种模式均通过）。
- **最终复跑（同一本地提交）**：模拟模式合并全量 **25 passed / 19 skipped / 0 failed（44 tests，1.8m）**；拆分模式合并全量 **32 passed / 12 skipped / 0 failed（44 tests，2.1m）**；两模式均保持每用例 `beforeEach` 重置与幂等导入，`crm-p0` 文件先于 `crm-pool` 执行仍全过，顺序独立。

### 4.2 19 项 skipped 核实与双端覆盖

- 最终合并运行 44 tests 中 19 项 skipped，逐条核实详见 `<外置盘证据目录>/crm-p0-delivery-20261227/results/skip-audit.md`：
  - **跨视口显式专项 11 项**：`crm-pool.spec.ts` 6 项（desktop 跳过 3 项手机端专项；mobile 跳过 3 项桌面专项）、`crm-p0.spec.ts` 2 项（desktop 跳过手机端专项 1 项；mobile 跳过桌面专项 1 项）、`s4-home.spec.ts` 3 项（mobile 跳过 3 项桌面专项）。均通过 `test.skip(isMobile)` / `test.skip(!isMobile)` 显式声明，对端项目均有等价覆盖并通过。
  - **mock 模式 CoachMate 拆分夹具边界 8 项**：`admin.spec.ts` 6 项 + `mobile.spec.ts` 2 项，均通过 `test.skip(MOCK_MODE, COACHMATE_FIXTURE_NOTE)` 显式声明；这些用例验证 CoachMate 体测端（4178）页面/抽屉，本地 mock-server 未挂载 CoachMate 拆分夹具，属既有 mock 边界，非 CRM P0 功能；拆分模式需 `LOCAL_COACHMATE_CONSOLE` 夹具，本轮未跑。
  - 无任何因选择器失配、超时、环境缺失或未加 `test.skip` 的隐式跳过；无任何 CRM P0 用例被跳过（桌面/手机各 1 个专项在另一视口跳过，且对应视口有对应用例）。
- 拆分模式合并运行 44 tests：**32 passed / 12 skipped / 0 failed**。12 项跳过均为显式条件跳过：`crm-p0.spec.ts` 跨视口 2 项、`crm-pool.spec.ts` 跨视口 6 项、`s4-home.spec.ts` 4 项（手机 3 项桌面专项 + 桌面 1 项 `test.skip(Boolean(process.env.LOCAL_COACHMATE_CONSOLE))` 的 mock-only 降级页用例）；mock 模式曾跳过的 8 项 CoachMate 边界用例（admin 6 + mobile 2）在拆分模式全部通过。

双端覆盖矩阵（均已实跑通过）：

| P0 能力 | 桌面 1440×900 | 手机 390×844 |
|---|---|---|
| 一级菜单统一「客户 CRM 系统」 | `crm-p0` 桌面用例（侧栏 12 项逐字断言、无「客户公海」）+ `admin.spec.ts` | `crm-p0` 手机端用例（底栏「客户」/顶栏/抽屉）+ `mobile.spec.ts` 抽屉逐字断言 |
| 企微标题「28度客户CRM」 | `crm-p0` 桌面/企微入口/旧深链用例 + `crm-workbench` 单测 | `crm-p0` 手机端/旧链接/企微入口/旧深链用例（登录前后标题） |
| 企微入口默认页（未登录直开 `/crm-pool/` → 登录页 → 默认今日待跟进） | `crm-p0` 企微入口用例（admin 登录；企微 UA 匿名壳 200 HTML） | `crm-p0` 企微入口用例（coach 登录；企微 UA 匿名壳 200 HTML） |
| 统一工作台默认「今日待跟进」+ 三主分区 | `crm-p0` 桌面 / 旧链接 / 逾期 / 企微入口用例 | `crm-p0` 旧链接 / 逾期 / 手机端 / 企微入口用例 |
| 「逾期」视图（列表、原因、进入详情并返回） | `crm-p0` 逾期用例（合成服务端逾期响应） | `crm-p0` 逾期用例（同一断言） |
| 「我的客户」分区 | `crm-p0` 桌面 / 旧链接 / 旧深链用例 | `crm-p0` 手机端 / 旧链接 / 旧深链用例 |
| 「客户公海」内部入口与返回原分区 | `crm-p0` 桌面（今日/我的客户进入并返回）/ 旧链接 / 旧深链用例 | `crm-p0` 手机端（进入公海并返回）/ 旧链接 / 旧深链用例 |
| 旧链接（物理、尾斜杠、Hash、`?crmTab=`、未登录深链） | `crm-p0` 旧链接与旧深链用例 + `s4-routing` / `crm-workbench` 单测 | `crm-p0` 旧链接与旧深链用例 + 单测 |
| 领取归属 → 跟进 → 退回 | `crm-p0` 旧链接与权限用例 + `crm-pool` 桌面全闭环 | `crm-p0` 旧链接与权限用例 + `crm-pool` 手机端全流程 / R3-04 / R4-02 |
| 权限（401/403、角色可见性、市场部禁止、管理接口 403） | `crm-p0` 旧链接与权限用例 + `crm-pool.test.mjs` / `crm-pool-r1.test.mjs` / `crm-pool` 管理看板用例 | `crm-p0` 旧链接与权限用例 + 手机端无管理看板切换断言 |

### 4.3 企微入口默认页、旧深链与权限核验

- 未登录 HTML 导航（含企微 UA、`Accept: text/html`）：`/assessment/crm-pool/`、`/assessment/crm-pool`、`/assessment/crm-pool/?crmTab=pool` 均返回 200 SPA 壳（含 `<base href="/assessment/">`，不含任何 `1390001/1390002` 客户手机号、不跳转企微报单 OAuth）；普通无头请求（非 HTML）与 `/api/crm-pool/*` 未登录仍 401。
- 浏览器/企微仿真流程（桌面 admin、手机 coach）：打开 `/assessment/crm-pool/` → 登录页（文档标题已为「28度客户CRM」，非 401 JSON）→ 登录后 URL 保持 `/assessment/crm-pool/`、页面「客户 CRM 系统」、默认选中「今日待跟进」并渲染今日分区与内部入口。
- 旧深链未登录：`/assessment/crm-pool/?crmTab=pool` → 登录后直达公海内部入口（325 条合成公海、`aria-current=page`），点「返回统一工作台」默认回今日待跟进；退出后 `/assessment/#/crm-pool?crmTab=mine` → 登录后保留「我的客户」分区。
- 权限：已登录市场部（合成 `13800000006`）访问 CRM 壳与全部 CRM API 均 403；未登录访问 `/api/crm-pool/bootstrap` 与非 HTML 壳请求 401；一线教练无「管理看板」切换且 `/api/crm-pool/admin/overview` 403；已登录教练/总监获取壳 200；原 12 个最小权限 RPC / 4 张表 / RLS / 部门隔离 / 导入仅总监等既有单元与接口测试全部通过。

### 4.4 正式服务与夹具重置端点核对（本地实跑）

- 本地清空环境仅配置 `PORT` 与本地会话密钥启动正式 `server.mjs`（无生产配置/无真实数据）：`GET /assessment/crm-pool/`（`Accept: text/html`）返回 **200 `text/html`**（含 `<base href="/assessment/">` 的登录壳）；`GET /assessment/api/crm-pool/bootstrap` 匿名 **401**；`POST /assessment/api/__e2e/reset`、`POST /api/__e2e/reset`、`GET /assessment/api/__e2e/reset` 均 **404**（`public-endpoints-check.log`）。说明：正式入口未配置会话/网关/CRM 持久化/人员配置时仅证明匿名壳与权限边界，不能由 200 推断登录可用。
- 普通 `mock-server.mjs`（不带 `--allow-reset`）与普通 `split-local.mjs`（不带 `--allow-reset`）重置均 **404**，仅回环监听；仅 Playwright E2E 启动命令显式传 `--allow-reset`。
- 说明：本轮未执行任何生产、推送、PR、外发或真实数据操作；全部为本地合成数据。

---

## 5. 截图、结果与只读预览

### 5.1 可直接交付的双端截图与结果

- 交付目录：`<外置盘证据目录>/crm-p0-delivery-20261227/`
  - `screenshots/desktop/`（17 张，1440×900）：`crm-p0-desktop-today.png`（默认今日待跟进 + 侧栏「客户 CRM 系统」+ 公海内部入口）、`crm-p0-desktop-overdue-tab-empty.png`、`crm-p0-desktop-overdue.png`（合成逾期客户与原因）、`crm-p0-desktop-pool-entry.png`、`crm-p0-desktop-after-return.png`、`crm-p0-desktop-wecom-entry-login.png`（未登录企微入口登录页）、`crm-p0-desktop-wecom-entry-today.png`（登录后默认今日待跟进）、`crm-p0-desktop-wecom-deeplink-pool.png`、`crm-p0-desktop-wecom-deeplink-mine.png`，以及既有管理看板/导入对账/概览/动作/脱敏公海/拨号/退回弹层/冷却等 8 张回归截图。
  - `screenshots/mobile/`（19 张，390×844）：`crm-p0-mobile-today.png`、`crm-p0-mobile-overdue-empty.png`、`crm-p0-mobile-overdue.png`、`crm-p0-mobile-pool-entry.png`、`crm-p0-mobile-after-return.png`、`crm-p0-mobile-wecom-entry-login.png`、`crm-p0-mobile-wecom-entry-today.png`、`crm-p0-mobile-wecom-deeplink-pool.png`、`crm-p0-mobile-wecom-deeplink-mine.png`、`18-mobile-nav.png`（抽屉「客户 CRM 系统」），以及既有手机端全流程/脱敏/详情/拨号/退回弹层/历史加载/并发分页 9 张回归截图。
  - `results/`：`playwright-mock-merged.log`（25/19/0）、`playwright-split-merged.log`（32/12/0）、`split-repro-before.log`、`split-repro-before-crmpool.log`、`split-after-smoke.log`、`public-endpoints-check.log`、`typecheck.log`、`unit.log`、`skip-audit.md`（mock 19 项逐条）、`skip-audit-split.md`（split 12 项逐条）、`verification-summary.json`、`preview-check.log`，以及前轮 `playwright-p0-standalone.log`/`playwright-crm-pool-standalone.log`/`playwright-order-isolation.log`/`playwright-merged.log`；`README.md` 为交付索引。第二轮原始日志位于 `<外置盘证据目录>/crm-p0-fix-20261227/`。
- 原始未筛选截图池：`<外置盘证据目录>/crm-p0-e2e-shots-20261227/`（44 张，含 admin/mobile/S4 首页回归截图）。

### 5.2 只读隔离预览（合成数据，内存 store，不连接线上/生产）

- 宿主：`scripts/s4-preview-host.mjs`（PID 记录与日志 `<外置盘证据目录>/crm-p0-preview-45896/`：`host.pid`、`host.log`、`server.log`），父进程 pid 1 脱离终端持续运行，子进程退出自动重启；当前监听 `127.0.0.1:45896`、`100.100.1.1:45896`、`192.168.68.213:45896`、`192.168.8.42:45896`（`preview-check.log` 记录 4 地址健康检查 200、`/assessment/` 200、`/assessment/crm-pool/` HTML 200 / 非 HTML 401，静态资源与 `dist-web` 一致）。
- 访问地址：
  - 手机同场馆 Wi-Fi：`http://192.168.68.213:45896/assessment/crm-pool/` 或 `http://192.168.8.42:45896/assessment/crm-pool/`
  - 手机/电脑已连 Tailscale：`http://100.100.1.1:45896/assessment/crm-pool/`
  - 本机：`http://127.0.0.1:45896/assessment/crm-pool/`
- 手机访问前提（已核验本机侧）：① 手机与本机处于同一局域网且能访问 `192.168.68.213` 或 `192.168.8.42`，或手机已登录同一 Tailscale 网络可访问 `100.100.1.1`（本机 `en0`/`en1` 两个 LAN 地址与 Tailscale 地址均在监听）；② 预览进程保持运行（已脱离终端驻留并自动重启子进程）；③ 手机浏览器可直连 HTTP 明文端口 45896（非 HTTPS 信任域名，仅供局域网/私网验证）；④ 合成账号（见 `scripts/mock-server.mjs`）：总监 `13800000000 / 000000`、教练 `13800000001 / 000001`（会籍）、`13800000002 / 000002`（泳训）、经理 `13800000004 / 000004`（会籍，首次登录须改密）；首次打开 CRM 公海为空，需由总监进入「客户 CRM 系统 → 管理看板 → 模拟批次导入 → 预检 → 导入」载入合成夹具；⑤ 内存 store：重启预览宿主后已导入合成数据会清空（重新导入即可）。
- 该预览是**本机/私网 HTTP 合成预览**，不是生产域名、不是 `https://www.cqbuddy.com`，也不代表企微内置浏览器/真机表现；真正企微入口切换见 §6（未执行）。

---

## 6. 企微旧试点切换主页、改名与回退步骤（**未执行，待审批**）

> 现状事实（来自既有交付记录，本轮未调用企微接口、未改后台、未改 Nginx）：企业微信自建应用 AgentId `1000017`「28度活水馆经营中枢系统」，当前应用主页为旧四人试点 `https://www.cqbuddy.com/assessment/crm-pilot/`（腾讯云 Nginx → 回环隧道 → 本机 `18876` EmployeeBPilot → `18877` EspoCRM）。旧试点及其数据本轮零改动，是回退路径。

### 6.1 前置条件（全部满足后由浩哥/企微管理员执行）

1. 本轮 P0 代码（含未登录直开 `/assessment/crm-pool/` 返回登录壳的修复）经审批发布到生产 `/opt/coachmate-operations-<rev>` 并完成 DB 迁移/凭据配置（见 `docs/MODULE-4-CRM-POOL-DELIVERY.md` §8.2），生产冒烟通过；确认生产 Nginx 已将 `/assessment/crm-pool` 路由到经营端 `4179`（与 `/assessment/` 同规则），`/assessment/crm-pilot/` 独立 `location` 保持原样。
2. 用手机浏览器/企微内置浏览器先验证 `https://www.cqbuddy.com/assessment/crm-pool/` 未登录直开显示登录页（不是 401 JSON）且文档标题为「28度客户CRM」，合成或受控账号登录后默认「今日待跟进」、三 Tab 与「客户公海」内部入口可用；**切换前不要导入真实客户数据**。
3. 备份：记录当前应用名称/应用主页截图与 Nginx 配置快照（含 `/assessment/crm-pilot/` 与 Tunnel 状态），记录当前生效版本与数据库备份；确认回退联系人与时间窗。
4. 仅在审批授权的时间窗内操作，使用企微管理员账号在企微管理后台（`work.weixin.qq.com` → 应用管理 → 自建 → 应用「28度活水馆经营中枢系统」/ AgentId `1000017`）执行；不改 AgentId、Secret、可信域名、可见范围，不改其他应用或旧试点服务器。

### 6.2 切换与改名步骤（待审批后执行）

1. 进入企微管理后台 → 应用管理 → 自建 → 找到 AgentId `1000017` 应用。
2. **改名**：将应用显示名称由「28度活水馆经营中枢系统」改为「**28度客户CRM**」，保存。
   - 若企微后台限制名称字数/重名，保留可识别前缀「28度客户CRM」，不要改成其他名称；记录实际保存结果。
3. **切换主页**：将「应用主页」由 `https://www.cqbuddy.com/assessment/crm-pilot/` 改为 `https://www.cqbuddy.com/assessment/crm-pool/`，保存。
   - 不改「可信域名」`28water.cn` 及其他报单入口 `/assessment/report`；不新增免登/SSO 配置（本 P0 未接企微免登）。
4. 在已授权测试成员的手机企微工作台核对：应用名称显示「28度客户CRM」；点开进入 `/assessment/crm-pool/`（未登录先显示登录页），登录后页面顶部展示「客户 CRM 系统」、文档/标题为「28度客户CRM」，默认「今日待跟进」，顶部无旧「客户公海」一级菜单；可经「客户公海 · 内部入口」看到脱敏公海列表（无真实数据操作）。
5. 观察窗口内确认旧试点 `https://www.cqbuddy.com/assessment/crm-pilot/` 仍可打开（未被删除、未被替换），Nginx 与隧道状态正常。

### 6.3 回退步骤（任一步异常立即执行）

1. 企微管理后台 → 应用管理 → 自建 → AgentId `1000017` 应用 →：
   - 将「应用主页」改回 `https://www.cqbuddy.com/assessment/crm-pilot/`；
   - 将应用显示名称改回「28度活水馆经营中枢系统」（若已改名）；
   - 保存。若只完成了改名未切主页，则只回退名称。
2. 在手机企微重新打开应用主页，确认回到旧四人试点登录/页面；旧试点数据、EmployeeBPilot、EspoCRM、隧道与 Nginx 均未被本轮改动，无需数据库操作、无需删除任何 CRM 数据。
3. 如问题出在新版本发布而非企微配置，按既有发布回滚把 `/opt/coachmate-operations` 软链切回上一发布包并重启 `4179`；CRM 表数据保留，不执行 `crm-pool-rollback.sql`（除非另行审批彻底下线）。
4. 回退完成后记录时间、操作人、截图与原因，待修复复验后再重新走 §6.2。

> 说明：本轮作为开发 Worker 未登录企微后台、未改生产/Nginx/租户配置；以上为可执行清单，须由浩哥或授权管理员在审批后操作。

---

## 7. 真机待验与边界（与已验仿真严格区分）

已验（自动化仿真，全部合成数据）：
- Playwright Chromium 桌面 `1440×900` 与手机 `390×844`（Pixel 7 设备参数，含普通 iPhone UA + 隐藏 `navigator.webdriver` 的既有回归）；企微入口未登录流程用普通 Chromium + 合成「企微 UA + HTML Accept」请求验证壳返回，不是真实企微客户端；
- 文档标题、默认分区、内部入口、旧链接/旧深链（含未登录）、权限 401/403、领取/跟进/退回、逾期分区渲染（服务端逾期响应经合成拦截构造）、无横向溢出与截图目检；
- 单元/接口层：全部 `npm test`（265 项）与类型检查；共享夹具隔离下 P0 独立、既有 CRM 独立、单测挑选与合并全量均 0 失败。

真机/未验（须上线前人工实测，不在本轮结论内）：
- **真机 iPhone / Android 企微内置浏览器**：应用名称与主页实际展示、文档标题在企微 WebView 顶栏的表现、未登录登录页/登录态 Cookie 持久化与过期行为、安全区、底部弹层（退回/停联/成交原因）、滚动与返回 App 行为；本轮仅 Chromium 仿真 + 合成企微 UA 壳请求。
- **企微后台改名与主页切换本身**：未执行（§6 为待审批步骤），需由授权管理员操作后在真机复核；生产 Nginx `/assessment/crm-pool` 与 `/assessment/crm-pilot/` 路由现状未复核。
- **企微免登 / 自动登录**：本 P0 未接入，企微内仍需账号密码登录；未测试企微 OAuth 与本页面联动。
- **真实外呼 `tel:`**：合成试点下永不触发 `tel:`（仅模拟拨号弹层），真实拨号策略未开启、未在真机测试。
- **真实客户数据 / 真实导入 / 生产数据库**：未接触；生产切换前须另行审批并按新增数据规则执行，不得用本轮合成验证替代真实数据核对。
- **现有生产角色与账号矩阵**：真实在职账号的经理部门映射、员工目录、市场部名单未读取，仍待授权后脱敏核对。
- **CoachMate 拆分模式**：已用本地隔离 CoachMate 夹具运行合并全量（**32 passed / 12 skipped / 0 failed**），原 mock 边界 8 项（admin 6 + mobile 2）在拆分模式全部通过；剩余 12 项跳过为跨视口专项与 S4 mock-only 降级页；真实企微/真机仍未验。

---

## 8. 未做与后续

- 仅完成 P0；未实现企微免登、P1 管理增强、真实数据导入或真实外呼。
- 未 push、未开 PR、未部署、未合并、未改生产；待协调方/浩哥批准后再推送并按仓库 CI 走到可合并（CI 会执行 `npm test`、`npm run typecheck`、`npm run package` 与制品健康检查）。
- 后续如批准开 PR，建议将本地提交推到独立分支并向 `main` 提交 PR，保持本文档路径扫描与测试结果随提交交付。
