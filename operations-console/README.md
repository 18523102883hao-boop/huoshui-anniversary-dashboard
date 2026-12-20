# 28° 活水泳训 · 网页端管理中枢 v2.0

线上地址：`https://www.cqbuddy.com/assessment/`（可选总入口 `/console/`，同一份构建产物零配置通用）

本目录已从「单页体测录入工具 v1」升级为 **CoachMate Web Hub v2.0**：
手机号 + 密码登录、馆长 / 教练双角色、服务端行级数据切片、Apple 风格 React 工作台。

## 角色能力

| 能力 | 馆长（admin） | 普通教练（coach） |
| --- | --- | --- |
| 登录 / 修改本人密码 | ✅ | ✅ |
| 总览中枢 | 全馆视角（学员数、教练数、完成率、待补测） | 个人视角（仅本人学员，无全馆数字） |
| 体测中心 3 视图 | 全馆批次 | 本人在批次内的切片（本人名下学员） |
| 新建批次范围 | 全部在读 / 指定教练 | 强制锁定本人名下学员 |
| 学员名册 | 全部在读学员 | 仅本人名下学员 |
| 教练团队（重置密码 / 停用） | ✅ | ❌ 侧边栏不渲染，接口 403 |

## 本地开发

```bash
cd apps/assessment-console

npm test           # 单元 + 服务端越权集成测试（node:test）
npm run typecheck  # TypeScript strict
npm run build:web  # 构建到 dist-web/

# 方式一：本地演示（真实 BFF + 合成数据，绝不连线上）
node scripts/mock-server.mjs 4178
# 打开 http://127.0.0.1:4178
# 演示账号（虚构号码）：13800000000 / 13800000001 / 13800000002，初始密码为各自后 6 位

# 方式二：真实小前端热更新（需先启动 mock-server 或线上同构服务）
npm run dev:web    # http://127.0.0.1:5173 ，/api 自动代理到 4178

npm run test:e2e   # Playwright 双角色 E2E + 1440×900 / 390×844 截图（screenshots/）
```

## 生产运行所需环境变量（仅存 `/etc/coachmate-assessment-console.env`，绝不入库）

```bash
ASSESSMENT_CONSOLE_SECRET=<32 字节随机会话密钥>
ASSESSMENT_GATEWAY_BASE=https://<env>.service.tcloudbase.com/assessment-web
ASSESSMENT_GATEWAY_SECRET=<与云函数一致的网关密钥>
WEB_ADMIN_PHONES=<管理员 11 位手机号，英文逗号分隔>
WEB_AUTH_PEPPER=<32 字节随机串，用于 scrypt 口令加盐>
PORT=4178
```

`ASSESSMENT_CONSOLE_INCLUDE_TEST_DATA` 保持 `false`。

## 架构

```text
浏览器（React 19 + Vite 产物 dist-web/）
  → Nginx https://www.cqbuddy.com/assessment/
  → CVM Node BFF（127.0.0.1:4178，单进程托管 API + 静态资源）
      · 会话 v2：HMAC-SHA256 + 强制过期 + tokenVersion 踢下线
      · 行级切片：服务端按角色裁剪 studentIds / entries / stats
  → HMAC 签名
  → CloudBase HTTP 访问服务 /assessment-web
  → 云函数 assessmentWeb
      · users（只读）/ students（只读）
      · assessment_web_batches / assessment_web_entries（读写）
      · web_console_auth（口令哈希 / 锁定 / tokenVersion，与 users 完全解耦）
```

CVM 不保存 CloudBase SecretId/SecretKey；浏览器不接触网关密钥；口令只以 scrypt 哈希存在于 `web_console_auth`。

## 数据边界（红线）

- 只做体测测量登记与进度统计；不创建出勤、扣课、余额、退费、薪资、财务记录。
- 绝不向 `users` 集合写入任何口令 / 锁定字段。
- 列表接口不下发家长手机号；教练手机号一律脱敏为 `138****8000`。
- 体测项目唯一真相源：现行 9 项基础体能 + 游泳专项；`fitness.run_50m`、`fitness.bmi`、`fitness.vertical_jump_reach`、`fitness.shoulder_rotation_gap` 全局隐藏（历史成绩只读）。
- 开发与测试只使用合成学员（`isTestData: true` 或内存演示数据），不写入生产真实成绩。

## 目录

```text
server.mjs              Node 20+ BFF 入口（无任何进程级登录人变量）
src/http-app.mjs        HTTP 路由与全部 API 契约
src/auth-core.mjs       手机号归一化 / scrypt / 双维度限流
src/rbac-core.mjs       行级切片唯一判定口径
src/server-core.mjs     会话 v2 与 Cookie
src/student-levels.mjs  8 级泳级中文映射（与小程序一致）
gateway/index.js        CloudBase 云函数（含 web_console_auth 与批量写入）
web/                    Vite + React 19 + TS + Tailwind v4 前端源码
dist-web/               构建产物（由 server.mjs 托管）
test/                   node:test 单元与越权集成测试
e2e/                    Playwright 双角色验收（截图见 screenshots/）
scripts/mock-server.mjs 本地演示后端（合成数据）
```

> 说明：`index.html`、`app.mjs`、`styles.css`、`dist-static/` 为 v1 遗留文件，已被 `web/` + `dist-web/` 取代，保留仅为历史对照。
