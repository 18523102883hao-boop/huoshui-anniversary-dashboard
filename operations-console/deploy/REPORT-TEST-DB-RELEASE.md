# 企微隔离测试上报发布

本变更只接通隔离测试员工的无凭证上报。正式收单仍为暂停，电视、经理与总监读取配置沿用当前线上值。原正式上报签发路径需另行恢复审批。先保留当前电视版本的回滚点。

1. 授权 DBA 在确认过的业绩 Supabase 项目备份后，执行 `report-test-db.sql`。它准备无登录能力的专用角色及其私有测试入口，移除已部署旧上报角色的直接报告 RPC 和凭证桶授权，避免继续依赖旧 JWT 信任。保留电视读角色和现有读令牌。SQL 要求 `accepting=false`、`starts_on IS NULL`，并核验专项角色权限。
2. 使用已经批准的隔离员工登录，核对其管理中枢稳定账号 ID 和业绩库员工 ID。`public.staff` 中的隔离测试员工记录须同时满足 `is_test=true`、`active=true` 且 `role IN ('coach','sales')`；网页登录稳定账号 ID（`actor_id`）可通过该隔离账号登录后访问 `/assessment/api/auth/me` 的 `data.user.id` 核对；若该账号首次登录触发改密提示，请先完成改密。仅在满足上述条件时加入 `assessment_private.report_staff(actor_id,staff_id)`，并复用已有一致映射。遇到冲突时先核对，避免把正式员工、已有经理账号或正式业绩映射改作测试。隔离员工仍需通过现有员工网页登录。
3. 在 DBA 现有的安全 PostgreSQL 会话使用 `psql` 的 `\password assessment_report_test_login` 为专用角色设置独立、随机密码，随后执行 `ALTER ROLE assessment_report_test_login LOGIN;`。使用授权的 PostgreSQL 终端执行密码操作，避免在 SQL 编辑器历史、聊天或命令参数中写密码。SQL Editor 可以执行第 1 步，不能执行 `\password` 元命令；若操作端无 `psql` 只能使用 Supabase SQL Editor，可在本地离线生成高强度纯字母数字随机口令并预计算 `SCRAM-SHA-256` verifier，在 SQL Editor 仅提交 `ALTER ROLE assessment_report_test_login LOGIN PASSWORD 'SCRAM-SHA-256$...';`，避免明文口令进入 SQL Editor 历史或聊天记录。
4. 在该项目的 **Connect → Session pooler** 获取准确主机。使用 `assessment_report_test_login.<项目引用>`、端口 5432、库名 `postgres`。从同项目下载数据库 CA 证书，通过私有上传放到生产主机。连接凭据仅写入生产 `ASSESSMENT_REPORT_TEST_DB_URL`（须为不带查询参数、切勿附加 `?sslmode=...` 的 `postgresql://assessment_report_test_login.<项目引用>:<URL编码后的口令>@aws-<编号>-<区域>.pooler.supabase.com:5432/postgres`，TLS 严格校验由 `ASSESSMENT_REPORT_TEST_DB_CA_FILE` 与 `rejectUnauthorized: true` 强制执行），证书路径是 `ASSESSMENT_REPORT_TEST_DB_CA_FILE`。已有 `ASSESSMENT_REPORT_TOKEN` 必须保持未配置。候选 BFF 校验项目、专用角色、证书及主机名。生产服务会隔离 `/root`，CA 的最终路径需放在服务可读的系统目录。
5. 在安装之前实测真实 CVM 至 Session pooler 的 TLS 和映射身份。测试角色只可通过私有入口操作测试单，正式单、客户资料字段和凭证均被拒绝。使用正常发布流程校验候选包、备份、安装并保留新的回滚时间戳。探活通过后，从企业微信内打开 `https://www.cqbuddy.com/assessment/report`，用隔离员工登录，填一笔例如 12.34 元的定金。办公室电视先完成授权配对。验证出现「测试单 · 不计入统计」且正式金额和笔数前后一致，再于 H5 撤销并确认喜报撤回。
6. 企微内点开同源链接即可验收，无需开通企微免登。需要工作台入口时，由企微管理员在「应用管理 → 自建应用 → 应用主页」配置该地址，仅对隔离测试人员可见。保留已有正式应用主页和旧报表入口。

回滚时先运行 `report-test-db-disable.sql` 禁用测试登录与入口，再恢复上一版 TV 应用及发布前的 CVM 环境文件。保留测试记录和撤销留痕，不恢复旧上报角色的 JWT 权限，不启用正式收单。该变更与已暴露旧签名密钥的后续处置分开。
