# 工单 29 发布与回滚

入口为 `/assessment/report`、`/assessment/tv` 和管理中枢的电视大屏控制页。企微应用菜单可直接打开 H5，使用现有员工手机号会话。

## 权限与准备

- CVM 操作员需要 Lighthouse 实例的已登录 OrcaTerm 或受控 SSH、上传包的权限、目标目录备份和还原权限，以及管理该实例上的 `coachmate-assessment-console` 服务权限。核对现有进程、Nginx 路由、包版本及 `/opt/coachmate-assessment-console`。检查环境变量名是否配置时避免输出值。
- 上游迁移由数据库运维账号执行。需要创建私有表和 RPC、为 `authenticator` 配置专用无登录角色、在同步元数据表上维护触发器、配置专用私有 Storage 桶和桶策略，并拥有现有私有快照函数及公开包装函数的变更权限。记录既有函数定义和 ACL，备份 `assessment_private`、同步元数据及凭证桶配置。
- 在 CVM 既有环境文件中注入 `ASSESSMENT_REPORT_TOKEN`。JWT 只授予 `assessment_report_writer`，通过既有签发与轮换流程生成。沿用现有业绩上游地址和 API 网关 key。现有经理、总监令牌保持原用途。
- 由数据运维按真实身份从受控清单写入 `assessment_private.report_staff(actor_id,staff_id)`。`actor_id` 是现有网页登录的稳定用户 ID，`staff_id` 为业绩名册 ID。上报人员的名册记录须启用。正式上报员工须已纳入经理 `staff_scope`。隔离生产验收只能用专用测试员工，源名册 `is_test = true`，并使用无客户资料的合成凭证。

## 安装和启用

1. 在本地运行 `npm test`、`npm run typecheck`、`npm run build:web`、`npm run test:e2e` 及 `bash deploy/build-release.sh`。用 `tar -tzf` 核对包里含 `tv/`、`report/` 和三个新增上报 SQL 文件。上传包及校验文件到 CVM，执行 `sha256sum -c`。
2. 在隔离数据库先演练迁移和回滚。生产仅依次应用 `tv-upstream.sql`、`report-upstream.sql`、`report-products.sql`，每步使用 `psql -v ON_ERROR_STOP=1 -f …`。上报迁移依赖既有业绩快照，不需要重跑会收回旧匿名权限的 `performance-upstream.sql`。日后更新快照基线时，在同一变更窗口重新应用上报迁移并验证电视及管理中枢。
3. 保持 `report_settings.starts_on` 为空且 `accepting=false`，导入员工映射并核对产品目录。先发布包、验证备份和服务重启，记录 CVM 备份时间戳；见 [现行部署步骤](DEPLOY-V2.md)。本变更未修改 CloudBase 网关。部署前后独立采样未登录页面、健康检查和现有管理中枢。
4. 用隔离测试员工验证 H5 登录、选择动态目录、照片及 15 秒以内 MP4 上传/下载、一次测试喜报、同键重试只发一次、当日撤销，以及匿名和其他员工无法读取凭证。对比提交前后的正式金额和笔数，确认测试单未入正式账。抽取昨日及以前的历史核对数据，并用隔离数据验证今天快报到次日覆盖的过程。禁止在生产中模拟修改系统时间或正式日报数据。
5. 核对 12 月 1–16 日基线和 17 日起增量。当前生产月度看板固定在 2026 年 12 月；正式上报在 2027-01-01 北京时间零点停收，以免产生两端月度看板都漏记的成交。继续上线前需发布下期月度口径。运维在确认启用营业日后将 `starts_on` 设为下一已确认的北京时间营业日、`accepting=true`。在启用前测试入口、核对昨日已核对日报，并在企微工作台换成正式同源地址。停用旧 WorkBuddy 写入需由其所有者处理。仍可使用企微工作量日报。
6. 逐日核对部门、员工、笔数和实收分。同步脚本先写逐单，再更新 `deals_last_sync` 元数据。触发器只在次日及以后同步覆盖对应日期时记录该日已核对。下午或次日同步范围收窄时，已核对日期仍保留。前一日若尚未被覆盖则暂保留快报。核对报表跨午夜和缺记录时尤其留意旧同步器的逐单覆盖行为。
7. 办公室真机验证 1080p、遥控器启声、断网重连、`?shader=0`，企微真机验证现有登录及相机权限。记录端到端耗时样本，单次通过不能外推 P95。

## 回滚

1. 先执行 `report-pause.sql` 关闭新正式写入。核清已收单据和未核对日期，按受控流程导出交给数据运维，既有记录、事件及凭证继续保留。隔离测试账号如需暂停，通过映射停用。
2. 仅在未核对成交已从授权路径补入日报、对账通过后，将 `assessment_private.report_settings.starts_on` 设为空。此时私有快照直接返回原核对口径，不删除数据。避免在尚未核清时切换读取口径。
3. 若应用故障，使用现行 `rollback-v2.sh <备份时间戳>` 恢复上一版本，再复查 `/assessment/api/health`、登录和业绩。仅在希望撤除报告设施时另行迁移，默认保留数据库对象和凭证。旧客户端无需开放匿名写入。

## Item 41 增量：电视捷报首次快照 / 恢复补播 + H5「其他产品」

本增量修改：电视大屏客户端（`tv/assets/tv-app.js`、`tv/index.html`，资源版本 `20261219tv1`）、电视 BFF（`src/http-app.mjs`、`src/tv-upstream.mjs`）、H5 上报页（`report/index.html`、`report/report.js`、`report/report.css`）、上报 BFF 输入白名单（`src/report-upstream.mjs`）及 SQL（`deploy/tv-upstream.sql`、`deploy/report-upstream.sql`、`deploy/report-products.sql`、`deploy/report-test-db.sql`）。无需新增 CVM 环境变量，不修改 CloudBase 网关和旧 WorkBuddy 报表页，不改写 `wecom_deals`。

### 行为变更与兼容边界

- 电视客户端首次成功快照改为调用新增 `public.assessment_tv_snapshot_recent(bigint, timestamptz)`：仅返回服务端最近 5 分钟内（或更窄的 `p_since` 窗口）的可见事件，历史旧单不回放。旧入口 `public.assessment_tv_snapshot(bigint)` 的签名、默认参数和按 `seq > afterSeq` 的增量语义保持不变，旧客户端仍可继续调用。
- 瞬时网络/超时/HTTP/渲染失败后不再跳到 `latest_seq`，下次成功轮询保留 `lastSeq` 按序补播；事件入队时不再写入 `seenEventIds`，仅在展示完成、明确撤销或超过 4 分钟保护窗后持久化，渲染异常会重新排队重试。
- H5 每个部门新增固定「其他产品」目录行（`allow_custom_name=true`）；仅该类目要求填写 1–120 字课程名称并写入 `report_deals.product_name` 与 `tv_celebration_events.product_name`，同时规范化保存到 `input.customProductName` 以支持 `requestId` 幂等重放。旧产品目录行默认 `allow_custom_name=false`，旧请求不带 `customProductName` 时行为与历史数据口径不变。
- 自定义课程名称保留在 `report_deals` 与电视事件中，次日日报同步覆盖到 `wecom_deals` 后，当日看板仍按既有 `report_reconciled_days` 对账口径以源表为准；不向 `wecom_deals` 回写自定义名称，不删除历史上报记录。若后续要求跨日保留自定义名称展示，需另行批准对账口径。

### 部署步骤（不包含自动发布）

1. 在 `apps/assessment-console` 本地运行 `npm test`、`npm run typecheck`、`npm run build:web`、`npm run test:e2e`，再运行 `bash deploy/build-release.sh` 生成候选包；用 `tar -tzf` 核对包含 `tv/`、`report/`、`deploy/tv-upstream.sql`、`deploy/report-upstream.sql`、`deploy/report-products.sql`、`deploy/report-test-db.sql`。不执行生产上传或发布。
2. 生产/隔离数据库执行前先备份 `assessment_private.report_products`、`report_deals`、`tv_celebration_events`、`report_staff`、`report_settings`、`report_reconciled_days` 及现有函数定义/ACL。按顺序在数据库执行（隔离库先演练并重放一次验证幂等）：
   - `psql -v ON_ERROR_STOP=1 -f deploy/tv-upstream.sql`：新增私有 `assessment_private.tv_snapshot(bigint, timestamptz)` 与公开 `assessment_tv_snapshot_recent(bigint, timestamptz)`，保留旧 `assessment_tv_snapshot(bigint)`；同时将电视快照政策目标更新为经理口径 140% 档（部门 172,340 / 全馆 344,680）。
   - `psql -v ON_ERROR_STOP=1 -f deploy/report-upstream.sql`：为 `report_products` 增加 `allow_custom_name`（`IF NOT EXISTS`），重写 `assessment_report` 的 context/submit 逻辑。
   - `psql -v ON_ERROR_STOP=1 -f deploy/report-products.sql`：为会籍部/泳训部/定金插入 `group='其他'、name='其他产品'、allow_custom_name=true`（已有行按 `dept,name` 幂等更新）。
   - 若线上启用了 Edge Function bridge / 企微 SSO / 隔离测试上报，随后重新应用对应脚本恢复最小权限与桥接逻辑：`report-bridge.sql`、`report-wecom-sso.sql`；隔离测试库若启用 `report-test-db.sql` 也必须再应用（其中转发的输入白名单已同步保留 `customProductName`）。原因是 `report-upstream.sql` 会按基础迁移重新授权 `assessment_report_writer`，必须由启用模式脚本再次收回。
3. 执行只读核对：确认 `assessment_tv_snapshot`、`assessment_tv_snapshot_recent` 权限矩阵与 `assessment_private.tv_snapshot` 未对 `anon/authenticated/manager` 暴露直接执行；确认 `SELECT dept, category, product_group, name, enabled, allow_custom_name FROM assessment_private.report_products ORDER BY dept, product_group, name;` 中三个部门的「其他产品」均 `enabled=true, allow_custom_name=true`，旧产品均为 `false`；确认 `report_deals` 与 `tv_celebration_events` 行数未减少。
4. 上传候选包与 `.sha256` 到 CVM，校验后按 `DEPLOY-V2.md` 使用 `deploy-v2.sh` 部署并记录备份时间戳；`curl -fsS http://127.0.0.1:4178/api/health`，用实际 `/assessment/tv` 页面资源版本 `tv-app.js?v=20261219tv1`、配对/快照接口、`/assessment/report` 做只读与隔离测试员工烟测（禁止用真实客户资料或正式财务数据做破坏性验收）。
5. 电视端验收点：首次打开/刷新后只补播最近窗口中未展示过的事件，超过窗口的旧单不弹；断网/502 恢复后补播断线期间事件；渲染异常不吞事件并自动重试；测试单与正式单展示、播放策略和撤销行为保持原语义。H5 验收点：旧产品仍可正常提交，选择「其他产品」后出现课程名称必填框，价格沿用成交金额，提交后 H5 记录、电视弹窗和快照均显示自定义课程名，撤销后恢复。

### 回滚步骤

1. 应用回滚优先使用现有 `sudo bash /root/deploy/rollback-v2.sh "<备份时间戳>"` 恢复上一版应用目录并重启 `coachmate-assessment-console`，复查 `/assessment/api/health`、登录、电视快照和既有上报。新 SQL 为向后兼容的增量：旧客户端仍调用旧 `assessment_tv_snapshot(bigint)`，旧请求不带 `customProductName` 仍可提交旧产品；恢复旧版应用时无需回滚数据库结构，也无需删除任何历史 `report_deals`/`tv_celebration_events`。
2. 若旧版 H5 不应再显示「其他产品」，在数据库执行 `UPDATE assessment_private.report_products SET enabled = false WHERE allow_custom_name;`（只隐藏入口，不删除目录行、历史报单和事件）；需要恢复时 `UPDATE assessment_private.report_products SET enabled = true WHERE allow_custom_name;`。
3. 若需回退新增 RPC/列本身，从部署前备份恢复函数定义或使用数据库备份；不要在未导出对账数据前直接 DROP 私有表或删除事件。回滚后电视页面需重新加载以取得旧版本 `tv-app.js`（HTML 为 `no-store`，脚本 URL 带版本参数）。
