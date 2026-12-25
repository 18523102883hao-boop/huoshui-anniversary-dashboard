# 营销增长中心（S7）P1 首版交付说明

> 日期：2026-12-23 ｜ 实现范围：经营中枢 `/marketing`「营销增长」P1 首版（隔离工作树本地提交，未 push / 未建 PR / 未部署 / 未改生产配置或线上库 / 未接付费 API / 未自动抓取或发布 / 未触碰真实客户数据）。
> 依据：`~/.orca/bots/hermes/deliverables/营销增长中心-验证与接入方案-20261223.md`（第四、五章）与 `圆桌会方案-20261222.md`（第八、九、十章、补充消息第五/六节）。

## 1. 分支与提交

- 分支：`18523102883hao-boop/pickerel`（隔离工作树 `workspaces/anniversary-dashboard/pickerel`；基线由过期的本地 `main` 对齐到 `origin/main` `f8eeb27`，因该基线才包含 `operations-console`）。
- 提交：本分支最新本地提交（`git log -1` 可查）。
- 未 push、未建 PR、未部署、未改线上库；未触碰 kelpfish 的未跟踪文件与 `fix/wecom-oauth-state` 分支。

## 2. 变更摘要

| 模块 | 文件 | 说明 |
|---|---|---|
| RBAC | `src/rbac-core.mjs` | 新增 `marketing` 角色解析（白名单 `WEB_MARKETING_PHONES` / `webRole=marketing` / `user.role=marketing`，管理员>经理>市场部>教练优先级）；`manager` 部门解析 `WEB_MANAGER_DEPARTMENTS`（`<手机号>=huiji|yongxun|general`，支持 `会籍/泳训/通用` 别名，未配置默认 `general`）；`canUseMarketingCenter`/`canEditMarketingLibrary`/`canAccessSocialMediaConsole`；`marketing` 与经理同样强制首次改密；`marketing` 不在 `canUseBusinessModules` / `canUsePerformanceBoard` 中（学员/体测/教练/业绩/原任务接口全部 403） |
| 会话 | `src/server-core.mjs` | 会话令牌支持 `marketing` 角色（实际权限仍以服务端实时会话状态重新解析为准） |
| 营销核心 | `src/marketing-core.mjs` | 低粉高赞硬门禁、粉丝/点赞解析、9→8→3 批量筛选模拟、六维评分（默认 25/25/20/15/10/5，标注「圆桌权重·待与原ICE口径对齐」）、评分配置校验、各资源表单校验、行级切片、CSV/JSON 导出与 CSV 注入防护 |
| 种子与数据层 | `src/marketing-seed.mjs`、`src/marketing-store.mjs` | 8 类表结构：`marketing_topics/benchmarks/templates/tasks/comments/channels/knowledge/scoring_config`（进程内实现，后续可替换为 Supabase/CloudBase）；初始种子：四赛道关键词/痛点/卖点、28 度产品/课程/水质/师资/常见问题/合规词（10 条知识）、抖音口播/分镜/小红书图文/朋友圈模板（4 套）、渠道码 `DY-HJ01/XHS-ET01/PYQ-01/DT-01/ZJS-01/GZH-01`、评分权重默认值、3 条合成演示选题、2 个合成对标、2 条演示宣传任务 |
| HTTP API | `src/http-app.mjs` | 新增 `/api/marketing/*` 全套读写接口 + 导出；`/marketing` 受保护外壳（admin/manager/marketing）；`/social-media` 放行 marketing（详见第 4 节）；本地挂载路径兼容 `/assessment/marketing` |
| 启动配置 | `server.mjs` | 读取 `WEB_MARKETING_PHONES`、`WEB_MANAGER_DEPARTMENTS` 环境变量；启动日志仅记录数量/条数 |
| 任务盯办复用 | `src/tasks-core.mjs` | `TASK_SOURCE_TYPES` 增加 `marketing`；宣传任务状态机 `draft/open/pending_review/done/canceled/discarded`、经理提交（成果说明+凭据 2–500 字）、总监验收（退回必填原因 2–500 字）沿用任务盯办校验函数 |
| 前端 | `web/src/pages/MarketingPage.tsx`、`web/src/styles/marketing.css`、`web/src/App.tsx`、`web/src/components/AppLayout.tsx`、`web/src/lib/api.ts`、`web/src/lib/types.ts`、`web/src/components/ChangePasswordModal.tsx` | 新菜单/路由 `/marketing`「营销增长」（6 Tab：工作台/选题库/对标账号/内容模板/宣传任务/业务知识）；双端响应式浅色 Apple 风格；快速录入（来源链接/粉丝/点赞/发布日期/证据备注，采集人/时点自动注入）；六维评分可选；点评串；宣传任务全流程；麦田发布入口；总监配置权重/阈值/渠道码；类型定义与 API 客户端 |
| 本地预览 | `scripts/mock-server.mjs`、`scripts/split-local.mjs`、`test/support/demo-seed.mjs`、`test/support/memory-store.mjs` | 合成市场部账号 `13800000006`（初始密码后 6 位，首次登录强制改密）；合成经理部门映射 `13800000004=huiji`（周经理）、`13800000005=yongxun`（钱经理）；内存存储支持 marketing 登录 |
| 测试 | `test/marketing.test.mjs` | 新增 14 项单元/API/RBAC/门禁/导出测试（含 9→8→3、缺粉丝待核、约数待核、跨部门与教练 403、营销可编辑、经理本部门点评、经理提交→总监验收、阈值可配、强制改密） |
| 数据库草案 | `sql/20261223_marketing_pilot_schema.sql` | 与 4.4 对应的表结构/约束/RLS 默认 deny 草案（**未执行**；已在 P2 升级为 `marketing_private` + `marketing_bff` RPC 完整迁移草案，见 `docs/S7-MARKETING-LAUNCH.md`） |
| e2e 期望 | `e2e/admin.spec.ts`、`e2e/mobile.spec.ts`、`e2e/performance.spec.ts` | 一级菜单顺序加入「营销增长」、教练侧菜单断言加入营销增长（未运行完整 Playwright e2e 套件） |

## 3. 权限与门禁口径（与方案 4.3 / 4.4 对齐）

- 角色矩阵：
  - `admin`：全量查看/编辑/验收/配置评分阈值权重与渠道码/导出。
  - `manager`：仅本部门（`huiji`/`yongxun`）+ `general` 的选题/对标/模板/知识/宣传任务；可对可见对象点评（点评部门由服务端注入本部门）；不可编辑公共库、不可新建任务、不可验收；可对可见的 `open` 宣传任务提交验收；导出仅含本部门+通用；跨部门写与点评 403；`/marketing` 可访问。
  - `marketing`（市场部同事）：可访问 `/marketing`，可编辑/新建选题、对标、模板、知识、宣传任务并点评；不可访问业绩明细、学员、教练、体测、原 `/tasks`、`/tv-control`、`/manager-reports`（全部 403）；不可修改评分阈值/权重/渠道码（403）；不可代替经理提交或总监验收（403）；首次登录强制改密。
  - `coach`：`/marketing`、`/social-media` 与全部 `/api/marketing/*` 及受保护管理接口 403；原有教练业务模块（体测总览/中心/学员名册）行为不变。
- 行级切片全部在服务端完成（`sliceMarketingItems` / 服务端任务与点评过滤），前端仅体验层筛选；导出同样按角色切片。
- 低粉高赞硬门禁：
  - 仅精确非负整数粉丝才算 `fans_status=verified`；缺失/约数/区间/万/千/万+（如 `约1.5万`、`1.2w`、`3000-5000`）一律 `pending_verify`，**永不判低粉高赞**；缺粉丝数界面显示「优秀内容候选·粉丝待核」。
  - 默认阈值：粉丝 `< 10000`（优先 `< 3000`）、点赞 `≥ 500`、发布近 `30` 天；粉丝 `≥ 10000`、点赞不足、超出 30 天 → `not_qualified`；缺发布日期/点赞 → 待核。
  - 零粉：按绝对点赞门槛入选，`low_fan_ratio=null`（不做除法），标注「零粉 · 按点赞门槛入选」。
  - 证据字段：`source_url`（有计数或采集/对标来源时必填）、`captured_by`/`captured_by_name`（服务端由登录身份注入，忽略伪造字段）、`captured_at`（默认当前时间）、`evidence_note`。
  - 去重：同平台 + 平台作品 ID（`platform_item_id`）唯一；重复录入更新最新计数并把旧计数压入 `count_history`（最多保留 20 条）。
  - 六维评分：可复制性 25 / 28度业务关联度 25 / 潜在获客价值 20 / 内容表现 15 / 制作便利性 10 / 时效性 5，合计 100；`weightLabel` 默认「圆桌权重·待与原ICE口径对齐」，总监可配置（合计≠100 拒绝）。
- 宣传任务：`draft/open/pending_review/done/canceled/discarded`；支持 `topic_id/template_id/department/channel_code/due_date`；市场部/总监建单与草稿下发；经理仅本部门+通用可见并可提交验收；总监验收通过→`done`、退回→`open`（原因为空 400）；总监可直接关闭/重开；导出按部门切片。

## 4. 与方案 4.3 权限矩阵的不一致说明（经任务授权）

- 方案 4.3 写「market 查看业绩/社媒/任务盯办原页面：❌ 403」；本次按任务要求为**营销闭环发布**放行 `marketing` 访问 `/social-media`（麦田发布台）：桌面端仍保留本机 `127.0.0.1:8787` iframe、手机端仍显示「请在电脑端 Chrome 查看」引导卡；CSP 仅 `/social-media` 放宽 `127.0.0.1:8787` 的 `connect-src/frame-src` 与 `Permissions-Policy`。`marketing` 访问 `/performance`、`/tasks`、`/tv-control`、`/manager-reports`、`/overview`、`/students`、`/coaches` 及对应 API 仍全部 403。
- `/social-media` 导航文案保留「社媒管理」（避免破坏既有 e2e 文案断言），营销中心工作台提供「打开麦田发布台」子入口直达 `/assessment/social-media`。

## 5. 测试与验证

- 基线（改动前）`npm test`：**134 tests / 134 pass / 0 fail**。
- 本次 `npm test`（含 `pretest` 重新 `vite build`）：**148 tests / 148 pass / 0 fail**（新增 `test/marketing.test.mjs` 14 项；原有 auth-core / server / tasks / wecom-sso / manager-reports / tv / advisor 等全部不回归）。
- `npm run typecheck`：通过（0 error）。
- 隔离预览 UI 冒烟（`node scripts/mock-server.mjs` + Playwright Chromium，桌面 1440×960、手机 390×844）：
  - 市场部同事首次登录弹出强制改密 → 改密后进入 `/assessment/marketing`；6 个 Tab 渲染正常（选题 3 / 对标 2 / 模板 4 / 任务 2 / 知识 10）；工作台 KPI 与门禁说明正常；桌面控制台 0 error。
  - 通过 UI 新建缺粉丝选题 → 列表显示「优秀内容候选·粉丝待核」，采集人为当前市场部账号；通过 UI 新建宣传任务草稿成功。
  - 泳训经理（手机端）仅看到泳训+通用选题、看不到会籍选题；可点评本部门选题且点评成功；页面无横向溢出；`/social-media` 手机端显示电脑端引导卡。
- 未运行完整 `npm run test:e2e`（Playwright 全量套件需配合既有启动/数据夹具，本轮仅更新菜单期望并做上述隔离冒烟）。

## 6. 隔离预览与本地启动

```bash
cd operations-console
npm ci
npm run build:web
node scripts/mock-server.mjs 45882      # 绑定 127.0.0.1，纯合成数据，不连线上
# 打开 http://127.0.0.1:45882/assessment/
```

合成账号（全部虚构手机号 `138000000xx`，初始密码为手机号后 6 位；经理/市场部首次登录须改密）：

| 角色 | 手机号 | 初始密码 | 说明 |
|---|---|---|---|
| 总监 admin | 13800000000 | 000000 | 杨馆长，全量 / 配置权重与渠道码 / 验收 |
| 会籍经理 manager | 13800000004 | 000004 | 周经理，合成映射 `=huiji` |
| 泳训经理 manager | 13800000005 | 000005 | 钱经理，合成映射 `=yongxun` |
| 市场部同事 marketing | 13800000006 | 000006 | 市场部示例，可编辑营销公共库 |
| 教练 coach | 13800000001 | 000001 | 陈教练，营销页与营销接口 403 |

生产/部署环境变量（仅配置名称，不含真实值；真实人员映射放在部署私有环境，不入库代码）：
- `WEB_MARKETING_PHONES`：逗号分隔的市场部同事手机号白名单；也可在 `web_console_auth.webRole` 写 `marketing`。
- `WEB_MANAGER_DEPARTMENTS`：`<经理手机号>=huiji,<经理手机号>=yongxun`（支持 `会籍/泳训/通用` 别名；未配置默认 `general`）。

## 7. 已知缺口与下一步

1. **数据持久化（已在 P2 上线准备中完成，见 `docs/S7-MARKETING-LAUNCH.md`）**：P1 数据层原为进程内 store；现新增 Supabase/PostgREST 最小权限 RPC 适配器 `src/marketing-postgrest-store.mjs`（`MARKETING_STORE_MODE=postgrest` + `MARKETING_UPSTREAM_TOKEN`，9 个 `marketing_*` RPC，`marketing_private` schema + `marketing_bff` 角色，RLS 默认 deny），并将 `sql/20261223_marketing_pilot_schema.sql` 升级为可执行迁移草案（**仍未执行**，回滚见 `deploy/marketing-rollback.sql`）。未配置令牌时默认保持隔离预览用的内存 store；`postgrest` 模式缺配置时失败关闭（营销接口 503）。
2. **宣传任务与原任务盯办上游未合并**：营销任务复用同一状态机与校验规则并写 `source_type='marketing'`，但存放在营销中心独立集合，原 `/tasks` 页面暂不混排；二期可接入 Supabase 任务 RPC 或聚合视图。
3. **ICE 原始口径缺失**：六维权重目前为圆桌权重并明确标注「圆桌权重·待与原ICE口径对齐」，待浩哥提供原内容运营秘书 ICE 文件后只改配置/权重映射。
4. **渠道码与 CRM/Sales28 回流**：首版仅建渠道码字典与部门字段预留，未改 CRM pilot / Sales28 / 经理日报；二期做来源与业绩归属分别记录的回流复盘。
5. **数据源**：未接任何付费 API、未自动抓取/发布；P2 待抖音 CLI 续期后做收藏夹只读探针，再按方案评估 TrendRadar/RedFox/Meabot。
6. **导出**：各 Tab 支持 CSV/JSON；`全部导出` 仅 JSON（CSV 需按资源分别导出）；超过当前进程内数据量级后需分页/异步导出。
7. **完整 e2e**：未运行既有全量 Playwright 套件；e2e 菜单期望已同步更新，下一步在固定预览端口复跑 `npm run test:e2e` 并补 `/marketing` 角色用例。
