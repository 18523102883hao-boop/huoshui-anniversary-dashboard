---
name: verify
description: 对 28度活水馆经营中枢（根目录静态大屏 + operations-console）执行 P1 验收：启动体检、一键自动化验证（技术验收 + 5 类历史事故回归 + PUBLIC 仓防泄露扫描）、反例破坏检查与三层证据交付。
---

# verify：经营中枢验收技能

适用：提交前自检、发布前门禁、事故回归复核。红线：本技能默认只读验证；未经批准不 push、不合并、不部署、不改线上 4179/4178 或生产 Supabase；不删有效业务断言凑绿。

## ① 启动与体检命令

```sh
# 依赖安装与前端构建（首次或依赖变更时）
cd operations-console && npm ci && npm run build:web && cd ..

# 隔离合成数据预览（仅回环 127.0.0.1，不连线上）
cd operations-console && node scripts/mock-server.mjs 45882 &
curl -fsS http://127.0.0.1:45882/api/health
# 期望：success=true 且 data.ok=true；合成模式 configured=true

# 生产 BFF 启动入口体检（缺配置时须明确降级，不得假成功）
PORT=45990 node operations-console/server.mjs
# 期望日志：console.started + console.not_ready(NOT_CONFIGURED)；
# curl -fsS http://127.0.0.1:45990/api/health 返回 configured=false；
# 受保护接口返回 401/503 结构化错误
```

体检判定：health 返回结构与 `configured` 属实；日志无密钥/令牌明文；缺配置或缺桥接时返回明确错误码，不返回 200 假数据。

## ② 一键自动化验证命令

```sh
# 仓库根执行：防泄露扫描 + 5 类历史事故回归 + 构建/单测/类型检查
npm run verify:p1
# 附加 Playwright E2E（E2E_USE_MOCK_SERVER=1，隔离数据）
npm run verify:p1 -- --with-e2e
```

流水线（任一步失败即非零退出，并输出失败项与计数）：

1. **PUBLIC 仓防泄露扫描**：扫描全部 `git ls-files` 文本文件，拦截真实中国大陆手机号、私钥/PEM、JWT、Bearer token、密钥前缀（`sk-` / `wbpk_` / `sbp_` / `ghp_` / `AKIA` / 服务角色等）、`/Users/<name>/` 本机路径与内部文档定位符。合法占位符仅允许 `scripts/p1/public-leak-scan.mjs` 中逐条注明原因的窄白名单（测试合成号、公开 GitHub 命名空间、公开前端 publishable key）。
2. **5 类历史事故回归**（`tests/p1/*.test.mjs`，零外网依赖）：
   - 路由错跳与权限隔离：经营首页与业绩看板路由/菜单严格独立；匿名访问受保护页面/API 返回 401；经理访问总监/参谋接口返回 403。
   - 电视喜报发声与锁版护栏：真实成交与测试事件走有声播放；自动播放拦截提示与按键补播；无静音误吞；`BUILD_VER`、音频/静态资产白名单与固定目标不丢失。
   - 非 Wi-Fi 公网访问护栏：前端源码与 `dist-web` 构建产物不得把业务接口或静态资源硬编码为 `127.0.0.1` / `localhost` / 局域网 IP；仅允许麦田本机嵌入等显式窄白名单。
   - 启动入口与降级可观测：server 与 Sales 28 参谋桥启动/健康契约；缺桥接或缺依赖返回结构化 503/错误；同步脚本直连 Supabase、不隐式依赖本地代理。
   - 新媒体一线直拍契约：粉丝数缺失/为空不阻断选题入库与 AI 拆解；拆解输出满足 28 度可拍脚本核心字段（钩子/分镜/口播/画面/拍摄信息），无过度机械设防。
3. **技术验收**：`operations-console` 构建、`npm test`、`npm run typecheck`；根目录 `tests/` 与 `wecom-verify/` Python 单测。
4. **可选 E2E**：`--with-e2e` 时运行 `operations-console/e2e`（桌面 + 移动端）；已知旧红用例须逐条分类「真缺陷」或「环境/过时断言误报」，不得删除有效断言。

记录：每条命令退出码、通过/失败/跳过计数、耗时与失败原文。

## ③ 「尝试把它弄坏」5 类历史反例检查清单

逐类做一次受控反例（临时修改后还原，或在副本/注入工具中验证），确认自动化会拦截：

1. **路由错跳 / 越权**：把经营首页默认跳转改到 `/assessment/performance`；或放宽 `/api/advisor/briefs/latest`、`/api/manager-reports/overview` 的 `resolveDirectorActor` 放行经理 → 路由回归与 403 断言必须失败。
2. **电视静音误吞 / 锁版丢失**：把 `tv-app.js` 的 `startCelebrationTrack` 中 `audio.muted = false` 改为 `true`，或删除 `tv/index.html` / `src/tv-static.mjs` 的 `BUILD_VER` 资产版本与音频白名单 → 发声行为测试与锁版契约断言必须失败。
3. **局域网硬编码**：在 `operations-console/web/src/` 或构建产物中把业务接口/静态资源写成 `http://127.0.0.1:4179`、`http://localhost` 或 `http://192.168.x.x` → 非 Wi-Fi 扫描必须失败（麦田 `127.0.0.1:8787` 白名单之外一律拦截）。
4. **静默假成功 / 隐式代理**：让 `server.mjs` 缺配置时仍报 `configured:true`，或让 `/api/advisor/bridge/claim` 缺 `ADVISOR_BRIDGE_HMAC_SECRET` 仍返回 200；把同步脚本改成必须经本地代理 → 启动降级与直连断言必须失败。
5. **营销契约退化**：让 `validateTopicPayload` 在 `author_fans` 为空时抛 400，或让 `marketing-ai-core.mjs` 的可拍校验机械拒绝所有正常 12–40 字口播 → 选题入库与拆解契约测试必须失败。

## ④ 三层验收证据交付模板

```markdown
### 交付物 / 环境
- 分支、基线 SHA、提交 SHA、执行时间、Node/Python 版本

### 技术验收
| 检查 | 命令 | 退出码 | 通过/失败/跳过 | 状态 |
|---|---|---|---|---|
| 一键验证 | npm run verify:p1 | ... | ... | 已实测 |
| 单测（经营中枢） | cd operations-console && npm test | ... | ... | 已实测 |
| 构建 + 类型检查 | npm run build:web && npm run typecheck | ... | ... | 已实测 |
| Python 单测 | python3 -m unittest discover ... | ... | ... | 已实测 |
| E2E | E2E_USE_MOCK_SERVER=1 npm run test:e2e | ... | ... | 已实测 / 未执行（原因） |
| 防泄露扫描 | node scripts/verify-p1.mjs | ... | ... 命中 | 已实测 |

### 业务验收
- 逐条对照 PRODUCT.md 产品边界与 CONTEXT.md 口径：结论 + 证据（响应/日志/断言名）
- 已知失败逐条分类：真缺陷 / 环境或过时断言误报 + 根因 + 是否本轮修复

### 运行验收
- 已实测：本地回环、合成数据、构建产物、非 Wi-Fi 扫描（静态+产物）
- 待真机/公网复核：非 Wi-Fi 真实设备访问、企微真机报单、办公室电视实机、生产 4179/4178 与 Supabase（写明原因与建议复核命令）

### 反例注入证伪（3 个推荐破坏点）
- 破坏点 / 文件与断言 / 预期拦截现象 / 实际结果
```
