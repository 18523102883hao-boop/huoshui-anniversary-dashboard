# 经营中枢 S4 · 上线、备份与回滚手册（待审批后执行）

> **状态**：本手册仅为上线/回滚预案，**尚未对生产库、生产配置、既有自动化或发布通道做任何操作**。  
> **适用变更**：经营首页 S4（`operations-console/web`）+ Sales 28 顾问简报/追问队列/本机桥 + 任务确认入草稿幂等。  
> **不涉及**：电视大屏（`tv/`）、企微报单（`report/`、`operations-sync/`、`report-*`）、业绩旧看板静态资产与 CSP、CoachMate 体测。

---

## 0. 上线前检查清单

- [ ] 审批：浩哥/大内总管批准上线窗口、迁移审批、环境变量与桥令牌下发方式（只交运维，不入库/不入 Git）。
- [ ] 当前发布提交与制品：记录线上正在运行的 `operations-console` 版本（`release.json`/提交 SHA）、`dist-web` 与打包制品 SHA-256；本次提交留档。
- [ ] 隔离实测结果复核：`docs/s4/results-webkit.json`（181/181）、`node test/advisor-db.mjs`（61/61）、`npm test`（128/128）、`npm run typecheck`。
- [ ] 既有 45894 原型与 45892 等预览保持可回退；新预览 `45896` 的私网托管不占用生产端口。
- [ ] 确认 `PERFORMANCE_UPSTREAM_BASE` / `PERFORMANCE_UPSTREAM_API_KEY` / `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` 已在运营 BFF 环境（已有，用于业绩/任务/经理日报）——参谋复用同一上游，**不新增库连接**。
- [ ] 准备新密钥（仅运维可读）：
  - `ADVISOR_BRIDGE_TOKEN`：Supabase/PostgREST 签发、`role=assessment_advisor_bridge` 的令牌（与 `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` 不同身份、不同密钥、最小权限）。
  - `ADVISOR_BRIDGE_HMAC_SECRET`：≥32 字节随机值（`openssl rand -hex 32`），只发给 BFF 与本机 Worker。
- [ ] 确认本机桥运行主机（可访问 BFF 回环/内网地址，不需要公网入站端口）；Worker 不直连生产数据库，仅经 HMAC 签名调用 BFF 桥接口。

---

## 1. 备份（先做，不可跳过）

1. **数据库结构与数据备份**（由 DBA/运维在生产 Supabase 执行）：
   ```sql
   -- 1) 迁移前逻辑备份（至少覆盖 assessment_private 与本迁移涉及对象）
   --    pg_dump --schema=assessment_private --format=custom --file=s4_pre_$(date +%Y%m%d%H%M).dump "$PROD_DB_URL"
   -- 2) 记录将被替换的任务 mutate 函数定义与权限
   SELECT pg_get_functiondef('public.assessment_director_task_mutate(text,jsonb)'::regprocedure);
   SELECT has_function_privilege('assessment_director_reader', 'public.assessment_director_task_mutate(text,jsonb)', 'EXECUTE');
   -- 3) 记录任务表现有去重键使用情况（迁移复用既有 source_dedupe_key 列与唯一索引）
   SELECT count(*) FILTER (WHERE source_dedupe_key IS NOT NULL) AS with_key,
          count(*) FILTER (WHERE source_dedupe_key LIKE 'advisor:%') AS advisor_key
   FROM assessment_private.tasks;
   ```
2. **应用制品备份**：保存当前线上 `operations-console` 运行目录/发布包与 `.release` 制品（含 `dist-web`、`performance`、`tv`、`report`、`src`、`server.mjs`、`deploy/`），记录校验和。
3. **配置备份**：导出当前运营 BFF 环境变量清单（脱敏保存，不写入仓库/日志）；确认未设置旧 `ADVISOR_*` 值。
4. **既有自动化**：导出两项 Sales 28 自动化的只读配置快照（ID `943aac4e-128c-4639-8ae7-c82fb82eaa72`、`29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94`），确保后续任何接线可对照恢复。

---

## 2. 数据库迁移（幂等，可在维护窗口单独执行）

```sh
# 由 DBA 使用具备建表/建角色/建函数权限的迁移账号执行
psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/sql/20261222_advisor_bridge_and_task_idempotency.sql
```

迁移内容与安全属性：
- 仅新增 `assessment_private.advisor_briefs` / `advisor_jobs` / `advisor_effect_observations`（开启 RLS、零放开策略、无表直读授权）与 `assessment_advisor_bridge` 角色；仅授予 5 个桥 RPC 给桥角色、3 个总监 RPC 给既有 `assessment_director_reader`。
- 以 `CREATE OR REPLACE` 扩展 `assessment_director_task_mutate('create')` 支持 `sourceDedupeKey`（仅 `draft`，`ON CONFLICT (source_dedupe_key) DO NOTHING`）；无去重键的旧调用行为完全不变，向前兼容旧前端。
- 不修改业绩/电视/报单/体测既有表与函数体；脚本可重复执行（表 `IF NOT EXISTS`、函数 `OR REPLACE`、权限重放）。
- 若迁移后立即回退：执行第 7 节回退脚本，或重新执行 `deploy/tasks-upstream.sql` 的 `assessment_director_task_mutate` 原函数并 `DROP` 新增对象。

迁移后验证（只读）：
```sql
SELECT to_regprocedure('public.assessment_director_advisor_brief_latest(text)'),
       to_regprocedure('public.assessment_advisor_bridge_claim(text)');
SELECT relname, relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='assessment_private' AND relname LIKE 'advisor_%';
SELECT count(*) FROM pg_policies WHERE schemaname='assessment_private' AND tablename LIKE 'advisor_%'; -- 0
SELECT has_function_privilege('assessment_director_reader','public.assessment_advisor_bridge_claim(text)','EXECUTE') AS should_false,
       has_function_privilege('assessment_advisor_bridge','public.assessment_director_advisor_brief_latest(text)','EXECUTE') AS should_false2,
       has_function_privilege('assessment_director_reader','public.assessment_director_advisor_brief_latest(text)','EXECUTE') AS should_true,
       has_function_privilege('assessment_advisor_bridge','public.assessment_advisor_bridge_claim(text)','EXECUTE') AS should_true2;
```
如目标环境有 PostgREST schema cache，迁移末尾已 `NOTIFY pgrst, 'reload schema'`；如未生效按既有发布流程重载。

---

## 3. 配置环境变量（运营 BFF）

在现有运营 BFF 环境新增（**不新增数据库连接、不复用 manager token**）：
```
ADVISOR_BRIDGE_TOKEN=<role=assessment_advisor_bridge 的短期/长期受控 JWT>
ADVISOR_BRIDGE_HMAC_SECRET=<≥32 字节随机十六进制，仅 BFF 与本机 Worker 持有>
```
- `PERFORMANCE_UPSTREAM_*` 保持不变；`server.mjs` 在存在 `PERFORMANCE_UPSTREAM_BASE` 时创建 `advisorUpstream`。
- 若仅完成迁移但未配置桥令牌/密钥：总监简报与追问读取可工作（只读），桥写入/领取返回 503，问答任务会超时并提示重试；前端不会伪造数据。
- 若既未配置参谋上游：`/api/advisor/*` 返回 503，经营首页显式显示「经营数据源尚未配置 · 待接入」。
- 启动日志新增字段：`advisorUpstream`、`advisorBridge`（仅布尔，不含密钥/令牌）。核对日志中无明文密钥。

---

## 4. 发布应用

1. 在 `operations-console` 构建并验证：
   ```sh
   npm ci
   npm run typecheck && npm test
   npm run package
   ```
2. 按既有发布流程（`deploy/DEPLOY-V2.md` / 实际运营发布通道）上线新制品并重启运营 BFF；**本次交付未执行发布**。
3. 发布后冒烟：
   - 未登录：`/assessment/api/health` 200；`/assessment/.env`、`/.env` 404；`/assessment/manager-reports` 未登录 401/未授权 403。
   - 总监登录后默认落到 `/assessment/` 经营首页；雷达/五档/全员摘要/待办正常；`/assessment/performance` 旧看板仍原样加载。
   - 经理登录：经营首页无 `Sales 28`/`经理日报`/`待审草稿箱` 字样；`/api/advisor/*`、`/api/manager-reports/*` 403。
   - 教练：上述管理接口 403；体测路径仍由 CoachMate 承接。

---

## 5. 启动本机 Pull Worker（参谋桥）

在批准的本机主机部署（不监听任何入站端口；只主动出站调用 BFF 签名接口）：
```sh
# 仅运维环境变量文件注入秘密，不写入命令行历史/仓库
export ADVISOR_BRIDGE_BASE="https://<运营BFF内网地址>/assessment"
export ADVISOR_BRIDGE_HMAC_SECRET="$(cat /etc/coachmate/advisor_bridge_hmac)"
export ADVISOR_BRIDGE_TOKEN_FOR_BFF="<由 BFF 侧持有；Worker 不需要数据库 token>"
node scripts/advisor-bridge.mjs \
  --base "$ADVISOR_BRIDGE_BASE" \
  --secret "$ADVISOR_BRIDGE_HMAC_SECRET" \
  --interval 500 \
  --worker-id "$(hostname -s)-advisor-bridge"
```
说明：
- 当前内置 responder 为确定性、基于脱敏事实包的本地参谋引擎；若需改调真实 Orca/Claude 代理，通过 `runBridgeOnce({ responder })` 注入点替换，并另行审批日志、凭据与超时策略。不得把原始成交流水、手机号或 Token 传入模型上下文。
- Worker 持有 HMAC 密钥即可调用桥接口；BFF 侧使用独立 `ADVISOR_BRIDGE_TOKEN` 访问数据库，两者权限分离。
- 建议用 systemd/launchd 守护并限制日志脱敏；密钥轮换时先更新 BFF，再更新并重启 Worker（60 秒时间窗内可并行过渡）。
- 验收：总监在经营首页提交一条追问应在数秒内得到答复（`GET /api/advisor/jobs/:id` → `succeeded`）；`SELECT status, count(*) FROM assessment_private.advisor_jobs GROUP BY 1` 无异常堆积。

---

## 6. 既有自动化接入（可选、需另行审批；本次未改自动化）

- 现有两项 Orca 自动化（晨报 ID `29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94`、周复盘 `943aac4e-128c-4639-8ae7-c82fb82eaa72`）保留聊天输出，无需新调度器。
- 如需网页展示结构化简报：在自动化产出确定性事实包 JSON 后追加受控调用（同样需要本机持有 HMAC 密钥）：
  ```sh
  node scripts/advisor-bridge.mjs --base "$ADVISOR_BRIDGE_BASE" --secret "$ADVISOR_BRIDGE_HMAC_SECRET" \
    --ingest-brief /path/to/facts.json --kind morning --automation-id 29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94
  ```
  写入以 `run_key` 幂等（同 `kind+as_of_date` 重复写入不双建）；`is_green=true` 与异常源冲突直接拒绝；`is_green=false` 简报网页强制显示需核对。
- 未接入时，网页在对应简报位显示「本期简报尚未接入」，不展示任何模拟内容。

---

## 7. 回滚步骤

**触发条件（任一）**：参谋接口 5xx/超时异常影响首页；迁移权限核查失败；前端首页异常或旧看板受影响；业务要求暂停参谋功能。

### 7.1 快速降级（不动数据库）
1. 在运营 BFF 环境移除 `ADVISOR_BRIDGE_TOKEN`、`ADVISOR_BRIDGE_HMAC_SECRET`（或停止本机 Worker）。桥接口返回 503；总监追问显示超时/失败并可重试，不会写入任何草稿。
2. 如需完全关闭参谋区：将 BFF 切回上一发布制品（旧前端无 `/api/advisor` 调用，旧前端不传 `sourceDedupeKey` 与服务端完全兼容）。
3. 若新前端需临时保留但隐藏参谋：可将环境变量移除后由运营 BFF 返回 503，前端显示「经营参谋数据源尚未配置」。

### 7.2 应用回滚
1. 部署上一版本 `operations-console` 制品并重启 BFF（保留数据库迁移不影响旧调用，旧前端不发 `sourceDedupeKey`，`assessment_director_task_mutate` 兼容原参数）。
2. 停止本机 Worker 守护进程。
3. 校验：旧版 `/assessment/performance`、任务盯办、经理日报、电视控制、社媒、企微报单与体测均恢复。

### 7.3 数据库回滚（仅在需彻底撤销本迁移时）
```sh
# 1) 先导出新增表数据（如需要保留已生成的简报/追问/对照）
pg_dump "$PROD_DB_URL" -t assessment_private.advisor_briefs -t assessment_private.advisor_jobs \
  -t assessment_private.advisor_effect_observations --format=custom --file=s4_advisor_export_$(date +%Y%m%d%H%M).dump
# 2) 执行回退脚本（删除新增函数/表/角色，并还原 assessment_director_task_mutate 原实现）
psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/deploy/s4-advisor-rollback.sql
```
回退后验证：
```sql
SELECT to_regprocedure('public.assessment_director_advisor_brief_latest(text)'); -- NULL
SELECT to_regprocedure('public.assessment_advisor_bridge_claim(text)');         -- NULL
SELECT tablename FROM pg_tables WHERE schemaname='assessment_private' AND tablename LIKE 'advisor_%'; -- 0 行
SELECT 1 FROM pg_roles WHERE rolname='assessment_advisor_bridge'; -- 0 行
```
说明：回退脚本会删除三张新增表内数据（先导出！），并把 `assessment_director_task_mutate` 恢复为原实现（不再识别 `sourceDedupeKey`，草稿不再按该键去重）；随后需重启/重载 PostgREST（脚本末尾已 `NOTIFY pgrst`）。若回退后需重新启用，直接重跑第 2 节迁移（幂等）并重新配置第 3、5 节即可。
- 回退脚本已在隔离 PGlite 库演练通过（`test/advisor-db.mjs` 第 8 步）：新增 RPC/表/角色全部移除，原任务 mutate 行为恢复（同键两次创建产生 2 条草稿，无 `deduped` 字段）。

### 7.4 应急预案
- 迁移中断（Postgres 事务）：脚本语句在事务内失败会自动回滚；修复后重跑幂等迁移。
- 桥令牌泄漏：立即使该 JWT 失效/轮换 Supabase 角色密钥与 `ADVISOR_BRIDGE_TOKEN`，并更换 `ADVISOR_BRIDGE_HMAC_SECRET`；桥接口仅能操作受限 RPC，不能直读表。
- 总监误确认重复草稿：确认接口已幂等防重；如需清理，由总监在任务盯办「丢弃」草稿（`PATCH /api/tasks/:id {action:'discard_draft'}`），不会自动下发。

---

## 8. 变更记录

| 文件 | 变更 |
| --- | --- |
| `sql/20261222_advisor_bridge_and_task_idempotency.sql` | 新增受限参谋表/角色/RPC + 任务 mutate 幂等扩展 |
| `deploy/s4-advisor-rollback.sql` | 回退脚本（撤销新增对象并还原 mutate） |
| `src/advisor-core.mjs` / `advisor-upstream.mjs` / `advisor-mock.mjs` | 参谋核心校验、真实 Supabase RPC 上游、隔离 Mock |
| `src/http-app.mjs` | `/api/advisor/*` 路由、桥 HMAC、`/api/advisor` 归属、静态点文件 404 |
| `src/tasks-core.mjs` | `sourceDedupeKey`（仅草稿）校验 |
| `scripts/advisor-bridge.mjs` | 本机 Pull Worker（HMAC 拉取/回写、简报/对照写入） |
| `scripts/verify-s4-webkit.mjs` | WebKit 私网全量验收脚本 |
| `docs/S4-DELIVERY.md` | 交付报告与实测数据 |
