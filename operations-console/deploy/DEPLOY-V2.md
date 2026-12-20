# v2.0 上线执行单（按顺序，不可跳步）

> 前置：本地 `npm test`、`npm run typecheck`、`npm run build:web`、`npm run test:e2e` 全绿。

## 0. 本地打包

```bash
cd apps/assessment-console
bash deploy/build-release.sh          # 产出 ../../.stage-artifacts/coachmate-console-v2-<sha>.tar.gz + .sha256
```

## 1. 先部署云函数（必须第一步）

新 BFF 依赖 `auth.*`、`coaches.summary`、`entries.saveBatch` 等新动作，**旧云函数不认这些动作**。

```bash
cd apps/assessment-console/gateway
tcb login                             # 需要具备该环境的腾讯云账号
tcb fn deploy assessmentWeb --dir . --force --path /assessment-web -e cloud1-d0ghap643fa7e867f
```

部署后 **立刻在控制台确认环境变量 `ASSESSMENT_GATEWAY_SECRET` 仍存在**（部署可能覆盖）。

## 2. 服务器环境变量（root，600 权限）

`/etc/coachmate-assessment-console.env`：

```bash
ASSESSMENT_CONSOLE_SECRET=<沿用原值或新的 32 字节随机串>
ASSESSMENT_GATEWAY_BASE=https://<env>.service.tcloudbase.com/assessment-web
ASSESSMENT_GATEWAY_SECRET=<与云函数一致>
WEB_ADMIN_PHONES=<馆长/总监 11 位手机号，逗号分隔>
WEB_MANAGER_PHONES=<经理 11 位手机号，逗号分隔（网页端解耦为经理，不改小程序 users 文档）>
WEB_AUTH_PEPPER=<32 字节随机串，设定后不可更换>
PORT=4178
ASSESSMENT_CONSOLE_INCLUDE_TEST_DATA=false
```

移除 v1 遗留：`ASSESSMENT_CONSOLE_TOKEN`、`ASSESSMENT_CONSOLE_OPENID`、`ASSESSMENT_CONSOLE_ACTOR_LABEL`。
`chmod 600 /etc/coachmate-assessment-console.env && chown root:root ...`

## 3. 上传并安装

```bash
# OrcaTerm 上传到 /root/ 后校验
sha256sum -c coachmate-console-v2-<sha>.tar.gz.sha256
sudo bash /opt/coachmate-assessment-console/deploy/deploy-v2.sh coachmate-console-v2-<sha>.tar.gz
```

## 4. 线上 8 项冒烟

1. `GET /assessment/` 200，登录页无外部 CDN 请求（DevTools Network 只应有本域请求）
2. `GET /assessment/api/auth/me` → `authenticated:false`
3. 未登录访问 `/api/hub/overview`、`/api/hub/admin/coaches`、`/api/assessment/bootstrap` → 401
4. 馆长手机号 + 后 6 位登录 → 看到 4 个模块与全馆数据
5. 教练手机号 + 后 6 位登录 → 无「教练团队」，`/api/hub/admin/coaches` 返回 403，批次内只看本人学员
6. 馆长改密后旧密码失效、新密码生效
7. 新建批次默认 9 项、无 50 米跑，肩柔度只能选优/中/差
8. `journalctl -u coachmate-assessment-console -n 20` 无报错，未写入测试脏数据

## 5. 回滚

```bash
sudo bash /opt/coachmate-assessment-console/deploy/rollback-v2.sh <备份时间戳>
```

## 6. 可选：新增 /console/ 总入口

`/etc/nginx/conf.d/cqbuddy.conf` 增加 `location ^~ /console/ { proxy_pass http://127.0.0.1:4178/; ... }`，
`nginx -t && systemctl reload nginx`，保留 `/assessment/` 原样。

## 已知风险（上线前确认）

- 云函数逻辑只在内存假 DB 中验证过，真实 CloudBase 语义需在灰度批次上确认一次（登录→建批次→录入→批量上传）。
- `users.phone` 必须为 11 位手机号，否则该员工无法登录。
- v1 登录码入口已移除，上线即失效，需提前通知馆内。

## 业绩看板与社媒管理版本部署补充

本节用于包含四端业绩资源的本地包。以下服务器命令由获授权的运维在变更窗口执行。本地交付只构建包、计算 SHA-256 和运行合成数据测试。

### 本地包和 OrcaTerm

1. 在 `apps/assessment-console` 运行 `bash deploy/build-release.sh`。本地输出目录为 worktree 内的 `.local-tmp/assessment-release/`，含 `coachmate-console-v2-<sha>-performance-local.tar.gz` 和同名 `.sha256`。名称中的 Git SHA 标识工作区基线，本次变更由包的 SHA-256 标识。
2. 使用 OrcaTerm 的文件上传功能，只上传该包和校验文件到目标服务器 `/root/`。在 OrcaTerm 打开 SSH 会话后执行 `cd /root` 和 `sha256sum -c "<包名>.sha256"`。先列包内容，核对 `performance/` 四端页面、`gateway/`、`deploy/` 和 `dist-web/`。可用 `tar -xzf "<包名>" deploy/deploy-v2.sh deploy/rollback-v2.sh` 取出安装和回滚脚本。
3. 停止相关账号写入后，按下方顺序准备数据库权限、员工账号和 CVM 服务。CloudBase 网关从包内 `gateway/` 部署，项目环境标识和部署配置由运维现有受控配置提供。网关测评同步依赖同步打包，不使用外盘预览目录。

### 上游数据库与权限

- 在隔离预发布数据库核对五张表和字段类型。脚本针对 `public.wecom_deals`、`public.staff`、`public.targets`、`public.worklogs`、`public.wecom_sync_meta`。保存旧版权限及依赖清单，然后用迁移属主和 `psql -v ON_ERROR_STOP=1 -f deploy/performance-upstream.sql` 应用。脚本收回匿名及普通身份访问源表、列、依赖视图和可识别的旧查询函数的授权，并分别授予两个专用角色各自的 RPC。
- 在受控 SQL 会话维护 `assessment_private.staff_scope`、`annual_targets`、`annual_personal_targets` 和 `workload_metrics`。经理范围默认关闭，需录入经批准的 staff ID。两种口径的年度目标分别录入，缺项时页面显示待配置。**本次升级已修复「业绩看板员工姓名不见」的问题**：移除了 `staff_scope.display_label` 的旧代号强制约束，并在 `assessment_private.snapshot` 中直接输出 `public.staff.name` 真实员工姓名，**上线时务必重新执行 `psql -v ON_ERROR_STOP=1 -f deploy/performance-upstream.sql` 使真实姓名生效**。实际业务数据从五张表读出。
- 用仅含专用数据库角色的两枚独立短期 JWT 分别绑定总监和经理 RPC，配置轮换。通过既有密钥注入机制为服务进程设置 `PERFORMANCE_UPSTREAM_BASE`（HTTPS 项目根地址）、`PERFORMANCE_UPSTREAM_API_KEY`（API 网关 key）、`PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN`、`PERFORMANCE_UPSTREAM_MANAGER_TOKEN`，以及可选的 `PERFORMANCE_UPSTREAM_TIMEOUT_MS`。禁止把高权限 service role JWT 用作读取角色。
- 使用匿名公开 key 和普通认证身份验证五张源表、旧视图、间接查询函数和两个新 RPC 均拒绝访问。验证两枚专用 JWT 互不可调用对方 RPC。把预发布确认过的授权矩阵和检查结果留在受控变更记录，避免保存响应明细。只有验证通过后才开放公网 HTTPS 路由。
- 归档曾经拥有匿名可读权限的入口并检查数据消费者。静态或动态旧 RPC 的间接调用及额外暴露 schema 需要逐个验证，尤其是旧页面或同步集成依赖的授权。服务端超时、签名过期、权限或数据格式异常会显示读取失败。超出 8 MiB 的快照被拒绝。

### 经理账号配置（支持与微信小程序解耦）

1. **环境变量解耦（推荐首选，零写库）**：
   - 在 `/etc/coachmate-assessment-console.env` 中配置：
     - `WEB_ADMIN_PHONES=<总监/馆长 11 位手机号，逗号分隔>`
     - `WEB_MANAGER_PHONES=<经理 11 位手机号，逗号分隔>`
   - 网页端角色判定优先级：
     1. 命中 `WEB_ADMIN_PHONES` → `admin`（总监口径）；
     2. 否则若命中 `WEB_MANAGER_PHONES` 或 `web_console_auth.webRole === 'manager'` 或 `users.role === 'manager'` → `manager`（经理口径，**即使 CloudBase `users` 文档里 `isAdmin === true` 也不提升为 `admin`**，无需修改经理在微信小程序的 `users` 文档）；
     3. 否则按原逻辑：`users.isAdmin === true || users.role === 'admin'` → `admin`，其余 → `coach`。
2. **清单工具配置（可选写库解耦 / 新建经理）**：
   - 运维用受控清单填写 `operation`、`id`、`phone`，仅 `create` 增加 `name`：
     - `preserve-admin`：校验总监/馆长账号；
     - `set-web-role`（**推荐解耦模式**）：仅写入 `web_console_auth.webRole = 'manager'`，**绝不修改 `users` 文档**，完整保护微信小程序原有教练/馆长身份；
     - `convert`：将已有教练文档转为 `manager` 并写入 `webRole = 'manager'`；
     - `create`：独立新建 `role: 'manager'` 员工文档（当同一手机号在 `users` 集合中仅有 `role: 'parent'` 家长文档时，允许独立新建 `manager` 员工文档，不冲突且不影响家长小程序登录）。
   - 先离线校验：`node deploy/configure-managers.mjs --check < "$MANAGER_MANIFEST"`；
   - 备份目标账号与认证记录并停止其他账号写入后执行：`node deploy/configure-managers.mjs --apply < "$MANAGER_MANIFEST"`。工具仅输出计数，支持幂等重放且不重置已改过的自定义密码。
3. **本次必须同步部署的三处（缺一不可）**：
   - **第一步：重跑上游 SQL（恢复业绩看板真实员工姓名）**：在业绩库执行 `psql -v ON_ERROR_STOP=1 -f deploy/performance-upstream.sql`，移除旧 `staff_scope` 代号约束并刷新 `assessment_private.snapshot`，使员工榜与明细直接展示 `public.staff.name` 真实姓名。
   - **第二步：部署 `assessmentWeb` 云函数**（包内 `gateway/`）：本次更新了网关双重 RBAC，放开 `manager` 访问全馆体测/学员/教练团队动作，并在 `auth.getSessionState` / `coaches.summary` 中透传 `webRole`。部署后确认云函数环境变量 `ASSESSMENT_GATEWAY_SECRET` 仍在。
   - **第三步：更新 CVM 环境变量与新包**：在 `/etc/coachmate-assessment-console.env` 务必同时配置 `WEB_ADMIN_PHONES`（仅总监手机号）与 `WEB_MANAGER_PHONES`（两位经理手机号，防止小程序中 `isAdmin: true` 导致经理串看总监看板），再执行 `sudo bash /root/deploy/deploy-v2.sh "<包名>"` 并记录备份时间戳。Nginx 原 `/assessment/` 反代保留尾部斜杠与 HTTPS 头。

### 三账号验收（双端界面改版 + 经理权限放开 + 隔离护栏）

| 验证账号 | 操作与期望 |
| --- | --- |
| admin（总监） | 登录后默认直达全宽全高 `业绩看板`（桌面 `boss.html`、手机 `boss-m.html`），左侧菜单默认隐藏，移至左边缘或点左上角图标呼出浮层抽屉，图钉可固定/取消固定。一级菜单顺序为 `业绩看板 → 社媒管理 → 体测总览 → 体测中心 → 学员名册 → 教练团队`。12 月单部门 140% 档位为 160020；经理版 `boss-mgr/*` 直链返回 403。 |
| manager（经理） | 公网 HTTPS 首登强制改密后默认直达全宽全高 `业绩看板`（桌面 `boss-mgr/boss.html`、手机 `boss-mgr/index.html`，130% 档位 160030）。可正常访问全部 6 项菜单及体测总览、体测中心、学员名册、教练团队业务接口（200）；但直链总监版 `boss.html` / `boss-m.html` 返回 403，且在教练团队中**禁止重置、停用或修改馆长（总监）账号**（返回 403）。 |
| coach（教练） | 默认进入 `体测总览`，仅见 `体测总览 / 体测中心 / 学员名册` 3 项，维持本人学员行级隔离。不可见也不可直达 `业绩看板 / 社媒管理 / 教练团队`，对应页面、快照、四端静态资源与教练团队接口均返回 403。 |

用 admin 与 manager 分别从菜单进入社媒管理。用合成测试链接检查刷新、切换账号、替换、清除、拒绝额外参数或其他地址。探测只请求无参数的本机根路径，超时、CORS 和浏览器本地网络权限可能使状态为未知，已保存的有效地址仍能手动打开。新标签的首个目的地固定本机地址，需一并验收本机工具自身没有对外重定向。浏览器存储按登录账号隔离，浏览器配置文件的操作系统访问权限仍是本地存储边界。

### 回滚

1. **CVM 回滚**：用 OrcaTerm 执行 `sudo bash /root/deploy/rollback-v2.sh "<备份时间戳>"`，并恢复变更前的 `/etc/coachmate-assessment-console.env`（移除或回退 `WEB_MANAGER_PHONES`）后重启 `coachmate-assessment-console` 服务；同时同步回退 CloudBase `assessmentWeb` 云函数到上一版网关包。
2. **业绩上游紧急关停**：如需立即关闭业绩读取，用 `psql -v ON_ERROR_STOP=1 -f deploy/performance-upstream-disable.sql` 撤销两个专用读取角色的执行权，并吊销两枚 JWT。保留源表匿名访问封锁。审批后才能从变更前的 ACL 快照逐项恢复特定受控消费者权限。
3. **账号与认证回退**：由运维从受控备份恢复具体 `users` 及 `web_console_auth` 记录（含 `webRole`）。旧凭证版本需继续失效，回退后再次递增 `tokenVersion` 强制重登。用 admin、manager、coach 检查回滚后的页面与会话权限。
