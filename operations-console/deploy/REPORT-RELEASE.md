# 报单、电视和逐单对账发布手册

同源入口为 `/assessment/report`、`/assessment/tv` 和管理中枢。服务、端口与边缘代理见 [DEPLOY-V2.md](DEPLOY-V2.md)。切换前先在隔离数据库、独立解包服务和合成用户上走完全流程。

## 备份与权限

- 记录两仓锁定提交、包及 SHA-256、服务和代理定义、入口、会话撤销路径、唯一写入者、最后水位和在途作业。由运维私存现有制品、数据库对象定义/所有者/ACL 和迁移前数据快照。
- 备份 `public.wecom_deals`、`public.wecom_sync_meta` 以及 `assessment_private` 中的 `report_settings`、`report_staff`、`report_products`、`report_deals`、`tv_celebration_events`、`deals_sync_windows`、`report_reconciled_days`、已有的 `report_withdrawal_observations`。单独留存私有证据桶配置、ACL 和对象。备份只存受控位置。
- 报单凭据 `ASSESSMENT_REPORT_TOKEN` 使用既有具名模式。逐单写入凭据 `OPERATIONS_DEALS_WRITER_TOKEN` 使用网关签发的 `assessment_deals_writer` 角色。该角色为 NOLOGIN，仅由 `authenticator` 切换，仅可执行逐单 RPC。独立配置花名册只读访问与网关 key。核对拥有移植表和函数的可信迁移角色，禁止向同步进程提供通用 `service_role`。
- 员工绑定来自受控名单。验证名册启用状态、经理范围和测试员工的 `is_test`。隔离验收使用无客户资料的合成凭证。

## 顺序和发布门禁

1. 用 Node 22.12 或更新的 22.x 从本仓运行 `npm ci`、`npm test`、`npm run typecheck` 和 `npm run package`。核对包的 SHA-256 以及迁移、检查、暂停文件和本手册均存在。先暂停旧写入者并排空在途任务，记录最后水位。
2. 已有库从现行业绩快照起步。新隔离库先建立合成上游表，再执行 `performance-upstream.sql`。如更新现行业绩基线，要在同一窗口按下列顺序重新包裹快照并通过最终门禁后再恢复流量。
3. 每一项用 `psql -X -v ON_ERROR_STOP=1 -f deploy/<文件>` 执行。任一步失败即停止。顺序为：

   1. `tv-upstream.sql` 创建电视事件和读取入口。
   2. `report-upstream.sql` 创建报单、逐日水位和快照包装，安装撤销保护。
   3. `report-products.sql` 加载批准的产品目录。
   4. `deals-reconcile.sql` 创建专用逐单 RPC 和撤销观察档案，撤销旧 RPC 的公开及同步角色权限，剔除有撤销单的旧核对标记。
   5. 若经营需要盯办，执行 `tasks-upstream.sql`。随后按批准的报单入口重放 `report-bridge.sql`、`report-wecom-sso.sql` 或隔离专用的 `report-test-db.sql`。这些入口按各自手册配置。
   6. 执行 `deals-reconcile-check.sql` 验证迁移、快照包装和 ACL。缺少新入口时新版同步器的 RPC 调用会失败并保持原水位。用受控连接验证 `assessment_deals_writer` 可写入、通用角色权限被拒以及私有观察档案无法直读。

4. 隔离数据库关闭正式收单，保持原有的 `accepting_2027` 设置。导入合成员工后验证登录、产品、照片和 MP4、测试单只发一次喜报、合法撤销和凭证访问边界。把封存的两个解包制品接入同一合成入口，运行双进程 smoke 和浏览器矩阵。生产入口及外部链路另行批准。
5. 对照独立清单逐日核对部门、员工、分和笔。清单成功仅证明该次日报覆盖可写入，逐单与观察水位原子更新。当日仍走快报。历史日只有满足原有对齐条件且没有正式快报撤销时才允许交接。任何正式撤销都使该日保持待核对，未撤销快报仍展示。受控对账人员以私有表 `report_withdrawal_observations` 的日和观察时间，以及 `report_deals` 的撤销记录核对源行。存在等额独立单或次日源更正时也需权威成交标识或经批准的映射。禁止以人工补写已核对标记绕过保护。空日和空部门沿用完整性门禁。
6. 单独批准正式营业日、2027 口径和写入启用。真机验证企微菜单、证据上传和权限、电视播放/遥控与断网恢复。登记唯一作业所有者、绝对解释器与工作目录、共享锁和补跑窗口；正式切换仍需审批。

## 暂停与回退演练

1. 暂停作业所有者并排空在途请求，记录最后一次源观察和水位。执行 `report-pause.sql` 与 `deals-reconcile-pause.sql`，确认新写入被拒，经理、总监和电视仍取一致的快照，正式报单、撤销、喜报、对账证据和凭证可追溯。
2. 在临时目录校验并解包部署前的两份制品，以正式入口配置的隔离副本恢复服务。验证版本摘要、登录、静态资源和两端路由。回退期间维持写入暂停，保留当前数据和撤销保护。仅在授权核清全部在途记录和撤销冲突后才允许切换旧读取口径。
3. 恢复候选时重新应用 `deals-reconcile.sql` 和适用的入口迁移，执行最终门禁与隔离回归。数据库回退需另行审批且先验证备份恢复。保留切换后新增的业务记录、源水位、观察和凭证，暂停脚本保留数据库对象和 `accepting_2027`。

## 电视和自定义产品验收

- 电视客户端首次成功快照改为调用新增 `public.assessment_tv_snapshot_recent(bigint, timestamptz)`：仅返回服务端最近 5 分钟内（或更窄的 `p_since` 窗口）的可见事件，历史旧单不回放。旧入口 `public.assessment_tv_snapshot(bigint)` 的签名、默认参数和按 `seq > afterSeq` 的增量语义保持不变，旧客户端仍可继续调用。
- 瞬时网络/超时/HTTP/渲染失败后不再跳到 `latest_seq`，下次成功轮询保留 `lastSeq` 按序补播；事件入队时不再写入 `seenEventIds`，仅在展示完成、明确撤销或超过 4 分钟保护窗后持久化，渲染异常会重新排队重试。
- H5 每个部门新增固定「其他产品」目录行（`allow_custom_name=true`）；仅该类目要求填写 1–120 字课程名称并写入 `report_deals.product_name` 与 `tv_celebration_events.product_name`，同时规范化保存到 `input.customProductName` 以支持 `requestId` 幂等重放。旧产品目录行默认 `allow_custom_name=false`，旧请求不带 `customProductName` 时行为与历史数据口径不变。
- 自定义课程名称保留在快报和电视事件中。通过逐日核对后看板使用日报名称。跨日保留快报自定义名称需要批准对应规则。
