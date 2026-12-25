# 营销增长中心（S7）· 持久化接入与上线准备手册（待审批后执行）

> **状态**：本手册是上线/迁移/回滚预案与交付说明，**尚未对生产库、生产配置、Nginx 或发布通道做任何操作**；未 push / 未建 PR / 未部署 / 未改线上数据；未触碰真实客户数据或密钥。
> **适用变更**：`operations-console` 营销增长中心（`/marketing`、`/api/marketing/*`）真实持久化适配器、`sql/20261223_marketing_pilot_schema.sql` 迁移草案（`marketing_private` schema + `marketing_bff` 最小权限 RPC）、路由与上线准备。
> **不涉及**：业绩看板、任务盯办、经理日报、电视大屏、企微报单、体测 CoachMate；不修改任何既有 `assessment_*` 表 / RPC / 角色 / 授权。

---

## 0. 分支、提交与改动摘要

- 基线：`18523102883hao-boop/pickerel` @ `ffe8ee9`（S7 P1 首版，148/148 测试通过）。
- 隔离分支：`feat/s7-marketing-persistence`（本地提交，基于 `ffe8ee9`；未 push、未建 PR、未部署）。
- 提交：见 `git log -1`（最终提交信息以本地分支为准）。

| 模块 | 文件 | 说明 |
|---|---|---|
| 真实存储适配器 | `src/marketing-postgrest-store.mjs` | 复用经营仓 Supabase/PostgREST 最小权限 RPC 模式：`MARKETING_UPSTREAM_TOKEN`（JWT `role=marketing_bff`）调用 `/rest/v1/rpc/marketing_*`；不直连任何表端点；覆盖 topics/benchmarks/templates/tasks/comments/channels/knowledge/scoring_config（+ 预留 hotspots）全部读写与 `exportRaw`；首次启动库空自动灌种子（SQL 事务 + advisory lock 幂等），重启不覆盖；上游错误映射为 `StoreError`（409/400/403/502），不泄露上游细节或令牌 |
| 存储装配与失败关闭 | `src/marketing-store.mjs`、`server.mjs` | `MARKETING_STORE_MODE=auto|postgrest|memory`；`postgrest` 缺配置/非法时失败关闭（仅营销接口 503，不影响其他模块），绝不静默回退内存；启动日志仅输出 `marketingStore` 模式与白名单数量，不含令牌/apikey |
| 异步存储调用 | `src/http-app.mjs` | 营销处理器改为 `await` 存储接口（内存 store 同步返回兼容）；bootstrap/overview/export 并行加载并本地回填关联标题，减少 RPC 往返；行级切片、低粉硬门禁、去重计数历史、证据字段注入、经理提交/总监验收状态机仍全部在 BFF 服务端强制执行 |
| 迁移草案（未执行） | `sql/20261223_marketing_pilot_schema.sql` | 升级为可评审/可执行草案：`marketing_private` schema（10 张表：8 类数据 + `marketing_hotspots` + `marketing_meta`）、`marketing_bff` 角色、5 个私有辅助函数 + 9 个 `public.marketing_*` SECURITY DEFINER RPC；全部表 RLS 默认 deny（零 policy）、收回 PUBLIC/anon/authenticated/service_role/marketing_bff 表权限；仅授予 `marketing_bff` 9 个 RPC EXECUTE；含低粉硬门禁/来源链接/平台作品去重/任务举证/评分权重合计=100 等 CHECK 与唯一索引；迁移末尾自检权限矩阵，异常即回滚事务 |
| 回滚脚本 | `deploy/marketing-rollback.sql` | 幂等删除 9 个 RPC、5 个私有函数、10 张表、`marketing_private` schema 与 `marketing_bff` 角色；不触碰 `assessment_*` |
| 路由 | `src/route-owner.mjs` | 统一入口分流将 `/marketing` 与 `/api/marketing/*` 归经营端（4180 edge / 本地拆分）；Nginx 4179 需按第 5 节补 `marketing` token |
| 令牌签发辅助 | `deploy/marketing/mint-marketing-rpc-token.mjs` | 监督用途：仅本机运行，生成 `role=marketing_bff` JWT 并写入 0600 凭据文件（`MARKETING_STORE_MODE=postgrest` + `MARKETING_UPSTREAM_TOKEN`），不打印令牌/JWT Secret；未执行签发 |
| 打包 | `deploy/build-release.sh` | 发布包纳入 `operations-console/sql`，保证迁移/回滚脚本随制品交付 |
| 测试 | `test/marketing-db.mjs`、`test/marketing-store.test.mjs`、`test/marketing-sql.test.mjs`、`test/support/marketing-rpc-double.mjs`、`test/s4-routing.test.mjs` | PGlite 隔离实测（203 项检查）；适配器/BFF/失败关闭/启动装配/令牌脚本单测 8 项；SQL 静态契约 3 项；路由用例补充 |

---

## 1. 持久化架构与开关

- **生产推荐模式**：`MARKETING_STORE_MODE=postgrest` + `MARKETING_UPSTREAM_TOKEN`（`role=marketing_bff`）。
  - BFF 使用与 `performance/tasks/advisor` 相同的 Supabase PostgREST RPC 调用方式：`https://<project>.supabase.co/rest/v1/rpc/<fn>`，携带 `apikey` 与 `Authorization: Bearer <marketing_bff JWT>`。
  - 复用 `PERFORMANCE_UPSTREAM_BASE` / `PERFORMANCE_UPSTREAM_API_KEY`（可用 `MARKETING_UPSTREAM_BASE` / `MARKETING_UPSTREAM_API_KEY` 独立覆盖）；**令牌必须独立**，不得复用 `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` / `MANAGER_TOKEN` / `ADVISOR_BRIDGE_TOKEN`。
  - `marketing_bff` 仅有 9 个 `public.marketing_*` RPC 的 EXECUTE：无表直读/直写、无 `marketing_private` schema USAGE、无私有辅助函数执行权、无任何 `assessment_*` 权限。
- **BFF 服务端仍为权限与门禁第一执行点**：
  - 行级切片（admin/marketing 全量；manager 仅本部门 + general；coach 403）、导出切片；
  - 低粉高赞硬门禁（缺粉丝/约数四舍五入待核、永不判低粉；零粉不除法）；数据库 CHECK 为第二道保险；
  - 证据字段 `captured_by`/`captured_by_name`/`captured_at` 由登录身份注入，忽略客户端伪造；
  - 同平台作品按 `platform_item_id` 去重并保留 `count_history`（最多 20 条）；数据库部分唯一索引为第二道保险；
  - 宣传任务状态机（draft/open/pending_review/done/canceled/discarded）、经理提交举证、总监验收退回必填原因；
  - CSV/JSON 导出与 CSV 公式注入防护不变。
- **模式行为**：

| `MARKETING_STORE_MODE` | 条件 | 行为 | 用途 |
|---|---|---|---|
| 未设置 / `auto` | 未设置 `MARKETING_UPSTREAM_TOKEN` | 进程内 memory（启动日志 `marketingStore:"memory"`） | 本地开发/隔离预览，重启回种子 |
| 未设置 / `auto` | 已设置 `MARKETING_UPSTREAM_TOKEN` | 走 PostgREST；缺 base/apiKey/令牌不合法 → `unavailable`（失败关闭） | 推荐生产配置（显式写 `postgrest` 更清晰） |
| `postgrest` | 配置齐全 | 真实持久化（`marketingStore:"postgrest"`） | 生产 |
| `postgrest` | 任一缺失/非法 | `unavailable`（营销接口 503、`marketing.store_not_ready`）；其他模块正常 | 防止误配置静默丢数据 |
| `memory` | — | 显式内存模式 | 仅隔离预览/演示，**禁止生产长期使用** |

- 种子首灌：PostgREST 模式下首个营销请求触发 `marketing_seed_if_empty(p_seed)`；SQL 在事务内用 `pg_advisory_xact_lock` 串行化，仅当 8 张内容表全空且无 `seed_version` 标记时写入种子与标记；重启/多实例不会重复灌或覆盖用户数据。
- **生产种子去演示数据（2026-12-23 浩哥批准）**：`server.mjs` 在 PostgREST 模式首灌时默认传入 `buildMarketingSeed(..., { includeDemo: false })`，只写入业务知识(10)/内容模板(4)/渠道码(6)/评分配置，不写入合成演示选题/对标/宣传任务/点评；如需演示数据仅在隔离环境显式设置 `MARKETING_SEED_DEMO=1`（内存预览模式仍保留演示数据）。

---

## 2. 数据库迁移草案（未执行，待评审/备份后由 DBA 执行）

### 2.1 迁移内容

- 文件：`operations-console/sql/20261223_marketing_pilot_schema.sql`（单事务、幂等、可重复执行；末尾 `NOTIFY pgrst, 'reload schema'`）。
- 命名与既有体系隔离：
  - schema：`marketing_private`（`REVOKE ALL ON SCHEMA ... FROM PUBLIC, anon, authenticated, service_role`）。
  - 表（10）：`marketing_topics`、`marketing_benchmarks`、`marketing_templates`、`marketing_tasks`（独立营销集合，不写 `assessment_private.tasks`）、`marketing_comments`、`marketing_channels`、`marketing_knowledge`、`marketing_scoring_config`（单行 id=1，迁移内置默认阈值/权重/六维口径）、`marketing_hotspots`（预留）、`marketing_meta`（首灌标记，不经 RPC 暴露）。
  - 对外 RPC（9，`public` schema，`SECURITY DEFINER` + `SET search_path = pg_catalog`）：
    `marketing_list(text)`、`marketing_get(text,text)`、`marketing_find_topic(text,text)`、`marketing_create(text,jsonb)`、`marketing_update(text,text,jsonb)`、`marketing_delete(text,text)`、`marketing_get_scoring_config()`、`marketing_set_scoring_config(jsonb)`、`marketing_seed_if_empty(jsonb)`。
  - 私有辅助（`marketing_private`，无外部 EXECUTE）：`iso_ts`、`resource_table`、`resource_pk`、`resource_columns`、`resource_defaults`；动态 SQL 仅使用内部白名单列名与 `quote_ident`。
  - 角色：`marketing_bff`（`NOLOGIN NOINHERIT`，`GRANT marketing_bff TO authenticator`，`GRANT USAGE ON SCHEMA public`）；仅 9 个 RPC 有 EXECUTE。
- 默认 deny：全部 10 张表 `ENABLE ROW LEVEL SECURITY` 且零 policy、无 `FORCE`；表权限从 `PUBLIC, anon, authenticated, service_role, marketing_bff` 全部收回；迁移内 `DO $verify_marketing_matrix$` 自检（RLS/策略/schema 权限/表权限/函数权限/私有函数权限），任一项不符立即抛错回滚整个事务。
- 数据库第二道保险约束：
  - `marketing_topics_low_fan_requires_verified_fans`：`low_fan_verified = false OR (fans_status = 'verified' AND low_fan_status = 'low_fan_verified')`；
  - `marketing_topics_counts_require_source`：任一计数非空时 `source_url` 必填；
  - `marketing_topics_platform_item_uidx`：`(platform, platform_item_id)` 部分唯一（空 item id 不参与）；
  - `marketing_tasks_pending_review_requires_proof`：`pending_review` 必须带 2–500 字成果说明与凭据；`source_type = 'marketing'`；
  - `marketing_scoring_config_shapes`：阈值/权重对象且六维权重合计 100（±0.01）；
  - 渠道码正则、各字段长度/枚举/JSON 类型 CHECK。
- 注意：迁移不含任何真实手机号/凭证/真实业务数据；`marketing_scoring_config` 初始六维标签为「圆桌权重·待与原ICE口径对齐」，待浩哥提供 ICE 口径后由总监在页面配置（只改配置，不改代码）。

### 2.2 隔离环境实测（已执行，仅本地 PGlite，不连任何线上库）

```sh
cd operations-console
PGLITE_MODULE=/tmp/s4-pglite/node_modules/@electric-sql/pglite/dist/index.js node test/marketing-db.mjs
# 实测输出：ALL PASSED: 203 checks
```

覆盖：迁移两次执行幂等；全部 10 表 RLS 开启/零 policy；anon/authenticated/service_role/assessment_director_reader 对 9 个 RPC 均无 EXECUTE、无 schema USAGE、无表权限；`marketing_bff` 仅 RPC 可执行且直读表被拒；`SET ROLE` 真实切换越权拒绝；低粉硬门禁/缺来源/平台去重/任务举证/来源类型/权重合计/渠道码格式/id 不可篡改等 DB 约束；真实 PostgREST 适配器（真实 `/rest/v1/rpc/*` 请求契约、apikey + Bearer 校验）→ 真实 SQL RPC → 经营 BFF 全链路（低粉门禁、证据注入、去重历史、经理切片与点评、任务提交/退回/验收、评分配置与阈值即时生效、CSV/JSON 导出）；**模拟重启**（新适配器 + 新 BFF 实例共享同一 DB）数据全部恢复、种子不重复、权限不回归；回滚脚本两次执行幂等、`marketing_*` 对象清零且既有 `assessment_*` 对象/匿名既有授权不受影响；回滚后可重新迁移。

### 2.3 生产执行前备份（先做，不可跳过）

1. **数据库备份/快照**（由 DBA/运维在生产 Supabase 执行）：
   ```sql
   -- 迁移前逻辑备份（至少覆盖 public 与 assessment_private 现有定义；示例）
   -- pg_dump "$PROD_DB_URL" --format=custom --file=s7_pre_$(date +%Y%m%d%H%M).dump
   -- 记录迁移前角色/对象确认不存在 marketing_*：
   SELECT to_regnamespace('marketing_private'), to_regrole('marketing_bff');
   SELECT proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND proname LIKE 'marketing\_%';
   -- 确认 Supabase 标准角色存在（迁移前置检查）：
   SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','authenticator');
   ```
2. **应用制品备份**：保存当前 `/opt/coachmate-operations` 运行目录与上一发布制品及校验和；记录当前 `release.json` revision/build。
3. **配置备份**：`/etc/coachmate-operations.env`（600，仅 root 可读，脚本不打印内容）、nginx 配置、systemd 单元；记录当前 `WEB_ADMIN_PHONES`/`WEB_MANAGER_PHONES` 等键存在性（布尔）。
4. **Nginx 配置备份**：`/etc/nginx/conf.d/cqbuddy.conf` → 备份文件 600。

### 2.4 执行迁移

```sh
# 由 DBA 使用具备建 schema/角色/函数权限的迁移账号执行（幂等，可在维护窗口单独执行）
psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/sql/20261223_marketing_pilot_schema.sql
# 或 Supabase SQL Editor 粘贴执行（单事务）
```

迁移后只读验证（期望：10 行 relrowsecurity=true；0 policy；9 个 RPC；权限矩阵全符合）：

```sql
SELECT count(*) FILTER (WHERE c.relrowsecurity) AS rls_on, count(*) AS tables
  FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='marketing_private' AND c.relkind='r';            -- 期望 10 / 10
SELECT count(*) FROM pg_policies WHERE schemaname='marketing_private'; -- 期望 0
SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND p.proname LIKE 'marketing\_%';        -- 期望 9
SELECT has_function_privilege('anon','public.marketing_list(text)','EXECUTE') AS anon_exec,            -- false
       has_function_privilege('authenticated','public.marketing_list(text)','EXECUTE') AS auth_exec,   -- false
       has_function_privilege('marketing_bff','public.marketing_list(text)','EXECUTE') AS bff_exec,    -- true
       has_table_privilege('marketing_bff','marketing_private.marketing_topics','SELECT') AS bff_table; -- false
```

如需撤销迁移：见第 8.3 节（先导出数据）。

---

## 3. 环境变量与凭据注入（真实值由浩哥/运维后补，**不得写入仓库/日志/聊天**）

| 变量 | 必需性 | 说明 | 真实值来源 |
|---|---|---|---|
| `MARKETING_STORE_MODE` | 上线必填 `postgrest` | 见第 1 节模式表；不配置 `auto` 在无令牌时会退回内存，**上线禁止依赖该默认行为** | 运维写入 `/etc/coachmate-operations.env` |
| `MARKETING_UPSTREAM_TOKEN` | 上线必填 | Supabase 兼容 HS256 JWT，`role=marketing_bff`，有效期建议 ≤180 天；仅 BFF 持有 | 用 `deploy/marketing/mint-marketing-rpc-token.mjs` 在受控终端签发（见下） |
| `MARKETING_UPSTREAM_BASE` | 可选 | 默认复用 `PERFORMANCE_UPSTREAM_BASE`；若独立提供须为 `https://<project>.supabase.co` 根地址 | 运维现有值或新增 |
| `MARKETING_UPSTREAM_API_KEY` | 可选 | 默认复用 `PERFORMANCE_UPSTREAM_API_KEY`（Supabase anon/publishable key，仅作请求标识，不是授权凭据） | 运维现有值或新增 |
| `MARKETING_UPSTREAM_TIMEOUT_MS` | 可选 | 默认 8000ms | 运维按需 |
| `WEB_MARKETING_PHONES` | 上线前由浩哥提供 | 市场部同事手机号白名单（英文逗号分隔）；也可在 `web_console_auth.webRole` 写 `marketing`。与 `WEB_ADMIN_PHONES`/`WEB_MANAGER_PHONES` 同时命中时按 admin > manager > marketing > coach 解析 | **待浩哥提供真实名单**，仅写入 root-only 环境文件 |
| `WEB_MANAGER_DEPARTMENTS` | 上线前由浩哥确认 | `<经理手机号>=huiji,<经理手机号>=yongxun`（支持 `会籍/泳训/通用` 别名；未配置默认 `general`）。CRM 试点文档载明傅岩珂=会籍、冯迪=泳训，**真实手机号映射待浩哥/运维确认后注入，不在代码/仓库硬编码** | **待浩哥确认真实映射** |
| `WEB_ADMIN_PHONES` / `WEB_MANAGER_PHONES` | 已有 | 沿用现有配置，不改语义 | 既有 |

凭据注入方式（仅运维可读，不写入命令行参数历史）：

1. 在受控本机运行签发脚本（JWT Secret 经隐藏输入或 `SUPABASE_JWT_SECRET_FILE` 指向 root-only 文件传入；脚本不打印令牌/JWT Secret）：
   ```sh
   node deploy/marketing/mint-marketing-rpc-token.mjs --env-out ~/.config/marketing-bff/marketing.env --days 180
   # 生成文件权限 0600，仅含：
   #   MARKETING_STORE_MODE=postgrest
   #   MARKETING_UPSTREAM_TOKEN=<role=marketing_bff 的 JWT>
   ```
   说明：该令牌与 `PERFORMANCE_UPSTREAM_DIRECTOR_TOKEN` / `MANAGER_TOKEN` / `ADVISOR_BRIDGE_TOKEN` 身份分离；即使泄漏，也只能调用 9 个 `marketing_*` RPC，无法直读任何表或访问 `assessment_*` 数据。
2. 将 `MARKETING_STORE_MODE=postgrest`、`MARKETING_UPSTREAM_TOKEN=...`、浩哥提供的 `WEB_MARKETING_PHONES`/`WEB_MANAGER_DEPARTMENTS` 经 `sudoedit /etc/coachmate-operations.env` 写入（文件 600 root-only）；不要进入 Git、工单、聊天或命令历史。
3. `systemctl restart coachmate-operations.service` 后核对启动日志（只含模式与数量，不含密钥）：
   - `"marketingStore":"postgrest"`、`marketingWhitelist:<N>`、`managerDepartments:<M>`；
   - 若为 `"marketingStore":"unavailable"` 且有 `marketing.store_not_ready`，营销接口返回 503，检查缺失的 `MARKETING_*` 配置（其他模块不受影响）。
4. 令牌轮换/吊销：重新运行签发脚本 → 更新环境文件 → 重启 4179；移除 `MARKETING_UPSTREAM_TOKEN`（保持 `MARKETING_STORE_MODE=postgrest`）即令营销接口立即 503；如需使已签发 JWT 立即失效，需由运维评估 Supabase JWT Secret 轮换或限制令牌有效期（会涉及其他 Supabase 签发令牌，须另行审批）。不要将令牌写入前端（前端永不接触）。

---

## 4. 静态资源构建与本地隔离验证

### 4.1 构建与测试（本机已执行，原始结果）

```sh
cd operations-console
npm ci
npm run build:web        # vite 构建 dist-web（含 /marketing 页面与 marketing.css）
npm run typecheck        # tsc -p web/tsconfig.json：0 error
npm test                 # pretest 重新 build:web；node --test test/*.test.mjs
```

- 基线（改动前，ffe8ee9）：`npm test` **148 tests / 148 pass / 0 fail**。
- 本轮：`npm test` **159 tests / 159 pass / 0 fail**（新增 `test/marketing-store.test.mjs` 8 项、`test/marketing-sql.test.mjs` 3 项；原 148 项全部不回归，含 `s4-routing` 新增 marketing 路径断言）。
- `npm run typecheck`：通过（0 error）。
- PGlite 隔离实测 `test/marketing-db.mjs`：**ALL PASSED: 203 checks**（未纳入 `npm test`，因 PGlite 非项目依赖；命令见 2.2）。
- 隔离预览冒烟（`node scripts/mock-server.mjs 45883`，纯合成内存数据，不连接线上）：
  - 匿名 `/assessment/marketing` 401；合成市场部账号 `13800000006 / 000006` 首次登录强制改密 → 进入 `/assessment/marketing` 200；
  - `/assessment/api/marketing/bootstrap` 200：topics 3 / templates 4 / knowledge 10 / channels 6 / `圆桌权重·待与原ICE口径对齐`；
  - 新建缺粉丝选题 → `pending_verify`，`captured_by=demo_marketing`，显示「优秀内容候选·粉丝待核」；CSV 导出包含该记录与判定；
  - Playwright Chromium（1440×960）登录改密后打开 `/assessment/marketing`：6 个 Tab 文案齐全、种子与权重口径文案显示、页面错误 0。
- 完整 `npm run test:e2e`：**未运行/未得通过数**。本机 45882（其他工作树预览）与 45892（其他 mock 进程）已被占用；改用 `E2E_USE_MOCK_SERVER=1 E2E_PORT=45893 npx playwright test --config e2e/playwright.config.ts --project=desktop e2e/admin.spec.ts` 尝试时进程在 mock-server 模式下挂起（既有套件设计面向隔离 CoachMate 拆分夹具），已中止并清理本次启动的进程（未触碰 45882/45892 既有进程）；e2e 代码除 P1 既有菜单期望外未改动。

### 4.2 发布制品

```sh
npm run package   # = bash deploy/build-release.sh：build:web + release.json + tar.gz + sha256
```
- 制品包含 `server.mjs`、`src`、`dist-web`（含营销页面）、`deploy`（含 `marketing-rollback.sql` 与 `marketing/mint-marketing-rpc-token.mjs`）、`sql`（迁移草案），不含任何密钥/真实手机号。
- 生产沿用既有 `/opt/coachmate-operations-<rev12>` + 软链切换流程（见 `deploy/S4-RELEASE.md` / `deploy/s4-prod/RUNBOOK.md`）；本次未执行打包产物上线。

---

## 5. Nginx / 路由（上线前需审批后修改生产 Nginx）

- 应用内路由已就绪：
  - `src/route-owner.mjs`：`/marketing`、`/marketing/*` 与 `/api/marketing/*` 归经营端（4180 edge 入口与本地拆分共用）；`/api/marketing/*` 仍要求登录 Cookie（匿名 401），`/marketing` 受保护页对未登录 401、教练 403、admin/manager/marketing 200。
  - operations BFF 本身以 `localPublicMount` 同时接受 `/marketing` 与 `/assessment/marketing`。
- **生产 Nginx（`/etc/nginx/conf.d/cqbuddy.conf`，`# BEGIN coachmate-split-routes` 块内 4179 的两条正则）需追加 `marketing` token**：
  - 页面分流：`location ~ ^/assessment/(?:ops-assets|performance|tasks|manager-reports|social-media|report|tv-control|tv)(?:/|$)` → 追加 `marketing`；
  - API 分流：`location ~ ^/assessment/api/(?:performance|tasks|manager-reports|advisor|report|tv|auth/wecom)(?:/|$)` → 追加 `marketing`；
  - `location = /assessment/` 已指向 4179，无需变更；4178 CoachMate 任何 location 不改。
- **注意**：旧 `deploy/s4-prod/deploy-s4-prod.sh` 的 `plan_nginx` 白名单（`page_canonical`/`api_canonical`）**不含 `marketing`**，且脚本内置 S4 基线版本；S7 上线/后续部署需使用更新白名单与基线的发布脚本，或在审批窗口由运维按上条人工 patch Nginx（先备份、`nginx -t`、reload）。不要在已含 `marketing` token 的 Nginx 上直接运行旧 S4 脚本（会因 unexpected token 中止）。
- 上线后公网冒烟（只读，匿名）：
  - `/assessment/marketing` → 401（未登录）；`/assessment/api/marketing/bootstrap` → 401；
  - `/assessment/api/health` → 200；既有 `/assessment/`、`/assessment/performance`、`/assessment/tasks`、`/assessment/manager-reports`、`/assessment/social-media`、`/assessment/tv`、`/assessment/report` 状态码与基线一致；
  - 用真实测试账号登录后 `/assessment/marketing` 200、`/api/marketing/bootstrap` 200 且返回 `marketing`/`admin`/`manager` 对应切片；教练账号 403。

---

## 6. 上线步骤（审批后按序执行；本次均未执行）

1. 浩哥确认第 9 节全部事项（真实手机号名单/经理部门映射、ICE 口径、种子演示数据去留、迁移/发布/回滚窗口）。
2. 按 2.3 完成数据库、应用制品、环境变量、Nginx 四类备份并记录校验和/版本。
3. 按 2.4 执行迁移并跑只读验证查询；权限矩阵任一项不符即停止，不发布应用。
4. 按第 3 节注入环境变量（`MARKETING_STORE_MODE=postgrest`、`MARKETING_UPSTREAM_TOKEN`、`WEB_MARKETING_PHONES`、`WEB_MANAGER_DEPARTMENTS`），先不切应用也可验证营销接口 503/401 安全降级。
5. 构建并校验发布包（`npm ci && npm run typecheck && npm test && npm run package`；核对 `release.json` 与 SHA-256）。
6. 按 5 节补 Nginx `marketing` token（备份 → patch → `nginx -t` → reload）。
7. 切换应用版本（软链 + 重启 4179）；核对启动日志 `marketingStore:"postgrest"`、无 `marketing.store_not_ready`、无令牌明文。
8. 冒烟：公网匿名 401；市场部同事首次登录强制改密并进入 `/assessment/marketing`；新建一条缺粉丝选题 → 待核且采集人为本人；经理仅见本部门+通用并可点评本部门、跨部门 403/接口 403；教练 403；总监配置评分/渠道码；导出 CSV/JSON 按角色切片；重启 4179 后刚建记录仍在、种子不重复。
9. 如发现异常按第 8 节逐级回滚并记录范围与数据保留位置。

---

## 7. 备份点清单

| 对象 | 方式 | 保存 |
|---|---|---|
| 数据库迁移前定义/数据 | DBA `pg_dump` / Supabase 备份 + 迁移前只读查询输出 JSON | 受控保存，600 |
| 上线前应用制品 | `/opt/coachmate-operations-<old>` 原地保留 + 归档 tar.gz + sha256 | 发布包目录 |
| 环境变量文件 | `cp -p /etc/coachmate-operations.env`（600） | 备份目录，不打印内容 |
| Nginx 配置 | `cp -p /etc/nginx/conf.d/cqbuddy.conf`（600） | 备份目录 |
| systemd 单元/基线健康响应 | `systemctl cat`、`/api/health` JSON | 备份目录 |
| 回滚前营销数据 | 迁移/回滚前 `pg_dump -n marketing_private --format=custom`（或总监「全部导出 JSON」） | 受控文件，600 |

---

## 8. 回滚与停用

### 8.1 L1 配置级降级/停用（不动数据库与代码）
- 临时停止营销读写：在 `/etc/coachmate-operations.env` 移除 `MARKETING_UPSTREAM_TOKEN`（保持 `MARKETING_STORE_MODE=postgrest`）→ 重启 4179 → 启动日志 `marketingStore:"unavailable"`、`/api/marketing/*` 返回 503；其他经营模块不受影响；数据库中已持久化数据保留。
- 仅隔离演示需要进程内数据时设 `MARKETING_STORE_MODE=memory`（**不用于生产**，重启回种子且与库中数据脱节）。
- 收口入口：移除 `WEB_MARKETING_PHONES` 中相关手机号（服务端每请求实时解析会话角色 → 原市场部账号降为 coach，`/marketing`、`/api/marketing/*`、`/social-media` 全部 403；如需立即踢下线可同时递增其 `tokenVersion` 或依赖实时角色解析）；移除 Nginx 的 `marketing` token 并 reload → 公网入口 404/不转发（先备份、`nginx -t`）。

### 8.2 L2 应用回滚（不动数据库）
1. 将 `/opt/coachmate-operations` 软链切回上一版本目录（如 P1 `ffe8ee9` 制品），重启 `coachmate-operations.service`。
2. 旧版不读取 `MARKETING_*` 环境变量、不访问 `marketing_*` 表/RPC，营销页回到进程内内存实现；既有 `assessment_*` 功能不受影响。
3. 如 Nginx 已加 `marketing` token，保留不影响旧版（旧版同样服务 `/marketing`），或按备份恢复 Nginx（审批后）。
4. 核对 `/assessment/api/health`、经营首页、业绩/任务/经理日报/电视/报单/社媒/体测原有路由。

### 8.3 L3 数据库回滚（仅在需彻底撤销迁移时；会删除营销数据）
1. 先导出：`pg_dump "$PROD_DB_URL" -n marketing_private --format=custom --file=s7_marketing_export_$(date +%Y%m%d%H%M).dump`（或应用内总监导出全部 JSON）。
2. 执行回退脚本（幂等、单事务）：
   ```sh
   psql "$PROD_DB_URL" -v ON_ERROR_STOP=1 -f operations-console/deploy/marketing-rollback.sql
   ```
   删除 9 个 `public.marketing_*` RPC、5 个 `marketing_private` 辅助函数、10 张 `marketing_private` 表、`marketing_private` schema、`marketing_bff` 角色及 `authenticator` 成员关系；末尾 `NOTIFY pgrst, 'reload schema'`。不触碰 `assessment_*` 任何对象/数据。
3. 回退后验证：`to_regnamespace('marketing_private')`、`to_regrole('marketing_bff')` 为 NULL；`proname LIKE 'marketing\_%'` 0 行；既有 `assessment_*` 表/RPC 与角色授权保持原样（已在 PGlite 隔离实测 `rollback_removes_all_marketing_objects`、`rollback_keeps_existing_assessment_objects`）。
4. 如需重新启用：重跑第 2 节迁移（幂等）并重新配置第 3 节；种子会在库空时重新首灌（历史业务数据以备份恢复为准）。

### 8.4 应急预案
- 迁移中断：脚本单事务，失败自动回滚；修复后重跑幂等迁移。
- 令牌泄漏：移除环境变量并重启（营销接口 503）；评估轮换 Supabase JWT Secret；`marketing_bff` 无表直读/无 `assessment_*` 权限，事故面限于营销数据经 RPC 的读写。
- 上游不可用/超时：适配器返回 502/503，页面可提示重试；不会写入半截数据（单 RPC 原子）。
- PostgREST schema 缓存未刷新：执行 `NOTIFY pgrst, 'reload schema';` 或按既有发布流程重载。

---

## 9. 上线前需浩哥确认/执行的事项

1. **市场部同事手机号名单**：提供真实 `WEB_MARKETING_PHONES`（谁能访问 `/marketing` 并编辑营销公共库/建宣传任务/访问麦田入口）；确认是否同时有账号需要在 `web_console_auth.webRole=marketing` 配置；默认口令与首次改密策略沿用现有规则。
2. **经理部门映射真实值**：确认 `WEB_MANAGER_DEPARTMENTS`（CRM 开试包中傅岩珂=会籍、冯迪=泳训；需提供对应登录手机号，由运维注入环境变量，不入库代码）。
3. **ICE 评分口径**：当前六维权重 25/25/20/15/10/5 标注「圆桌权重·待与原ICE口径对齐」；如提供原内容运营秘书 ICE 文件，由总监在「营销增长 → 权重配置」更新（或另行变更默认配置），无需改代码。
4. **种子演示数据去留**：首次首灌会把 `marketing-seed.mjs` 内置的 3 条合成演示选题、2 个合成对标、2 条演示宣传任务（均标注「合成演示」、example.com）与知识/模板/渠道码一起写入生产库。请确认：保留作为示例、或上线前先在空库删除这些合成演示记录（或另指定生产初始库仅含知识/模板/渠道码/评分配置 —— 需小改种子后重跑测试）。
5. **迁移与发布审批**：确认维护窗口、DBA 执行 `sql/20261223_marketing_pilot_schema.sql` 与备份（第 2.3/2.4 节）、Nginx `marketing` token 补丁（第 5 节）、应用制品发布（第 6 节）及回滚预案（第 8 节）。
6. **凭据注入**：确认由受控终端运行 `deploy/marketing/mint-marketing-rpc-token.mjs` 签发 `role=marketing_bff` 令牌（有效期/轮换周期），并由运维写入 `/etc/coachmate-operations.env`；确认生产 Supabase 是否已有可用的 `PERFORMANCE_UPSTREAM_BASE`/`API_KEY` 可复用。
7. **生产知识库内容核对**：种子中的产品/课程/价格/水质/师资/常见问题/合规词均为「待业务核对」整理稿，上线前请业务确认可对外使用口径。

---

## 10. 未验项与已知限制

- **真实 Supabase/PostgREST 未连接验证**：按约束未触碰生产 Supabase/CloudBase；真实适配器已通过 PGlite（真实 PostgreSQL 引擎执行迁移 SQL/RLS/权限/SET ROLE + 真实配对着 BFF 的 203 项检查）与 RPC 契约替身（159 项自动测试中的 8 项）验证，但未对真实 Supabase 端点、真实 JWT 校验、PostgREST schema cache/网关行为做联调。
- **完整 Playwright e2e**：未运行 `npm run test:e2e` 全量套件（本机 45882/45892 被其他预览占用；既有套件需隔离 CoachMate 夹具；`admin.spec.ts` 在 mock-server 模式下挂起已中止，未获得通过数）；已做隔离预览 HTTP 冒烟 + 单页 Playwright UI 冒烟（见 4.1）与 `npm run package` 制品文件清单核对（`/tmp/mkt-release`，含 `src/marketing-postgrest-store.mjs`、`sql/20261223_marketing_pilot_schema.sql`、`deploy/marketing-rollback.sql`、`deploy/marketing/mint-marketing-rpc-token.mjs`）。
- **真实手机号/人员映射**：`WEB_MARKETING_PHONES`、`WEB_MANAGER_DEPARTMENTS` 真实值未配置（仅合成 `138000000xx` 演示值），待浩哥提供后按第 3 节注入并做真机验收。
- **并发一致性**：同一平台作品并发首次录入时数据库唯一索引兜底返回 409（不会双建）；BFF 去重读改写非事务，正常使用下由唯一索引保护，极端并发下需要前端刷新重试。任务状态流转同样为读-校验-写（与 P1 内存版一致），单实例低并发场景可接受；如需强并发控制可后续改为单 RPC 事务状态机。
- **行级切片位置**：仍由 BFF 服务端按角色切片；`marketing_bff` 令牌可读取营销全量数据（不含任何学员/体测/业绩数据），请按第 3 节最小权限与轮换要求保管。
- **Nginx 旧部署脚本**：旧 `deploy/s4-prod/deploy-s4-prod.sh` 白名单不含 `marketing`，S7 上线需更新发布脚本白名单/基线或由运维人工 patch Nginx（见第 5 节）；本次未修改该生产部署脚本。
- **删除/分页/异步导出**：HTTP API 未开放删除（存储接口保留 `marketing_delete` RPC 供后续管理使用）；导出为全量同步生成，数据量增长后需分页/异步导出。
- **宣传任务未合并原任务盯办**：仍存于 `marketing_tasks` 独立集合（`source_type='marketing'`），未写入 `assessment_private.tasks`，原 `/tasks` 页面不混排；待二期评估上游合并或聚合视图。
- **热点/数据源**：`marketing_hotspots` 仅表与存储预留，未接 TrendRadar/抖音 CLI/RedFox/Meabot 等任何外部数据源或付费 API；未自动抓取/发布。
- **首灌种子判定**：仅当 8 张内容表全空且无 `seed_version` 标记时首灌；若运维在首次启动前手工导入部分数据，则不会自动补种子（如需预置数据请一次性导入完整初始库）。
- **UI 与评分维度**：PG 模式默认六维 `dimensions` 与内存种子一致（含标签与权重）；修改权重后由总监通过评分配置接口保存并即时生效（已验证）。
