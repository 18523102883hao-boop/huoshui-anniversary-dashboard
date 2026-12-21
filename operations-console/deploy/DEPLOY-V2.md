# 经营端制品与方案 B 入口
在 `operations-console` 用 Node 22.12 或更新的 22.x 按锁文件安装依赖，运行 `npm test`、`npm run typecheck`、`npm run package`。`ARTIFACT_DIR` 指定输出目录。解包后在 `operations-console` 运行 `node server.mjs`，默认监听 `127.0.0.1:4179`。经营包包含四端页面、TV4 与音频、报单、经营 SQL 和手工同步入口。

同源入口从经营制品运行 `node src/edge.mjs`。默认回环监听 4180，用 `EDGE_TLS_KEY` 和 `EDGE_TLS_CERT` 同时启用 TLS，内部使用 `ASSESSMENT_PORT` 与 `OPERATIONS_PORT`。暴露到受批准的界面时按需设置 `EDGE_HOST`。`/assessment/` 是统一入口，旧 `/console/` 路径重定向到对应路径。常规认证、学员、体测走 CoachMate，业绩、盯办、麦田、报单、电视和企微回调走经营进程。直连监听仅供本机代理和运维自检。

两端必须使用同一身份网关、统一角色配置、同一会话签发密钥及共享的持久撤销目录 `SESSION_REVOCATION_DIR`。应在两个服务账号都可读写的私有目录启动，并保留撤销文件直到对应密钥退役。支持同机双进程。多主机部署需要先确定共享状态后端和密钥轮换流程。健康的 `configured` 表示身份配置已装配，分别验证网关访问、操作上游与实际静态资源。

隔离组合验收先从两仓提交各自构建和打包，再用 `node test/release-smoke.mjs <体测解包路径> <经营解包后operations-console路径>` 启动两个进程、合成身份网关和 TLS 入口。在本仓执行 `LOCAL_COACHMATE_CONSOLE=<隔离体测目录> npm run test:e2e` 做浏览器组合回归。切换、回滚和线上数据准备由另案批准。

逐单迁移顺序、专用角色、缺迁移门禁及回退见 [REPORT-RELEASE.md](REPORT-RELEASE.md)。

S4 经营首页与 Sales 28 参谋/本机桥/迁移/回滚的上线预案见 [S4-RELEASE.md](S4-RELEASE.md)；交付与实测见 [../docs/S4-DELIVERY.md](../docs/S4-DELIVERY.md)。本次交付未执行生产迁移、配置修改或发布。
