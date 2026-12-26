# 经营中枢 S4 · 生产上线与回滚执行手册（OrcaTerm + Supabase 控制台）

> ## 2026-12-22 生产增量归档（执行顺序以本节为准）
>
> 本轮修复并新增以下内容，执行顺序以本节为准：
> 1. **经营首页跳转修复（4179 接管 `/assessment/`）**：`route-owner.mjs` 将 `/`、`/assessment`、`/assessment/` 归经营端 S4；`deploy-s4-prod.sh` 的 nginx 补丁在保留 4178 体测子路径（`/assessment/overview|assessment|students|coaches`、`/assessment/assessment-assets/*`）的前提下，把 `location = /assessment/` 的 `proxy_pass` 从 4178 改为 4179。部署后 `/assessment/` 即 S4 经营首页，`/assessment/performance` 仍是旧看板直达；`/assessment/overview` 等仍归 4178。
> 2. **部署脚本修复**：校验顺序固定为「候选包 SHA-256 → 服务与只读基线（含 4178 静态资产基线）→ 版本/幂等判定 → 备份 → 解包校验 → nginx 补丁 → 切换 → 验证」；任何分支（包括已部署复验）都不跳过包校验；旧版归档改为先写列表文件再 `grep`（修复 `set -o pipefail` 下 `tar | grep -q` 的 SIGPIPE 误报）；其余管道（systemctl/grep、curl/cmp）同步去除。允许部署前基线为 `490a1abd841b...` 或 `75f297c8dd1f...`。
> 3. **Supabase 匿名读取权限收口（先迁移脚本 → 实际同步对账 → 再收权）**：
>    - Supabase SQL Editor 先执行 `db/02-migrate.sql`（幂等重跑，把参谋桥 lease 更新为 150s 以适配真实模型延迟）、`db/06-sync-least-privilege.sql` 和 `db/10-sync-deals-upsert.sql`，核对 `db/03-verify-permissions.sql`（51 行 ok）与 `db/07-verify-sync-grants.sql`（全部 ok=true）。
>    - 本机安装最小权限运行时：调用前需确保 `HOME` 已设为以 `/` 开头的绝对路径（安装器会校验，非绝对路径直接退出 1）；随后执行 `bash install-local-runtime.sh`（按当前用户实际 HOME 解析为绝对路径，更新 `$HOME/.local/share/huoshui-sync/` 与 `$HOME/.local/share/sales28-advisor/`，旧文件自动备份；脚本/launchd/定时任务不依赖 `~` 展开；`plutil` 校验为 fail-closed 硬门禁）。**发版/定时运行前须先在受控环境配置 `WECOM_MANAGER_REPORT_DOC_ID`（经理日报原表定位符；缺省时 `sync_manager_reports.py` 会清晰报错并非零退出）**，并在受控环境提供 `WECOM_WORKLOAD_DOC_ID`。逐单同步另需 `OPERATIONS_RECONCILIATION_CONFIG` 指向私有历史对账文件，并通过 `assessment_sync_deals_upsert` 写入及更新水位。
>    - 实际同步对账（必须在新 RPC 生效后、收权前执行）：使用上述实际绝对路径（`$HOME` 已为绝对路径）/`run_sales28_refresh_and_ingest.py`。带 `--skip-sync` 仅验证后续刷新/ingest 链路，命令示例：`"/Library/Frameworks/Python.framework/Versions/3.13/bin/python3" "$HOME/.local/share/huoshui-sync/run_sales28_refresh_and_ingest.py" --mode daily --days 14 --skip-sync`；**实际同步对账命令不带 `--skip-sync`**，例如 `"/Library/Frameworks/Python.framework/Versions/3.13/bin/python3" "$HOME/.local/share/huoshui-sync/run_sales28_refresh_and_ingest.py" --mode daily --days 14`（周复盘按需改为 `--mode weekly`），确认输出 `manager_sync_status`/`is_green` 正常且 `advisor_brief_ingest` 为 ingested 或 skipped_not_configured；另在具备 `OPERATIONS_SUPABASE_INGESTER_TOKEN`（或 `TASK_INGEST_TOKEN`）的终端执行一次工作量同步预览/实际同步，核对写入条数与回执。
>    - 业务核对通过后执行 `db/08-revoke-anon-public-reads.sql`，再用 `db/09-verify-anon-denied.sql` 核对五张表：`staff`、`targets`、`worklogs`、`wecom_deals`、`wecom_sync_meta`。收口范围是这五张表的 anon SELECT。
> 4. **Sales 28 真实 Orca responder / ADVISOR 配置 / 晨报周报自动写入**：
>    - 运行 `bash deploy-s4-prod.sh` 前先完成上面的 DB 与应用发布；随后生成本机受控配置：`node mint-advisor-bridge-token.mjs --env-out ~/.config/sales28-advisor/advisor.env`（交互输入 Supabase JWT Secret 并隐藏回显；生成 `role=assessment_advisor_bridge` 令牌与 HMAC 密钥，文件 0600，不打印任何值；JWT Secret 也可经 `SUPABASE_JWT_SECRET_FILE` 指向 root-only 文件传入）。
>    - 把该 `advisor.env` 上传到 OrcaTerm（root-only）并执行 `bash configure-advisor-env.sh --from-env-file /root/.../advisor.env`：脚本自动备份 `/etc/coachmate-operations.env`、仅写入 `ADVISOR_BRIDGE_TOKEN`/`ADVISOR_BRIDGE_HMAC_SECRET`、重启 `coachmate-operations.service`、核对 `advisorBridge=true` 且未签名 `bridge/claim` 返回 403；失败自动恢复。
>    - 本机执行 `bash install-local-runtime.sh --load-launchd`：加载 `com.hao.sales28-advisor-bridge`，默认 `--responder orca` 调用本机 Orca 托管 Claude CLI（`-p --bare --tools "" --json-schema`，无工具、无会话落盘、仅发送脱敏事实包，超时默认 120s，本地再次校验快照绑定/证据白名单/禁全绿）。
>    - 现有两项 Orca 自动化（周复盘 `943aac4e-128c-4639-8ae7-c82fb82eaa72`、晨报 `29f0b7b9-bfa0-4e6d-b62a-948a9c4c3b94`）的 precheck 已改为 `run_sales28_refresh_and_ingest.py`（保留原聊天输出，不新增自动化；`run_key` 幂等；未配置 ADVISOR_* 时 ingest 状态为 `skipped_not_configured` 且 precheck 仍返回 0，不阻断简报）。若在其它主机执行，按同样命令用 `orca automations edit <id> --precheck '"/path/to/python3" "/path/to/huoshui-sync/run_sales28_refresh_and_ingest.py" --mode daily' --precheck-timeout 180` 更新（晨报/周复盘分别固定为 `--mode daily` / `--mode weekly`，路径与解释器使用安装步骤解析出的实际绝对路径占位，不得依赖 `~` 展开；执行环境还需具备 `WECOM_MANAGER_REPORT_DOC_ID`）。
>    - 核验：总监在经营首页提问应 `202 → succeeded` 且答复来自真实模型（带需核对警示/证据/预览建议），`/assessment/api/advisor/briefs/latest?kind=morning` 在首份简报写入后返回 `brief` 非空；经理/教练 `/api/advisor/*` 与 `/assessment/manager-reports` 仍 403；`journalctl -u coachmate-operations --since ... -o cat | grep console.started` 仅出现布尔 `advisorUpstream:true, advisorBridge:true`，无明文秘密。
>    - 回滚：`bash configure-advisor-env.sh --remove`（等价 L1，重启 4179 后 `advisorBridge=false`、未签名 bridge 503）并 `launchctl bootout gui/$(id -u)/com.hao.sales28-advisor-bridge`；如需撤销 DB 权限变更按 `08-revoke` 备份/回退策略执行，恢复匿名权限前须先回滚脚本到旧版并评估旧站点依赖。
>
> 下文第 0–9 节的其余内容仍适用；与本节冲突之处以本节为准（特别是 `db/` 文件编号新增 06/07/08/09、部署验证中 `/assessment/` 由 4179 承接并在部署前后分别校验 4178 入口资产与 4179 新入口资产）。

> 适用提交：`huoshui-anniversary-dashboard` `main` 合并提交 `75f297c8dd1fd9f80c26fe25cb9e1bd8f088434a`（PR #3，父提交 `490a1abd841b`）。
> 执行位置：本机无生产直连通道（SSH 22 在建连阶段被关闭；无 psql / supabase CLI / `PROD_DB_URL`），以下命令由浩哥在 **腾讯云 Lighthouse OrcaTerm** 与 **Supabase SQL Editor** 直接执行。
> 安全边界：**不触碰** `tv/`、`report/`、`operations-sync/`、CoachMate 4178 服务本体（`coachmate-assessment-console.service`，仅 nginx 入口根路径改由 4179 S4 首页承接）、既有 Orca 自动化配置本体以外的调度器、45894/45896 预览；未配置 `ADVISOR_*` 时参谋区按设计安全降级；真实 responder / 自动化 ingest 的接通步骤见顶部「2026-12-21 收尾更新」第 4 条（需先完成 ADVISOR 配置）。
> 本手册不包含任何密钥；如后续按审批补 `ADVISOR_*`，请用 `sudoedit /etc/coachmate-operations.env` 录入，勿写入命令行历史/仓库。

## 0. 制品与包信息

| 项目 | 值 |
| --- | --- |
| Git 构建提交 | 以包内 `release-meta.env` 的 `RELEASE_REVISION` 为准（deploy 脚本强制读取并校验，不再硬编码） |
| 应用制品 | `coachmate-operations-<rev12>.tar.gz`（见 `release-meta.env` 的 `RELEASE_ARTIFACT`） |
| 制品 SHA-256 | 见 `release-meta.env` 的 `RELEASE_ARTIFACT_SHA256`（脚本据此校验制品） |
| 入口 HTML `dist-web/index.html` SHA-256（`release.json.build`） | 见 `release-meta.env` 的 `RELEASE_BUILD`（脚本据此校验包内构建） |
| 当前生产基线（4179） | `490a1abd841b7ddb36d0c9d479111a2eaf4092de`（目录 `/opt/coachmate-operations-490a1abd841b`） |
| 4178（CoachMate，未改动） | `4ab997cedeb5e9dc2609cff36d79bc3b483da851`（以部署前基线比对为准） |
| TV4 `tv-app.js` SHA-256（不得变化） | `79fbb154db8eab5e35600eff7fe7a39c9a0a1417d5876850aac26a54ad86cebd` |
| 上线包 | `s4-prod-<rev12>.tar.gz`（含应用制品、`release-meta.env`、部署/回滚脚本、db SQL、本手册、本机历史修复/桥接脚本与 local 运行时；解压后目录内 `MANIFEST.sha256` 可校验全部文件） |

本地已完成（不在生产执行）：`npm ci`、`npm run typecheck`、`npm test`（129/129）、`npm run package`、PGlite 隔离库 `node test/advisor-db.mjs`（61/61）、本手册配套 SQL 在 PGlite 上的包装/迁移两次/备份快照/权限核对/数据导出/回滚/回滚核对演练全部通过。

### 上线前必读（现网分流事实，避免验收误判）

- 现行生产为**双仓分流**：nginx `/etc/nginx/conf.d/cqbuddy.conf` 中 `location = /assessment/` 指向 **4178 CoachMate**（体测端），`/assessment/overview|assessment|students|coaches` 也属 4178；经营端 4179 承接 `/assessment/performance`、`/assessment/tasks`、`/assessment/manager-reports`、`/assessment/tv`、`/assessment/report` 及对应 `/assessment/api/*`。
- 本次合并提交 `75f297c` 的 `route-owner.mjs` 与 `test/s4-routing.test.mjs` **明确保持** `/assessment/` 归体测端（`routeOwner('/assessment/') === 'assessment'`）。因此：
  - **未改动 `/assessment/` 与 4178**；部署后 `/assessment/` 仍返回 4178 的原有页面；
  - 本轮收尾修复后：nginx `location = /assessment/` 指向经营端 4179，S4 经营首页即 **`/assessment/`**；旧版业绩看板直达仍为 `/assessment/performance`；体测/学员/教练子路径（`/assessment/overview|assessment|students|coaches`）继续由 4178 承接。未执行本轮部署前，旧配置仍把 `/assessment/` 指向 4178。
  - `S4-CHECKLIST` 中“总监登录默认落 `/assessment/` 经营首页”与现行双仓分流不一致；若要求 `/assessment/` 直接打开经营首页，需要另行审批修改 nginx 根路由或 CoachMate 4178（本次禁止触碰）。**部署脚本的冒烟以“4178 入口与基线完全一致 + 4179 新路由/新版本生效”为准。**
- 参谋区安全降级（不配置 `ADVISOR_BRIDGE_TOKEN` / `ADVISOR_BRIDGE_HMAC_SECRET`、不启动 Worker / ingest）：
  - `GET /api/advisor/briefs/latest` 可只读调用（依赖既有 `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` 与新迁移 RPC），无简报时返回 `brief:null`，前端显示「本期简报尚未接入」，不展示模拟数据；
  - `/api/advisor/bridge/*` 因未配置 `ADVISOR_BRIDGE_HMAC_SECRET` 返回 503；
  - 页面追问会入队但因无 Worker 而超时，前端保留原问题并可重试；
  - 启动日志应为 `advisorUpstream:true`、`advisorBridge:false`（脚本会自动核对，异常将自动回滚）。

---

## 1. 上传上线包到 OrcaTerm

本地文件路径（本机，使用实际解析出的绝对路径，不依赖 `~` 展开）：
`<本机工作区绝对路径>/operations-console/.release/s4-prod-75f297c8dd1f.tar.gz`
（对应 `.sha256` 同目录；解压产物目录 `s4-prod-75f297c8dd1f/`）

1. 在腾讯云 OrcaTerm 文件管理上传 `s4-prod-75f297c8dd1f.tar.gz` 到 `/root/`（上传后先核对 SHA-256 与本地一致）。
2. 在 OrcaTerm 执行：

```bash
cd /root && tar -xzf s4-prod-75f297c8dd1f.tar.gz && cd s4-prod-75f297c8dd1f
sha256sum -c MANIFEST.sha256
ls -la
```

> 说明：包内已含 `coachmate-operations-75f297c8dd1f.tar.gz`、`deploy-s4-prod.sh`、`verify-s4-session.sh`、`db/*.sql`、本手册。后续所有备份、状态文件都会写在该目录下（持久保留）。
> 若 OrcaTerm 上传大包不便：也可只上传 `coachmate-operations-75f297c8dd1f.tar.gz` 与 `deploy-s4-prod.sh` 到同一目录，脚本默认从自身所在目录找制品并写状态文件。

---

## 2. 只读预检（不修改线上文件/服务）

```bash
cd /root/s4-prod-75f297c8dd1f
bash deploy-s4-prod.sh --preflight-only
```

期望看到 `PREFLIGHT_OK`。预检会核对：软链形态、服务 active、制品 SHA-256（若已上传）、nginx 路由补丁计划（`NGINX_PATCH_PLAN_OK changed=...`，应只给 API 正则补 `advisor`）、环境变量键存在性（只打印布尔）、4178/4179/公网基线、TV4 哈希、当前 4179 版本应为 `490a1abd841b...`。
若任一项中止，先不要继续，把输出发给协调人/运维确认。

---

## 3. 数据库备份（Supabase SQL Editor，必须先做）

打开 Supabase 控制台 → 项目 SQL Editor，整段执行并保存结果：

1. 执行 `db/01-backup-snapshot.sql`（本地路径：`operations-console/.release/s4-prod-75f297c8dd1f/db/01-backup-snapshot.sql`）。
   将查询结果（JSON）保存为受控文件，例如 `s4_pre_backup_<timestamp>.json`。内容包含：
   - `public.assessment_director_task_mutate(text,jsonb)` 当前完整函数定义、属主、ACL；
   - `public` 下全部 `assessment_*` 函数签名/ACL/prosrc md5；
   - `assessment_private` schema、全部表列/约束/索引/RLS/ACL/策略/函数定义；
   - `assessment_*` 角色属性与成员关系；
   - `advisor_*` 新增对象迁移前状态（应全部为 null/false）；
   - `assessment_private.tasks` 的 `source_dedupe_key` 使用计数；
   - 既有 20261221 迁移标记。
2. （可选、推荐）若具备 `pg_dump` 与受控数据库连接串，在运维机另做完整逻辑备份（勿把连接串写入仓库/日志）：

```bash
pg_dump "$PROD_DB_URL" --schema=assessment_private --format=custom \
  --file="s4_pre_assessment_private_$(date -u +%Y%m%dT%H%M%SZ).dump"
```

3. 确认 `01` 结果中 `existing_s4_objects_before_migration` 均为空/false，且 `prior_20261221_migrations_present` 均为 true。

---

## 4. 数据库迁移（幂等、单事务）

在 Supabase SQL Editor 整段粘贴并执行 `db/02-migrate.sql`（源文件 `sql/20261222_advisor_bridge_and_task_idempotency.sql` 的单事务 `BEGIN; ... COMMIT;` 包装版；末尾含 `NOTIFY pgrst, 'reload schema'`）。

或在具备 `psql` 的运维机执行：

```bash
psql "$PROD_DB_URL" -X -v ON_ERROR_STOP=1 -f db/02-migrate.sql
```

- 失败会自动回滚整个事务（无半成品）；修复后可重复执行（脚本幂等）。
- 若此前曾执行过部分/全部迁移，重复执行同样安全。
- 迁移只新增 `assessment_private.advisor_briefs / advisor_jobs / advisor_effect_observations`、`assessment_advisor_bridge` 角色与 8 个 RPC，并以 `CREATE OR REPLACE` 扩展 `assessment_director_task_mutate` 支持 `sourceDedupeKey`（仅 `draft`，旧调用行为不变）。

---

## 5. 权限与 RLS 核对（Supabase SQL Editor，只读）

整段执行 `db/03-verify-permissions.sql`，期望**全部 51 行 `ok = true`**：

- 9 个函数（3 总监 RPC + 5 桥 RPC + 私有维护函数）与 `assessment_director_task_mutate(text,jsonb)` 存在，且 mutate 定义包含 `sourceDedupeKey` / `source_dedupe_key`；
- 三张新增表存在且 `rls_enabled = true`，`advisor_*` 策略数为 0；
- `assessment_director_reader` 可执行 3 个总监 RPC 与 `assessment_director_task_mutate`；`assessment_advisor_bridge` 可执行 5 个桥 RPC；
- 越权 EXECUTE 全部为 false（总监→桥 RPC、桥→总监 RPC、桥→task_mutate、经理/anon/authenticated→相关 RPC）；
- 三张新增表对 anon/authenticated/总监/桥角色均无 SELECT 直读权；
- `assessment_advisor_bridge` 存在、`NOLOGIN`、`NOINHERIT`、是 `authenticator` 的成员。

若出现任何 `ok = false`：**停止上线**，不要部署应用；把失败行发给协调人。由于迁移是单事务，如迁移本身报错则未生效；如已提交但权限异常，按第 8.3 节 L3 回滚。

---

## 6. 应用发布（切换 4179；失败自动恢复）

```bash
cd /root/s4-prod-75f297c8dd1f
bash deploy-s4-prod.sh
```

脚本自动执行（幂等；重复运行已部署状态会走 `S4_ALREADY_DEPLOYED` 复验）：

1. 只读预检与基线采集（4178/4179/公网 `/assessment/api/health`、`/assessment/` 页面哈希、TV4 哈希）；要求当前 4179 为 `490a1abd841b...`。
2. **备份**：在 `s4-backup-<UTC时间戳>/`（权限 700）保存 nginx 配置、`/etc/coachmate-operations.env`（600，仅 root 可读）、systemd 单元、`old-release.json`、基线健康响应、旧版本目录 `/opt/coachmate-operations-490a1abd841b` 的完整归档 `prev-release-root.tar.gz`（含 sha256）；旧版本目录原地保留。
3. 解包新制品到 `/opt/coachmate-operations-75f297c8dd1f`，校验 `release.json` / `index.html` SHA-256 / `route-owner` 含 advisor 路由 / 回滚脚本存在；网关认证模式（检测到 `ASSESSMENT_GATEWAY_BASE`+`SECRET`）跳过 `npm ci`。
4. 生成 nginx 补丁：仅在 `# BEGIN coachmate-split-routes` 块内给 4179 的 API 分流正则补 `advisor`（保留 `manager-reports` 等既有 token），不改 4178 的任何 location。
5. 备份后应用 nginx 配置 → `nginx -t` → reload；原子切换 `/opt/coachmate-operations` 软链；`systemctl restart coachmate-operations.service`。
6. 验证：4179 `/api/health` 返回新 revision/build；`coachmate-operations` 与 `coachmate-assessment-console` 均 active；启动日志无 `upstream_not_ready / console.not_ready / transport_conflict`，`advisorUpstream=true` 且 `advisorBridge=false`（未配置 `ADVISOR_*` 时）；公网 `/assessment/api/health` 与 `/assessment/` 页面哈希与基线一致（4178 未受影响）；入口 JS 与包内一致；TV4 哈希不变；公网只读状态码逐项检查（含 `/assessment/api/advisor/briefs/latest` 匿名 401，证明 nginx 路由与 4179 新代码生效）。
   - **任何一步失败会自动恢复 nginx 配置与旧版软链并重启 4179 回旧版本**；随后打印 `[自动恢复]`。

成功输出：`S4_DEPLOY_SUCCEEDED`（同时写入 `s4-last-deploy.env`，供 L2 回滚使用）。

> 本次**不会**修改 `/etc/coachmate-operations.env`，不会新增 `ADVISOR_*`，不会启动 `advisor-bridge` Worker 或自动化 ingest。若后续经审批需补 `ADVISOR_*`：`sudoedit /etc/coachmate-operations.env` 写入 `ADVISOR_BRIDGE_TOKEN`、`ADVISOR_BRIDGE_HMAC_SECRET` → `systemctl restart coachmate-operations.service` → 核对启动日志 `advisorBridge=true` 且无明文密钥；默认保持未启用。

---

## 7. 上线后只读冒烟与新旧对照

### 7.1 公网匿名冒烟（任意机器，只读）

```bash
bash /root/s4-prod-75f297c8dd1f/deploy-s4-prod.sh --smoke
```

期望输出 `S4_SMOKE_OK`，包含：`/assessment/api/health` 200、`/assessment/` 200、`/assessment/.env` 与 `/.env` 404、`/assessment/performance` `/assessment/tasks` `/assessment/manager-reports` `/assessment/api/manager-reports/overview` `/assessment/api/advisor/*` `/assessment/api/performance/snapshot` `/assessment/api/tv/snapshot` `/assessment/api/report` 匿名 401（或受保护 401）、`/assessment/tv` 与 `/assessment/report` 200、`/console/performance?view=year` 308、TV4 哈希未变。

### 7.2 登录态只读核验（总监 Cookie；可同时给经理 Cookie）

```bash
bash /root/s4-prod-75f297c8dd1f/verify-s4-session.sh
# 按提示隐藏输入总监浏览器 Cookie（ac_session=...）；不会回显/落盘
```

可选经理隔离核验（Cookie 放受控文件）：

```bash
S4_MANAGER_COOKIE_FILE=/root/manager.cookie bash /root/s4-prod-75f297c8dd1f/verify-s4-session.sh
```

脚本只发送 GET：总监 `/api/auth/me` 200、`/api/performance/snapshot` 200、`/api/advisor/briefs/latest` 200 且 `configured=true`（无简报时 `brief=null`，不伪造数据）、`/api/manager-reports/overview` 200、`/api/tasks` 200；经理（如提供）`/api/advisor/briefs/latest` 与 `/api/manager-reports/overview` 403，`/api/tasks`、`/api/performance/snapshot` 200。期望 `S4_SESSION_VERIFY_OK`。

### 7.3 浏览器人工核验（总监 / 经理 / 教练）

1. **总监**：打开 `${ORIGIN}/assessment/` 查看 S4 经营首页（本轮部署后根路径由 4179 承接；刷新应停留在经营首页；点击菜单「经营首页」不再跳业绩看板），确认雷达、五档、全员摘要、今日待办渲染；控制台执行 `window.__S4_AUDIT__`，确认 `balance.moneyOk === true && balance.countOk === true`。
2. **新旧口径对照**：打开 `${ORIGIN}/assessment/performance`（旧版业绩看板），核对总实绩/目标/完成率与经营首页一致（两者同源 `/api/performance/snapshot`）。
3. **参谋区安全降级**：参谋区显示「本期简报尚未接入」（或无模拟数据）；若提交追问，会入队后超时并保留原问题可重试；页面不出现任何模拟简报/模拟答复。
4. **经理**：首页无 `Sales 28 / 经理日报 / 待审草稿箱 / 双部门合计`；直达 `/assessment/manager-reports`、`/assessment/api/advisor/*`、`/assessment/api/manager-reports/overview` 均为 403；`/assessment/api/tasks`、`/assessment/api/performance/snapshot` 正常且为经理口径。
5. **教练**：`/assessment/api/advisor/*`、`/assessment/api/tasks`、`/assessment/api/performance/snapshot` 均 403；体测路径 `/assessment/overview` 等由 4178 正常承接。
6. **保持未触碰确认**：电视控制 `/assessment/tv` 正常、企微报单 `/assessment/report` 正常、45894/45896 预览未受影响。

---

## 8. 回滚（按级别选择；L1 → L2 → L3 递进）

### 8.1 L1 快速降级（不动数据库）

```bash
cd /root/s4-prod-75f297c8dd1f
bash deploy-s4-prod.sh --rollback-l1
```

- 备份 `/etc/coachmate-operations.env` 到 `s4-rollback-l1-<时间戳>/`（600），移除 `ADVISOR_BRIDGE_TOKEN` 与 `ADVISOR_BRIDGE_HMAC_SECRET`，若确有改动则重启 4179；校验 4179 健康与 4178 未受影响。
- 期望 `L1_ROLLBACK_OK`。本次上线默认未配置 `ADVISOR_*`，因此正常情况下应为 `removed=none`（幂等空操作），仅校验服务健康。
- 若本机（非服务器）运行了 Pull Worker，请在 Worker 主机停止它；服务器上未启动 Worker。

### 8.2 L2 应用回滚（不动数据库）

```bash
cd /root/s4-prod-75f297c8dd1f
bash deploy-s4-prod.sh --rollback-l2
```

- 读取 `s4-last-deploy.env`：若本次改过 nginx，先恢复 `cqbuddy.conf.before-s4` 并 `nginx -t` + reload；原子切回 `/opt/coachmate-operations-490a1abd841b`；重启 `coachmate-operations.service`；校验 4179 回到 `490a1abd841b...`、4178/4179 active、公网 health 与基线一致。
- 期望 `S4_ROLLBACK_L2_SUCCEEDED`。数据库迁移保留，旧版应用与迁移完全兼容（旧前端不发 `sourceDedupeKey`；mutate 旧调用行为不变）。

### 8.3 L3 数据库回滚（仅在彻底撤销迁移时；会删除新增三表数据）

**方式 A（推荐，Supabase SQL Editor，无需 psql/连接串）**：依次整段执行并保存结果：

1. `db/03b-export-advisor-data.sql` —— 导出 `advisor_briefs / advisor_jobs / advisor_effect_observations` 全部数据（保存为 `s4_advisor_export_<timestamp>.json`）。
2. `db/04-rollback-l3.sql` —— 单事务删除 8 个新增 RPC、私有维护函数、三张新增表，移除并删除 `assessment_advisor_bridge` 角色，恢复 `assessment_director_task_mutate` 原实现（末尾 `NOTIFY pgrst, 'reload schema'`）。
3. `db/05-verify-rollback.sql` —— 期望全部 16 行 `ok = true`（新增 RPC/表/角色已移除、task mutate 已还原且总监 EXECUTE 授权仍在）。

**方式 B（具备 psql 的运维机一键）**：

```bash
export PROD_DB_URL='<受控连接串>'   # 不要写入仓库/日志/命令行历史
cd /root/s4-prod-75f297c8dd1f
bash deploy-s4-prod.sh --rollback-l3
```

脚本先导出数据到 `s4-advisor-export-<时间戳>.json`（600）并校验为合法 JSON，再执行 `04-rollback-l3.sql`，最后运行 `05-verify-rollback.sql` 并断言全部通过；期望 `S4_ROLLBACK_L3_SUCCEEDED`。
若缺少 `psql` 或未设置 `PROD_DB_URL`，脚本会直接打印方式 A 的 SQL 文件顺序后退出（退出码 2），不会尝试连接。

> 重新上线：重跑 `db/02-migrate.sql` 并重新执行 `bash deploy-s4-prod.sh`（幂等）。

### 8.4 回滚后核对

- L1/L2：`bash deploy-s4-prod.sh --smoke` 应回到部署前状态（advisor 路由匿名 404 或按回滚后的 nginx 配置表现；旧核心路由全部 200/401/308 正常）。
- L3：`db/05-verify-rollback.sql` 全绿；旧版任务/看板/经理日报/电视/报单/体测回归正常。
- 任何回滚后请记录范围、数据保留位置（备份目录 / `s4-advisor-export-*.json`）与重新上线条件。

---

## 9. 备份与回滚点清单

| 对象 | 位置 | 说明 |
| --- | --- | --- |
| 数据库迁移前定义快照 | Supabase SQL Editor 输出 JSON（由 `01-backup-snapshot.sql` 生成） | 受控保存，含 task mutate 原定义/ACL 与 assessment_private 全部定义 |
| 应用旧版本目录 | `/opt/coachmate-operations-490a1abd841b`（原地保留，不删除） | 软链回滚目标 |
| 旧版本归档备份 | `<包目录>/s4-backup-<stamp>/prev-release-root.tar.gz` 及 `.sha256` | 由部署脚本自动生成 |
| nginx 配置备份 | `<包目录>/s4-backup-<stamp>/cqbuddy.conf.before-s4` | 部署脚本自动生成；同时记录 `changed` |
| 环境变量备份 | `<包目录>/s4-backup-<stamp>/coachmate-operations.env.bak`（600） | 仅 root 可读，脚本从不打印内容 |
| 服务定义/基线响应/日志 | `<包目录>/s4-backup-<stamp>/` | `coachmate-operations.service.txt`、`baseline-*.json`、`journal-*.log` 等 |
| 部署状态文件 | `<包目录>/s4-last-deploy.env` | L2 回滚读取 |
| L3 前数据导出 | `s4-advisor-export-<timestamp>.json`（600） | 仅 `--rollback-l3` 或方式 A 生成 |
| L1 环境备份 | `<包目录>/s4-rollback-l1-<timestamp>/coachmate-operations.env.bak`（600） | L1 自动生成 |

### PR5 升级保留原有员工入口

发布前在受控主机保存旧 BFF、抖音桥、AI 桥、日报配置及制品备份，配置文件权限设为 0600。用旧 BFF 副本对照新配置运行只读检查。检查会按链路给出结果，返回非零时暂停升级。

```bash
python3 check-pr5-config.py --previous-bff /private/previous-bff.env \
  --bff /private/candidate-bff.env --douyin /private/candidate-douyin.env \
  --ai-bridge /private/candidate-ai-bridge.env --sync /private/candidate-report-sync.env
```

- 预检用 Node 与 BFF 共用解析器，任一旧或新映射有非法条目、规范化后冲突或漏接续即阻断。抖音保留原 `DOUYIN_ACCOUNT_MAP` 与账户状态目录，在桥端用 `DOUYIN_ALLOWED_SLOTS` 和 `DOUYIN_DEFAULT_SLOT` 显式接续原槽。升级前对照每位员工的已有绑定状态。
- 私有迁移市场日报文档与人员映射到 `WECOM_MARKET_REPORT_DOC_ID`、`MARKET_REPORT_MAP_JSON`，先跑隔离预览。应用升级包 `db/11-manager-report-source-health.sql` 后，验证 writer 可写源级状态、director 可读、经理和匿名均不可读。确认故障、成功零条和恢复都能显示最近成功时间。回填历史窗口用 `--until` 和 `--market-only`，以回执验证幂等；`--skip-market` 仅用于有意暂停该源。
- AI 要求书面上游授权。获批后在 BFF 和桥写相同的令牌、双端设置批准开关，桥显式设置 HTTPS 上游，BFF 使用回环地址。若未获批，员工仍可在错误提示选本地模板生成，外部模型只生成分类通用框架。
- AI 首次拆解与普通重试读取同一模板，主动重做更新原记录。并发首存沿用模板主键约束，历史模板和引用保留，无额外 SQL 清理步骤；启用新行为前先确认接流量的 BFF 均已升级。
- 本检查只核配置文件，运行态还需用授权隔离身份核对桥、旧店员映射、实际读取和持久化。在安装新 BFF 前应用升级包 `db/12-marketing-capture-guard.sql`，确保复采使用原子快照校验。Supabase 生产开关、监视分支/目录及外部监听需要发布所有者独立审计。
- 若接续验收失败，使用本手册 L2 恢复旧 BFF，恢复私有配置、桥与本机日报运行包原版并验证旧入口。两项 SQL 更新向后兼容，不删除已写日报、草稿或状态表。审批前勿操作生产。
