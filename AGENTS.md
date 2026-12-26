# AGENTS.md — 仓库开发与验收规则

## 1. 目录地图

| 路径 | 内容 |
|---|---|
| `index.html` `report.html` `admin.html` `cloud.js` | 周年庆静态大屏（旧站，保留） |
| `operations-console/` | 经营中枢：`src/` 服务端 BFF、`web/src/` 前端、`tv/` 电视大屏、`report/` 企微 H5、`test/` 单测、`e2e/` Playwright、`deploy/` 发布手册、`docs/` 交付说明 |
| `operations-sync/` `scripts/` `sync_workload.py` | 企微智能表格 → Supabase 同步、逐单对账、Sales 28 事实与经理日报刷新 |
| `wecom-verify/` | 企微 OAuth 验收探针与 nginx 片段 |
| `tests/p1/` `scripts/verify-p1.mjs` | P1 历史事故回归 + PUBLIC 仓防泄露扫描与一键验证 |
| `PRODUCT.md` `CONTEXT.md` | 产品边界与业务口径（改业务前先读） |

## 2. 本机实测命令（Node 22+ / Python 3；均在仓库根或 `operations-console/` 执行）

```sh
# 安装与构建（首次或依赖变更时）
cd operations-console && npm ci
npm run build:web

# 经营中枢单测（pretest 自动 build:web）、类型检查
npm test
npm run typecheck

# E2E（隔离 mock-server，纯合成数据，不连线上；以下在 operations-console/ 执行）
E2E_USE_MOCK_SERVER=1 npm run test:e2e       # 全量；跨仓 CoachMate(4178) 页面需另配 LOCAL_COACHMATE_CONSOLE 组合环境
E2E_USE_MOCK_SERVER=1 npx playwright test --config e2e/playwright.config.ts e2e/s4-home.spec.ts e2e/manager-reports.spec.ts e2e/tasks.spec.ts
# ↑ 本仓独立可跑子集（本机实测通过）；全量已知旧红与「待真机/公网复核」项见 .agents/skills/verify/SKILL.md 第 ④ 节

# 根目录 Python 单测（同步/预检/脱敏）
python3 -m unittest discover -s tests -p 'test_*.py'
python3 -m unittest discover -s wecom-verify -p 'test_*.py'

# P1 一键验证：PUBLIC 防泄露扫描 + 5 类历史事故回归 + 构建/单测（在仓库根执行）
npm run verify:p1                             # 等价于 node scripts/verify-p1.mjs
npm run verify:p1 -- --with-e2e               # 附加 Playwright 全量回归
```

启动隔离预览：`cd operations-console && S4_BIND_HOSTS=127.0.0.1 env -u DOUYIN_BRIDGE_URL -u MARKETING_AI_BRIDGE_URL -u MARKETING_AI_BRIDGE_TOKEN node scripts/mock-server.mjs 45882`（固定回环、清除桥接变量、合成数据），浏览器打开 `http://127.0.0.1:45882/assessment/`。生产服务入口为 `node server.mjs`（默认 `127.0.0.1:4179`），未获授权不得对线上执行；手动体检前先清除继承的上游/密钥/桥接环境变量（见 SKILL 第 ① 节）。

## 3. 任务轻重分流

| 任务类型 | 最低流程 |
|---|---|
| 错字 / 小修 | 直接修改，读回或跑相关断言验证，跳过需求访谈 |
| 普通功能 | 读 `PRODUCT.md` / `CONTEXT.md` 相关边界 → 改代码 + 单测 → 跑 `npm run verify:p1` |
| 重要业务（口径、权限、会话、电视、报单、营销契约） | 先写清口径与边界 → 回归测试覆盖正反例 → 技术验收 + 业务验收证据 |
| 大型重构 | 先出方案/迁移与回滚计划并获批准 → 分批小提交 → 每批跑单测、构建与 verify |
| 生产权限 / 生产数据 / 部署 | 另需明确批准与备份回滚方案；本仓代理默认只读停产，不自行操作 4179/4178 或生产 Supabase |

## 4. 交付定义与三层验收

**五阶段交付**（逐阶段留证据，不得用前一阶段冒充后一阶段）：
1. 开发完成：代码、单测、构建、P1 验证通过；
2. 部署完成：制品/版本/健康检查（须批准后执行）；
3. 使用验收：目标角色在真实入口完成主流程；
4. 稳定运行：观察期无回归、无静默降级、告警可解释；
5. 业务见效：对应模块成功指标（见 `PRODUCT.md` 第 5 节）改善。

**三层验收**：
- 技术验收：`npm run verify:p1`、单测、typecheck、构建、E2E 退出码与通过数；
- 业务验收：口径/权限/边界逐条对照 `PRODUCT.md` 与 `CONTEXT.md`，含正反例；
- 运行验收：公网/非 Wi-Fi 访问、真机企微、办公室电视、生产健康检查与日志（当前环境未实测的必须标「待真机/公网复核」）。

## 5. 红线

- 未获明确批准：禁止 `git push`、合并 `main`、部署、修改线上 4179/4178 或写入生产 Supabase。
- 禁止读取或写入 `~/.openclaw/`；禁止在内置 SSD 堆积大体积缓存或把截图/临时产物入库。
- PUBLIC 仓库：新增或修改内容不得出现真实手机号、密码、密钥/私钥、JWT/Bearer token、本机绝对路径（`/Users/<name>/`）或内部文档定位符。
- 严禁通过删除有效业务断言、跳过测试或放宽校验来「凑绿」；失败要如实记录根因与分类。
