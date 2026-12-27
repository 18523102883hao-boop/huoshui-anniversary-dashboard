# 客户 CRM 系统 · P0 交付说明

> 日期：2026-12-27｜工作区：`<本地工作区>`｜分支：`18523102883hao-boop/lingcod`（本地提交，未 push、未开 PR）｜基线：`6a514289b9f2a1722349b4ac5a0d3caa660cac0f`（`origin/main` 已合入 PR #9，含 CRM 客户公海全部 R1–R10 整改）。
> 红线遵守：**仅 P0；未改生产配置/部署/生产库、未改企微后台、未接触真实客户数据或真实外呼/外发**；全部验证使用 mock-server 合成夹具与合成账号；未改任何 SQL 迁移、后端接口、角色权限或数据模型。

---

## 1. 基线核验

1. `git fetch origin main` 成功：`FETCH_HEAD` / `origin/main` / `HEAD` 均为 `6a514289b9f2a1722349b4ac5a0d3caa660cac0f`（Merge pull request #9）。
2. `git merge-base --is-ancestor 6a51428 FETCH_HEAD` 成功，确认远端 main 已包含 PR #9；起点工作树干净，未覆盖任何已有改动。
3. 本轮全部改动仅涉及 `operations-console/web` 前端、相关测试与文档；`src/` 服务端、`sql/`、`deploy/` 零改动。

---

## 2. P0 范围与实现

| 要求 | 实现 | 位置 |
|---|---|---|
| 经营中枢一级菜单统一「客户 CRM 系统」 | 侧栏、平板胶囊、手机抽屉统一「客户 CRM 系统」；教练手机底栏简称由「公海」改为「客户」；页面一级标题同步「客户 CRM 系统」；旧一级菜单名「客户公海」不再出现于菜单/页面标题 | `web/src/lib/crm-workbench.ts`、`web/src/components/AppLayout.tsx`、`web/src/pages/CrmPoolPage.tsx` |
| 企微展示「28度客户CRM」 | `/crm-pool` 路由（含物理路径、尾斜杠、Hash 深链、登录页、旧 `?crmTab=` 深链）文档标题统一设为「28度客户CRM」，离开 CRM 路由恢复「28° 活水泳训 · 管理中枢」；页面副标题同步展示「28度客户CRM」；企微应用显示名改名与主页切换见 §7（待审批，未执行） | `web/src/App.tsx`、`web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx` |
| 统一工作台默认「今日待跟进」 | 工作台主分区固定为「今日待跟进 / 逾期 / 我的客户」，无参数或未知参数默认选中「今日待跟进」（含管理看板切回统一工作台后）；视图切换按钮「员工工作台」统一为「统一工作台」；今日待跟进分区标题、空态与计数保留并更名 | `web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx` |
| 显示「逾期」 | 新增「逾期」主分区（Tab 计数 + 服务端既有 `overdue` 字段）：列出当前在库逾期客户，展示逾期原因（24 小时内未首跟 / 连续 7 天未跟进）、领取/最近跟进/下次跟进时间、脱敏手机号、来源与意向；点击进入客户详情并可返回；逾期提醒条新增「查看逾期 ›」直达按钮；页面内旧「超期」文案统一为「逾期」 | `web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx` |
| 显示「我的客户」 | 保留既有「我的客户」主分区、跟进中列表、已成交/无效停联历史与分页，计数显示在 Tab 上 | `web/src/pages/CrmPoolPage.tsx` |
| 客户公海收为内部入口 | 客户公海不再占用一级菜单与工作台主分区；在统一工作台内以二级入口卡片「客户公海 · 内部入口」呈现（显示在库 `X/20` 与脱敏提示），点击进入既有公海脱敏列表/筛选/分页/领取/详情，提供「‹ 返回统一工作台」回到进入前分区（默认今日待跟进）；`?crmTab=pool` 仍直接进入公海内部视图 | `web/src/pages/CrmPoolPage.tsx`、`web/src/styles/crm-pool.css` |
| 兼容旧链接 | 路由保持 `/crm-pool`（`/assessment/crm-pool`、`/assessment/crm-pool/`、`/assessment/#/crm-pool`、`/console/crm-pool` 不变）；`?crmTab=today|pool|mine` 兼容物理路径查询串与 Hash 深链查询串 `#/crm-pool?crmTab=pool`；未知值回落「今日待跟进」；新增 `?crmTab=overdue`；`/assessment/crm-pilot/` 仍不归本仓库 `route-owner` 接管，旧四人试点与回退路径零改动 | `web/src/lib/crm-workbench.ts`、`web/src/pages/CrmPoolPage.tsx`、`test/s4-routing.test.mjs` |
| 兼容领取归属、跟进、退回、角色权限与现有数据 | 后端零改动：BFF `/api/crm-pool/*`、12 个最小权限 RPC、4 张表、RLS、原子领取/库容 20/冷却/回收/主管回池与转交、admin/manager/coach 权限与 marketing 403、部门隔离与失败关闭全部沿用；前端保留原 `data-testid` 与交互（领取、模拟拨号、跟进、预约、成交、退回、停联、时间线、管理看板、模拟导入） | 未改 `src/`、`sql/`、`deploy/`；`e2e/crm-pool.spec.ts` 回归通过 |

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
| `operations-console/web/src/pages/CrmPoolPage.tsx` | 统一工作台三主分区（今日待跟进/逾期/我的客户）+ 公海内部入口与返回 + 逾期视图 + 页面标题/副标题/「统一工作台」按钮 + 逾期文案统一 |
| `operations-console/web/src/styles/crm-pool.css` | Tab 计数徽标与公海内部入口卡片样式（双端响应式） |
| `operations-console/test/crm-workbench.test.mjs`（新增） | P0 命名、默认分区、逾期原因、旧链接解析、文档标题与页面源码契约单测 |
| `operations-console/test/s4-routing.test.mjs` | 断言 CRM 旧链接仍归经营端、`/assessment/crm-pilot/` 不被本仓库接管 |
| `operations-console/e2e/crm-pool.spec.ts` | 适配公海改为内部入口后的入口点击与三 Tab + 内部入口断言；末尾追加 P0 双端点击回归（菜单/企微标题/默认今日待跟进/逾期/内部入口/旧链接/权限/领取归属-跟进-退回/手机端，按既有顺序执行不扰动前面用例的夹具状态） |
| `operations-console/e2e/admin.spec.ts`、`e2e/mobile.spec.ts` | 一级菜单/抽屉菜单顺序断言同步「客户 CRM 系统」 |
| `operations-console/README.md` | 新增「客户 CRM 系统（P0）」说明与本文档链接 |

---

## 4. 验证结果（全部隔离 / 合成数据）

| 验证 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 退出 0，0 error；日志 `<外置盘证据目录>/crm-p0-verify-20261227/typecheck.log` |
| 全量单测 + 接口测试（含 build:web） | `npm test` | **264 / 264 通过**（0 失败 0 跳过；含新增 `crm-workbench.test.mjs` 5 项，既有 CRM/营销/路由/权限测试全部通过）；日志 `<外置盘证据目录>/crm-p0-verify-20261227/unit.log` |
| P0 双端 Playwright 点击回归（并入 CRM 套件末尾） | `E2E_USE_MOCK_SERVER=1 E2E_PORT=<空闲端口> LOCAL_CHROME="<本机 Chrome>" ASSESSMENT_SCREENSHOT_DIR="<外置盘证据目录>/crm-p0-e2e-shots-20261227" npx playwright test --config e2e/playwright.config.ts e2e/crm-pool.spec.ts -g "CRM P0"` | 见 §4.1 |
| 合并回归套件（P0 + 既有 CRM 公海全闭环 + admin/mobile 菜单 + S4 首页） | 同上，一次执行 `e2e/crm-pool.spec.ts e2e/admin.spec.ts e2e/mobile.spec.ts e2e/s4-home.spec.ts`（P0 用例随 `crm-pool.spec.ts` 末尾一起执行） | **21 passed / 19 skipped / 0 failed**；日志 `unit.log` 旁的 `playwright-regression.log` |

### 4.1 双端实测记录

- 最终一次合并回归（同一 mock-server 进程按文件顺序执行 `e2e/admin.spec.ts`、`e2e/crm-pool.spec.ts`（含末尾 P0 用例）、`e2e/s4-home.spec.ts`、`e2e/mobile.spec.ts`）：**21 passed / 19 skipped / 0 failed（40 tests，1.6m）**，日志 `<外置盘证据目录>/crm-p0-verify-20261227/playwright-regression.log`。跳过项均为既有跨视口/需 CoachMate 拆分夹具的边界用例；全部 CRM 用例（含新增 6 个 P0 用例）均通过。
- P0 用例清单（桌面 3 + 手机 3）：
  1. CRM P0·桌面：一级菜单统一「客户 CRM 系统」、企微标题「28度客户CRM」、统一工作台默认今日待跟进与客户公海内部入口；
  2. CRM P0·旧链接与权限：默认今日待跟进，`?crmTab` 物理与 Hash 深链直达内部入口/我的客户，角色权限与领取归属/跟进/退回保持（桌面 + 手机各 1 次）；
  3. CRM P0·逾期视图：默认今日待跟进，逾期 Tab 展示服务端逾期客户与原因，点击可进入详情并返回（桌面 + 手机各 1 次）；
  4. CRM P0·手机端：底部导航与抽屉统一「客户 CRM 系统」、默认今日待跟进、内部入口进入公海并返回、无横向溢出。
- 既有用例适配：`crm-pool.spec.ts` 既有 CRM 公海用例（桌面管理看板/全闭环/列表返回恢复/路由一致、手机端全流程/路由一致/R3-04/R4-02，共 8 次通过）全部通过；`admin.spec.ts` 一级菜单顺序、`mobile.spec.ts` 抽屉完整导航、`s4-home.spec.ts` 经营首页回归全部通过。
- 夹具时序说明：P0 用例必须排在既有 `crm-pool.spec.ts` 首次导入/全闭环用例之后（共享内存 mock-server 状态），因此已并入该文件末尾；独立运行 P0 子集可用 `-g "CRM P0"`。初版独立文件先于 `crm-pool.spec.ts` 执行时会提前导入夹具/领取导致既有 2 项用例按预期计数失败，合并后已消除。

### 4.2 覆盖点

- 桌面 1440×900：admin 登录 → 侧栏一级菜单顺序与「客户 CRM 系统」逐字一致、无「客户公海」一级菜单 → 点击进入 CRM → 文档标题 `28度客户CRM`、一级标题「客户 CRM 系统」、副标题含「28度客户CRM」、视图按钮「统一工作台」→ 默认「今日待跟进」选中，主分区仅 3 个（无公海 Tab）→ 内部入口「客户公海 · 内部入口」→ 逾期 Tab → 我的客户 → 内部入口进入公海并返回原分区 / 返回今日待跟进 → 管理看板切回统一工作台仍默认今日待跟进 → 离开 CRM 恢复原标题。
- 手机 390×844（Pixel 7 仿真 + 普通 iPhone UA 回归）：教练底栏「客户 / 总览 / 体测 / 更多」、顶栏与抽屉统一「客户 CRM 系统」、默认今日待跟进、三 Tab + 内部入口进入公海并返回、逾期视图、全程零横向溢出。
- 旧链接（双端）：`/assessment/crm-pool`、`/assessment/crm-pool/`、`/assessment/#/crm-pool` 默认今日待跟进；`?crmTab=pool` 与 `#/crm-pool?crmTab=pool` 直达公海内部视图并可返回；`?crmTab=mine`（物理 + Hash）直达我的客户；`?crmTab=today` 与未知值回落今日待跟进。
- 角色权限：未登录访问 `/assessment/crm-pool` 与 `/assessment/api/crm-pool/bootstrap` 均 401；市场部账号（合成 `13800000006`）CRM 页面与接口均 403；一线教练无「管理看板」切换且 `/api/crm-pool/admin/overview` 403；经理/总监看板、部门隔离、导入仅总监等既有权限测试全部通过。
- 领取归属 / 跟进 / 退回：经内部入口进入公海领取 → 解锁明文手机号（1390002xxxx 合成号段）→ 保存跟进进入时间线 → 必选原因退回公海 → 进入冷却并回到我的客户；既有桌面全闭环与手机端回归套件全部通过。
- 逾期视图：以路由拦截合成服务端逾期响应（`overdue_kind=system_no_first_followup_24h`），默认仍停留今日待跟进，逾期提醒条与 Tab 计数为 1，点击「查看逾期 ›」进入逾期分区，展示「24 小时内未首跟」原因，点击客户进入详情并返回；后端真实 24h/7d 逾期判定仍由既有单元/接口测试覆盖（未改动）。

---

## 5. 截图与只读预览

- 截图目录：`<外置盘证据目录>/crm-p0-e2e-shots-20261227/`（桌面/手机 P0 关键界面与既有 CRM 回归截图）。关键截图：
  - `crm-p0-desktop-today.png`（桌面默认今日待跟进 + 内部入口 + 侧栏「客户 CRM 系统」）
  - `crm-p0-desktop-overdue-tab-empty.png`（桌面逾期分区空态）、`crm-p0-desktop-overdue.png`（桌面逾期分区含合成逾期客户与原因）
  - `crm-p0-desktop-pool-entry.png`（桌面经内部入口进入客户公海）
  - `crm-p0-mobile-today.png`（手机默认今日待跟进 + 底栏「客户」）
  - `crm-p0-mobile-overdue-empty.png` / `crm-p0-mobile-overdue.png`（手机逾期分区空态与含合成逾期客户）
  - `crm-p0-mobile-pool-entry.png`（手机经内部入口进入客户公海脱敏列表）
  - `crm-p0-desktop-after-return.png` / `crm-p0-mobile-after-return.png`（退回公海后回到我的客户）
- 只读隔离预览（合成数据，内存 store，不连接线上/生产）：`scripts/s4-preview-host.mjs` 托管 `dist-web/` 与 mock-server（回环 + 私网地址），端口 `45896`：
  - 本机：`http://127.0.0.1:45896/assessment/`
  - 私网（Tailscale）：`http://100.100.1.1:45896/assessment/`
  - 合成账号（见 `scripts/mock-server.mjs`）：总监 `13800000000 / 000000`、教练 `13800000001 / 000001`（会籍）、`13800000002 / 000002`（泳训）、经理 `13800000004 / 000004`（会籍，首次登录须改密）。首次打开 CRM 公海列表为空，需由总监进入「客户 CRM 系统 → 管理看板 → 模拟批次导入 → 预检 → 导入」载入合成夹具后查看公海/领取/跟进/退回。
  - 重启/停止命令与日志见 `<外置盘证据目录>/crm-p0-preview-45896/`（`host.pid`、`host.log`、`server.log`）；该预览仅本机/私网合成数据，不是生产域名，也不代表企微内真实入口。

---

## 6. 企微旧试点切换主页、改名与回退步骤（**未执行，待审批**）

> 现状事实（来自既有交付记录，本轮未调用企微接口、未改后台、未改 Nginx）：企业微信自建应用 AgentId `1000017`「28度活水馆经营中枢系统」，当前应用主页为旧四人试点 `https://www.cqbuddy.com/assessment/crm-pilot/`（腾讯云 Nginx → 回环隧道 → 本机 `18876` EmployeeBPilot → `18877` EspoCRM）。旧试点及其数据本轮零改动，是回退路径。

### 6.1 前置条件（全部满足后由浩哥/企微管理员执行）

1. 本轮 P0 代码经审批发布到生产 `/opt/coachmate-operations-<rev>` 并完成 DB 迁移/凭据配置（见 `docs/MODULE-4-CRM-POOL-DELIVERY.md` §8.2），生产冒烟通过；确认生产 Nginx 已将 `/assessment/crm-pool` 路由到经营端 `4179`（与 `/assessment/` 同规则），`/assessment/crm-pilot/` 独立 `location` 保持原样。
2. 用手机浏览器/企微内置浏览器先验证 `https://www.cqbuddy.com/assessment/crm-pool/` 可打开登录页且文档标题为「28度客户CRM」，合成或受控账号登录后默认「今日待跟进」、三 Tab 与「客户公海」内部入口可用；**切换前不要导入真实客户数据**。
3. 备份：记录当前应用名称/应用主页截图与 Nginx 配置快照（含 `/assessment/crm-pilot/` 与 Tunnel 状态），记录当前生效版本与数据库备份；确认回退联系人与时间窗。
4. 仅在审批授权的时间窗内操作，使用企微管理员账号在企微管理后台（`work.weixin.qq.com` → 应用管理 → 自建 → 应用「28度活水馆经营中枢系统」/ AgentId `1000017`）执行；不改 AgentId、Secret、可信域名、可见范围，不改其他应用或旧试点服务器。

### 6.2 切换与改名步骤（待审批后执行）

1. 进入企微管理后台 → 应用管理 → 自建 → 找到 AgentId `1000017` 应用。
2. **改名**：将应用显示名称由「28度活水馆经营中枢系统」改为「**28度客户CRM**」，保存。
   - 若企微后台限制名称字数/重名，保留可识别前缀「28度客户CRM」，不要改成其他名称；记录实际保存结果。
3. **切换主页**：将「应用主页」由 `https://www.cqbuddy.com/assessment/crm-pilot/` 改为 `https://www.cqbuddy.com/assessment/crm-pool/`，保存。
   - 不改「可信域名」`28water.cn` 及其他报单入口 `/assessment/report`；不新增免登/SSO 配置（本 P0 未接企微免登）。
4. 在已授权测试成员的手机企微工作台核对：应用名称显示「28度客户CRM」；点开进入 `/assessment/crm-pool/`，页面顶部展示「客户 CRM 系统」、文档/标题为「28度客户CRM」，默认「今日待跟进」，顶部无旧「客户公海」一级菜单；可经「客户公海 · 内部入口」看到脱敏公海列表（无真实数据操作）。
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
- Playwright Chromium 桌面 `1440×900` 与手机 `390×844`（Pixel 7 设备参数，含普通 iPhone UA + 隐藏 `navigator.webdriver` 的既有回归）；
- 文档标题、默认分区、内部入口、旧链接、权限 401/403、领取/跟进/退回、逾期分区渲染（服务端逾期响应经合成拦截构造）、无横向溢出与截图目检；
- 单元/接口层：全部 `npm test`（264 项）与类型检查。

真机/未验（须上线前人工实测，不在本轮结论内）：
- **真机 iPhone / Android 企微内置浏览器**：应用名称与主页实际展示、文档标题在企微 WebView 顶栏的表现、安全区、底部弹层（退回/停联/成交原因）、滚动与返回 App 行为；本轮仅 Chromium 仿真。
- **企微后台改名与主页切换本身**：未执行（§6 为待审批步骤），需由授权管理员操作后在真机复核。
- **企微免登 / 自动登录**：本 P0 未接入，企微内仍需账号密码登录；未测试企微 OAuth 与本页面联动。
- **真实外呼 `tel:`**：合成试点下永不触发 `tel:`（仅模拟拨号弹层），真实拨号策略未开启、未在真机测试。
- **真实客户数据 / 真实导入 / 生产数据库**：未接触；生产切换前须另行审批并按新增数据规则执行，不得用本轮合成验证替代真实数据核对。
- **现有生产角色与账号矩阵**：真实在职账号的经理部门映射、员工目录、市场部名单未读取，仍待授权后脱敏核对。

---

## 8. 未做与后续

- 仅完成 P0；未实现企微免登、P1 管理增强、真实数据导入或真实外呼。
- 未 push、未开 PR、未部署、未合并；待协调方/浩哥批准后再推送并按仓库 CI 走到可合并（CI 会执行 `npm test`、`npm run typecheck`、`npm run package` 与制品健康检查）。
- 后续如批准开 PR，建议将本地提交推到独立分支并向 `main` 提交 PR，保持本文档路径扫描与测试结果随提交交付。
