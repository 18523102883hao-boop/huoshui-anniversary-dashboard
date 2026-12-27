# 模块 4 · CRM 客户公海（方案 A 原生实现）交付说明

> 日期：2026-12-27（含盲审 R1 复审一次性整改 §11、R2 复审一次性整改 N1–N13 §12、R3 终审一次性整改 R3-01～R3-06 §13、R4 终审整改 R4-02/R4-04 §14、R5 终审整改 R5-01～R5-03 §15）｜基线：`ccc95df`（本地 `origin/main` 引用；本轮未 push、未建 PR、未部署、未改生产配置或生产库）｜分支：`18523102883hao-boop/ops-crm-pool`（工作区 `<本地工作区>`）
> 依据：浩哥在工单 event `e1429` 拍板三项决定（原型通过按方案 A 正式开发；入口 `/assessment/crm-pool/` 并同步 `route-owner.mjs`；确认市场部“湛娟”即“战娟”同一人，顺手更新 `docs/MODULES-1-3-DELIVERY.md` 为已确认）。
> 红线遵守：**不碰真实客户数据/Excel（全部 100% 合成夹具与合成号段 1390001xxxx / 1390002xxxx）；不碰 `/assessment/crm-pilot/` 四人试点；不推远端、不建 PR、不改生产配置或部署上线；不复制 GPL/AGPL 源码、不引入 Java/PHP 重栈或新依赖**（`package.json` / `package-lock.json` 未改动；公海规则全部按行为原创实现）。

---

## 1. 入口与路由（决定 2）

- 新入口：**`/assessment/crm-pool/`**（经营中枢 4179 统一登录、权限、CSP 与部署）。
- `src/route-owner.mjs`：`operations` 与 `operationsApi` 正则均加入 `crm-pool`，`/assessment/crm-pool`、`/assessment/api/crm-pool/*`、`/console/...` 归经营端；新增断言已补入 `test/s4-routing.test.mjs`。
- 服务端壳保护 `src/http-app.mjs`：`localPublicMount` 路径白名单加入 `crm-pool`；`serveStatic` 对 `/crm-pool` 先走 `resolveCrmPoolActor`（admin/manager/coach 允许；marketing 403）；未登录 401。
- 前端 `web/src/App.tsx`、`web/src/components/AppLayout.tsx`、`web/src/main.tsx`：
  - 懒加载 `CrmPoolPage`，路由 `/crm-pool` 对 admin / manager / coach 放行，marketing 仍被导回 `/marketing`；
  - 侧栏一级菜单新增「客户公海」（置于「营销增长」之后，roles: admin/manager/coach）；既有 e2e 菜单顺序断言（`admin.spec.ts`、`mobile.spec.ts`）已同步更新；手机端 coach 底部导航增加「公海 / 体测总览 / 体测中心」；
  - 修正 coach 在 HashRouter 下 `useLocation().pathname` 恒为 `/` 导致直接访问 `/assessment/crm-pool` 被误跳转 `/overview` 的守卫问题（以地址栏真实路径判断；`/`、`/performance`、`/tasks`、`/marketing`、`/social-media`、`/tv-control` 仍拦截）。
- **既有 `/assessment/crm-pilot/` 四人试点零改动**：未改 EmployeeBPilot `server.py` / pilot 数据 / 隧道 / 生产 Nginx。本仓库 `route-owner` 本来就不含 `crm-pilot`，原有生产 Nginx 独立代理保持不动。

---

## 2. 数据层与安全（4 张表 + 12 个最小权限 RPC + RLS；R1 复审已升级）

- 迁移：`operations-console/sql/20261226_crm_pool_schema.sql`（幂等、单事务、末尾自检异常即回滚、`NOTIFY pgrst` 重载缓存；**未执行**）。
- 回滚：`operations-console/deploy/crm-pool-rollback.sql`（幂等删除 12 个新签名 RPC 与 3 个旧签名、4 个私有函数（含白名单清洗函数）、4 张表、`crm_pool_private` schema、`crm_pool_bff` 角色，不触碰既有对象；**未执行**）。
- 安全模式与 `marketing_private` 同款：
  - 独立 schema `crm_pool_private`（`REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role`）；
  - 4 张表全部 `ENABLE ROW LEVEL SECURITY` 且 **零 policy**；表与序列权限从 `PUBLIC, anon, authenticated, service_role, crm_pool_bff` 全部收回；
  - 角色 `crm_pool_bff`（`NOLOGIN NOINHERIT`，授予 `authenticator`，仅 `USAGE ON SCHEMA public`）；仅被授予 12 个 `public.crm_pool_*` RPC 的 `EXECUTE`，无表直读/直写、无 `crm_pool_private` USAGE、无私辅助函数执行权；
  - 不引用或修改任何 `assessment_*` / `wecom_*` 对象（SQL 静态测试与 PGlite 旧对象/旧匿名授权保留检查均通过）。
- 4 张表（字段与约束以迁移文件为准）：
  1. `crm_leads`：客户主档。`phone` 11 位大陆手机号唯一、`phone_masked` 脱敏格式 CHECK、明文/脱敏姓名、来源渠道、`pool_status ∈ (pool, claimed, converted, invalid_stopped)`、归属人、`claimed_at/first_followup_at/last_followup_at/next_followup_at/appointment_at/appointment_note`、意向等级、合并订单数/最近到店/票种 JSON、`cooldown_until`、`frozen_reason/unfreeze_at`、`last_pool_reason`、`import_batch_id`；CHECK 约束状态-归属人一致性（pool 无 owner；claimed/converted/invalid_stopped 有 owner）、claimed 必有领取时间、invalid_stopped 必有冻结原因。
  2. `crm_lead_orders`：单次票订单明细（`lead_id` 外键级联、`order_no`、`dedupe_key` 唯一、票种/消费/核销时间/来源/`import_batch_id`）。
  3. `crm_lead_followups`：跟进与预约（`kind ∈ followup|appointment`；`result ∈ connected/no_answer/invalid_number/refused`；意向/备注/下次跟进/预约时间与备注/操作人；CHECK 约束 followup 必须带 result、appointment 必须带 appointment_at）。
  4. `crm_lead_pool_logs`：流转审计与批次（`action ∈ import_batch/rollback_batch/claim/return/recycle/invalid_stop/convert/transfer/admin_return`、前/后负责人、操作人、原因、`batch_id`、`detail` JSON、时间）。
- 12 个 RPC（全部 `SECURITY DEFINER` + `SET search_path = pg_catalog`；已移除全表 `crm_pool_list`）：
  - `crm_pool_list_page(p_query)`：服务端分页/筛选列表（默认 30/页，SQL 上限 100，BFF 公海接口强制 ≤50；支持状态/来源/搜索/负责人/部门）；
  - `crm_pool_detail(p_lead_id, p_actor_id, p_now)`：单条详情 + 历史跟进 + 原领取人 7 天冷却标记；
  - `crm_pool_aggregate(p_args)`：轻量聚合看板（按部门/可信员工 ID 切片；当前周期与累计口径分离；批次摘要最多 50 条）；
  - `crm_pool_claim(p_lead_id, p_actor_id, p_actor_name, p_department, p_now)`：原子领取（统一目标归属人 advisory lock → 客户行锁；部门落库）；
  - `crm_pool_followup(p_payload)`：新建跟进/预约，空号/拒联自动转 `invalid_stopped` 并写审计；
  - `crm_pool_action(p_action, p_payload)`：`return / stop / convert / transfer / admin_return`（转交先锁目标归属人容量锁再锁客户行）；
  - `crm_pool_recycle(p_now, p_department DEFAULT '')`：幂等自动回收（可指定部门；固定 24h/168h/72h UTC 时长）；
  - `crm_pool_import_batch(p_batch, p_actor_id, p_actor_name, p_now)`：流水线幂等 + SHA-256 内容指纹（不同指纹 `409 BATCH_CONFLICT`）+ 空批 `400 EMPTY_IMPORT_BATCH` + 事务内批次专属计数对账 + 受控枚举清洗；
  - `crm_pool_import_context()`：仅返回手机号/订单去重键集合、表计数与批次摘要（不拉全量主档/日志）；
  - `crm_pool_rollback_batch(p_batch_id, p_actor_id, p_actor_name, p_now)`：先按固定顺序锁定整批客户行，再复查状态、跟进与**所有非 `import_batch` 历史日志**，任何领取/退回/回池/回收/跟进/成交均 `409 ROLLBACK_BLOCKED`；
  - `crm_pool_owner_return_all(p_owner_id, p_actor_id, p_actor_name, p_note, p_now)`：按人一键回池单事务原子 RPC；
  - `crm_pool_owner_transfer_all(p_owner_id, p_to_owner_id, p_to_owner_name, p_to_owner_department, p_actor_id, p_actor_name, p_note, p_now)`：按人一键转交单事务原子 RPC（固定顺序获取涉及归属人容量锁，容量不足整批回滚、无部分成功）。
- 适配器与装配：
  - `src/crm-pool-postgrest-store.mjs`：仅经 `https://<project>.supabase.co/rest/v1/rpc/crm_pool_*` 调用（不直连表端点），`apikey + Bearer CRM_POOL_UPSTREAM_TOKEN`，超时可配，错误码 `CRM_POOL:<CODE>` 映射受控中文 `StoreError`，不打印令牌/上游细节。
  - `server.mjs` + `src/crm-pool-config.mjs`（M8 失败关闭）：**非预览环境默认 `postgrest` 语义**，缺 `CRM_POOL_UPSTREAM_BASE/API_KEY/TOKEN` 任一配置时直接不可用（仅客户公海接口 503，绝不静默回落内存）；只有显式 `CRM_POOL_STORE_MODE=memory` 或隔离预览 `CRM_POOL_PREVIEW=true` 且未指定 mode 才启用进程内 store；`auto` 在令牌齐全时走 PostgREST、缺配置同样失败关闭。独立令牌 `CRM_POOL_UPSTREAM_TOKEN`（`role=crm_pool_bff`），启动日志不打印令牌。
  - 自动回收调度：新增 `scripts/crm-pool-recycle-job.mjs`（仅经 PostgREST `crm_pool_recycle`，幂等、未配置退出码 2 失败关闭、输出单行 JSON 供监控；cron 建议每 15 分钟执行，见 §11）。
  - `deploy/crm-pool/mint-crm-pool-rpc-token.mjs`：本机受控签发 `role=crm_pool_bff` HS256 JWT 并写 0600 文件（不打印令牌/密钥；未执行签发）。
  - 本地/隔离/E2E 默认使用 `src/crm-pool-store.mjs` 进程内 store（与 SQL RPC 语义一致）。

---

## 3. 八项业务与风控规则对照

| # | 规则 | 服务端实现（BFF） | 数据库事务强校验（RPC/约束） | 前端 | 验证证据 |
|---|---|---|---|---|---|
| 1 | 后端硬脱敏与防越权 | `crmBuildBootstrap` 公海列表仅经 `toPoolLeadDto` 输出脱敏姓名/手机号；详情 `crmLeadDetailForActor`：pool=脱敏 DTO、本人/主管/admin=明文 DTO、他人 403 `NOT_LEAD_OWNER`；主管看板列表仍为脱敏手机号 | RPC 只向 BFF 返回数据；数据库无匿名/直连表权限 | 公海卡片 `138****XXXX`；领取后详情解锁明文；他人名下 403 提示 | `crm-pool.test.mjs`（bootstrap 全文无明文手机号、他人详情 403、admin 只读）、`crm-pool-db.mjs`（`pg_pool_masked_no_plaintext`、`pg_other_owner_detail_403`）、E2E 公海/详情/手机端 |
| 2 | 原子乐观锁并发领取 | `POST /leads/:id/claim` → store/RPC | `pg_advisory_xact_lock(actor)` + `SELECT ... FOR UPDATE` + 条件 `UPDATE ... WHERE pool_status='pool' AND (cooldown_until IS NULL OR cooldown_until <= now)`；影响行数=0 时按状态返回 `409 LEAD_ALREADY_CLAIMED` / `COOLDOWN_ACTIVE` / `LEAD_NOT_CLAIMABLE`；写 `claim` 日志 | 失败 toast 并刷新列表/池；不泄露明文 | `crm-pool.test.mjs`（`Promise.all` 双教练并发 1×200 + 1×409）；`crm-pool-db.mjs`（`pg_second_claim_409`）；E2E 经理看板准备阶段 409 断言 |
| 3 | 库容上限 20（仅 `claimed` 计入） | `crmBuildBootstrap` 计算 `held=countClaimedForOwner`、逐条 `claimable`；`crmOwnersBulkAction` 预检接收人余量 | `crm_pool_claim` 与 `crm_pool_action('transfer')` 内 `count(*) WHERE owner_id=actor AND pool_status='claimed' >= 20 → 409 CAPACITY_LIMIT_REACHED`；成交/停联/退回不入计数 | 顶部在库 `X/20`；公海提示条与卡片按钮禁用原因 | `crm-pool.test.mjs`（连续领 20 成功、第 21 个 409；成交/停联释放后可再领）；`crm-pool-db.mjs`（`pg_capacity_20_enforced`、`pg_capacity_excludes_converted`）；E2E 手机端「在库不折行」 |
| 4 | 双冷却闸门（全局 3 天 + 原领取人 7 天） | `claim` 传入 `now`；`toPoolLeadDto` 计算 `cooldown_active` / `original_claimer_blocked` 供前端展示；退回原因字典校验 | 退回/回收写 `cooldown_until = now + interval '3 days'`；`crm_pool_claim` 校验 `cooldown_until > now`（含边界 `<= now` 可领）及日志 `action IN ('return','recycle') AND before_owner_id=actor AND created_at > now - interval '7 days'` → `409 COOLDOWN_ACTIVE`；主管回池不设冷却也不锁原领取人（离职场景） | 冷却徽标/禁用领取按钮；退回弹窗说明 | `crm-pool.test.mjs`（3 天 -1ms 拒绝、整 3 天他人可领/原领取人仍拒绝、满 7 天原领取人成功）；`crm-pool-db.mjs`（`pg_global_cooldown_blocks`、`pg_original_claimer_7d_blocks`、`pg_original_claimer_can_claim_at_7d`） |
| 5 | 自动回收（幂等可调度） | `POST /api/crm-pool/admin/recycle`（admin/manager）→ store/RPC | `crm_pool_recycle(now)`：`claimed` 且（`first_followup_at IS NULL AND claimed_at <= now - 24h`）或（`coalesce(last_followup_at, first_followup_at) <= now - 7d`）→ 回池、`cooldown_until = now + 3d`、清空领取/预约字段、**保留全部跟进记录**、写 `recycle` 日志（`actor=system`, `reason=system_no_first_followup_24h|system_no_followup_7d`, `before_owner_id`）；重复执行 0 变化 | 管理看板「执行自动回收」按钮 + toast 数量 | `crm-pool.test.mjs`（24h 边界、7d 边界、幂等、日志与冷却）；`crm-pool-db.mjs`（`pg_recycle_*`、历史跟进保留）；E2E 看板「执行自动回收」 |
| 6 | 逾期未跟进禁领 | `crmBuildBootstrap` 返回 `overdue`、`overdueLeadIds`；公海每条带 `claim_block_reason`；`POST /claim` 拒绝 | `crm_pool_claim` 内检查 actor 名下 `claimed` 客户存在 24h 未首跟或 7d 未跟进（含边界 `<=`）→ `409 OVERDUE_CLAIM_BLOCKED` | 顶部红色逾期提醒条（`crm-overdue-banner`）与公海提示；先跟进再领取 | `crm-pool.test.mjs`（逾期后 claim 409、补跟进解除）；`crm-pool-db.mjs`（`pg_overdue_claim_blocked`）；E2E 实时提醒由看板/员工面板呈现 |
| 7 | 状态流转与离职交接 | 退回必选原因（暂无意向/未接通/预算不符/其他）；停联原因（空号/明确拒联/主动停联）；成交备注；主管转交/回池（`transfer`、`admin-return`、按人员 `return-all`/`transfer-all`，仅 admin/manager） | `crm_pool_action`：`return` 写原因+3 天冷却+日志；`stop`/跟进 `invalid_number`/`refused` → `invalid_stopped`（`frozen_reason` 非空、不占库容、永不再流出）；`convert` → `converted`（释放库容、不再回收、仅归属人或主管可标）；`transfer` 改归属人+重置领取计时+接收人库容校验+日志；`admin_return` 主管回池无冷却+日志；按人员批量在 BFF 逐个 RPC 执行并预检接收人库容 | 客户详情流转按钮 + 固定底部原因弹层；经理看板下拉转交/一键回池 + 确认弹层；时间线完整留痕 | `crm-pool.test.mjs`（原因必填 400、停联后 409、成交释放、转交后旧人 403/新人 200、批量 19 个回池/2 个转交、看板统计）；`crm-pool-db.mjs`（`pg_transfer_moves_access`、`pg_admin_return_pool_no_cooldown`、`pg_owner_bulk_return_all`、`pg_admin_overview_stats`）；E2E 成交/退回/停联/转交/回池 |
| 8 | 模拟批次导入、多单合并、幂等与对账回滚 | `GET /admin/import/synthetic-fixture`（admin）→ `POST /import/precheck`（纯预检不写库）→ `POST /import/commit`（幂等+对账）→ `POST /import/rollback`（按 `batch_id`）；**不读任何文件/Excel**，仅处理 JSON 中的合成行；admin-only | `crm_pool_import_batch`：advisory lock 按批次幂等（已导入返回 `idempotent:true` 0 新增；已回滚返回 `BATCH_ROLLED_BACK`）；手机号/订单去重键唯一约束；整批事务失败即回滚；`crm_pool_rollback_batch`：批次内有非 pool / 有跟进 → `ROLLBACK_BLOCKED`；数量与导入日志不一致 → `ROLLBACK_MISMATCH`；删除订单/主档并保留 `import_batch`/`rollback_batch` 审计日志 | 管理看板「模拟批次导入」面板：预检报告、导入对账、幂等提示、回滚对账、批次审计列表 | `crm-pool.test.mjs`（预检 689/544/518/118/400/325/400/75、幂等重提 0 新增、已领取回滚 409、回滚 325/400 对账、重复回滚幂等、回滚后禁止复用批次）；`crm-pool-db.mjs`（同口径真实 SQL 全链路）；E2E 看板预检/导入/幂等 |

补充约定：
- **时间边界**：所有 24h / 7d / 3d / 7d 判定都用 `<=` 作为到期边界（例如领取后恰好 24h 即视为逾期/可回收；退回后恰好 3 天全局冷却解除；原领取人恰好 7 天解除）；`crm-pool.test.mjs` 与 `crm-pool-db.mjs` 均覆盖 `-1ms` 与整点两侧。
- **退回收到的“原领取人 7 天”以日志为准**：按 `lead_id + action ∈ (return, recycle) + before_owner_id` 查询；管理员/主管回池（`admin_return`）不写该限制（离职/调岗交接应立即可领）。
- **成交/停联后的访问**：原归属人仍可查看该客户详情与历史（只读），其他一线员工 403；转交后旧归属人立即 403。
- **拨号策略（B4）**：由服务端显式下发 `dialPolicy: { mode: 'simulated' | 'tel', syntheticOnly }`（`CRM_POOL_SYNTHETIC_ONLY` 默认开启、`CRM_POOL_DIAL_MODE` 默认模拟）及每条客户 `is_synthetic`；仅当 `dialPolicy.mode === 'tel' && is_synthetic === false` 才允许 `tel:`，合成客户/试点模式在任何终端（含普通 iPhone UA）一律只显示底部「模拟拨号」弹层，不再依赖 `navigator.webdriver`/UA 判断。

---

## 4. 模拟批次导入预检与对账实测

合成夹具 `buildSyntheticImportFixture()`（`src/crm-pool-core.mjs`）：**689 行合成报表**（`排卡课` 544 行 + `其他表` 145 行），全部为虚构姓名与 `1390001xxxx / 1390002xxxx` 虚拟号段；不读取任何真实 325 客户 Excel/号码/名单。

| 指标 | 合成夹具口径 | 预检实测（BFF 内存 / PGlite 真实 SQL） |
|---|---|---|
| 报表总行数 | 689 | 689 |
| 已使用排卡课行 | 544 | 544 |
| 格式有效 | 518 | 518 |
| 格式无效（空手机/非法手机/空姓名） | 171 | 171 |
| 已有会员排除 | 40 | 40 |
| 已有归属排除 | 35 | 35 |
| 禁联名单排除 | 18 | 18 |
| 授权未核实排除 | 25 | 25 |
| 排除合计 | 118 | 118 |
| 有效可导入行 | 400 | 400 |
| 按手机号合并主档（去重候选） | 325（250 人×1 单 + 75 人×2 单） | 325 |
| 合并订单数 | 400 | 400 |
| 重复手机合并行 | 75 | 75 |
| 导入新增 / 重复提交 | 325 主档 / 400 订单；重提 0 新增 | 325 / 400；重提 0 新增 |
| 导入前后对账 | before `0/0` → after `325/400`；实际新增=预检预期=返回新增 → `reconcile.ok=true` | 同左（`pg_import_commit_reconcile`、`pg_import_idempotent`） |
| 一键回滚（未领取批次） | 删除主档 325 / 订单 400；before `325/400` → after `0/0`；重复回滚幂等 0；回滚后复用批次 409 `BATCH_ROLLED_BACK` | 同左（`pg_batch_rollback_reconcile`、`pg_batch_rollback_idempotent`、`pg_batch_rollback_forbids_reuse`） |
| 已领取/已跟进批次回滚 | 409 `ROLLBACK_BLOCKED` | 同左（`pg_rollback_blocked_when_used`） |

> 说明：689 / 544 / 518 / 325 / 400 这些数值在合成夹具中按真实报表口径**结构性镜像**（用于验证过滤、合并、对账算法），但每一行都是脚本生成的虚构记录；未读取、未导入任何真实 Excel/号码。

---

## 5. HTTP API 一览（新增，均挂在 `/api/crm-pool/*`；生产经 `/assessment/api/crm-pool/*`）

| 方法与路径 | 角色 | 说明 |
|---|---|---|
| `GET /api/crm-pool/bootstrap` | admin/manager/coach | 员工工作台首屏：actor、在库 `X/20`、逾期统计、公海脱敏列表（带 `claimable`/`claim_block_reason`）、我的客户、今日待跟/预约 id、字典 |
| `GET /api/crm-pool/pool` | admin/manager/coach | 公海脱敏列表（同样不含明文手机号/姓名） |
| `GET /api/crm-pool/leads/:id` | admin/manager/coach | 详情：pool=脱敏；归属人/主管/admin=明文+跟进；他人 403 |
| `POST /api/crm-pool/leads/:id/claim` | admin/manager/coach | 原子领取 |
| `POST /api/crm-pool/leads/:id/followups` | 归属人 | 跟进（`connected/no_answer/invalid_number/refused`）；空号/拒联自动停联 |
| `POST /api/crm-pool/leads/:id/appointment` | 归属人 | 预约到店（时间必填，写跟进时间线） |
| `POST /api/crm-pool/leads/:id/return` | 归属人 | 退回公海（原因必填；3 天全局+7 天原领取人冷却） |
| `POST /api/crm-pool/leads/:id/stop` | 归属人 | 主动停联（空号/明确拒联/主动停联；永久冻结） |
| `POST /api/crm-pool/leads/:id/convert` | 归属人/admin/manager | 标记成交（释放库容、不再回收） |
| `POST /api/crm-pool/leads/:id/transfer` | admin/manager | 单客户转交 |
| `POST /api/crm-pool/leads/:id/admin-return` | admin/manager | 主管单客户回池（无冷却） |
| `GET /api/crm-pool/admin/overview` | admin/manager | 管理看板：公海剩余/在库/成交/停联/逾期/预约/领取/退回/每人漏斗/员工列表/批次审计/在流转客户（脱敏） |
| `POST /api/crm-pool/admin/owners/:ownerId/return-all` | admin/manager | 按人员一键回池（离职/调岗） |
| `POST /api/crm-pool/admin/owners/:ownerId/transfer-all` | admin/manager | 按人员批量转交（接收人库容预检） |
| `POST /api/crm-pool/admin/recycle` | admin/manager | 幂等自动回收入口 |
| `GET /api/crm-pool/admin/import/synthetic-fixture` | admin | 获取 689 行合成夹具（100% 虚构数据） |
| `POST /api/crm-pool/import/precheck` | admin | 预检报告（只读不写库） |
| `POST /api/crm-pool/import/commit` | admin | 幂等导入 + 前后对账 |
| `POST /api/crm-pool/import/rollback` | admin | 按 `batch_id` 一键回滚 + 对账 |

权限（R1 修订）：营销角色 `marketing` 访问全部客户公海页面/接口 403；一线 `coach` 访问 `/admin/*`、`/import/*`（管理接口）均 403；manager 可看本部门看板/详情并仅对本部门客户与员工执行转交/回池/成交/回收，不可导入/回滚（仅 admin 且前端隐藏导入区与批次明细）；经理无部门映射（`WEB_MANAGER_DEPARTMENTS` 缺失）时 CRM 全部失败关闭 403 `DEPARTMENT_UNMAPPED`；转交目标仅限可信在职 CRM 员工目录（`CRM_POOL_STAFF_DIRECTORY` / `CRM_POOL_STAFF_DEPARTMENTS`），自动排除停用、市场部、系统账号。

---

## 6. 双端 UI 与原型瑕疵修复

- 文件：`web/src/pages/CrmPoolPage.tsx`、`web/src/styles/crm-pool.css`、`web/src/lib/types.ts`、`web/src/lib/api.ts`、`web/src/App.tsx`、`web/src/components/AppLayout.tsx`、`web/src/main.tsx`。
- **员工手机端（Apple iOS / 企微工作台风格）**：三 Tab「今日跟进 / 公海 / 我的客户」；顶部在库 `X/20`、今日待跟、预约到店、超期计数与逾期禁领红色提醒；公海脱敏卡片；客户详情含明文手机号解锁、`tel:` 一键拨号（桌面/测试为模拟拨号弹层并返回聚焦跟进表单）、跟进（结果/意向/备注/下次跟进）、预约到店、标记成交、退回公海（必选原因）、空号/拒联停联、完整时间线；底部固定 Sheet 选择原因/确认；改密/导航沿用经营中枢 S4 框架。
- **管理层看板（桌面 + 手机响应式）**：8 个 KPI（公海剩余/在库/已成交/无效停联/逾期/预约/累计领取/累计退回）、转化漏斗、自动回收入口、模拟批次导入面板（预检/导入/回滚与对账结果、批次审计）、每人领取/24h 首跟/意向/预约/成交/退回/逾期明细表 + 下拉转交/一键回池、在流转客户列表。
- **原型审阅 2 处细节修复（均有自动化断言）**：
  1. 公海提示条「在库」使用 `.crm-capacity-pill { white-space: nowrap; }`，`data-testid="crm-capacity-inline"`；E2E 断言 `getComputedStyle(el).whiteSpace === 'nowrap'` 且元素高度不超过单行高度（桌面 <30px；手机 `height <= lineHeight*1.6+2`）。
  2. 拨号/退回/停联/成交/批量确认弹层统一 `BottomSheet`：`.crm-sheet-overlay { position: fixed; inset: 0; align-items: flex-end; z-index: 400; }` + `.crm-sheet { max-height: 86dvh; padding-bottom: calc(18px + env(safe-area-inset-bottom)); overflow-y:auto; }`；E2E 在**滚动到页面底部后**打开退回/停联弹层，断言 overlay 计算样式 `position: fixed`、弹层 `boundingBox` 完全处于视口内且底边贴合视口底部（桌面 1440×900 与手机 390×844 均验证）。

---

## 7. 验证结果（全隔离 / 全合成数据）

| 验证 | 命令 | 结果 |
|---|---|---|
| 类型检查 | `npm run typecheck` | **0 error** |
| 全量单测 + 接口测试（含 build:web） | `npm test` | **221 / 221 通过**（0 失败 0 跳过；含 `crm-pool.test.mjs`、`crm-pool-r1.test.mjs`、`crm-pool-sql.test.mjs`、`s4-home-scope.test.mjs` 等） |
| PGlite 真实 SQL + PostgREST 适配器全链路 | `PGLITE_MODULE=<本机 PGlite 模块入口> node test/crm-pool-db.mjs` | **ALL PASSED: 195 checks（rpc calls 246）**（含 R1 全部反例：B1 四类回滚受阻、B2 响应脱敏/枚举清洗、M2 跨部门 403、M3 可信目录/批量原子容量、M5 分页筛选/轻量聚合、M6 夹具受控、M7 指纹冲突/空批/幂等摘要、m5 当前 vs 累计、m6 夏令时 72h/预约 NULL/convert 160 字） |
| 既有营销 PGlite 回归 | 同上 `node test/marketing-db.mjs` | **ALL PASSED: 245 checks**（rpc calls 322；含 M9/B3/M13 回归） |
| 双端 Playwright E2E（R2 最终三套件） | `E2E_USE_MOCK_SERVER=1 E2E_PORT=<free> LOCAL_CHROME="<本机 Chrome 可执行文件>" ASSESSMENT_SCREENSHOT_DIR=<外置盘证据目录>/crm-pool-e2e-shots-r2 npx playwright test --config e2e/playwright.config.ts e2e/crm-pool.spec.ts e2e/marketing.spec.ts e2e/s4-home.spec.ts` | **17 passed / 11 skipped / 0 failed**（CRM 6 通过 4 跨项目跳过；营销 6 通过 4 跳过；S4 首页 5 通过 3 跳过；日志 `playwright-required-r2.log`）；另 mock 模式复核 admin/mobile 边界（admin 1 通过 6 边界跳过；mobile 1 通过 2 边界跳过；`playwright-admin-mobile-r2.log`） |
| E2E 截图（外接盘 R2） | `<外置盘证据目录>/crm-pool-e2e-shots-r2/` | 管理看板预检/导入/概览/动作、拨号弹层、退回弹层、冷却公海、手机端今日/公海脱敏/详情 .crm-meta-grid/拨号/退回弹层截图；日志 `typecheck-r2.log`、`npm-test-r2.log`、`crm-pool-db-r2.log`、`marketing-db-r2.log`、`native-pg-verify.log`、`playwright-required-r2.log` |

运行说明：`node_modules` 链接到外接盘 `<外置盘共享依赖目录>/node_modules`（已加入本 worktree git exclude，不提交）；`<本机临时 PGlite 目录>` 的 PGlite 已恢复 `dist/index.js` 供 DB 测试使用；未改动仓库依赖清单。

---

## 8. 备份 / 迁移 / 上线 / 企微切入口 / 回滚清单（全部未执行，待浩哥审批）

### 8.1 备份（上线前 DBA/运维执行）

1. 数据库逻辑备份：`pg_dump "$PROD_DB_URL" --format=custom --file=crm_pool_pre_$(date +%Y%m%d%H%M).dump`（至少覆盖 `public` 与新增 schema 相关对象；建议整库）；记录迁移前确认 `crm_pool_private` / `crm_pool_bff` / `crm_pool_*` 均不存在。
2. 应用制品备份：保存当前 `/opt/coachmate-operations` 目标目录与上一发布包及校验和；`release.json`。
3. 配置备份：`/etc/coachmate-operations.env`（600，只读备份权限 600）、Nginx `/etc/nginx/conf.d/cqbuddy.conf`（600）；记录现有 `CRM_POOL_*` 键不存在。
4. 说明：本轮**未连接生产库/未备份生产/未改生产**；以上为审批后操作清单。

### 8.2 迁移与凭据注入

1. 备份完成 → 执行迁移：`psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/sql/20261226_crm_pool_schema.sql`（单事务；失败自动回滚）。
2. 迁移后只读核对：4 表存在且 `relrowsecurity=true`、`pg_policies` 0 条；12 个 `public.crm_pool_*` RPC 存在且仅 `crm_pool_bff` 可执行；`anon/authenticated/service_role/crm_pool_bff` 无 `crm_pool_private` USAGE、无表 SELECT/INSERT/UPDATE/DELETE；既有 `assessment_*`/`wecom_*` 对象与授权未变。
3. 签发独立令牌：`node deploy/crm-pool/mint-crm-pool-rpc-token.mjs --env-out <受控配置目录>/crm-pool-bff/crm-pool.env --days 180`（本机受控输入 JWT Secret；不打印令牌）；把 `CRM_POOL_STORE_MODE=postgrest`、`CRM_POOL_UPSTREAM_TOKEN=<role=crm_pool_bff JWT>`、`WEB_MANAGER_DEPARTMENTS`、`CRM_POOL_STAFF_DEPARTMENTS`、`CRM_POOL_STAFF_DIRECTORY`（工作日历/目录仅脱敏）与 `CRM_POOL_SYNTHETIC_ONLY=true` 写入 `/etc/coachmate-operations.env`（root-only 600）；上游 base/apikey 默认复用 `PERFORMANCE_UPSTREAM_BASE/API_KEY`（如需独立可配 `CRM_POOL_UPSTREAM_BASE/API_KEY`）。
4. **顺序**：备份 → 迁移 → env → 发布新制品 → 重启 4179 → 核对启动日志 `"crmPoolStore":"postgrest"`（不打印令牌）。
5. 发布：按既有 S4 发布流程构建打包（`npm run package`；`deploy/build-release.sh` 已随制品含 `sql/` 与 `deploy/`，本模块新增 `deploy/crm-pool/` 与 `deploy/crm-pool-rollback.sql` 位于 operations-console 下会随制品/仓库交付）；切换 `/opt/coachmate-operations-<rev>` 软链并重启；Nginx 现有 `/assessment/(ops-assets|performance|tasks|...|crm-pool)` 路由需按既有规则补 `crm-pool`（本轮未改生产 Nginx）。
6. 上线冒烟（合成数据优先，切勿直接导入真实客户）：admin 登录 `/assessment/crm-pool` → 管理看板预检（报告计数应一致；若用合成夹具可得 689/544/518/118/400/325/400）→ 员工账号公海脱敏、领取、拨号、跟进、预约、成交/退回/停联 → 经理看板/转交/回池/自动回收。
7. **企微应用主页切换（上线时再做，本轮不碰）**：现 CRM 四人试点入口为 `https://www.cqbuddy.com/assessment/crm-pilot/`（企微自建应用 AgentId `1000017`「28度活水馆经营中枢系统」应用主页）。正式上线并验收通过后，由浩哥/运维把企微应用主页改为 `https://www.cqbuddy.com/assessment/crm-pool/`；切换前保持 `/assessment/crm-pilot/` 原样不动；切换后保留回退：把应用主页改回 `/assessment/crm-pilot/` 即可，不需要改数据库或删除任何数据。企微免登如后续接入，沿用现有 `src/wecom-sso.mjs` / Nginx 认证路由方案另行评估。

### 8.3 回滚

- **应用回滚**：把 `/opt/coachmate-operations` 软链切回上一发布包并重启 4179；如需彻底停用 CRM 模块，把 `CRM_POOL_STORE_MODE` 切回 `memory` 或移除 `CRM_POOL_UPSTREAM_TOKEN` 并把入口从菜单/企微主页撤回（客户公海接口将失败关闭，其他模块不受影响）。
- **增量回滚（撤销本迁移，清空公海表）**：先导出 `crm_pool_private` 数据（`pg_dump -n crm_pool_private`），再执行 `psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/deploy/crm-pool-rollback.sql`（幂等：删除 12 个新签名 RPC 与旧签名、4 个私有函数、4 表、schema、角色；不触碰 `assessment_*`/`wecom_*`）。回滚后如需重新上线可重跑 §8.2 迁移。
- **注意**：模块上线后到回滚前，若已用真实数据操作，必须在回滚前完成数据库备份与导出；本轮全部验证仅使用合成数据。

---

## 9. 待验边界与已知风险

1. **未执行任何生产迁移/配置/部署/上线**；未签发真实令牌；未接入生产 Supabase/PostgREST/CloudBase；Nginx 的 `crm-pool` 路由与企微应用主页切换均待浩哥审批后由运维执行。
2. **真实设备/真机未测**：E2E 使用 Playwright Chromium 桌面 1440×900 与手机 390×844 仿真；B4 回归额外在普通 iPhone UA + 隐藏 `navigator.webdriver` 条件下验证仍只显示模拟拨号弹层、无 `tel:` 请求；**真机 iPhone、企微内置浏览器、真实 `tel:`（仅未来关闭合成试点并显式启用 tel 且非合成客户时）与返回 App 行为未实测**；建议上线前在 iPhone 企微内逐项实测（公海在库不折行、底部弹层、安全区、焦点归还）。
3. **真实客户数据导入未执行**：本模块只验证合成夹具；真实 689/排卡课/325 名单必须由浩哥授权、脱敏核对并排除已有会员/归属/禁联/授权未核实后才可在受控环境导入；本轮未读取任何真实 Excel/号码。
4. **并发验证**：除 PGlite 单连接全链路外，R1 复审已在独立原生 PostgreSQL 17.12 临时实例上用 3 连接复验：B1 领取事务持锁时回滚等待 → 提交后 `ROLLBACK_BLOCKED` 且不删除客户；M1 目标 19 条时领取与转交并发 → 转交等待目标容量 advisory lock → 提交后 `CAPACITY_LIMIT_REACHED`，库容严格 ≤20；m6 `America/New_York` 跨夏令时会话 3 天冷却仍为精确 72 小时。临时实例测完已停库并清理数据目录。生产部署前仍建议在隔离 Supabase 复跑一次迁移与多连接冒烟。
5. **自动回收调度**：已提供幂等 RPC `crm_pool_recycle(now, department)`、管理端入口与 `scripts/crm-pool-recycle-job.mjs` 调度脚本（幂等、失败关闭、单行 JSON 日志）；**尚未写入生产 crontab/平台调度**，上线时需按 §11 cron 建议配置并接入非 0 退出码告警。
6. **部门隔离上线前置**：经理严格按 `WEB_MANAGER_DEPARTMENTS` 隔离，未映射经理 CRM 失败关闭；生产上线前必须由运维补齐 `WEB_MANAGER_DEPARTMENTS`、`CRM_POOL_STAFF_DEPARTMENTS` 与 `CRM_POOL_STAFF_DIRECTORY`（仅脱敏在职目录；未配置部门的一线员工不可领取，经理无映射不可进入 CRM）。
7. **管理员/主管解锁明文手机号**：按规则 admin 与 manager 可在客户详情解锁明文（管理看板列表仍仅展示脱敏手机号）；详情解锁目前不逐条写“查看日志”（已有领取/流转/跟进/批次审计），如需查看审计可二期补充。
8. **导入发现**：`POST /import/*` 接受 JSON 行数组（≤2000 行），不提供文件上传/Excel 解析；生产若需更大批次需另行扩展上限与分页对账。


---

## 11. R1 独立盲审整改记录（2026-12-26，一次性修复全部 4 BLOCKER + 13 MAJOR + 8 MINOR）

| 项 | 整改落点 | 反例回归 |
|---|---|---|
| B1 批次回滚误删/竞态 | SQL `crm_pool_rollback_batch` 先按 `ORDER BY id FOR UPDATE` 锁定整批客户，再复查状态/跟进/非 `import_batch` 日志；内存 store 同步口径；`ROLLBACK_BLOCKED` 提示更新 | PGlite：`b1_rollback_blocked_after_return_without_followup` / `after_admin_return` / `after_recycle` / `after_claim`；原生 PG：`b1_rollback_waits_for_claim_row_lock`、`b1_rollback_blocked_after_concurrent_claim` |
| B2 公海明文旁路 | 所有写动作响应按写入后实际状态重新映射（`crmWriteLeadResponse` → `toPoolLeadDto`/`toOwnedLeadDto`）；来源/票种白名单清洗（`sanitize_source`/`sanitize_ticket` + JS `sanitizeSourceChannel`/`sanitizeTicketType`）并加 DB CHECK；公海 DTO 只输出受控枚举 | 单元：`B2 来源渠道与票种走受控白名单…`；HTTP/PGlite：`pg_return_sets_cooldown_and_masked_response`、`pg_admin_return_masked_response`、`import_sql_sanitizes_controlled_enums`、E2E 退回/回池 JSON 无明文 |
| B3 手动采集泄露私有笔记 | `findTopicDuplicateForActor(..., { ownOnly: true })` 对 `source_type='collection'` 只匹配 `actor.id` 本人记录，团队行仅经显式分享联动 | PGlite：`b3_manual_collection_same_team_item_stays_private`、`b3_team_cannot_see_peer_private_collection`、`b3_admin_sees_both_team_and_private_rows`、`b3_peer_marketing_cannot_see_private_collection`、`b3_own_collection_dedupe_still_works` |
| B4 合成客户真机拨号 | 服务端 `dialPolicy`（`CRM_POOL_SYNTHETIC_ONLY` 默认开、`CRM_POOL_DIAL_MODE` 默认 simulated）+ 每条 `is_synthetic`；前端仅在 `mode==='tel' && is_synthetic===false` 才 `tel:`，移除 UA/webdriver 兜底与硬编码号段 | 单元：`B4 服务器下发 dialPolicy…`、`resolveCrmPoolDialPolicy`；E2E 手机端普通 iPhone UA + 隐藏 `navigator.webdriver`：`crm-sheet-dialer` 可见、无 `tel:` 请求 |
| M1 并发库容突破 | 领取/单转交/批量转交统一目标归属人容量 advisory lock 键 `crm_pool_capacity:<owner>`，始终先锁归属人再按 id 锁客户行；批量转交单事务 | 原生 PG：`m1_transfer_waits_on_target_capacity_advisory_lock`、`m1_claim_and_transfer_cannot_exceed_20` |
| M2 经理跨部门 | `crmActorDepartment` 严格读取 `WEB_MANAGER_DEPARTMENTS`（无映射失败关闭 `DEPARTMENT_UNMAPPED`）；客户 `department` 落库；看板/详情/转交/回池/成交/回收/批量全部部门隔离，跨部门 403 `CROSS_DEPARTMENT` | 单元：`M2/M3 …`；PGlite：`pg_manager_recycle_scoped_to_department`、`pg_manager_cross_department_403`、`pg_manager_overview_department_isolated`；E2E 经理仅见会籍员工 |
| M3 转交目标与批量原子 | 可信在职目录校验（拒绝不存在/停用/市场部/系统 `400 TARGET_NOT_ELIGIBLE`；经理跨部门 `403 TARGET_OUT_OF_DEPARTMENT`）；前端下拉来自服务端可信目录（含 0 在库在职员工）；`crm_pool_owner_return_all`、`crm_pool_owner_transfer_all` 单事务原子 RPC | 单元：目标四类拒绝 + 批量容量 409 无部分成功；PGlite：`pg_transfer_target_must_be_trusted_active_crm_staff`、`pg_bulk_transfer_atomic_capacity_no_partial`、`pg_owner_bulk_transfer_all_atomic` |
| M4 经理可见导入区 | `overview.actor.canImport` 仅总监；前端 `!canImport` 隐藏导入区与批次审计；四个导入接口服务端保持 adminOnly | 单元：经理四接口全部 403、actor.canImport 断言；E2E 经理无 `crm-import-panel/precheck/commit/rollback/audit`，`page.request` 四接口 403 |
| M5 无边界读取 | 公海服务端分页（默认 30、上限 50）+ 来源/搜索/状态筛选；SQL 新增 `crm_pool_detail` / `crm_pool_list_page` / `crm_pool_aggregate` / `crm_pool_import_context`；删除全表 `crm_pool_list` 与 BFF 全量拉取；前端保留筛选/页码/滚动锚点；详情新增「详情」入口 | 单元：将 store.list 改为抛错仍跑通 bootstrap/pool/detail/overview（`M4/M5 … 无全表 list 拉取`）；E2E 双端：325 首页 30 条、第 2 页/筛选/滚动返回保持不变、DOM/首屏高度受控 |
| M6 联络资格/合成试点 | `authorization_verified === true` 严格布尔判定；`CRM_POOL_SYNTHETIC_ONLY` 默认开；导入接口只受理受控夹具 ID（`INVALID_FIXTURE`），忽略客户端任意 rows，仅服务端夹具生成；SQL 导入同步白名单清洗 | 单元：`M6 联络资格必须为严格 boolean true…`、M7 测试中外部明文 rows 被忽略/错误夹具 400；PGlite：`pg_import_rejects_uncontrolled_fixture`、`pg_import_ignores_external_rows` |
| M7 批次指纹/对账 | 首次保存规范化摘要与 SHA-256 内容指纹；同批不同指纹 `409 BATCH_CONFLICT`；同指纹幂等返回保存摘要；事务内批次专属 `batchCounts` + `tableCounts` 对账；空批 `400 EMPTY_IMPORT_BATCH` 不登记批次 | 单元：`M7 批次指纹与空批…`；PGlite：`pg_store_same_batch_conflict`、`pg_store_empty_batch_rejected`、`pg_store_tiny_import_batch_counts`、`pg_store_tiny_idempotent_saved_summary`、`pg_import_idempotent` |
| M8 启动配置与调度 | `src/crm-pool-config.mjs` 失败关闭解析；server.mjs 缺配置 CRM 503，仅显式 memory/预览内存；新增 `scripts/crm-pool-recycle-job.mjs` 幂等调度脚本与 cron 建议 | 单元：`M8 启动配置失败关闭…`、`M8 自动回收调度任务幂等…` |
| M9 营销迁移/回滚 | 旧无归属行兜底 `legacy_unassigned`（私有仅管理员）；回滚先建私有备份表 `marketing_topics_privacy_rollback_backup`（RLS 零 policy、无外部授权）隔离冲突重复收藏并归并模板/任务/点评引用，再恢复旧全局唯一索引 | PGlite：`privacy_backfill_unowned_fallback_private`、`privacy_rollback_quarantines_duplicate_with_backup`、`privacy_rollback_merges_references`、`privacy_rollback_backup_private_table` |
| M10 CRM/体测权限解耦 | `rbac-core.mjs` 独立输出 `canAccessCrmPool` / `canAccessAssessment`；actor + `/api/auth/me` 输出 `capabilities`；App/AppLayout 按能力渲染入口与底部导航（非教练顾问仅公海、无体测入口；普通教练保留公海+体测默认体测） | 单元：`M10 CRM 与体测能力解耦…`（顾问 CRM 200 / 体测 403；教练两者通过） |
| M11 物理/Hash 路由 | 新增 `web/src/lib/routes.ts` 统一 `resolveAppRoute`/`normalizeAppRoute`，App/AppLayout 共用；物理 `/assessment/crm-pool` 与 `/assessment/#/crm-pool` 解析一致 | 单元：`M11 统一路由规范化…`；E2E：物理/hash 深链、刷新、返回均停留在公海工作台 |
| M12 部门排行定金 | `s4-model.ts` 单部门排行用 `deptAmt`/`deptDealCount` 重算并清 `depAmt`；「全部」视角保留定金个人实绩 | 单元：`M12 单部门排行不计定金（合成 300 元定金反例）` |
| M13 营销原子分享/关联授权 | `sql/20261226_marketing_privacy_share.sql` 新增单事务 RPC `marketing_topic_share`（仅 `marketing_bff` EXECUTE）；内存/PostgREST store `setTopicShare` 原子更新选题+关联模板；`resolveMarketingTaskAccess`/`canActorViewMarketingTask` 统一列表/写响应/点评/评论可见性（模板反查选题、隐藏派生敏感字段）；回滚移除 RPC | PGlite：`share_topic_makes_team_visible`、`unshare_topic_returns_private`、`m13_atomic_share_partial_failure_rolls_back_topic_and_template`、`m13_atomic_share_updates_topic_and_template_together`、`m13_task_linked_template_reverse_topic_hidden_in_list`、`m13_hidden_task_comments_not_projected`、`m13_hidden_task_write_and_comment_denied` |
| m1–m8 | `.crm-meta-grid` grid 样式与 390px 两列换行；移除员工端工程术语/硬编码号段；Sheet 内联错误 + 焦点陷阱/关闭归还 + `Escape`；toast 层级 1200 且手机端底部安全区；列表/详情统一 `claimable`/`claim_block_reason`；看板当前周期 vs 累计分流且 24h 严格 `<24h`；SQL/memory 固定 UTC 小时、预约 result NULL、convert 摘要 160 字；修复 admin/mobile 陈旧断言并标注 CoachMate 拆分夹具边界；清理 `s4-model.ts` 末尾空行 | 单元：m4/m5/m6 测试、`git diff --check ccc95df..HEAD` 空输出；E2E：`.crm-meta-grid` display/gap、Sheet 焦点陷阱/归还/内联错误、移动 toast 不遮顶栏 |

### 上线配置项补充（均未写入生产，待运维按 root-only env 配置）
- `CRM_POOL_STORE_MODE`：生产必须为 `postgrest` 或留空配齐上游；**禁止生产显式 `memory`**（缺 token 时默认 503 失败关闭）。
- `CRM_POOL_UPSTREAM_BASE` / `CRM_POOL_UPSTREAM_API_KEY` / `CRM_POOL_UPSTREAM_TOKEN`（`role=crm_pool_bff` 独立 JWT）。
- `CRM_POOL_STAFF_DEPARTMENTS`：一线员工 `手机号=huiji|yongxun` 映射；未配置部门的一线员工不可领取（`DEPARTMENT_UNMAPPED` 403）。
- `CRM_POOL_STAFF_DIRECTORY`：可信在职员工目录 JSON 数组（`[{id,name,phone,role,department,active}]`；只允许在职 `admin/manager/coach`；停用/市场部/系统账号会被拒绝或过滤）。
- `CRM_POOL_SYNTHETIC_ONLY`：默认开；合成试点期间不要关闭。`CRM_POOL_DIAL_MODE` 默认 `simulated`。
- 自动回收 cron 建议（root 环境变量注入后执行）：
  `*/15 * * * * cd /opt/coachmate-operations && /usr/bin/env node operations-console/scripts/crm-pool-recycle-job.mjs >> /var/log/crm-pool-recycle.log 2>&1 || <告警通道>`
  （脚本输出单行 JSON：`event=crm_pool.recycle_job`、`recycled`、`leadIds`、`durationMs`；退出码 0 成功 / 1 执行失败 / 2 配置缺失）。

### 本轮补充实测证据（外盘）
- 独立原生 PostgreSQL 17.12 三连接复验：`<外置盘证据目录>/crm-pool-e2e-shots-r2/native-pg-verify.log`（7 项通过；临时实例已 `pg_ctl stop` 并删除 data/sock 目录；PG 二进制复用审查机已有的外盘包，未新建依赖）。
- Playwright 双端截图与结果：`<外置盘证据目录>/crm-pool-e2e-shots-r2/`（`crm-pool.spec.ts` / `marketing.spec.ts` / `s4-home.spec.ts`，手机端 390×844 与桌面 1440×900）。

---

## 12. R2 独立复审整改记录（2026-12-26，一次性修复 N1–N13 全部 3 BLOCKER + 6 MAJOR + 4 MINOR）

| 项 | 整改落点 | 自动化/实测回归 |
|---|---|---|
| N1 跨部门写授权 TOCTOU | `crm_pool_action`/`crm_pool_owner_return_all`/`crm_pool_owner_transfer_all`/`crm_pool_recycle` 新增 `p_allowed_departments`（NULL=admin/归属人本人不限；经理传本部门数组），并批量带 `p_expected_lead_ids`；在 `SELECT ... FOR UPDATE` 持有行锁后复验客户当前 `department`（批量同时核对前置检查清单未跨部转出），越界抛 `CRM_POOL:FORBIDDEN_DEPARTMENT`（HTTP 403）；内存 store 同口径；BFF 传部门数组 | 单元：`N1 经理跨部门写授权在行锁内复验…`（admin-return/convert/transfer/bulk 全部 403，归属不变）；原生 PG：`n1_*_lock_wait_and_403`（观测 `transactionid` 行锁等待）与 `n1_http_admin_return_race_403`/`n1_http_bulk_return_race_403`；PGlite：`pg_locked_department_guard_forbidden` |
| N2 营销回滚私有隔离与可逆 | `deploy/marketing-privacy-share-rollback.sql` 删列前把全部私有/无主选题（含 `legacy_unassigned`、私有重复行）与私有/关联私有模板完整转存到 RLS 开启且撤权的 `marketing_private.marketing_topics_privacy_backup`/`marketing_templates_privacy_backup`，并从活跃表移除并强断言零残留；正向迁移 `sql/20261226_marketing_privacy_share.sql` 检测备份表并幂等无损恢复（原 `owner_id`/`visibility`/关联字段原样）后清理；全量回滚脚本同步清理备份表 | PGlite `test/marketing-db.mjs`：`privacy_rollback_quarantines_private_duplicate_to_backup`、`privacy_rollback_quarantines_private_template_and_keeps_history_refs`、`privacy_rollback_old_rpc_has_zero_private_or_unowned_content`、`privacy_migration_restores_quarantined_private_duplicate_losslessly`、`privacy_migration_restores_duplicate_owner_pair`；原生 PG：`n2_rollback_quarantines_private_unowned_and_old_rpc_zero`、`n2_reapply_restores_both_owner_duplicates_and_private_template` |
| N11 AI 拆解写入与撤回原子鉴权 | 新增 SQL RPC `marketing_save_breakdown`（与分享/收回同一事务先 `SELECT ... FOR UPDATE` 锁选题，按最新 `visibility`/`owner_id` 复核；撤回后非 admin/归属人抛 `TOPIC_ACCESS_REVOKED` 403；有权且私有按当前归属人写 `private`，绝不写过期 `team`）；内存 store `saveBreakdownTemplate` 同口径；`persistMarketingBreakdown` 改走原子保存，失败不返回生成正文 | 单元：`N11 进行中的 AI 拆解跨越选题撤回边界…`（Mock 桥暂停 → 归属人收回 200 → 恢复后 403、无模板、无正文）；PGlite：`n11_private_topic_save_revoked_for_non_owner`、`n11_owner_save_writes_current_private_and_owner`、`n11_admin_save_never_writes_stale_team`；原生 PG：`n11_native_withdraw_race_403_no_write`（观测 `transactionid` 等待） |
| N3 纯事务内批次级对账 | `crm_pool_import_batch` 与内存 store 移除跨快照全表 `tableCounts` 差值；事务内仅按 `import_batch_id` 统计实写 `batchCounts` 并与批次日志摘要对账；BFF `reconcile` 仅比较 `batchCounts`/`summary`/实写数；HTTP `before/after` 改为批次级计数（前端文案保持不变） | 单元：既有 M7 批次用例；PGlite：`pg_store_tiny_import_batch_counts`（断言无 `tableCounts`）；原生 PG：`n3_concurrent_two_batches_batch_counts_and_reconcile`（两批各 1 主档/2 订单并发，均 `batchCounts=1/2` 且对账 `ok=true`） |
| N4 全部写动作响应零明文 PII | `crmWriteLeadResponse` 改为 `crmWriteAck` 最小确认载荷（仅 `ok/action/leadId/状态或 followupId/toOwnerId`），覆盖 claim/followups/appointment/return/stop/convert/transfer/admin-return；详情/明文只经受控 `GET /api/crm-pool/leads/:id` 返回；前端写成功后均经 reload 重新 GET 详情展示 | 单元：`N4 全部写动作响应零明文 PII…`（8 类写动作扫描无明文姓名/手机号/`lead` 对象，详情 GET 完整）；既有 B2/PGlite 写响应断言同步改为确认载荷 |
| N5 转交目录二次核验权威账号库 | `crmActiveStaffDirectory` 改为异步逐条调用 `store.getSessionState(id)` 核验账号真实存在、`disabled !== true`、当前 `canAccessCrmPool` 且经理限本部门；过滤/拒绝不存在、停用、无权限账号（400 `TARGET_NOT_ELIGIBLE`/403 `TARGET_OUT_OF_DEPARTMENT`） | 单元：`N5 转交目录二次核验权威账号库…`（目录中幽灵 ID、停用账号、伪装为教练的市场账号均 400 且不出现在 staff 下拉） |
| N6 经理 overview 剪裁 batches | `crm_pool_aggregate` 新增 `canImport` 严格布尔开关，非 true 返回 `batches: []`；BFF 仅总监传 `canImport: true` 并在响应层再次强制非总监 `batches: []` | 单元：`N6 经理 overview 彻底剪裁 batches…`（经理 `[]` 且响应不含批次 ID，总监保留） |
| N7 工作列表不截断 + 详情/导入上下文有界 | bootstrap 将 `claimed`（≤20 全量，`pageSize=100`）与历史 `converted/invalid_stopped`（`status:'history'` 独立分页默认 30）分开查询返回 `myLeads`/`myHistory`/`myHistoryPaging`；前端「我的客户」用独立历史分页；`crm_pool_detail` 对跟进与流转日志各默认最新 50 条并返回 `*_total`/`*_has_more`（支持 offset/limit）；`crm_pool_import_context(p_phones,p_order_keys)` 仅按候选手机号/去重键精准查询 | 单元：`N7 工作列表在库不截断 + 历史独立分页 + 详情有界 + 导入上下文定向查询`（101 条较新历史 + 1 条较旧在库客户仍在 `myLeads`；70 条跟进/日志分页）；原生 PG：`n7_detail_3700_followups_http200_bounded`（3700 跟进详情 HTTP 200，响应 30,810 bytes）、`n7_import_context_36000_orders_http200_small`（36,004 订单下预检响应 621 bytes、上下文 656 bytes） |
| N8 页码上界稳定 400 | BFF `crmPagingFromQuery` 严格校验 `1 <= page <= 10000` 整数；SQL `crm_pool_list_page` 先正则校验再转整数，非法/超界抛 `CRM_POOL:INVALID_PAGE` → HTTP 400（不再触发 22003/502） | 单元：`N8 页码上界与稳定 400 INVALID_PAGE…`；PGlite：`pg_list_page_invalid_page_400`；原生 PG：`n8_native_http_huge_page_400`（`page=50000000` HTTP 400 `INVALID_PAGE`） |
| N9 顾问业绩上报能力 | `rbac-core.mjs` 新增独立 `canAccessReport`（admin/manager/全部 coach 口径含 advisor/sales/staff）；`publicUser.capabilities` 新增 `report`；`resolveReportActor` 与企微持久上报会话改用 `canAccessReport`，不再被 `canAccessAssessment` 连带拒绝 | 单元：`N9 顾问/销售等非教练一线账号保留业绩上报能力…`（顾问 capabilities `{crmPool:true,assessment:false,report:true}`；`/api/report` 与 `/assessment/report` 200；市场部 `/api/report` 403）；真实网关角色白名单待验说明见 `MODULES-1-3-DELIVERY.md §8.1` |
| N10 回收脚本裸 `--department` | `scripts/crm-pool-recycle-job.mjs` 严格解析：缺值或紧跟另一 `--flag` 立即输出 `INVALID_DEPARTMENT` 退出码 2，发生在配置解析/网络请求之前 | 单元：`N10 回收脚本裸 --department…`（`--department`、`--department --dry-run`、非法值均退出 2，且本地监听端口连接数为 0） |
| N12 Unicode 码点截取一致 | 内存 store 引入 `clipCodePoints`（`Array.from(str).slice(0,n).join('')`）用于成交/转交审计摘要 160、备注 500/1000 等，与 SQL `left(text,n)` 严格一致 | 单元：`N12 成交/转交审计摘要使用 Unicode 码点截取 160…`；PGlite：`pg_unicode_summary_160_code_points`；原生 PG：`n12_native_unicode_160_code_points`（160 码点 / 640 字节 / 备注 180 码点） |
| N13 弹层打开清场旧 toast | `BottomSheet` 挂载/切换时派发 `crm-sheet-open` 事件，`ToastProvider` 监听并清空既有 toast；同时 `.crm-sheet-overlay` 层级提升至 1300（高于 toast 1200），错误继续在弹层内 `crm-sheet-error` 展示 | 单元：`N13 弹层打开自动清场旧 toast…`；Playwright 手机/桌面流转回归 |

### 12.1 R3 复验证据（全部隔离/合成数据；本机未执行 `npm install`，复用外接盘 `node_modules` 软链）
- `npm run typecheck`：通过。
- `npm test`：**232 tests / 232 pass / 0 fail**。
- PGlite：`test/crm-pool-db.mjs` **198 checks（rpc calls 196）**；`test/marketing-db.mjs` **257 checks（rpc calls 321）**。
- 原生 PostgreSQL 17.12（外盘临时实例，Unix socket 45983，独立数据库 `r3verify`/`r3fullcrm`/`r3fullmkt`）：
  - 自建 R3 验证脚本 `<外置盘证据目录>/crm-pool-r3-native/verify-r3.mjs` → `verify.log`：**19/19 PASS**，覆盖 N1 真实并发行锁等待（`transactionid`）与 BFF HTTP 竞态、M1 领取/转交并发目标容量 advisory lock（最终恰好 20 且失败方不落库）、N2 回滚隔离/旧 RPC 零私有/再正迁无损恢复、N3 双并发批次对账、N7 3,700 跟进详情 30,810 bytes 与 36,004 订单导入上下文 621/656 bytes、N8 超大页码 400、N11 撤回锁等待 403 `TOPIC_ACCESS_REVOKED` 且零模板、N12 160 码点/640 字节。
  - 仓库回归套件经原生 PG 适配器复跑：`native-crmdb.log` **198 checks（196 RPC）**、`native-marketingdb.log` **257 checks（321 RPC）**；含 B1 回滚防误删、M1 库容并发、m6 跨夏令时 72h 等原 R1 反例不回归。
  - 临时实例测完已 `pg_ctl stop` 并清理数据目录与 socket。
- Playwright 完整功能套件（`e2e/crm-pool.spec.ts`、`e2e/marketing.spec.ts`、`e2e/s4-home.spec.ts`、`e2e/admin.spec.ts`、`e2e/mobile.spec.ts`）：**19 passed / 19 skipped / 0 failed（38 tests，11.3m）**，日志 `<外置盘证据目录>/crm-pool-e2e-shots-r3/playwright.log`；截图与结果目录 `<外置盘证据目录>/crm-pool-e2e-shots-r3/`（含桌面/手机 CRM 预检导入、脱敏公海、拨号/退回弹层、手机三 Tab/详情、营销私有与 AI 弹层等 34 张截图）。
- `git diff --check ccc95df..HEAD`：零输出。
- 红线复核：未触碰真实客户数据/Excel/生产库、未触碰 `/assessment/crm-pilot/`、未 `npm install`、未推远端、未建 PR、未改生产配置或部署；本地仅提交。

---

## 13. R3 独立终审整改记录（R3-01～R3-06，2026-12-27）

| 编号 | 级别 | 整改落点 | 自动化与实测回归 |
|---|---|---|---|
| R3-01 / N11 | **BLOCKER** | `src/http-app.mjs` `marketingTopicAiBreakdown`/`persistMarketingBreakdown`：合并 promise 只共享生成执行，不共享鉴权结论；每个独立等待者与执行者交付前均经 `deliverBreakdownForActor` 按 `marketingStore.getTopic` 最新 `visibility`/`owner_id` 复核可见与拆解权限并复核模板可见性；执行保存者因撤回被拒时，仍有权等待者（归属人/管理员）以自身身份重试一次，无权者统一 `403 TOPIC_ACCESS_REVOKED` 且无模板/正文；复用已有拆解路径同样经 `reviewBreakdownTopicForActor` 复核最新选题状态；初始请求命中已撤回私有选题非归属人统一 `403 TOPIC_ACCESS_REVOKED` | 单元 `test/marketing-ai.test.mjs`：`R3-01 归属人与非归属同事并发合并同一 AI 拆解…`（场景 A 归属人先发：同事 403 无正文/AI拆解·/body_md/hook3s、归属人 200 私有模板；场景 B 同事先发：同事 403、归属人重试 200 私有模板，生成仅执行 2 次）、`R3-01 复用已有拆解返回路径…`（暂停 `listTemplates` 期间撤回，同事 403 不回传旧正文，归属人 200 且 `updated=false`）；PGlite `test/marketing-db.mjs`：`r3_01_pglite_overlap_revoke_peer_403_no_body_owner_200_private`（真实 SQL RPC + 双 BFF 请求，生成仅 1 次、仅 1 条私有模板）；原生 PG 17.12：`r3_01_native_owner_first_revoke_owner_200_private_peer_403_no_body`、`r3_01_native_after_revoke_peer_repeat_403`、`r3_01_native_peer_first_revoke_peer_403_no_body_owner_retry_200_private`（aiCalls=2、唯一私有模板）、`r3_01_native_tx_revoke_waits_transactionid_then_403_zero_write`（观测 `transactionid` 行锁等待，提交后 403 零写入） |
| R3-02 / N2 | MAJOR | `sql/20261226_marketing_privacy_share.sql` 恢复备份块：先清理已回同主键备份行，每次按当前活跃表幂等重算冲突标记；`(platform, platform_item_id, owner_id)`（`platform_item_id <> ''`，归属人按 `owner_id/created_by/captured_by/legacy_unassigned` 归一）与活跃行冲突时保留活跃行并强制未分享行 `visibility='private'`，旧备份行留存备份表标记 `restore_conflict_kept_active`/`kept_topic_id=<活跃行>`；多条备份同键时保留最新一条、其余标记 `restore_conflict_superseded_backup`；关联旧备份模板不挂回活跃表，标记 `restore_conflict_archived_template` 归档留存并记录可追溯活跃选题 id；新唯一索引 100% 可建且备份表保持 RLS 零 policy + 全撤权 | PGlite：`r3_02_rollback_quarantines_and_old_version_recollects_same_item`、`r3_02_reapply_keeps_active_recollection_and_archives_old_backup`（正迁两次幂等；活跃重收藏行 `private/u_r302`；旧备份选题/模板分别保留并标记；旧模板未回活跃表；唯一索引存在且同键活跃行 1 条；备份表 RLS 开/0 policy/0 授权）；原生 PG：`r3_02_native_rollback_quarantine_and_old_version_recollect`、`r3_02_native_reapply_keeps_active_archives_old_backup_and_index_builds`（含备份表 `pg_class` RLS/0 policy/0 非所有者授权核验） |
| R3-03 / N5 | MAJOR | `src/http-app.mjs` `crmVerifyStaffEntry`：对账号库 `getSessionState` 结果执行与登录完全一致的 `resolveRoleFor({ ...state, phone }, { webRole, phone })` 归一化（纳入 `WEB_ADMIN_PHONES`/`WEB_MANAGER_PHONES`/`WEB_MARKETING_PHONES`/`webRole` 覆盖，经理部门按 `WEB_MANAGER_DEPARTMENTS`），再以有效角色/部门校验 `canAccessCrmPool` 与部门归属 | 单元 `test/crm-pool-r1.test.mjs`：`R3-03 转交目录与资格校验走与登录一致的角色归一化…`（原始 `coach` 命中 `WEB_MARKETING_PHONES` → 登录后 `role=marketing`、`capabilities.crmPool=false`、`/api/crm-pool/bootstrap` 403、从 `admin/overview.staff` 剔除、直调转交 `400 TARGET_NOT_ELIGIBLE`；`webRole=manager` + `WEB_MANAGER_DEPARTMENTS` 覆盖账号按 `manager/yongxun` 进入目录，经理跨部转交 `403 TARGET_OUT_OF_DEPARTMENT`，总监转交 200） |
| R3-04 / N7 | MAJOR | 后端 `src/http-app.mjs` `crmLeadDetailForActor` 新增 `followupsPage`（1 起，每页固定 50，映射 `followupOffset=(page-1)*50`，仍走有界 `crm_pool_detail` RPC，保留旧 `followupLimit/Offset` 兼容）；前端 `web/src/lib/api.ts` `lead(id,{followupsPage})` 与 `web/src/pages/CrmPoolPage.tsx` `LeadDetail`：标题展示真实总数 `历史记录（followups_total）` + `已加载 X/Y 条` 进度，`followups_has_more===true` 显示「加载更多历史记录」按钮，点击请求 `GET /api/crm-pool/leads/:id?followupsPage=next`，按 `id` 去重追加、不重置滚动位置 | 单元：`R3-04 客户详情跟进历史分页…`（120 条跟进：默认/第1页 50 条且 `followups_total=120/has_more=true`，第2页 50 条、第3页 20 条、三页并集 120 无重复，`followupsPage=2&followupLimit=500` 仍只取 50；旧 `followupOffset=50` 与第2页一致）；Playwright 手机端 390×844：`CRM公海·R3-04 手机端历史记录…`（模拟 `followups_total=120/has_more=true`：标题 `历史记录（120）`、进度 `已加载 50/120`、50 行；滚动到底部记录 `scrollY` 后点击「加载更多历史记录」→ 请求 `?followupsPage=2` → 追加至 100 行不重复、进度 `已加载 100/120`、标题仍为 120、滚动位置偏差 ≤4px；截图 `crm-pool-mobile-followups-total-load-more.png`、`crm-pool-mobile-followups-after-load-more.png`） |
| R3-05 / N9 | MAJOR | `src/http-app.mjs` `resolveActor` 持久报单会话复验由 `canUseBusinessModules` 改为 `canAccessReport`（并补齐 `accountRole/rawRole`），与登录签发条件 `canAccessReport(actor)` 统一口径；非白名单报单权限账号（如市场部）仍不签发 report_only 且 `/api/report` 403 | 单元：`R3-05 顾问企微 UA 快捷报单…`（顾问 `webRole=advisor` + 合成 `wxwork` UA `POST /api/auth/login {report:true}` 200 且下发 `Max-Age=34560000` 持久会话；首次与后续 `GET /api/report` 均 200 且均以顾问 id 执行 context；持报单会话访问 `/api/crm-pool/bootstrap` 403；市场部同 UA 报单登录无 400 天会话且 `/api/report` 403） |
| R3-06 / 新引入 | MAJOR | `sql/20261226_marketing_privacy_share.sql` `marketing_save_breakdown` 既有模板匹配严格限定 `source_asset = 'topic:' || p_topic_id AND left(name,5) = 'AI拆解·'`（主键回查同样限定同选题 AI 条件），不命中任何手写模板；若目标主键被非 AI 模板占用则自动生成新 `ml_ai_*` 主键后新建 AI 模板；`src/marketing-store.mjs` 内存 `saveBreakdownTemplate` 以 `isAiGeneratedTemplate` + 同选题 `source_asset` 同口径匹配并处理主键占用 | 单元：`R3-06 同选题已有手写模板时触发 AI 拆解…`（HTTP/BFF：手写模板逐字段 deepEqual 不变、新建独立 AI 模板且再次重做只更新 AI 模板）、`R3-06 内存 store saveBreakdownTemplate…`（含主键占用手写模板场景）；PGlite：`r3_06_ai_save_creates_new_ai_template_not_overwrite_manual`、`r3_06_ai_redo_updates_ai_template_only_manual_unchanged`、`r3_06_ai_save_pk_collision_with_manual_creates_new_pk`；原生 PG 17.12（真实 BFF + PostgREST 适配器经真实 `marketing_save_breakdown`）：`r3_06_native_bff_ai_creates_new_template_manual_unchanged`、`r3_06_native_bff_ai_redo_updates_ai_only_manual_unchanged`、`r3_06_native_bff_pk_collision_with_manual_creates_new_ai_pk` |

### 13.1 R3 复验证据（全部隔离/合成数据；未执行 `npm install`，复用外接盘 `node_modules` 软链）
- `npm run typecheck`：通过（0 error）。
- `npm test`（含 `build:web`）：**239 tests / 239 passed / 0 failed / 0 skipped**（R2 基线 232 + 本轮新增 7 项）。
- PGlite：`PGLITE_MODULE=<本机 PGlite 模块入口> node test/crm-pool-db.mjs` → **ALL PASSED: 198 checks（rpc calls 196）**；`node test/marketing-db.mjs` → **ALL PASSED: 263 checks（rpc calls 342）**（新增 R3-01/R3-02/R3-06 真实 SQL 回归）。
- 原生 PostgreSQL 17.12（外盘临时实例 `<外置盘证据目录>/crm-pool-review-r4-verify/pg-local`，Unix socket 45996，独立数据库 `r4marketing`/`r4crm`/`r4verify`）：
  - 自建 R4 脚本 `native-r4.mjs` → `native-r4.log`：**10/10 PASS**（R3-01 归属人先发/同事先发重叠撤回与事务内撤回 `transactionid` 等待、R3-06 三种手写模板保护、R3-02 回滚期重收藏后再正迁与备份/索引/权限）。
  - `native-base.mjs`（B1 四条回滚路径、M1 容量并发、ACL/RLS、m6）→ `native-base.log`：**通过**（B1 四路径均 `ROLLBACK_BLOCKED` 且保留主档/订单/孤立审计 0；M1 并发转交等 advisory 锁后拒绝、目标在库 20；CRM ACL 12 RPC 仅 `crm_pool_bff`、4 表 RLS 0 policy 0 暴露）。
  - `verify-r3.mjs` 回归（N1 行锁内部门授权 5 条路径、M1、N2、N3、N7、N8、N11、N12）→ `native-r3-regression.log`：**19/19 PASS**。
  - 临时实例测完已 `pg_ctl stop` 并清理 `pg-local/data` 与 socket 目录。
- Playwright 完整五套件（`e2e/crm-pool.spec.ts`、`e2e/marketing.spec.ts`、`e2e/s4-home.spec.ts`、`e2e/admin.spec.ts`、`e2e/mobile.spec.ts`，`E2E_USE_MOCK_SERVER=1` + 本地 Chrome）：**20 passed / 20 skipped / 0 failed（40 tests，11.9m；新增 `[mobile] CRM公海·R3-04 手机端历史记录…` 通过，`[desktop]` 按设计跳过）**；日志 `<外置盘证据目录>/crm-pool-review-r4-verify/playwright.log`；截图目录 `<外置盘证据目录>/crm-pool-e2e-shots-r4/`（共 35 张，含 R3-04 手机截图 `crm-pool-mobile-followups-total-load-more.png`、`crm-pool-mobile-followups-after-load-more.png`）。
- `git diff --check ccc95df..HEAD`：零输出。
- 红线复核：未触碰真实客户数据/Excel、`/assessment/crm-pilot/`、生产库/生产配置/部署；未 `npm install`、未推远端、未建 PR；仅本地提交。

---

## 14. R4 独立终审整改记录（CRM 公海 R4-02 / R4-04；R4-01 / R4-03 见 `MODULES-1-3-DELIVERY.md §10`，2026-12-27）

| 编号 | 级别 | 整改落点 | 自动化与实测回归 |
|---|---|---|---|
| R4-02（本提交回归） | MAJOR | `web/src/pages/CrmPoolPage.tsx` `LeadDetail`：为跟进历史分页维护单调递增代际号 `followupGenerationRef` 与 `followupAbortRef`（`AbortController`）。切换客户（卸载清理 effect）、详情刷新（`detail` 变化 effect）、保存跟进、保存预约、详情内领取时递增代际号并 `abort()` 旧分页请求；`loadMoreFollowups` 捕获当前代际号与 `detail` 快照，响应/异常到达时若代际已变、详情快照已切换或请求已中止一律丢弃（不覆写 `followupsTotal`、`followupsPage`、`followupsHasMore`、列表与 `followupsLoading`，也不弹错误 toast），仅新代际继续按新快照推进分页并去重合并。`web/src/lib/api.ts`：`RequestOptions` / `request` / `crmPoolApi.lead` 透传可选 `AbortSignal` | Playwright 手机端 390×844：`CRM公海·R4-02 手机端保存跟进与延迟第 2 页重叠…`（120 条历史、首屏 50 条；挂起旧第 2 页响应后在正常跟进表单保存新跟进 POST 200，详情刷新至 121 条首屏 50 条；释放旧第 2 页响应后标题仍 `历史记录（121）`、进度仍 `已加载 50/121`、列表仍 50 条、加载按钮保留，旧响应不覆写总数/游标/列表；随后按新快照加载第 2 页至 100 条、第 3 页至 121 条唯一历史，按钮消失，含 `R4-02 历史第 049 条` 与新保存跟进各 1 条；截图 `crm-pool-mobile-r4-02-before-overlap.png`、`crm-pool-mobile-r4-02-after-overlap.png`） |
| R4-04（R3 已存在） | MAJOR | `scripts/crm-pool-recycle-job.mjs` `main`：严格解析全部 CLI 参数，仅接受 `--department <val>` 与 `--department=<val>`（部门白名单 `huiji/yongxun/admin`，空值/裸 `--department`/非法值立即退出 2 `INVALID_DEPARTMENT`）；任何未知参数、拼写错误或多余位置参数（`--departmnt huiji`、未知 `--xxx`、裸位置参数等）在解析阶段直接报 `INVALID_ARGUMENT` 并退出 2，不解析存储配置、不发起任何 RPC/网络请求；仅在无任何非法参数且未传 `--department` 时执行全馆回收；脚本头部用法说明同步更新 | 单元 `test/crm-pool-r1.test.mjs`：`R4-04 回收 CLI 严格参数解析…`（隔离进程 + `--import` fetch 替身：`--department huiji`、`--department=huiji`、`--department=yongxun` 均恰好发起 1 次 `crm_pool_recycle` 且 `p_department` 精确为限定部门、`p_allowed_departments=null`；无参数为全馆 `p_department=''`；`--department=`、裸 `--department`、`--department bad-scope` 退出 2 `INVALID_DEPARTMENT` 且零 RPC；`--departmnt huiji`、`--department huiji extra`、裸位置参数 `huiji`、`--unknown` 退出 2 `INVALID_ARGUMENT` 且零 RPC；原 `N10 回收脚本裸 --department…` 回归保留通过） |
| R4-01 / R4-03（营销侧） | MAJOR | 见 `MODULES-1-3-DELIVERY.md §10`（无冲突私有模板回滚重迁恢复活跃；团队 AI 拆解参考池仅团队可见模板、零私有参考标题/ID/正文泄露） | 见 `MODULES-1-3-DELIVERY.md §10` 与 §10.1 |

### 14.1 R4 复验证据（全部隔离/合成数据；未执行 `npm install`，复用外接盘 `node_modules` 软链）
- `npm run typecheck`：通过（0 error）。
- `npm test`（含 `build:web`）：**241 tests / 241 passed / 0 failed / 0 skipped**（R3 基线 239 + 本轮新增 R4-03、R4-04 两项单测）。
- PGlite：`test/crm-pool-db.mjs` **ALL PASSED: 198 checks（rpc calls 196）**；`test/marketing-db.mjs` **ALL PASSED: 266 checks（rpc calls 376）**（新增 R4-01 回滚重迁恢复活跃/归属人可见经理不可见、R4-03 团队拆解零私有参考真实 SQL 回归）。
- 原生 PostgreSQL 17.12（外盘临时实例 `<外置盘证据目录>/crm-pool-review-r5-verify/pg-local`，Unix socket 45998，独立数据库 `r5marketing`/`r5crm`/`r5verify3`，日志目录 `<外置盘证据目录>/crm-pool-review-r5-verify/`）：
  - `native-r5.mjs` → `native-r5.log`：**12/12 PASS**（迁移两次幂等；R3-01 归属人先发/同事先发重叠撤回与事务内撤回 `transactionid` 等待 403 零写入；R3-06 手写模板不被覆盖/重做/主键占用新建 3 项；R3-02 回滚期重收藏后再正迁保留活跃行/旧备份归档/唯一索引/备份表 RLS 零 policy 零授权；R4-01 无冲突私有模板回滚重迁逐字段恢复活跃、归属人列表可见非归属同事不可见；R4-03 私有手写模板不进入团队拆解参考池、引用模板库内 `visibility='team'`、同事读取团队拆解无私有标题/ID/正文）。
  - `native-base.mjs`（CRM B1/M1/ACL/m6）→ `native-base.log`：通过（B1 四路径 `ROLLBACK_BLOCKED` 且保留 1 主档/1 订单/0 孤立审计；M1 并发转交与批量转交等待 advisory 锁后 `CAPACITY_LIMIT_REACHED`、目标在库 20；CRM 12 个 RPC 仅 `crm_pool_bff` 可执行、4 张表 RLS 开启 0 policy 0 暴露；m6 DST/跟进结果 NULL/Unicode 160 码点一致）。
  - `verify-r3.mjs` 回归（N1 5 条行锁内部门授权路径、M1、N2、N3、N7、N8、N11、N12）→ `native-r3-regression.log`：**19/19 PASS**。
  - `native-marketing-acl.log`：11 个 `marketing_*` 公开 RPC 全部 `SECURITY DEFINER` + `search_path=pg_catalog` + 仅 `marketing_bff`；12 张 `marketing_private` 表（含 2 张隐私备份表与 1 张重复归并备份表）RLS 开启/0 policy/0 非所有者授权；非所有者 schema USAGE 泄露 0。
  - 临时实例测完已 `pg_ctl stop -m fast`（`pg_ctl status` 确认 no server running），并删除 `pg-local/data` 与 socket 目录。
- Playwright 完整五套件（`e2e/crm-pool.spec.ts`、`e2e/marketing.spec.ts`、`e2e/s4-home.spec.ts`、`e2e/admin.spec.ts`、`e2e/mobile.spec.ts`，`E2E_USE_MOCK_SERVER=1` + 本地 Chrome）：**21 passed / 21 skipped / 0 failed（42 tests，12.5m，exit 0；新增 `[mobile] CRM公海·R4-02 手机端保存跟进与延迟第 2 页重叠…` 通过，`[desktop]` 按设计跳过）**；日志 `<外置盘证据目录>/crm-pool-review-r5-verify/playwright.log`；截图目录 `<外置盘证据目录>/crm-pool-e2e-shots-r5/`（共 37 张，含 R4-02 手机截图 `crm-pool-mobile-r4-02-before-overlap.png`、`crm-pool-mobile-r4-02-after-overlap.png` 与 R3-04 两张）。
- `git diff --check ccc95df..HEAD`：零输出。
- 红线复核：未触碰真实客户数据/Excel、`/assessment/crm-pilot/`、生产库/生产配置/部署；未 `npm install`、未推远端、未建 PR；仅本地提交。

## 15. R5 独立终审整改与分支路径清理（R5-01～R5-03，2026-12-27）

> 来源：R5 独立终审报告（固定提交 `09d2f61`，结论 FAIL：2 MAJOR + 1 MINOR）。浩哥在工单 event `e1461` 拍板：先清理文档本机路径并补齐 R5 最后 3 处边缘项，更新 PR 后再合并。本轮仅做本地提交（未 push、未改 PR #9、未合并、未部署、未触碰真实数据与 `/assessment/crm-pilot/`）。

| 编号 | 级别 | 整改落点 | 自动化与实测回归 |
|---|---|---|---|
| R5-03 | MAJOR | `sql/20261226_marketing_privacy_share.sql` `marketing_save_breakdown`：在锁定目标选题并确定最终可见性后，若目标选题当前为 `team` 且待写入模板携带 `structure.meta.referenceTemplateId` 或 `referenceTemplateName`，按与分享/撤回事务一致的加锁顺序（先关联选题 `FOR SHARE`，再参考模板行 `FOR SHARE`）核查参考模板本身及关联选题（`source_asset='topic:<id>'`）是否仍为 `visibility='team'`；失效则在落库前彻底移除 `structure.meta.referenceTemplateId/referenceTemplateName` 与 `body_md` 中 `> 参考模板：` 标注行，返回行直接来自清洗后的写入结果。`src/marketing-store.mjs` `saveBreakdownTemplate` 在内存 team 写入边界执行同一校验与剥离；`src/http-app.mjs` `persistMarketingBreakdown` 在 AI 生成或模板降级完成后按最新列表复核参考模板（`isReferenceTemplateStillTeamVisible`），失效则以无参考元数据/无参考标注行重建 `meta` 与 `body_md` 后再落库并返回 | 单元 `test/marketing-ai.test.mjs`：`R5-03 生成期间参考选题被撤回：正常与降级路径下新团队拆解均零私有参考标题/ID/正文泄露`（暂停 AI 桥期间撤回参考选题 → 恢复生成 → 落库/响应/同事列表/bootstrap/复用均零私有参考 ID、标题、正文）；`test/marketing-store.test.mjs`：`R5-03 内存 store saveBreakdownTemplate 团队写入边界剥离已撤回私有参考元数据与正文标题标注`；PGlite：`r5_03_pglite_normal_and_fallback_retract_strip_private_reference`、`r5_03_pglite_sql_save_breakdown_strips_retracted_linked_topic_reference`；原生 PG 17.12：`r5_03_native_normal_retract_strips_private_reference`、`r5_03_native_fallback_retract_strips_private_reference`、`r5_03_native_sql_save_boundary_strips_retracted_linked_topic_reference` |
| R5-01 | MAJOR | `src/marketing-core.mjs` 新增 `templateReferenceMeta` / `stripTemplateReferenceAnnotation` / `stripTemplateReference` / `isTemplateReferenceTeamValid` / `isTemplateReferenceVisibleToActor`，并扩展 `decorateTemplateForActor(actor, template, linkedTopic, referenceContext)`：模板 `structure.meta.referenceTemplateId` 指向的参考模板对当前读者不可见（私有或关联选题已私有且读者非归属人/admin）时，对输出 DTO 实时剥离 `structure.meta.referenceTemplateId/referenceTemplateName` 并清洗 `body_md` 中 `> 参考模板：` 标题标注行；归属人与 admin 仍可读取本人有权查看的私有参考元数据。`src/http-app.mjs` `visibleTemplatesForActor` 传入模板/选题映射（覆盖 `/api/marketing/templates`、bootstrap、导出），`loadTemplateReferenceContext` 按最新持久化状态为拆解复用、共享交付与保存响应逐读者复核。`sql/20261226_marketing_privacy_share.sql` `marketing_topic_share` 在同步关联模板为 `team` 时校验参考模板及关联选题（含同批分享为 team 的模板）仍为 team，否则剥离元数据与标题标注并持久化；`src/marketing-store.mjs` `setTopicShare` 同步执行相同持久化清洗，双重防御 | 单元 `test/marketing-ai.test.mjs`：`R5-01 旧版跨引用记录在列表、复用、主动分享出口按读者权限脱敏且不影响归属人/admin`（旧团队/旧私有记录注入 → 同事列表/导出/复用/分享后列表与复用零私有参考 ID、标题、正文；归属人与 admin 旧团队记录仍可见参考元数据）；`test/marketing-store.test.mjs`：`R5-01 内存 store setTopicShare 分享到 team 时持久化剥离仍私有参考元数据与标题标注`；PGlite：`r5_01_pglite_legacy_records_list_reuse_share_zero_private_reference`（模拟 R4 旧记录后重跑当前迁移升级，列表/复用/主动分享三个出口均零泄露）；原生 PG 17.12：`r5_01_native_legacy_records_list_reuse_share_zero_private_reference` |
| R5-02 | MINOR | `sql/20261226_marketing_privacy_share.sql` 备份模板恢复归档条件由仅 `restore_conflict_kept_active` 扩展为 `backup_reason IN ('restore_conflict_kept_active', 'restore_conflict_superseded_backup')`（`kept_topic_id` 追溯子查询与 `EXISTS` 判定同步扩展），使二次及以上回滚重迁在备份间业务键冲突分类下仍将真实冲突选题的关联模板归档留存并指向保留的活跃选题；无冲突私有模板（不存在选题/空来源/自定义来源）恢复活跃条件不变 | PGlite：`r5_02_pglite_first_rollback_recollect_reapply_archives_template`、`r5_02_pglite_second_rollback_reapply_superseded_backup_keeps_template_archived`、`r5_02_pglite_repeated_rollback_recollect_reapply_consistent_and_r401_restored`（三次回滚重迁后冲突模板稳定留在受 RLS+撤权保护备份区、active orphan=0、archive=1，R4-01 三条无冲突私有模板仍 3/3 逐字段恢复活跃）；原生 PG 17.12：`r5_02_native_first_rollback_recollect_reapply_archives_template`、`r5_02_native_second_rollback_reapply_superseded_backup_keeps_template_archived`、`r5_02_native_repeated_rollback_recollect_reapply_consistent_and_r401_restored`；静态契约 `test/marketing-sql.test.mjs` 同步更新 |
| 文档与脚本路径清理 | — | 全量清理 `ccc95df..HEAD` 改动/新增 `.md` 与非测试源码/脚本中的本机绝对路径（用户主目录、外置盘、临时目录、浏览器可执行文件等）统一替换为仓库相对路径或脱敏占位（`<本地工作区>`、`<外置盘证据目录>`、`<外置盘共享依赖目录>`、`<本机临时目录>`、`<本机试点状态目录>`、`<本机临时 PGlite 目录>`、`<本机 PGlite 模块入口>`、`<本机 Chrome 可执行文件>`、`<受控配置目录>`）；`scripts/crm-pool-prototype-host.mjs` 改用 `os.tmpdir()`/`CRM_PROTO_PID_DIR`，`scripts/verify-crm-prototype.mjs` 截图默认落仓库 `docs/crm-pool/evidence` 且 `LOCAL_CHROME` 仅经环境变量传入，`scripts/crm-reuse-probe.mjs` 要求显式 `PILOT_STATE` 环境变量（失败关闭），`deploy/crm-pool/mint-crm-pool-rpc-token.mjs` 注释改为占位 | 扫描结果：`git diff ccc95df..HEAD` 中全部 `.md` 与非测试源码文件的本机用户主目录、外置盘路径命中数 0；全部改动文件（含测试注释）的用户主目录、外置盘、临时目录、浏览器与试点目录等绝对路径模式命中数 0 |

### 15.1 R5 复验证据（全部隔离/合成数据；未执行 `npm install`，复用外接盘 `node_modules` 软链）
- `npm run typecheck`：通过（0 error）。
- `npm test`（含 `build:web`）：**245 tests / 245 passed / 0 failed / 0 skipped**（R4 基线 241 + 本轮新增 R5-03（BFF 正常/降级 + 内存 store）与 R5-01（BFF 旧记录 + 内存 store）4 项单测）。
- PGlite：`test/crm-pool-db.mjs` **ALL PASSED: 198 checks（rpc calls 196）**；`test/marketing-db.mjs` **ALL PASSED: 272 checks（rpc calls in BFF runs: 520）**（新增 R5-01、R5-03、R5-02 共 6 项真实 SQL/适配器/BFF 回归）。
- 原生 PostgreSQL 17.12（外盘临时实例 `<外置盘证据目录>/crm-pool-review-r6-verify/pg-local`，Unix socket 45998，数据库 `r5marketing`/`r5crm`/`r5verify3`/`r6marketing`，日志目录 `<外置盘证据目录>/crm-pool-review-r6-verify/`）：
  - `native-r6.mjs` → `native-r6.log`：**10/10 PASS**（迁移幂等；R5-01 旧版夹具升级后列表/复用/主动分享零私有参考；R5-03 正常/降级生成期撤回参考与 SQL 写入边界剥离；R5-02 三次回滚重迁模板归档一致且 R4-01 3/3 恢复活跃；营销 11 个 RPC 最小权限、营销 schema 全表（基线 10 张 + 3 张隐私/归并备份表，共 13 张）RLS 开启 0 policy 0 非所有者授权、schema USAGE 泄露 0）。
  - `native-r5.mjs` 回归 → `native-r5.log`：**12/12 PASS**（R3-01 4 项、R3-06 3 项、R3-02 2 项、R4-01、R4-03、迁移幂等）。
  - `native-base.mjs` → `native-base.log`：通过（B1 四路径 `ROLLBACK_BLOCKED`、M1 容量并发在库 20、CRM 12 个 RPC 最小权限/4 张表 RLS、m6）。
  - `verify-r3.mjs` → `native-r3-regression.log`：**19/19 PASS**（N1 5 条行锁部门授权、M1、N2、N3、N7、N8、N11、N12）。
  - 合计复核 23 个公开 RPC（CRM 12 + 营销 11）全部 `SECURITY DEFINER` + `search_path=pg_catalog` + 专用最小权限角色执行，全表 RLS 零退化；R4-02 由 Playwright 手机端用例覆盖，R4-04 由单元 `R4-04 回收 CLI 严格参数解析` 覆盖，R3-03/R3-05 由 `npm test` 的 HTTP 套件覆盖。
  - 临时实例测完已 `pg_ctl stop -m fast`（`pg_ctl status` 确认 no server running），并删除 `pg-local/data` 与 socket 目录。
- Playwright 完整五套件（`e2e/crm-pool.spec.ts`、`e2e/marketing.spec.ts`、`e2e/s4-home.spec.ts`、`e2e/admin.spec.ts`、`e2e/mobile.spec.ts`，`E2E_USE_MOCK_SERVER=1` + 本地 Chrome）：**21 passed / 21 skipped / 0 failed（42 tests，13.3m，exit 0；含 `[mobile] CRM公海·R4-02 手机端保存跟进与延迟第 2 页重叠…` 与 `[mobile] CRM公海·R3-04 手机端历史记录…` 通过，`[desktop]` 按设计跳过）**；截图目录 `<外置盘证据目录>/crm-pool-e2e-shots-r6/`（共 37 张 PNG，含 `crm-pool-mobile-r4-02-before-overlap.png`、`crm-pool-mobile-r4-02-after-overlap.png`）；日志 `<外置盘证据目录>/crm-pool-review-r6-verify/playwright.log`。
- `git diff --check ccc95df..HEAD`：零输出；本机路径扫描：全部 `.md` 与非测试源码中用户主目录与外置盘绝对路径命中数为 0。
- 红线复核：未触碰真实客户数据/Excel、`/assessment/crm-pilot/`、生产库/生产配置/部署；未 `npm install`、未推远端、未改 PR #9、未合并；仅本地提交。
