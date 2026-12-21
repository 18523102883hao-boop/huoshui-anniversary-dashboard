# 经营作业配置与交接
此仓维护逐单、工作量和会议草稿的执行入口。默认手工预览。`run_job.py` 使用当前绝对 Python 解释器、脚本所在目录和 `OPERATIONS_SYNC_STATE_DIR` 下的独占锁执行一个作业。锁由运行中的子进程持有，退出自动释放，冲突返回 75。失败后保留原参数与源版本，确认数据库水位再重新运行。此处没有启用任何计时器或真实调度。

| 手工入口 | 数据来源与写入开关 |
|---|---|
| `/absolute/python /absolute/operations-sync/run_job.py deals --since YYYY-MM-DD --until YYYY-MM-DD` | 使用绝对 `WECOM_CLI`、`WECOM_WORKLOAD_DOC_ID`、私有历史对账配置和显式 `OPERATIONS_SYNC_ENABLED=yes`。写入额外要求 `--apply --manifest /private/verified.json` 和 `OPERATIONS_DEALS_WRITER_TOKEN`。独立的 `OPERATIONS_SUPABASE_KEY`（publishable）仅作网关 `apikey`；名册与写入一律使用最小权限 `TASK_INGEST_TOKEN` 或 `OPERATIONS_SUPABASE_INGESTER_TOKEN`（`assessment_sync_staff_roster` / `assessment_sync_workload_upsert` / `assessment_replace_deals_v2`），不再匿名直读或直写 public 表。 |
| `/absolute/python /absolute/operations-sync/run_job.py workload --days N` | 使用同一授权只读日报来源。可用 `--plan /private/new.json` 输出私有预览。只有获批后设置 `--apply` 和对应最小权限令牌（`TASK_INGEST_TOKEN` 或 `OPERATIONS_SUPABASE_INGESTER_TOKEN`）；写入经 `assessment_sync_workload_upsert` RPC 校验花名册并幂等 upsert。 |
| `/absolute/python /absolute/operations-sync/run_job.py meeting /private/export.json` | 消费明确选定的会议导出。只有 `OPERATIONS_MEETING_ENABLED=yes` 配合 `--apply` 才调用草稿 RPC。经理不可自动接收私密草稿。 |

逐单导入按完整区间原子替换两部门的逐单明细，较旧观察结果不能覆盖新状态。逐日组成独立验收文件，以日期为键，值为按部门、员工 UTF-8 字节排序的 `[部门, 员工, 笔数, 金额分]` 数组。空日、空部门、日报合计差异和覆盖缺失会维持待核对。若日报与快报逐人部门合计分/笔不符，保留临时报单。被更正的已核对日可以恢复为待核对。正式撤销使该日继续待核对，同额独立快报保持可见。日报各次观察保留在私有档案中，等额或更正无法单独证明同一成交。执行前运行 [SQL 发布门禁](../operations-console/deploy/REPORT-RELEASE.md)。

会议导出包含 `sourceType`（`getnote` 或 `local_whisper`）、`sourceNoteId`、`sourceTitle` 和带稳定 `id`、`title` 与明确 `visibility` 的 `items`。草稿按来源和条目标识去重，总监在网页上审核下发。麦田接口仍使用各浏览器工作站的受限回环地址及按账号存储的链接。

待批事项包括作业负责人、服务账号、凭据引用、绝对解释器和锁位置、运行周期与补跑窗口、空日或空部门证明、押金跨科目映射、2027 月度目标和正式收单启用、麦田真实桥配置、会议导出所有者。切换按先停旧写入与排空在途作业、记下水位、逐项验新只读路径与预览、最后显式启用一个写入者的顺序进行。
