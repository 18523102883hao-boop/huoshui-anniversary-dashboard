# 经营控制台

统一入口 `/assessment/`，本端构建输出 `dist-web/`。运行 `npm test`、`npm run typecheck` 与 `npm run package`。制品运行与隔离验证见 [运行手册](deploy/DEPLOY-V2.md)。

## 经营中枢 S4（2026-12-21）

- 正式应用默认首页为独立「经营首页」（`/assessment/`），保留旧版业绩看板独立入口 `/assessment/performance` 与原样可视化；统一浅色 Apple 风格导航/登录并保留任务盯办、经理日报（仅总监）、社媒管理、电视大屏、体测入口等全部原功能。
- 总监专属 Sales 28 简报、证据快照、页面追问异步队列（202 + 轮询）、本机 Pull Worker 签名桥、超时/失败重试、确认后幂等入草稿与另行下发、回访对照跟踪（对照观察，非因果归因）。
- 交付报告：`docs/S4-DELIVERY.md`；上线/备份/回滚：`deploy/S4-RELEASE.md`；隔离实测：`docs/s4/results-summary.json` 与 `docs/s4/results-webkit.json`、`docs/s4/screenshots/`。
- 隔离预览（合成数据，不连接线上）：`http://100.100.1.1:45896/`（私网）、`http://127.0.0.1:45896/`（本机），托管脚本 `scripts/s4-preview-host.mjs`；实测脚本 `scripts/verify-s4-webkit.mjs`。
