# 经营中枢模块 1–3 本地交付说明（2026-12-27，含 R2 复审整改 §8、R3 终审整改 §9、R4 终审整改 §10）

> 范围：① 经营首页部门切换与口径联动；② 新媒体 AI 拆解 5 人白名单；③ 抖音收藏/拆解默认私有、主动分享进团队选题、保留分配接收与后端隔离。
> 状态：**仅本地开发与隔离验证，未 push、未部署、未执行任何生产迁移或生产配置改动，未连接真实客户数据或生产库**。
> 工作区：`<本地工作区>`（分支 `18523102883hao-boop/ops-crm-pool`，基线 `ccc95df` = 本地 `origin/main` 引用）。
> 基线核实：`git fetch origin main` 返回 `Empty reply from server`（本环境无法访问 GitHub），故“最新 origin/main”只能核对到本地跟踪引用 `ccc95df`（含 PR #7 合并）；未 push、未建 PR。CRM 公海口径按协调者指示暂缓建表/业务编码，另见 `docs/CRM-POOL-REUSE-AND-PROTOTYPE.md`。

---

## 0. 术语表（本次统一口径）

| 术语 | 定义 |
|---|---|
| 本部 | 经理账号在 `WEB_MANAGER_DEPARTMENTS` 中映射的业务部门（傅岩珂=会籍部 `huiji`、冯迪=泳训部 `yongxun`）；首页经理默认视角。 |
| 全部（首页） | 首页部门筛选的“全部”选项：张浩（admin）为全馆可见业务部门+定金；经理为快照内全部可见部门合计（不含定金以外的非业务部门）。 |
| 不含市场 | 首页部门切换、金额/目标/缺口/日需/趋势/排行/昨日对照与配平均只统计泳训部、会籍部及定金；市场部与任何其他非业务部门成交不计入、也不出现在部门选项。 |
| 部门联动 | 切换部门后，金额、目标、缺口、日需（100% 基准）、五档表、趋势图、产品结构、排行、昨日对照、决策雷达全部按同一选中范围重算；日期（本月/本周/昨日/全年）在切换部门时保留，切换日期时部门也保留。 |
| 私有收藏 | `marketing_topics.visibility = 'private'` 的选题（抖音同步的新旧收藏、`source_type='collection'` 采集默认私有）；仅归属人本人与张浩（admin 角色）可见可操作。 |
| 拆解默认私有 | 由私有收藏生成的 AI 拆解模板（`source_asset='topic:<id>'`）`visibility='private'` 且 `owner_id` 继承收藏归属人；仅归属人本人与张浩可见。 |
| 张浩 | admin 角色口径（当前唯一 admin 账号）；可查看并 AI 拆解全部私有收藏与拆解。 |
| 主动分享 | 归属人本人（或张浩）在选题卡片/AI 弹窗点击「分享到团队选题」，`visibility` 改为 `team` 并写 `shared_by/shared_at`；同一作品的 AI 拆解模板同步改为团队可见。未分享的收藏/拆解永不进入团队选题或他人列表/导出。 |
| 收回为私有 | 归属人本人（或张浩）对曾分享的收藏点击「收回为私有」；`visibility` 回到 `private`，拆解模板同步回私有；已关联的宣传任务对无权查看者隐藏标题、说明、来源标题与关联标题，不泄露私有内容。 |
| 团队选题 | `visibility = 'team'` 的选题：沿用原业务线行级切片（市场部同事全量；经理仅本部门+通用；教练 403）。种子/manual 选题默认团队可见。 |
| 分配接收 | 保留既有宣传任务闭环：分享到团队选题后，市场部/总监可「分配宣传任务」（负责部门+可选责任人 `assignee_user_id`）→ 下发 `open` → 部门经理「提交验收」（接收并回传成果说明+可核查凭据）→ 总监验收。私有收藏未主动分享前禁止直接生成任务草稿（409 `TOPIC_NOT_SHARED`）。 |
| AI 拆解白名单 | 环境变量 `MARKETING_AI_PHONES`（英文逗号分隔手机号，仅写入 root-only 部署环境，不硬编码、不入仓库）。仅白名单内且角色为 admin/manager/marketing 的账号可调用 AI 拆解/重新生成；未配置时失败关闭（403 `AI_BREAKDOWN_FORBIDDEN`）。 |
| 旧收藏 | 迁移前已同步的 `source_type='collection'` 选题（生产 24 条）；增量迁移在从未分享（`shared_at IS NULL`）时统一回落 `private` 并回填 `owner_id = created_by/captured_by`。 |

---

## 1. 模块 1：经营首页部门切换与口径联动

### 1.1 行为规则

- **张浩（admin / 总监口径）**：默认「全部」；部门焦点可选「全部 / 泳训部 / 会籍部」，**不含市场部**；直接访问非法参数（如 `?dept=市场部`）自动回落默认「全部」。
- **经理（manager口径）**：默认「本部」（如会籍经理默认「会籍部（本部）」），部门焦点仅两个选项：「XX部（本部）」与「全部」；越权参数（如泳训经理传 `?dept=会籍部`）回落本部。
- **日期保留**：`view`（month/year）、`range`（month/week/yesterday）与 `dept` 写入 URL；切部门不清日期、切日期不清部门；经理的「本部/全部」均写入 `dept`，刷新后保持；总监默认「全部」不写 `dept`。
- **联动范围**：顶部金额/目标/缺口/日需（新增 `data-testid="home-scope-*"` 指标条）、进度条完成率、五档目标缺口日需表（部门/全部合计/年度五档按部门年度目标）、单日/累计趋势、产品结构、昨日对照、全员结构摘要排行、未开单预警、决策雷达“昨日/差距”全部使用同一选中范围。
- **不含市场**：`buildS4Model` 仅保留可见业务部门（泳训部/会籍部）+ 定金成交；市场部、健身部等其他部门成交从 `allActual`、汇总、趋势、排行、配平、导出到前端的 `deals` 中剔除。
- 经理「全部」的拆解表头命名为「全部合计」（**不出现**「双部门合计」字样，保持经理口径既有隔离断言）。

### 1.2 关键实现

- `web/src/lib/s4-model.ts`：`departmentOptionsForActor`、`defaultDepartmentForActor`、`resolveDepartmentFilter`、`buildTierRows`、`buildS4Selection`（金额/目标/完成率/缺口/日需/五档/趋势/排行/昨日统一选择模型）；`eligibleDeals` 增加可统计部门过滤。
- `web/src/pages/HomePage.tsx`：默认部门由 URL 参数 + 角色解析；`selection` 驱动所有联动区域；URL 状态保留；`__S4_AUDIT__` 新增 `departmentOptions / departmentLabels / defaultDepartment / selectedActual / selectedGoal / selectedGap / selectedDaily / selectedCompletion / selectedTrendDaily / selectedTrendCum / selectedYesterdayTotal` 便于实测断言。
- `web/src/components/S4Charts.tsx`：`YesterdayComparisonChart` 支持 `deptFilter`（单选部门仅展示该部门；全部展示合计+可见部门）。
- `web/src/styles/s4.css`：新增 `.hero-scope-metrics` 联动指标条（双端适配）。

### 1.3 回归

- `test/s4-home-scope.test.mjs`（5 项纯函数测试，Node 原生 TS 类型剥离直接导入）：部门选项/默认/越权回落；市场部/非业务部门剔除与配平；部门切换联动（金额/目标/缺口/日需/趋势/排行/昨日）；经理本部/全部；年视图部门年度五档。
- `e2e/marketing.spec.ts`（Chromium 桌面 1440×900 + 手机 390×844）：张浩默认全部→会籍→本周保留部门→泳训；非法 `?dept=市场部` 回落；经理默认本部→全部；无市场部与“双部门合计”文案。

---

## 2. 模块 2：AI 拆解 5 人白名单

### 2.1 行为规则

- 新增配置 `MARKETING_AI_PHONES`（`server.mjs` 读取，`parseMarketingAiPhones` 归一化手机号；只记录数量 `marketingAiWhitelist`，不打印手机号/密钥）。
- 接口 `POST /api/marketing/topics/:id/ai-breakdown` 由 `requireMarketingAiBreakdown` 把关：仅白名单内且角色为 `admin/manager/marketing` 可用；否则 403 `AI_BREAKDOWN_FORBIDDEN`。**未配置白名单时失败关闭**（含 admin 也不可用）。
- 可见性叠加：张浩（admin）可拆解全部（含他人私有收藏）；其他白名单账号仍受选题可见性约束（跨部门/他人私有 403，不存在 404）。
- 前端 `actor.canAiBreakdown` 控制选题卡片「AI拆解」按钮、AI 弹窗重新生成/降级/重试按钮；非白名单账号仅在已有可见拆解时显示只读「查看AI拆解」。
- 任务草稿（`generate-task-draft`）维持“总监/市场部同事（canEdit）”才能生成，经理即使可拆解也不能生成/下发任务草稿。
- 生产真实账号核对（来源为本机既有交付/验收文档；**手机号不入库代码与文档**，需运维写入 root-only env）：
  - 张浩：admin（`WEB_ADMIN_PHONES` 1 人；抖音 slot `haoge`）。
  - 傅岩珂：会籍经理（`WEB_MANAGER_PHONES` + `WEB_MANAGER_DEPARTMENTS` `huiji=1`；auth `role=manager, webRole=manager`；绑定文档记录手机号 150****2084）。
  - 冯迪：泳训经理（`WEB_MANAGER_PHONES` + `yongxun=1`；`users.role=admin` 但 `webRole=manager` 且命中经理白名单，按 admin>manager>marketing 解析为 manager；文档仅记尾号 75）。
  - 冉梦婷：市场部（`WEB_MARKETING_PHONES` 2 人之一；绑定文档记录 199****4157；企微日报源表原始姓名“冉孟婷”，界面口径“冉梦婷”）。
  - 湛娟 / 战娟（同一人）：市场部（`WEB_MARKETING_PHONES` 2 人之一；绑定文档记录 157****1200）。**已确认（2026-12-26 浩哥工单 event e1429 拍板）**：市场部“湛娟”即此前所说的“战娟”，继续按现有系统手机号生效；白名单按手机号配置，不按姓名。
- 上线前动作（未执行）：在 `/etc/coachmate-operations.env` 增加 `MARKETING_AI_PHONES=<张浩手机号>,<傅岩珂手机号>,<冯迪手机号>,<冉梦婷手机号>,<湛娟手机号>`，重启后核对启动日志 `marketingAiWhitelist:5`。

### 2.2 测试

- `test/marketing-ai.test.mjs`：白名单账号（admin、会籍经理、泳训经理、市场部）可用；跨部门/教练/未登录拒绝；经理仍不可生成任务草稿；白名单缺省账号 403 `AI_BREAKDOWN_FORBIDDEN`；未配置白名单失败关闭（admin 也 403）。

---

## 3. 模块 3：抖音收藏/拆解默认私有、主动分享、分配接收与后端隔离

### 3.1 数据模型（增量迁移 `sql/20261226_marketing_privacy_share.sql`，**未执行**）

- `marketing_topics` 新增：`visibility ('private'|'team', 默认 'team')`、`owner_id`、`shared_by`、`shared_at`。
- `marketing_templates` 新增：`visibility`、`owner_id`（AI 拆解模板跟随关联选题）。
- 回填（幂等）：`owner_id` 为空时回填 `created_by/captured_by`；`source_type='collection' AND visibility='team' AND shared_at IS NULL` 回落 `private`（已主动分享的记录重复迁移不改回）；`topic:<id>` 关联选题为 private 的 AI 模板回落 private 并继承归属人。
- 去重键：旧全局唯一索引 `(platform, platform_item_id)` 替换为按归属人 `(platform, platform_item_id, owner_id)`（空 item id 不参与），避免两位同事收藏同一视频时后者被吞掉/互相覆盖。
- 替换私有辅助函数 `resource_columns` / `resource_defaults` 纳入新列；RLS 保持开启零 policy、不新增任何 GRANT；迁移末尾自检新列/索引/权限，异常回滚。
- 回滚：`deploy/marketing-privacy-share-rollback.sql`（恢复旧函数/旧全局唯一索引、删除新列；若已存在跨归属人重复收藏，恢复旧全局唯一索引会失败，需先清理重复行）。

### 3.2 服务端行为（全部 BFF 强制，前端仅体验层）

- **抖音仅同步自己**：沿用 `DOUYIN_ACCOUNT_MAP` 手机号→slot 映射；不允许传他人 slot；同步仅匹配 `owner = actor.id` 的记录。
- **默认私有**：同步入库新收藏 `visibility='private', owner_id=actor.id`；收藏/采集类手动新建也默认私有；manual 选题/种子维持 `team`。旧收藏由迁移回填为私有。
- **可见性**：`canActorViewMarketingItem`：admin 全部；private 仅归属人；team 维持已有市场部全量、经理本部门+通用、教练 403。`canActorViewTemplate`：AI 模板跟随关联选题私有/团队；私有仅归属人+admin；团队沿用业务线切片。
- **主动分享**：`POST /api/marketing/topics/:id/share` `{shared:true|false}`；仅归属人或 admin 可操作；分享置 `team/shared_by/shared_at` 并同步公开该选题的 AI 拆解模板；收回回 `private` 并同步私有。非收藏的未分享 manual 团队选题不允许“收回”（409）。
- **所有出口隔离**：`bootstrap`、`GET /topics`、`GET /templates`、`comments`（列表+新增+点评目标校验）、`export`（CSV/JSON/all）均按上述规则切片；`enrichMarketingTask` 对关联私有选题/模板的查看者隐藏标题、说明、来源标题并清空关联标题；私有内容的点评对其他账号不可见；非归属人 PATCH/分享/评论/拆解私有收藏一律 403。
- **归属人可维护自己的收藏**：`PATCH /topics/:id` 在原有 `canEditMarketingLibrary` 基础上允许归属人本人编辑自己收藏（如补充粉丝数/备注）；他人私有仍 403。
- **分配接收**：私有收藏不能直接 `generate-task-draft`（409 `TOPIC_NOT_SHARED`，提示先主动分享）；分享后可生成草稿→下发→部门经理提交验收（接收）；收回私有后已关联任务对经理隐藏内容但不影响总监/归属人；新增团队选题卡片「分配宣传任务」按钮（预填关联选题/部门）、任务卡展示“责任人（分配）”；经理提交验收按钮与状态机保持不变。
- 公开接口状态码：`AI_BREAKDOWN_FORBIDDEN` (403)、`TOPIC_NOT_SHARED` (409)。

### 3.3 测试

- `test/douyin.test.mjs`（新增专项 + 更新既有）：同步只写自己；新收藏默认 private；同角色其他市场部同事/经理/另一经理不可见不可拆不可点评不可分享不可改且导出不含；张浩（admin）可见全部并可替归属人拆解（模板仍私有、归属人不变）；私有收藏禁止生成任务草稿；分享后选题+拆解进入团队、经理可见、点评可用、草稿→下发→经理提交验收（分配接收）；收回后重新私有、任务内容对经理隐藏；不同同事收藏同一视频各自建私有记录、互不覆盖；既有“仅本人 slot / 未绑定 / 过期 / 去重历史”等回归保留。
- `test/marketing-db.mjs`（PGlite 真实 SQL + PostgREST 适配器全链路）：增量迁移两次幂等；旧收藏/旧 AI 模板回填私有与归属；已分享记录重复迁移不被改回；新唯一键（同归属人重复拒绝、不同归属人允许）；权限矩阵不回归；私有隔离、分享/收回、导出切片、重启持久化；增量回滚两次幂等并恢复旧函数/索引后旧 RPC 可用、可重新应用迁移；整库回滚不触碰既有对象。
- `test/marketing-sql.test.mjs`：增量迁移/回滚静态契约（无 `assessment_`、无新增 GRANT、RLS 不关闭、幂等标记）。

---

## 4. 改动文件清单

后端/核心：

- `operations-console/src/marketing-core.mjs`（AI 白名单解析与校验、可见性/归属/模板切片、分享权限、DTO 装饰、导出列）
- `operations-console/src/http-app.mjs`（AI 白名单门禁、私有/团队切片、分享接口、评论/导出/任务隔离、抖音同步私有与按归属人去重、AI 拆解模板私有与联动）
- `operations-console/src/marketing-store.mjs`、`src/marketing-postgrest-store.mjs`（按归属人去重、新列默认值）
- `operations-console/server.mjs`（`MARKETING_AI_PHONES` 装配与启动日志数量）
- `operations-console/scripts/mock-server.mjs`、`scripts/split-local.mjs`（合成账号/白名单配置）
- `operations-console/sql/20261226_marketing_privacy_share.sql`（新增迁移草案，未执行）
- `operations-console/deploy/marketing-privacy-share-rollback.sql`（新增增量回滚脚本）

前端：

- `operations-console/web/src/lib/s4-model.ts`、`web/src/pages/HomePage.tsx`、`web/src/components/S4Charts.tsx`、`web/src/styles/s4.css`
- `operations-console/web/src/lib/types.ts`、`web/src/lib/api.ts`、`web/src/pages/MarketingPage.tsx`

测试/夹具/脚本/文档：

- `operations-console/test/s4-home-scope.test.mjs`（新增）、`test/marketing-ai.test.mjs`、`test/douyin.test.mjs`、`test/marketing-store.test.mjs`、`test/marketing-sql.test.mjs`、`test/marketing-db.mjs`、`test/support/demo-seed.mjs`
- `operations-console/e2e/marketing.spec.ts`（新增）、`e2e/playwright.config.ts`
- `operations-console/docs/MODULES-1-3-DELIVERY.md`（本文件）、`docs/CRM-POOL-REUSE-AND-PROTOTYPE.md`

---

## 5. 验证结果（隔离环境，合成数据）

| 验证 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | 通过（0 error） |
| 单元/接口测试（含构建） | `npm test` | **221/221 通过**（0 失败 0 跳过；含 R1 新增 CRM/权限/营销回归） |
| PGlite 真实 SQL + 适配器全链路 | `PGLITE_MODULE=<本机 PGlite 模块入口> node test/marketing-db.mjs` | **ALL PASSED: 245 checks**（rpc calls 322；含 R1：M9 无归属兜底/重复收藏回滚备份与引用归并、B3 同作品手动采集保持私有、M13 原子分享部分失败回滚/模板联动/任务模板反查隐藏与点评统一授权） |
| 双端实测（Chromium mock-server） | `E2E_USE_MOCK_SERVER=1 E2E_PORT=<free> LOCAL_CHROME="<本机 Chrome 可执行文件>" ASSESSMENT_SCREENSHOT_DIR=<外置盘证据目录>/crm-pool-e2e-shots-r2 npx playwright test --config e2e/playwright.config.ts e2e/crm-pool.spec.ts e2e/marketing.spec.ts e2e/s4-home.spec.ts` | **17 通过 / 11 跳过 / 0 失败**（营销 6 通过 4 跳过；S4 首页 5 通过 3 跳过；CRM 6 通过 4 跳过；日志与截图见 `<外置盘证据目录>/crm-pool-e2e-shots-r2/`） |

> 说明：`<本机临时 PGlite 目录>` 原先缺少 `dist/index.js`，本轮用 `npm install @electric-sql/pglite@0.6.3` 在 `<本机临时 PGlite 目录>` 恢复后执行；不影响仓库依赖。`node_modules` 链接到外接盘 `<外置盘共享依赖目录>/node_modules`（已加入本 worktree 的 git exclude，不提交）。

### 5.1 备份 / 发布 / 回滚方案（未执行，待审批）

1. **备份**：迁移前由 DBA 对生产 Supabase 执行 `pg_dump --format=custom --file=pre_privacy_$(date +%Y%m%d%H%M).dump`（至少覆盖 `marketing_private` schema；建议整库）；保存 `/opt/coachmate-operations` 当前 release 与 `/etc/coachmate-operations.env`（600）副本；确认当前 `marketing_topics` 行数/归属人分布（生产 24 条预期：张浩 10、傅岩珂 1、冯迪 3、湛娟 10）与 `marketing_templates` 4 条种子。
2. **迁移**：`psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/sql/20261226_marketing_privacy_share.sql`（幂等、单事务、末尾自检失败即回滚）。
3. **迁移后只读核验**：旧收藏 `visibility='private'` 且 `owner_id` 非空；已分享记录（应为 0）保持 team；`marketing_topics_platform_item_owner_uidx` 存在、旧全局唯一索引不存在；RLS 全开且 0 policy；`resource_columns/resource_defaults` 含新列。
4. **环境变量**：在 `/etc/coachmate-operations.env` 增加 `MARKETING_AI_PHONES=<5个真实手机号>`（600，不入库/不入聊天）；重启后核对启动日志 `marketingAiWhitelist:5`，**切勿在迁移前部署新代码**（否则新列尚不存在，隐私字段不会持久化）。
5. **发布顺序**：备份 → 迁移 → 配置 env → 发布新制品 → 冒烟（admin/marketing/manager 角色切换与私有/分享/AI 白名单、旧收藏归属与可见性）→ 观察。
6. **回滚**：先回退应用制品与移除 `MARKETING_AI_PHONES` → 执行 `deploy/marketing-privacy-share-rollback.sql`（若已有跨归属人同作品重复收藏需先处理再恢复旧全局唯一索引；如需保留隐私列可仅回退应用，旧代码会忽略新列）。整模块撤销用既有 `deploy/marketing-rollback.sql`（会删除营销数据，需先导出）。
7. **上线后待人工确认**：真实 5 个账号登录后 `canAiBreakdown=true` 且非白名单市场部/经理为 false（当前仅 2 位市场部+2 位经理+1 位总监，均应在名单内）；生产 24 条旧收藏归属人各自登录可见、彼此不可见；张浩可见全部；选一条旧收藏分享后由对应部门经理确认可见/可拆（若经理在 AI 白名单）、再收回确认不可见。

---

## 6. 未验项与风险

1. **未执行生产迁移/部署/真实账号登录**：生产真实 5 人 `MARKETING_AI_PHONES` 尚未写入；真实账号验证需运维按第 5.1 节执行。（“战娟/湛娟”姓名口径已确认同一人，见 §2.1。）
2. **未做真实 AI 桥调用（模块 2 生产）**：本轮隔离测试用 mock AI 桥/本地模板降级；生产 AI 桥 `MARKETING_AI_BRIDGE_URL` 不变，仍需确认 Nginx 读超时 ≥130s（既有部署说明已配置 150s）。
3. **管理员=张浩的角色口径**：实现按 `admin` 角色判定“可看并拆全部”，若未来新增 admin 账号将同样获得全量可见；如需仅限张浩本人需另行改为手机号白名单。
4. **AI 拆解模板与选题 business_line 的既有口径**：模板 `business_line` 仍取 `topic.business_line`（非改写目标赛道），沿用既有行为；分享后按 general/原业务线切片可见。
5. **旧全局唯一索引回退条件（R1 已整改）**：新去重键允许不同归属人收藏同一作品；`deploy/marketing-privacy-share-rollback.sql` 现会先把冲突重复行完整备份到私有表 `marketing_private.marketing_topics_privacy_rollback_backup`（RLS 开启、零 policy、无外部角色授权，保留 `owner_id/visibility/标题/备注` 等原行及 `kept_topic_id`），并把模板/任务/点评引用归并到保留行后再恢复旧全局唯一索引；整库回退 `deploy/marketing-rollback.sql` 会清理该备份表。
6. **“保留分配接收”释义**：本轮按“保留既有宣传任务分配（部门/责任人）→ 经理提交验收（接收）”实现，并补充分享后团队选题的「分配宣传任务」入口；未新增独立“公海/团队选题领取”状态机。
7. **e2e 为 mock-server 合成数据**（非生产真机）；真机企微内置浏览器未测。

---

## 7. R1 独立盲审整改记录（模块 1–3，2026-12-26）

| 项 | 整改内容 | 回归证据 |
|---|---|---|
| B3 手动采集泄露私有笔记 | `http-app.mjs` `findTopicDuplicateForActor` 对 `source_type='collection'` 传 `ownOnly:true`，只匹配 `actor.id` 本人记录；团队已有同作品时另建本人默认私有记录，绝不复用/合并团队行；团队副本仅经显式分享产生 | PGlite：`b3_manual_collection_same_team_item_stays_private`、`b3_team_cannot_see_peer_private_collection`、`b3_admin_sees_both_team_and_private_rows`、`b3_peer_marketing_cannot_see_private_collection`、`b3_own_collection_dedupe_still_works` |
| M9 迁移/回滚 | 正向迁移旧行 `owner_id` 兜底 `'legacy_unassigned'`（保持私有仅管理员可见，无 `23502`）；回滚新增冲突重复项私有隔离备份表 + 引用归并，再恢复旧全局唯一索引，支持合法跨归属人重复收藏无损回滚 | PGlite：`privacy_backfill_unowned_fallback_private`、`privacy_rollback_quarantines_duplicate_with_backup`、`privacy_rollback_merges_references`、`privacy_rollback_backup_private_table`、`privacy_rollback_old_rpc_still_works`、`privacy_migration_reapply_after_rollback` |
| M10 CRM/体测能力解耦 | `src/rbac-core.mjs` 独立输出 `canAccessCrmPool`/`canAccessAssessment`（`isNonCoachStaffActor` 识别 sales/advisor/staff 等 webRole/accountRole）；actor 与 `/api/auth/me` 输出 `capabilities`；App/AppLayout 按能力渲染菜单与底部导航：会籍顾问仅见「客户公海」、无体测入口与体测权限（`/api/assessment/bootstrap` 403）；普通教练保留公海+体测入口且默认落地体测总览 | 单元：`crm-pool-r1.test.mjs` `M10 CRM 与体测能力解耦…`；**真实角色/账号矩阵仍待授权后脱敏核对**（本轮未读取生产人员或生产配置；`resolveWebRole` 对非显式匹配账号仍回落 coach，但 `accountRole/webRole` 为 sales/advisor/staff 时体测能力为 false） |
| M11 物理/Hash 路由 | 新增 `web/src/lib/routes.ts` 统一规范化路由；App 守卫/渲染与 AppLayout 菜单高亮共用；物理 `/assessment/crm-pool` 与 hash `/assessment/#/crm-pool` 解析相同 | 单元：`M11 统一路由规范化…`；E2E：`CRM公海·路由一致：/assessment/crm-pool 与 /assessment/#/crm-pool 深链、刷新与返回均保持一致` |
| M12 部门排行定金 | `web/src/lib/s4-model.ts` 单部门排行用部门非定金金额/笔数重算并 `depAmt=0n`；「全部」视角才计入定金个人实绩；同时清理文件末尾多余空行 | 单元：`s4-home-scope.test.mjs` `M12 单部门排行不计定金（合成 300 元定金反例）` |
| M13 原子分享与关联授权 | 新增单事务 RPC `public.marketing_topic_share(text,jsonb,jsonb)`（`SECURITY DEFINER`、固定 search_path、仅 `marketing_bff` EXECUTE；回滚移除）；共享/私有同步更新选题与全部关联 AI 拆解模板；`resolveMarketingTaskAccess`/`canActorViewMarketingTask` 统一列表、写响应、任务提交与点评授权（模板反查关联选题、隐藏时清空标题/正文/来源/提交说明/凭据/验收意见），`visibleMarketingComments` 异步按同一关联授权过滤 | PGlite：`share_topic_makes_team_visible`、`unshare_topic_returns_private`、`m13_atomic_share_partial_failure_rolls_back_topic_and_template`、`m13_atomic_share_updates_topic_and_template_together`、`m13_task_linked_template_reverse_topic_hidden_in_list`、`m13_hidden_task_comments_not_projected`、`m13_hidden_task_write_and_comment_denied`、`m13_admin_still_sees_task_detail` |
| m6 / m7 其他 | 模块 1 排行定金与空行已修；`e2e/admin.spec.ts`（入口改 `/assessment/`）、`e2e/mobile.spec.ts`（抽屉「默认」徽标断言）陈旧项已修，并标注需独立 CoachMate 拆分夹具的用例边界（本地 mock 仅校验经营中枢壳降级页 `coachmate-unavailable`） | `npm run typecheck`、`npm test`、Playwright：`marketing.spec.ts` + `s4-home.spec.ts` 11 通过 / 7 跳过 / 0 失败 |

### 7.1 CoachMate 分流边界与真实角色核对说明
- 独立 CoachMate 服务（4178）继续承接 `/overview`、`/assessment`、`/students`、`/coaches`（由统一入口/`route-owner.mjs` 分流）；本轮只改经营中枢（4179）壳与 CRM 页面，**不能证明 CoachMate 自身底栏可直接进入公海**；需在合并部署或独立拆分夹具中验证两端入口协同。
- 生产真实账号是否映射为 sales/advisor/staff 及具体 `webRole` 需授权后以脱敏角色矩阵核对（本轮未读取真实人员与生产配置）；在核对前，未显式标记的完整登录账号仍按 `coach` 处理：可访问公海与体测，但经理/市场部 CRM 部门隔离、白名单、后台 403 始终以服务端为准。
- 移动端入口：普通教练（公海+体测）底栏为「公海 / 总览 / 体测 / 更多」；仅 CRM 的非教练顾问底栏仅「公海 / 更多」，不再出现无关体测入口；市场部为「营销 / 社媒 / 更多」。

---

## 8. R2 独立复审整改记录（模块 1–3 相关，2026-12-26）

| 项 | 整改内容 | 回归证据 |
|---|---|---|
| N2 营销回滚私有隔离且可逆 | `deploy/marketing-privacy-share-rollback.sql` 删列前将全部私有/无主选题（含 `legacy_unassigned` 与私有重复行）及私有/关联私有模板完整隔离到 `marketing_private.marketing_topics_privacy_backup` / `marketing_templates_privacy_backup`（RLS 开启零 policy、撤销 PUBLIC/anon/authenticated/service_role/marketing_bff），并从活跃表移除，删列前强断言零残留；正向迁移 `sql/20261226_marketing_privacy_share.sql` 在撤旧全局索引后从备份表幂等无损恢复（原 `owner_id`/`visibility`/来源关联字段原样）并清理已还原行，再建按归属人唯一索引；`deploy/marketing-rollback.sql` 同步清理新增备份表与 `marketing_save_breakdown` | PGlite `test/marketing-db.mjs`：`privacy_rollback_quarantines_private_duplicate_to_backup`、`privacy_rollback_quarantines_private_template_and_keeps_history_refs`、`privacy_rollback_backup_private_tables`、`privacy_rollback_old_rpc_has_zero_private_or_unowned_content`、`privacy_migration_restores_quarantined_private_duplicate_losslessly`、`privacy_migration_restores_duplicate_owner_pair`；原生 PG：`n2_rollback_quarantines_private_unowned_and_old_rpc_zero`、`n2_reapply_restores_both_owner_duplicates_and_private_template`（`<外置盘证据目录>/crm-pool-r3-native/verify.log`） |
| N11 AI 拆解保存与选题撤回原子鉴权 | 正向迁移新增单事务 RPC `public.marketing_save_breakdown(p_topic_id,p_template_id,p_template_doc,p_actor)`（`SECURITY DEFINER` 固定 `search_path`，仅 `marketing_bff` EXECUTE；回滚移除）：先 `SELECT ... FOR UPDATE` 锁定关联选题，按最新 `visibility`/`owner_id` 与调用方角色/部门复核，撤回为私有后非 admin/归属人抛 `TOPIC_ACCESS_REVOKED`（403）且不写库；有权且当前为私有按当前归属人写 `visibility='private'`，绝不写过期 `team`。内存 `createMarketingStore.saveBreakdownTemplate` 同口径；`persistMarketingBreakdown` 改走原子保存 | 单元：`N11 进行中的 AI 拆解跨越选题撤回边界…`（Mock 桥暂停期间归属人收回 200，恢复后 403 `TOPIC_ACCESS_REVOKED`、无模板落库、无生成正文）；PGlite：`n11_private_topic_save_revoked_for_non_owner`、`n11_owner_save_writes_current_private_and_owner`、`n11_admin_save_never_writes_stale_team`；原生 PG：`n11_native_withdraw_race_403_no_write`（观测 `transactionid` 行锁等待） |
| N9 顾问/销售一线业绩上报能力（跨模块能力口径） | `src/rbac-core.mjs` 新增独立 `canAccessReport`（admin/manager 与全部 `coach` 口径含 advisor/sales/staff）；`publicUser.capabilities` 增补 `report`；`resolveReportActor` 与企微持久上报会话改用 `canAccessReport`，`/api/report`、`/assessment/report` 不再被 `canAccessAssessment` 连带 403 | 单元：`N9 顾问/销售等非教练一线账号保留业绩上报能力…`；顾问 capabilities 为 `{crmPool:true,assessment:false,report:true}`，`/api/report` 200，普通教练 200，市场部 403 |
| N13 弹层清场旧 toast（共享 Toast 组件） | `ToastProvider` 监听 `crm-sheet-open` 清空旧 toast；CRM `BottomSheet` 打开时派发事件且 `.crm-sheet-overlay` 层级 1300 高于 toast 1200；错误继续在弹层内展示 | 单元：`N13 弹层打开自动清场旧 toast…`；Playwright CRM 双端回归；截图目录 `<外置盘证据目录>/crm-pool-e2e-shots-r3/` |
| N12 Unicode 成交摘要（CRM/营销一致口径） | CRM 内存 store 使用 Unicode 码点截取 160 与 SQL `left(text,160)` 严格一致（详见 `MODULE-4-CRM-POOL-DELIVERY.md §12`） | 单元/PGlite/原生 PG：`pg_unicode_summary_160_code_points`、`n12_native_unicode_160_code_points` |

### 8.1 真实网关角色白名单待验说明
- 本地测试已以合成 `role=coach` + `webRole/accountRole=advisor|sales|staff` 验证 `{crmPool:true, assessment:false, report:true}` 与顾问 `/api/report` 200。
- 生产真实网关（CloudBase 直连 `scanMemberUsers` 仅列出 `coach/manager/admin`、`gateway/index.js` 成员角色映射与真实 `sales` 账号登录 401 边界）仍需在获授权后以脱敏角色矩阵核对：确认会籍顾问/销售/前台等账号在真实网关被归一化为可访问 CRM 与业绩上报的角色口径（`sales` 当前本地成员扫描 401，未改变生产权限）；本轮未读取真实账号或生产配置。

### 8.2 R3 验证摘要（模块 1–3）
- `npm run typecheck` 通过；`npm test` **232/232 通过**。
- PGlite `test/marketing-db.mjs`：**257 checks（rpc calls 321）**；原生 PG 同套件：**257 checks（rpc calls 321）**（`<外置盘证据目录>/crm-pool-r3-native/native-marketingdb.log`）。
- 原生 PG 自建 R3 验证脚本 19/19 通过（含 M1/N2/N11 等），日志 `<外置盘证据目录>/crm-pool-r3-native/verify.log`；临时 PG 17.12 实例测完已停止并清理数据目录与 socket。
- Playwright 完整套件：**19 passed / 19 skipped / 0 failed（38 tests，11.3m）**，日志与截图目录 `<外置盘证据目录>/crm-pool-e2e-shots-r3/`（见 `MODULE-4-CRM-POOL-DELIVERY.md §12.1`）。

---

## 9. R3 独立终审整改记录（模块 1–3 相关，2026-12-27）

| 编号 | 整改内容 | 回归证据 |
|---|---|---|
| R3-01 / N11（BLOCKER） | `operations-console/src/http-app.mjs` AI 拆解并发合并与复用路径改为“共享执行、不共享鉴权结论”：每个等待者及执行者在交付前经 `marketingStore.getTopic` 最新 `visibility`/`owner_id` 复核选题与模板可见性（`deliverBreakdownForActor` / `reviewBreakdownTopicForActor`），撤回为私有后非归属人/非管理员一律 `403 TOPIC_ACCESS_REVOKED` 且不返回模板/正文；执行保存者因撤回被拒时归属人/管理员等待者以自身身份重试一次；初始请求命中已撤回私有选题同样 `403 TOPIC_ACCESS_REVOKED` | 单元 `test/marketing-ai.test.mjs`：`R3-01 归属人与非归属同事并发合并同一 AI 拆解…`、`R3-01 复用已有拆解返回路径…`；PGlite `test/marketing-db.mjs`：`r3_01_pglite_overlap_revoke_peer_403_no_body_owner_200_private`；原生 PG 17.12：`native-r4.mjs` 归属人先发/同事先发/事务内撤回（`transactionid` 等待）4 项 PASS，日志 `<外置盘证据目录>/crm-pool-review-r4-verify/native-r4.log` |
| R3-02 / N2 | `sql/20261226_marketing_privacy_share.sql` 恢复隔离备份时协调业务唯一键 `(platform, platform_item_id, owner_id)`（`platform_item_id <> ''`）：活跃行优先（回滚期同归属人重收藏的同作品保留活跃行，未分享强制 `private`），冲突旧备份选题标记 `restore_conflict_kept_active` 留存备份表，多条备份同键仅保留最新一条（`restore_conflict_superseded_backup`），关联旧备份模板标记 `restore_conflict_archived_template` 归档并记录 `kept_topic_id`；新唯一索引 `marketing_topics_platform_item_owner_uidx` 100% 可建，备份表保持 RLS 零 policy + 全撤权 | PGlite：`r3_02_rollback_quarantines_and_old_version_recollects_same_item`、`r3_02_reapply_keeps_active_recollection_and_archives_old_backup`；原生 PG：`r3_02_native_rollback_quarantine_and_old_version_recollect`、`r3_02_native_reapply_keeps_active_archives_old_backup_and_index_builds` |
| R3-06（新引入） | `marketing_save_breakdown` 更新既有模板仅匹配同选题 AI 拆解模板（`source_asset = 'topic:' || p_topic_id AND left(name,5) = 'AI拆解·'`），主键回查同样限定；目标主键被手写模板占用时自动生成新 `ml_ai_*` 主键新建；`src/marketing-store.mjs` 内存 `saveBreakdownTemplate` 使用 `isAiGeneratedTemplate` + 同选题 `source_asset` 同口径并处理主键占用 | 单元：`R3-06 同选题已有手写模板时触发 AI 拆解…`（HTTP，逐字段 deepEqual）、`R3-06 内存 store saveBreakdownTemplate…`；PGlite：`r3_06_ai_save_creates_new_ai_template_not_overwrite_manual`、`r3_06_ai_redo_updates_ai_template_only_manual_unchanged`、`r3_06_ai_save_pk_collision_with_manual_creates_new_pk`；原生 PG（真实 BFF + 适配器）：`r3_06_native_bff_*` 3 项 PASS |
| R3-05 / N9（跨模块共享登录/报单会话） | `src/http-app.mjs` `resolveActor` 持久报单会话复验改用 `canAccessReport`（与签发同口径），顾问企微 UA 快捷报单首次/后续 `/api/report` 均 200；市场部仍不签发且 403 | 单元 `test/crm-pool-r1.test.mjs`：`R3-05 顾问企微 UA 快捷报单…` |
| R3-03 / N5、R3-04 / N7（CRM 归属模块） | 转交目录归一化与详情跟进分页/前端加载更多见 `MODULE-4-CRM-POOL-DELIVERY.md §13` | 同上 §13 回归与 Playwright 手机端 R3-04 用例 |

### 9.1 R3 复验摘要（模块 1–3）
- `npm run typecheck` 通过；`npm test` **239/239 通过**（0 失败 0 跳过）。
- PGlite `test/marketing-db.mjs`：**ALL PASSED: 263 checks（rpc calls 342）**（含 R3-01/R3-02/R3-06 真实 SQL/适配器/BFF 回归）；`test/crm-pool-db.mjs`：**198 checks（rpc calls 196）**。
- 原生 PG 17.12 外盘临时实例：`native-r4.mjs` **10/10 PASS**、`native-base.mjs`（B1/M1/ACL）通过、`verify-r3.mjs` 回归 **19/19 PASS**；测完已停库并清理 data/sock。
- Playwright 五套件：**20 passed / 20 skipped / 0 failed（40 tests，11.9m；含新增移动端 R3-04 历史记录加载更多用例通过）**，日志 `playwright.log` 与 35 张截图见 `<外置盘证据目录>/crm-pool-review-r4-verify/`、`<外置盘证据目录>/crm-pool-e2e-shots-r4/` 与 `MODULE-4-CRM-POOL-DELIVERY.md §13.1`。
- `git diff --check ccc95df..HEAD` 零输出；未 `npm install`、未碰真实客户数据/Excel、`/assessment/crm-pilot/`、生产库/配置/部署，未推远端未建 PR。

---

## 10. R4 独立终审整改记录（模块 1–3 相关：R4-01、R4-03，2026-12-27）

| 编号 | 级别 | 整改内容 | 回归证据 |
|---|---|---|---|
| R4-01（本提交回归） | MAJOR | `sql/20261226_marketing_privacy_share.sql` 模板备份恢复条件严格限定：仅当模板 `source_asset = 'topic:<id>'` 指向 `marketing_topics_privacy_backup` 中真实发生业务键冲突（`backup_reason = 'restore_conflict_kept_active'`）且该选题未能恢复活跃时才标记 `restore_conflict_archived_template` 并记录 `kept_topic_id`；移除无选题备份表时按“不存在选题”一刀切归档的 `ELSE` 分支。无冲突私有模板（`source_asset` 为空、自定义文本或指向不存在选题如 `topic:nonexistent_r401_1`）在回滚重迁时一律恢复至活跃 `marketing_templates`，保持原归属、`visibility='private'` 与全部字段不变 | PGlite `test/marketing-db.mjs`：`r4_01_rollback_archives_private_templates_then_reapply_restores_active`（3 个无冲突私有模板：不存在选题 / 空来源 / 自定义来源；回滚后备份 3 条 `private_template`、活跃 0；重迁后活跃 3 条且逐字段快照完全一致、备份剩余 0）、`r4_01_restored_private_templates_visible_to_owner_only`（真实 BFF 归属人列表可见 3 条 `private`，经理 bootstrap 不可见任何标题/ID）；静态契约 `test/marketing-sql.test.mjs` 新增 R4-01 断言；原生 PG 17.12：`r4_01_native_private_templates_rollback_then_reapply_restore_active`（逐字段恢复、归属人可见/非归属同事不可见）；原 R3-02 冲突备份回归 `r3_02_*` 全部保留通过 |
| R4-03（R3 已存在） | MAJOR | `src/http-app.mjs` `persistMarketingBreakdown` 参考池改为严格团队可见边界：在账号可见切片基础上再排除 `visibility='private'` 模板及关联选题为 private 的模板，仍排除 AI 拆解模板与业务线不匹配项——归属人、admin 触发的团队拆解都只参考团队可见模板；`src/marketing-ai-core.mjs` `selectReferenceTemplate` 纵深防御跳过 `visibility='private'` 模板。因此私有/后续分享选题也只会记录团队模板作为参考，团队拆解的 `body_md` 与 `structure.meta.referenceTemplateId/Name` 不含任何私有手写/拆解模板的标题、ID 或正文 | 单元 `test/marketing-ai.test.mjs`：`R4-03 团队 AI 拆解参考池严守团队可见边界…`（归属人私有手写模板为同业务线/同平台/分镜且原本评分最高：归属人生成团队拆解 `referenceTemplateId=ml_seed_douyin_oral` 且不含私有 ID/标题/正文；非归属同事读取团队拆解 `body_md`/`structure`/响应均无私有痕迹；admin 触发同样只参考团队模板；私有收藏先拆解后分享到团队，同事读取分享后的团队拆解仍零私有参考）；PGlite：`r4_03_pglite_team_breakdown_excludes_private_reference`（真实 SQL/适配器/BFF：引用模板在库 `visibility='team'`，同事读取无私有标题/ID/正文）；原生 PG 17.12：`r4_03_native_team_breakdown_excludes_private_reference`（真实 BFF + PostgREST 适配器经原生 PG：归属人可见私有手写模板、参考模板库内 `visibility='team'`、非归属同事读取团队拆解零私有参考） |

### 10.1 R4 复验摘要（模块 1–3；全部隔离/合成数据，未执行 `npm install`）
- `npm run typecheck` 通过（0 error）；`npm test` **241 tests / 241 pass / 0 fail / 0 skipped**。
- PGlite `PGLITE_MODULE=<本机 PGlite 模块入口> node test/marketing-db.mjs`：**ALL PASSED: 266 checks（rpc calls 376）**；`test/crm-pool-db.mjs`：**ALL PASSED: 198 checks（rpc calls 196）**。
- 原生 PostgreSQL 17.12 外盘临时实例（`<外置盘证据目录>/crm-pool-review-r5-verify/pg-local`，Unix socket 45998，数据库 `r5marketing`/`r5crm`/`r5verify3`）：`native-r5.mjs` **12/12 PASS**（迁移幂等、R3-01 4 项、R3-06 3 项、R3-02 2 项、R4-01、R4-03）；`native-base.mjs`（B1 四路径、M1、ACL/RLS、m6）通过；`verify-r3.mjs` 回归 **19/19 PASS**（N1 5 条行锁路径、M1、N2、N3、N7、N8、N11、N12）；营销最小权限复核 11 个 RPC 全部 `SECURITY DEFINER` + `search_path=pg_catalog` + 仅 `marketing_bff`、12 张 `marketing_private` 表（含 3 张隐私备份表）RLS 开/0 policy/0 非所有者授权、schema USAGE 泄露 0；日志均在 `<外置盘证据目录>/crm-pool-review-r5-verify/`。测完已 `pg_ctl stop`（status 确认 no server running）并删除 `pg-local/data` 与 socket 目录。
- CRM 归属的 R4-02（跟进分页代际/中止）与 R4-04（回收 CLI 严格参数解析）见 `MODULE-4-CRM-POOL-DELIVERY.md §14` 与 §14.1；Playwright 五套件结果详见该文档 §14.1。

## 11. R5 独立终审整改记录（模块 1–3 相关：R5-01、R5-02、R5-03，2026-12-27）

> 来源：R5 独立终审报告（固定提交 `09d2f61`，2 MAJOR + 1 MINOR），浩哥在工单 event `e1461` 拍板先清理文档本机路径并补齐最后 3 处边缘项再更新 PR；本轮仅本地提交（未 push、未改 PR #9、未合并、未部署）。

| 编号 | 级别 | 整改内容 | 回归证据 |
|---|---|---|---|
| R5-03（本提交关闭） | MAJOR | 生成团队 AI 拆解期间参考选题被撤回私有时，在写入/保存边界与交付边界同时执行参考可见性一致性校验：① `sql/20261226_marketing_privacy_share.sql` `marketing_save_breakdown` 在目标选题 `FOR UPDATE` 事务锁内、最终可见性为 `team` 时，按“先关联选题 `FOR SHARE`、再参考模板行 `FOR SHARE`”顺序核查 `structure.meta.referenceTemplateId` 对应参考模板本身及其关联选题（`source_asset='topic:<id>'`）当前是否仍为 `visibility='team'`；若已撤回私有则在落库前彻底移除 `structure.meta.referenceTemplateId/referenceTemplateName` 与 `body_md` 中 `> 参考模板：` 标注行，返回行即清洗后的写入结果。② `src/marketing-store.mjs` `saveBreakdownTemplate` 在内存 team 写入边界执行同一校验/剥离。③ `src/http-app.mjs` `persistMarketingBreakdown` 在 AI 生成成功与模板降级两条路径完成后按最新持久化状态复核参考模板，失效则以无参考元数据/无参考标注行重建 `meta` 与 `body_md` 再落库并返回 | 单元 `test/marketing-ai.test.mjs`：`R5-03 生成期间参考选题被撤回：正常与降级路径下新团队拆解均零私有参考标题/ID/正文泄露`；`test/marketing-store.test.mjs`：`R5-03 内存 store saveBreakdownTemplate 团队写入边界剥离已撤回私有参考元数据与正文标题标注`；PGlite `test/marketing-db.mjs`：`r5_03_pglite_normal_and_fallback_retract_strip_private_reference`、`r5_03_pglite_sql_save_breakdown_strips_retracted_linked_topic_reference`；原生 PG 17.12：`r5_03_native_normal_retract_strips_private_reference`、`r5_03_native_fallback_retract_strips_private_reference`、`r5_03_native_sql_save_boundary_strips_retracted_linked_topic_reference` |
| R5-01（本提交关闭） | MAJOR | 旧版跨引用记录在列表/复用/主动分享出口按当前读者权限零私有参考泄露：① `src/marketing-core.mjs` 新增参考模板元数据解析/清洗/团队有效性/读者可见性辅助函数，并扩展 `decorateTemplateForActor` 接收参考上下文——若 `structure.meta.referenceTemplateId` 对应参考模板对当前读者不可见（私有或关联选题已私有且读者非归属人/admin），输出 DTO 实时剥离 `referenceTemplateId/referenceTemplateName` 并清洗 `body_md` 的 `> 参考模板：` 标题标注行，归属人/admin 自身查看权限不变；② `src/http-app.mjs` 模板列表/bootstrap/导出（`visibleTemplatesForActor`）传入模板/选题映射，拆解复用、共享交付与保存响应经 `loadTemplateReferenceContext` 按最新持久化状态逐读者复核；③ `sql/20261226_marketing_privacy_share.sql` `marketing_topic_share` 在同步关联模板为 `team` 时将指向仍私有/不可见参考的元数据与标题标注清洗持久化，`src/marketing-store.mjs` `setTopicShare` 同步清洗，双重防御 | 单元 `test/marketing-ai.test.mjs`：`R5-01 旧版跨引用记录在列表、复用、主动分享出口按读者权限脱敏且不影响归属人/admin`；`test/marketing-store.test.mjs`：`R5-01 内存 store setTopicShare 分享到 team 时持久化剥离仍私有参考元数据与标题标注`；PGlite：`r5_01_pglite_legacy_records_list_reuse_share_zero_private_reference`（模拟 R4 旧团队+旧私有记录后重跑当前迁移升级，非归属同事在列表/复用/分享后均零私有参考标题、ID、正文）；原生 PG 17.12：`r5_01_native_legacy_records_list_reuse_share_zero_private_reference` |
| R5-02（本提交关闭） | MINOR | `sql/20261226_marketing_privacy_share.sql` 备份模板真实选题冲突归档条件由仅 `restore_conflict_kept_active` 扩展为 `backup_reason IN ('restore_conflict_kept_active', 'restore_conflict_superseded_backup')`，`kept_topic_id` 追溯与 `EXISTS` 判定同步覆盖备份间业务键冲突（重复回滚/多次重迁），使冲突选题的关联模板与 `kept_topic_id` 分类在二次及多次回滚重迁后完全一致；R4-01 三种无冲突独立私有模板恢复活跃条件不变 | PGlite：`r5_02_pglite_first_rollback_recollect_reapply_archives_template`、`r5_02_pglite_second_rollback_reapply_superseded_backup_keeps_template_archived`、`r5_02_pglite_repeated_rollback_recollect_reapply_consistent_and_r401_restored`；原生 PG 17.12：`r5_02_native_first_rollback_recollect_reapply_archives_template`、`r5_02_native_second_rollback_reapply_superseded_backup_keeps_template_archived`、`r5_02_native_repeated_rollback_recollect_reapply_consistent_and_r401_restored`；静态契约 `test/marketing-sql.test.mjs` 已同步断言 |
| 路径清理 | — | 分支内交付文档与脚本中的本机绝对路径（用户主目录、外置盘、临时目录等）全部替换为仓库相对路径或脱敏占位（`<本地工作区>`、`<外置盘证据目录>`、`<外置盘共享依赖目录>`、`<本机临时目录>`、`<本机试点状态目录>`、`<本机 PGlite 模块入口>`、`<本机 Chrome 可执行文件>` 等）；`scripts/crm-reuse-probe.mjs` 移除用户主目录默认值改为显式 `PILOT_STATE` 环境变量失败关闭 | `git diff ccc95df..HEAD` 中全部 `.md` 与非测试源码文件的本机用户主目录、外置盘路径命中数 0；全部改动文件扩展路径模式扫描命中数 0 |

### 11.1 R5 复验摘要（模块 1–3；全部隔离/合成数据，未执行 `npm install`）
- `npm run typecheck` 通过（0 error）；`npm test` **245 tests / 245 pass / 0 fail / 0 skipped**。
- PGlite `PGLITE_MODULE=<本机 PGlite 模块入口> node test/marketing-db.mjs`：**ALL PASSED: 272 checks（rpc calls in BFF runs: 520）**；`test/crm-pool-db.mjs`：**ALL PASSED: 198 checks（rpc calls 196）**。
- 原生 PostgreSQL 17.12 外盘临时实例（`<外置盘证据目录>/crm-pool-review-r6-verify/pg-local`，Unix socket 45998，数据库 `r5marketing`/`r5crm`/`r5verify3`/`r6marketing`，日志目录 `<外置盘证据目录>/crm-pool-review-r6-verify/`）：新增 `native-r6.mjs` **10/10 PASS**（R5-01/R5-02/R5-03 + 营销 11 RPC 最小权限 + 全表 RLS 零退化）；既有 `native-r5.mjs` 回归 **12/12 PASS**、`native-base.mjs` 通过、`verify-r3.mjs` 回归 **19/19 PASS**；23 个公开 RPC（CRM 12 + 营销 11）与全表 RLS 零退化；临时实例测完已停止并删除 `pg-local/data` 与 socket。
- Playwright 完整五套件与其余证据见 `MODULE-4-CRM-POOL-DELIVERY.md §15.1`。
