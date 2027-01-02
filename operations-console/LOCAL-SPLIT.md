# 经营中枢本地拆分

经营端包含总监与经理的桌面、手机业绩看板，TV4、企业微信 H5、任务盯办和麦田入口。CoachMate 保留体测总览、录入、学员、教练账号维护、正式同步、小程序和 CloudBase 网关。仓库根目录是既有看板，historical 是禁用脚本的 WorkBuddy 和月版源码快照。旧报单历史快照取自 WorkBuddy 工作树，线上精确字节缺失。

分别在两个副本的控制台目录执行 `npm run build:web`，然后在此目录运行

```sh
node scripts/split-local.mjs /absolute/path/to/coachmate/apps/assessment-console 45882
```

访问 `http://127.0.0.1:45882/assessment/`。入口与两个 BFF 只绑定回环地址，账号、业务数据和上游均为合成夹具。可用 `LOCAL_CHROME=/absolute/path/to/chrome node scripts/split-smoke.mjs` 验证权限和导航。停止本地进程后，可运行 `LOCAL_COACHMATE_CONSOLE=/absolute/path/to/coachmate/apps/assessment-console LOCAL_CHROME=/absolute/path/to/chrome npm run test:split`。

- 共用浏览器源和 `/assessment/` 前缀。入口按物理路径分发，兼容旧哈希入口，经营端使用 ops-assets，体测端使用 assessment-assets。
- 常规登录、退出、改密、当前账号及 `/api/auth/wecom/*` 归经营端；`/api/hub/*`、`/api/assessment/*` 归 CoachMate。经营端还处理 `/api/{performance,tasks,report,tv}/*`。
- 需要验证退出撤销时，预先创建隔离目录并设置 `SPLIT_SESSION_REVOCATION_DIR` 为其绝对路径；两端将使用同一持久撤销目录。合成内存身份数据在入口进程重启时重置，因此跨进程改密撤销需另用持久身份存储验证。
- 两端本地共用身份状态及现有 Cookie 签名格式。入口透传多条 Set-Cookie。经理首改密、教练所属范围、报单专用会话、设备 Cookie 均沿用既有后端检验。兼容 BFF 代码仍在两侧，实际路由由入口分发。独立进程的共享身份存储、签名签发回收和内网访问边界尚需另行验收。
- 经营 SQL 及同步脚本由经营仓保管。报单、撤销、庆祝和快照仍共用数据库事务及对账元数据。同步入口默认关闭，企业微信文档标识、凭据和历史人员修正配置保存在私有恢复材料中。会议只有任务导入契约，未配置自动投递。
