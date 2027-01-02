# 2027 千元目标同步经营中枢 · 生产迁移与回滚手册（脱敏）

本手册仅描述经审批后由授权数据库操作者与运维执行的分步方案。**仓库代码与 CI 绝不对生产库执行任何写入、DDL 或迁移。**

## 1. 设计边界与不变量

- **不修改旧表结构与历史数据**：保留 `public.targets`（2026-12 部门目标）与 `assessment_private.annual_targets`（无年份旧表），不修改任何实绩（`wecom_deals` / `report_deals`）、员工（`staff`）、薪资、账号或权限策略。
- **新增分年隔离表**：
  - `assessment_private.department_target_tiers`（主键：`target_year, scope, department, tier, month`）
  - `assessment_private.department_target_imports`（保存 `source_sha256`、`before_rows`、`after_rows`、`applied_at`、`rolled_back_at`）
  - `assessment_private.target_reader_function_backup`（保存 3 个被增量补丁的既有函数原文及前后 `md5(prosrc)`）
  - 三张表均开启默认拒绝 RLS，并收回 `PUBLIC`、`anon`、`authenticated` 及业务读者/写入角色的直接权限。
- **显式五档、严禁反算**：2027 年起所有读取端按 `(scope, department, tier, month)` 直接读取显式金额，缺失或月份失配时失败关闭（显示待配置），不回落 `114,300 / 123,100`，不执行 `base * tier / 100`。
- **双角色隔离**：`manager` 快照仅返回 `staff_scope` 可见的 `sales` / `coach` 当月与全年显式五档，绝不下发 `managerMonthlyTargets`、`monthlyTargetsByMonth`、`managerMonthlyTargetsByMonth`。
- **唯一业务执行源**：《C 总监与经理五档千元目标对账.xlsx》中的「总监五档」「经理执行档」（共 480 行，严禁读取「经理原基数」）。核心对账：
  - 逐月会籍与泳训：总监 `140%` = 经理 `130%`；全年会籍 `3,600,000` 元 / 泳训 `4,520,000` 元（总监 `140%`）与 `3,880,000` / `4,870,000`（经理 `140%`）；
  - 市场部两级一致：上半年 `350,000` 元 / 下半年 `1,050,000` 元（`140%` 全年 `1,400,000` 元）；
  - 健身单列两级全年均为 `300,000` 元（`140%`），月权重不同；
  - 三部合计（会籍 + 泳训 + 市场）：总监 `140%` 全年 `9,520,000` 元、经理 `140%` 全年 `10,150,000` 元、开年一二月经理冲刺 `387,000` 元；
  - 每个 `(scope, department, month)` 满足 `100% <= 110% <= 120% <= 130% <= 140%`。

## 2. 定时同步覆盖风险核查结论

| 链路 / 函数 | 是否写入目标表 | 结论 |
|---|---|---|
| `operations-sync/sync_deals.py` | 否 | 仅调用 `assessment_sync_deals_upsert`，只写 `wecom_deals` 与 `wecom_sync_meta` |
| `operations-sync/sync_workload.py` | 否 | 仅调用 `assessment_sync_workload_upsert`，只写 `worklogs` |
| `operations-console/deploy/deals-reconcile.sql` | 否 | 仅写 `wecom_deals`、`deals_sync_windows`、`report_reconciled_days`、`wecom_sync_meta` |
| `scripts/sync_manager_reports.py` | 否 | 仅调用 `assessment_upsert_manager_daily_reports`，只写 `manager_daily_reports`（手填目标不覆盖系统目标） |
| `operations-sync/meeting_drafts.py` | 否 | 仅调用 `assessment_ingest_task_draft`，只写 `assessment_private.tasks` |
| `public.assessment_sync_facts_tables(date,date)` | 否 | `STABLE` 只读 RPC；补丁后仅按请求窗口追加只读字段 `target_tiers`，不写入任何表 |
| `scripts/build_sales28_daily_facts.py` | 否 | 只读消费 `target_tiers`；2027 年若缺失保持待配置 |

结论：现有全部定时同步与日报链路均无权也无路径覆盖 `assessment_private.department_target_tiers`。

## 3. 前置核查与备份（生产窗口内执行）

1. 记录应用当前软链路径、`/api/health` 的 `revision`/`build`、服务状态及环境变量校验和。
2. 以只读事务核对目标数据库 3 个函数当前 `md5(prosrc)` 必须精确匹配迁移脚本断言：
   - `assessment_private.snapshot_reconciled(text,text,text)`：`3c5dd373f51bf398c3e4481311f91e6b`
   - `assessment_private.snapshot(text,text,text)`：`f9e03ebb34094abed12f3048c99f073d`
   - `public.assessment_sync_facts_tables(date,date)`：`c49e3a5d9e6a79932df47fa9f8c0e12f`
3. 导出上述 3 个函数的 `pg_get_functiondef` 备份至受控私有目录（权限 `700`）。

## 4. 生产分步迁移顺序

> 以下文件均位于仓库 `operations-console/sql/` 与 `scripts/targets2027/`；请在隔离审批窗口内以 `psql -v ON_ERROR_STOP=1` 执行。

1. **创建分年目标源表与导入/回滚函数**（幂等、不导入数据、不改旧表）：
   - 文件：`operations-console/sql/20270102_targets_source.sql`
2. **生成并预演 480 行目标导入事务（默认 `ROLLBACK`）**：
   - 在持有唯一执行源工作簿的受控机器运行：
     ```bash
     python3 scripts/targets2027/render_sql.py --output <private-dir>/targets-2027-dryrun.sql
     ```
   - 执行 `<private-dir>/targets-2027-dryrun.sql`，确认事务内对账全部通过且回滚后无残留行。
3. **正式事务写入并校验幂等**：
   - 生成提交脚本（`<private-dir>` 权限 `700`，文件自动 `chmod 600`）：
     ```bash
     python3 scripts/targets2027/render_sql.py --commit --output <private-dir>/targets-2027-apply.sql
     ```
   - 执行一次并记录返回的 `import_id`（整数，回滚时必填）。
   - 再次执行同一脚本，确认返回 `NULL`（幂等无重复写入），确认 `department_target_tiers` 中 `target_year = 2027` 精确为 `480` 行。
4. **应用只读读者增量补丁**（幂等，自动备份原函数定义与哈希）：
   - 文件：`operations-console/sql/20270102_targets_readers.sql`
5. **发布经营端应用（路径 B 软链原子切换）**：
   - 基于目标合并提交运行 `operations-console/deploy/build-release.sh` 打包并校验 SHA-256；
   - 解压到独立发布目录、保留兼容静态资源、原子切换经营端软链并仅重启 `coachmate-operations.service`；
   - 不触碰体测端服务、Nginx 配置与反向隧道。

## 5. 上线后只读核验清单

1. `/api/health` 返回新 `revision`/`build`，`NRestarts=0`，日志无 error/exception 或敏感信息。
2. 数据库只读检查：
   - `assessment_private.department_target_tiers` 在 `target_year = 2027` 共 480 行；
   - `assessment_private.target_policy_2027('director', '2027-01-02')` 与 `'2027-02-01'` 返回 4 部门五档、`managerMonthlyTargets` 及完整 12 月映射；
   - `assessment_private.target_policy_2027('manager', '2027-01-02')` 仅返回 `staff_scope` 可见部门，`managerMonthlyTargets` 与两个 `ByMonth` 映射均为空对象 `{}`；
   - `public.assessment_sync_facts_tables('2027-01-01', '2027-02-01')` 的 `target_tiers` 返回 40 行，`('2026-12-01', '2027-01-01')` 返回 0 行。
3. 真实入口只读点检（总监 + 经理双角色，GET only）：
   - 经营首页（2027-01 本月、本周、昨日、2027 全年）显式五档与预算表逐项一致（如 2027-01 总监 `110%` 合计为 `149,000`，经理 `110%` 合计为 `161,000`，`yearLabel` 为 `2027 全年`）；
   - 旧版业绩看板四端 iframe 正常展示 2027 显式五档与倒计时，无 `待配置` 误报与 JS 报错；
   - 经理日报页底部与红条按部门展示 2027 当月锁定 140% 及总监参考线分列；
   - 经理端请求响应中零总监目标与零他部门数据。

## 6. 完整逆序回滚方案

1. **应用软链回退**：按发布前记录的旧目录原子切回并重启 `coachmate-operations.service`，验证 `/api/health`。
2. **恢复 3 个既有数据库函数并删除 `target_policy_2027`**：
   - 文件：`operations-console/sql/20270102_targets_readers_rollback.sql`
   - 若函数在迁移后曾被他人改动，脚本会主动拒绝覆盖，防止误回滚。
3. **回滚 2027 年目标数据至导入前快照**：
   - 执行：
     ```sql
     BEGIN;
     SELECT assessment_private.rollback_department_targets_2027(<import_id>);
     COMMIT;
     ```
   - 若导入后有人工变更或存在更晚未回滚批次，函数会主动拒绝并报明确异常；成功回滚后标记 `rolled_back_at` 且支持重新导入。
4. 回滚期间**不删除** `department_target_tiers`、`department_target_imports` 审计记录，**不触碰**旧表与历史业务数据。
