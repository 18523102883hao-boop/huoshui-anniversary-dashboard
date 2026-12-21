# S4 经营中枢 · 正式上线前清单（待审批执行）

> 配合 `deploy/S4-RELEASE.md`、`docs/S4-DELIVERY.md` 使用。**本文件不包含任何真实凭据；`<...>` 均由运维从受控密钥库注入。**  
> 状态：待审批 / 未执行生产变更 / 严禁在清单完成前合并或上线。

## ① 发布前检查与备份

- [ ] 确认审批记录、上线窗口与回滚负责人；确认本次只发布 `operations-console/`，不触碰 `tv/`、`report/`、`operations-sync/`、CoachMate 体测与既有 Orca 自动化配置。
- [ ] 核对提交 SHA 与制品 SHA-256；确认隔离验收产物存在且通过：`docs/s4/results-summary.json`（单测 129/129、PGlite 61/61、WebKit 204/204、e2e 10 passed / 8 skipped）。
- [ ] 备份 `assessment_private` 相关对象：`pg_dump` 逻辑备份 + 记录 `assessment_director_task_mutate(text,jsonb)` 当前定义与权限 + 任务表 `source_dedupe_key` 使用计数（SQL 见 `S4-RELEASE.md` §1）。
- [ ] 备份线上 `operations-console` 当前发布制品、`dist-web`、`release.json` 与环境变量清单（脱敏保存，不写入仓库/日志）。
- [ ] 只读导出两项既有自动化配置快照（周复盘 `943aac4e-128c-4639-8ae7-c82fb82eaa72`、晨报 `29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94`），确认未启用任何新调度器。

## ② 数据库幂等迁移与权限核对 SQL

- [ ] 在目标库以迁移账号执行（失败自动回滚，可重复执行）：
  ```sh
  psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/sql/20261222_advisor_bridge_and_task_idempotency.sql
  ```
- [ ] 权限与 RLS 核对（期望：函数存在、三表 RLS=true、策略数 0、越权 EXECUTE 全为 false、授权 EXECUTE 全为 true）：
  ```sql
  SELECT to_regprocedure('public.assessment_director_advisor_brief_latest(text)') AS brief_rpc,
         to_regprocedure('public.assessment_advisor_bridge_claim(text)') AS claim_rpc;
  SELECT relname, relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'assessment_private' AND relname LIKE 'advisor_%' ORDER BY relname;
  SELECT count(*) AS policies FROM pg_policies
   WHERE schemaname = 'assessment_private' AND tablename LIKE 'advisor_%';
  SELECT
    has_function_privilege('assessment_director_reader', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') AS dir_ok,
    has_function_privilege('assessment_advisor_bridge', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') AS bridge_ok,
    has_function_privilege('assessment_director_reader', 'public.assessment_advisor_bridge_claim(text)', 'EXECUTE') AS dir_bridge_must_false,
    has_function_privilege('assessment_advisor_bridge', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') AS bridge_dir_must_false,
    has_function_privilege('assessment_manager_reader', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') AS mgr_must_false,
    has_function_privilege('anon', 'public.assessment_director_advisor_brief_latest(text)', 'EXECUTE') AS anon_must_false;
  ```
- [ ] 确认 `assessment_director_task_mutate` 对无 `sourceDedupeKey` 的旧调用行为不变；确认 PostgREST schema cache 已重载（迁移末尾 `NOTIFY pgrst, 'reload schema'`）。

## ③ BFF 环境变量 ADVISOR_*

- [ ] 在运营 BFF 受控环境注入（不新增数据库连接；严禁把桥令牌或密钥写入仓库、日志或前端）：
  - `ADVISOR_BRIDGE_TOKEN`：`role=assessment_advisor_bridge` 的独立令牌（与 `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` 不同身份）。
  - `ADVISOR_BRIDGE_HMAC_SECRET`：≥32 字节随机值，仅 BFF 与本机 Pull Worker 持有。
- [ ] 复核既有变量未变：`PERFORMANCE_UPSTREAM_BASE` / `PERFORMANCE_UPSTREAM_API_KEY` / `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` / `ASSESSMENT_CONSOLE_SECRET` 等。
- [ ] 确认启动日志仅输出布尔 `advisorUpstream` / `advisorBridge`，无明文令牌或密钥；未配置时应为 `false` 且前端显示「待接入」（不展示模拟数据）。

## ④ 应用构建与发布

- [ ] 在 `operations-console` 执行并全部通过：`npm ci` → `npm test`（129/129）→ `npm run typecheck` → `npm run package`，记录制品 SHA-256。
- [ ] 按既有运营发布流程上线新制品并重启运营 BFF；不改生产库结构以外的任何服务配置。
- [ ] 启动/更新本机 Pull Worker（无入站监听；仅主动出站 HMAC 拉取）：`node scripts/advisor-bridge.mjs --base "$ADVISOR_BRIDGE_BASE" --secret "$ADVISOR_BRIDGE_HMAC_SECRET" --interval 500 --worker-id "<host>-advisor-bridge"`，使用受控守护进程与脱敏日志。
- [ ] 确认 45894 静态原型与其他既有预览/端口未受影响。

## ⑤ 线上只读冒烟与新旧对照核验

- [ ] 未登录：`/assessment/api/health` 200；`/.env`、`/assessment/.env` 404；`/assessment/manager-reports` 未授权 401/403。
- [ ] 总监登录：默认落 `/assessment/` 经营首页；雷达/五档/全员摘要/待办渲染；`window.__S4_AUDIT__` 的 `balance.moneyOk/countOk` 为 true；`/assessment/performance` 旧看板仍原样加载且口径数字与新首页一致。
- [ ] 经理登录：首页零 `Sales 28 / 经理日报 / 待审草稿箱 / 双部门合计`；`/assessment/api/advisor/*`、`/assessment/api/manager-reports/overview`、`/assessment/manager-reports` 均 403；`/assessment/api/tasks`、`/assessment/performance/snapshot` 正常且为经理口径。
- [ ] 教练登录：`/assessment/api/advisor/*`、`/assessment/api/tasks`、`/assessment/api/performance/snapshot` 均 403；体测路径正常。
- [ ] 总监 Sales 28：简报反映真实 `is_green`（若 `false` 顶部明示需核对与异常源）；提交 1 条追问得到 `202 → queued → succeeded` 且答复携带快照/证据；无 Worker 时超时保留原问题，一键重试可用。
- [ ] 三段式门禁：预览后取消无任务写入；确认入草稿产生 1 条 `status=draft, sourceType=chat, created_by=总监`；重复确认/并发不双建；仅经 `PATCH /api/tasks/:id` 或 `/batch publish` 才转 `open`，全程无自动外发。
- [ ] 效果对照区固定显示「对照观察，非因果归因」；桥写入新简报/对照后以 `run_key` / `(task_id, issued_date)` 幂等。
- [ ] 记录上线后 15 分钟观察：`advisor_jobs` 无异常堆积/泄漏、无 5xx 激增、旧看板/任务盯办/经理日报/社媒/电视控制正常。

## ⑥ 触发条件与分级回滚

- [ ] **触发条件（任一）**：首页或旧看板数字异常/无法加载；`/api/advisor/*` 5xx 或持续超时；权限核对失败或出现越权访问；业务要求暂停经营参谋区。
- [ ] **L1 快速降级（不动数据库）**：移除 `ADVISOR_BRIDGE_TOKEN`、`ADVISOR_BRIDGE_HMAC_SECRET` 并停止本机 Worker → 桥接口返回 503，前端显示「待接入」，不写入草稿；观察是否恢复。
- [ ] **L2 应用回滚**：部署上一版 `operations-console` 制品并重启 BFF（旧前端不调用参谋接口、不带 `sourceDedupeKey`，与新库兼容）；验证旧看板、任务盯办、经理日报、电视控制、社媒、企微报单、体测。
- [ ] **L3 数据库回滚（仅在彻底撤销迁移时）**：先 `pg_dump` 导出三张新增表数据 → 执行 `psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/deploy/s4-advisor-rollback.sql` → 核对 RPC/表/角色已移除且任务 mutate 恢复原行为 → 确认 PostgREST 重载（脚本末尾 `NOTIFY pgrst`）。重新启用时重跑迁移即可（幂等）。
- [ ] 回滚后通报范围、数据保留与重新上线条件；确认 45894 等既有预览不受影响（本清单全程不触碰）。

---

## 待另行审批项（不在本次上线自动执行）

- [ ] **真实 Orca responder 接线**：用实际 Orca/Claude 调用替换 `scripts/advisor-bridge.mjs` 内置的本地确定性 responder（通过 `runBridgeOnce({ responder })` 注入点），并完成日志脱敏、凭据托管、超时与限流评审。
- [ ] **晨报 / 周报自动化 ingest 接线**：在既有自动化保留聊天输出的前提下，批准后追加 `scripts/advisor-bridge.mjs --ingest-brief <facts.json> --kind morning|weekly --automation-id <既有ID>` 写入受限简报（`run_key` 幂等）；先核实晨报首跑 `lastRunAt` 非空。
- [ ] **iPhone 真机 Safari 复验**：在真机确认 Tailscale/局域网可达、Dynamic Island/Home Indicator 安全区、原生软键盘与滚动惯性（隔离 WebKit 27.2 仿真已通过 204/204）；计划在私网预览 `http://100.100.1.1:45896/` 进行。
- [ ] （参考）预发 Supabase 重放迁移 + `advisor-db.mjs` 复验；PR 审查与批准后合并（**当前禁止合并**）。
