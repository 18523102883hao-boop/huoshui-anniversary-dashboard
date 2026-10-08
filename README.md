# 28度活水馆 · 六周年庆实时业绩大屏

面向 28度活水馆周年庆的**全员实时业绩数据大屏**：员工手机上报成交 / 工作量，办公室 Windows 触屏电视实时播放业绩战况（总业绩、部门完成率、排行榜、实时成交流、工作量可视化等），营造冲刺氛围。

## 技术栈

- **前端**：纯静态 `HTML + CSS + 原生 JS`，无构建步骤，可直接浏览器打开。
- **数据后端**：[WorkBuddy 云数据库](https://www.workbuddy.cn)（PostgreSQL + REST），免自备服务器。
- **托管**：WorkBuddy 静态托管（已上线：`https://huoshui-anniversary.app.workbuddy.host/`）。

## 目录结构

```
anniversary-dashboard/
├── index.html    # 数据大屏（投电视，F11 全屏）
├── report.html   # 手机端上报页（成交快报 + 工作量日报）
├── admin.html    # 管理后台（员工 / 产品 / 目标 / 成交改错 / 工作量日报，密码进入）
├── cloud.js      # 云数据库初始化（endpoint / publishableKey）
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

直接用浏览器打开 `index.html` / `report.html` 即可（需联网以访问云数据库）。
注意：`cloud.js` 中的 `publishableKey` 为公开前端密钥（设计如此），但 `admin.html` 顶部的 `ADMIN_PASS` 是后台口令，请勿设为弱密码后公开仓库。

## 部署

通过 WorkBuddy 的「发布为应用」将本目录静态托管即可，无需额外服务器。
