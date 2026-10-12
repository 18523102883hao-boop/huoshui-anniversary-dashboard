# 28度活水馆 · 六周年庆实时业绩大屏

面向 28度活水馆周年庆的**全员实时业绩数据大屏**：员工手机上报成交 / 工作量，办公室 Windows 触屏电视实时播放业绩战况（总业绩、部门完成率、排行榜、实时成交流、工作量可视化等），营造冲刺氛围。

## 技术栈

- **前端**：纯静态 `HTML + CSS + 原生 JS`，无构建步骤，可直接浏览器打开。
- **数据后端**：Supabase（PostgreSQL、REST 和成交媒体 Storage）；前端由 `cloud.js` 初始化，数据库迁移不改变网站入口。
- **托管**：WorkBuddy 静态托管（已上线：`https://huoshui-anniversary.app.workbuddy.host/`）。

## 目录结构

```
anniversary-dashboard/
├── index.html    # 数据大屏（投电视，F11 全屏）
├── report.html   # 手机端上报页（成交快报 + 工作量日报）
├── admin.html    # 管理后台（员工 / 产品 / 目标 / 成交改错 / 工作量日报，密码进入）
├── cloud.js      # Supabase 客户端、数据接口与成交媒体存储
├── assets/       # 两套皮肤、Shader 动效、音频及本地第三方脚本
└── logo.jpg      # 28度品牌 Logo
```

## 三个页面

| 页面 | 用途 | 入口 |
|---|---|---|
| 数据大屏 | 办公室触屏电视播放 | `index.html` |
| 手机上报 | 发给员工作报成交/工作量 | `report.html` |
| 管理后台 | 维护员工/产品/目标/改错 | `admin.html`（密码 `888888`） |

## 数据模型（云数据库）

- `staff` 员工与角色（泳训教练 / 会籍销售）
- `products` 会籍卡 / 泳训课 / 健身 / 定金产品
- `deals` 逐单成交快报（驱动大屏实时动画）
- `worklogs` 每日工作量日报（JSONB 指标）
- `targets` 部门 / 个人 业绩与工作量目标
- `settings` 总目标、活动截止、是否展示定金等

## 本地预览

在本目录运行 `python3 -m http.server 8765`，打开 `http://127.0.0.1:8765/`（需联网以访问 Supabase）。
注意：`cloud.js` 中的 `publishableKey` 为公开前端密钥（设计如此），但 `admin.html` 顶部的 `ADMIN_PASS` 是后台口令，请勿设为弱密码后公开仓库。

## 两套皮肤与成交媒体

- 同一个 `index.html` 保留经典版和新版皮肤，每 15 分钟自动轮换；成交庆祝期间暂停轮换。
- 新版保留竖向三列布局；员工排行、实时成交及工作量员工列表自动滚动，无需手动点击切换。
- 上报页支持图片、GIF 和 MP4/WebM 短视频，成交庆祝画面读取同一套 Supabase 数据与媒体。
- 运行时脚本随 `assets/vendor/` 一起部署，图表、礼花和 Supabase SDK 无需请求外部 CDN。

## 部署

正式入口继续使用 `https://huoshui-anniversary.app.workbuddy.host/`，上报页为同域 `/report.html`；增加皮肤不需要新网址、重新迁移数据库或修改 Supabase 项目配置。

仓库保存源代码；当前仓库没有 GitHub Actions 自动发布配置。将提交推送到 GitHub，不等于原站点已更新。原站点按既有 WorkBuddy 发布方式覆盖静态文件，重新发布保留原链接，详见 `交接文档.md` 的第 6.2 节。

发布时只上传 `index.html`、`report.html`、`admin.html`、`cloud.js`、`sw.js`、`logo.jpg` 和 `assets/` 下的运行资源；不要上传数据库迁移文件、备份、开发文档或本地密钥。每次递增 `BUILD_VER`，上线后检查原网址返回的版本号、两套皮肤、滚动列表以及媒体上传／播放。
