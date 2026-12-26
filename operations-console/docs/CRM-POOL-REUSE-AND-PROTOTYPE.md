# 模块 4（CRM 客户公海）· 复用清单、最小集成实测与企微员工原型（待审）

> 状态：**复用核实与原型阶段**。浩哥已选定 **方案 A**（借鉴尘锋 SCRM 与 Cordys 公海规则，在经营中枢原生轻量实现）；本轮按协调者要求：**未编写 CRM 公海业务表/后端代码、未接真实数据、未改生产、未发布、未引入新依赖**；只核对现有入口/开源源码与许可、用合成数据跑通最小集成、做出可点击 iPhone 企微员工原型并留验证证据。
> 日期：2026-12-26｜工作区：`/Users/Zhuanz/orca/workspaces/anniversary-dashboard/ops-crm-pool/operations-console`

---

## 1. 现有入口与系统核对（事实记录）

| 项 | 现状（本机核对 / 既有交付证据） | 来源与边界 |
|---|---|---|
| 企微自建应用 | AgentId `1000017`「28度活水馆经营中枢系统」；可信域名 `28water.cn`；已有 28 度企微报单 H5 入口 `/assessment/report`（经营端 4179，`deploy/report-wecom-sso.sql`、`src/wecom-sso.mjs`） | `交接文档.md`、企微 OAuth 交付说明；本轮未调用企微真实接口 |
| 企微 CRM 试点入口 | **`https://www.cqbuddy.com/assessment/crm-pilot/`**（12-23 已配置应用主页）；链路：手机企微内置浏览器 → 腾讯云 Nginx 443 → `127.0.0.1:18876`（仅回环 SSH 反向隧道）→ Mac mini `127.0.0.1:18876`（EmployeeBPilot `server.py`）→ `127.0.0.1:18877`（EspoCRM `espo-gate.php`） | `~/Library/EmployeeBPilot/state`、`/tmp/crm-pilot-wecom-20261223/cqbuddy.conf.new`（12-23 Nginx 快照）；本机无法访问腾讯云，现行 Nginx 是否仍一致**未复核** |
| 经营中枢路由 | 当前仓库 `src/route-owner.mjs` 仅含经营端（`/assessment` 首页、performance/tasks/manager-reports/social-media/marketing/report/tv-control/tv 等 → 4179）与体测端（overview/assessment/students/coaches → 4178）；**不含 `crm-pilot`**，该路径由生产 Nginx 独立 `location` 直接代理到 18876 | 仓库源码 + 12-23 快照；本轮未改任何路由/Nginx |
| EmployeeBPilot（四人试点） | 代码 `~/Library/EmployeeBPilot/app/server.py`（Python 标准库 HTTP + SQLite `state/pilot.sqlite`）；状态 `~/Library/EmployeeBPilot/state`；运行中 `127.0.0.1:18876`（pid 1983），EspoCRM 在 `127.0.0.1:18877`（php pid 1982）；**仅合成数据** H01–H04 与 4 个合成账号 A1/A2/B1/B2（一线仅本人、经理仅本组）；无公海 | 本机 `lsof`/源码核对；未改 pilot 代码/口令/数据（仅临时写入并清理 `POOL-PROBE-` 合成探针，见 §3） |
| EmployeeBPilot 内部 API | `POST /api/login` → Cookie；`GET /api/state`；`POST /api/save`（record/handoff，乐观版本+幂等键）；`POST /api/cases`；跟进记录落地为 EspoCRM `Task`（`parentType=Account`，`description` 存 JSON，`cOperationKey` 幂等，`assignedUserId` 必填） | 源码 `server.py` |
| 经营中枢同栈组件 | Node 20+ 原生 HTTP BFF `src/http-app.mjs`、`src/rbac-core.mjs`（角色/行级切片）、`src/marketing-core.mjs`（可见性/归属）、`src/marketing-postgrest-store.mjs`（PostgREST 最小权限 RPC 适配）、`sql/20261223_marketing_pilot_schema.sql` + `sql/20261226_marketing_privacy_share.sql`（独立 schema + RLS deny + SECURITY DEFINER RPC）、`src/tasks-core.mjs`（状态机）、`web/src/pages/HomePage.tsx` + `web/src/styles/s4.css`（S4 双端 Apple 风格） | **直接复用（同栈、零新依赖）**；模块 4 原生实现时可直接沿用同一套 RBAC / RPC / 迁移 / 双端组件模式 |

---

## 2. 复用清单（版本、路径、许可、依赖、复用方式与维护成本）

| 候选 | 版本 / 本地路径 | 许可 | 运行栈与依赖 | 复用方式 | 维护成本与依据 |
|---|---|---|---|---|---|
| **经营中枢现有组件**（同栈） | 本仓库 `operations-console/`（分支 `18523102883hao-boop/ops-crm-pool` @ `ccc95df`） | 项目自有 | Node 20+、React/Vite、Supabase/PostgREST（既有） | **直接复用**：BFF/RBAC/PostgREST RPC+RLS 模式/迁移/任务状态机/S4 双端样式/企业微信报单会话 | 最低：不新增服务与依赖；模块 4 只需新增自己的表/RPC/页面并沿用同一发布与备份流程 |
| **EspoCRM**（四人试点底座） | **10.1.8**；`~/Library/EmployeeBPilot/state/runtime/espo/EspoCRM-10.1.8`（与 `/tmp/crm-validation-task_45f47c3abafa/runtime/espo/EspoCRM-10.1.8` 同版） | **AGPL-3.0**（`LICENSE.txt`；网络交互/分发需履行 AGPL 义务，修改需谨慎） | PHP 8.4 + MariaDB 11.4.14 + `espo-gate.php` + Python pilot；`application/Espo/Modules` 仅基础 `Crm` 模块 | **接口复用（仅限既有四人试点）**：`/api/v1/{Account,Contact,Task}` 客户/联系人/跟进 REST；本轮合成探针 10/10 通过 | 高：三套存储（SQLite+MariaDB+Espo）+ 隧道 + 网关；免费版无公海/库容/冷却/自动回收，Workflows/BPM 为付费 Advanced Pack；不作为公海引擎 |
| **Cordys CRM** | **v1.10.1-lts**（源码 commit `92af276b0d805435798cb1a9cf710d3d60bb60ba`；官方镜像 `1panel/cordys-crm:v1.10.1-lts`）；源码 `/tmp/crm-validation-task_45f47c3abafa/runtime/cordys/src` | **GPLv3 + 附加条款**（`LICENSE`：禁止移除/修改 Logo、版权标识；维护方可修订许可） | Java 21 / Spring Boot / Maven；MySQL（或 MariaDB 兼容）+ Redis（Redisson 4.8.0）；Vue 前端（`vue-login-cordys` 子包为 MIT）；官方镜像 4C8G；API Key 依赖镜像内**闭源混淆 `cordys-crm-xpack.jar`**（纯源码构建 API Key 全 401），社区档 **1000 次/日** | **仅参考（行为/规则级复刻，不复制源码）**：`backend/crm/src/main/java/cn/cordys/crm/customer/domain/` `CustomerPool`、`CustomerPoolPickRule`、`CustomerPoolRecycleRule`、`CustomerCapacity`、`CustomerPoolHiddenField`、`CustomerOwner`（线索池 `clue/domain/CluePool*` 同构）；乐观锁领取（`updateIncludeNullById` 影响行数=0 即被抢）、前归属人冷却、新入池冷却、AND/OR 自动回收、冻结/自动解冻、字段隐藏 | 不作为运行依赖：GPLv3 传染性 + 重栈（Java/MySQL/Redis，4C8G）+ 闭源 xpack + API 配额 + 禁改 Logo；源码级照搬会带来许可与升级风险。按行为在 Node/Supabase 原生重写成本最低 |
| **芋道 CRM（yudao-module-crm）** | **本机未找到源码目录**（本轮未重新拉取/实测）；版本以公开仓库为准，待核 | MIT（既有 12-22 对比报告与公开仓库信息；本轮未本地复核） | Java Spring Boot + Vue3 + MySQL/Redis | **仅参考**：`CrmCustomerPoolConfig`、`CrmCustomerAutoPutPoolJob`、`crm_owner_record`（未跟进/未成交自动回收、提前提醒、保有量、清权限）——规则命名与拆分清晰，可对照验收项 | 高：与 Node/React/Supabase 栈不兼容，不引入 |
| **Frappe CRM** | **v16.10.0**（`crm/__init__.py`）；`/tmp/crm-validation-task_45f47c3abafa/runtime/frappe/bench/apps/crm` | **AGPL-3.0**（`evidence/crm-v16.10.0-LICENSE`） | Frappe 16（`>=16.0.0,<17.0.0`）、Python 3.14、Node 24、MariaDB 11.4、Redis | **仅参考/不集成**：仅 `assignment_rule.py` 轮询/负载分配，无公海池/库容/冷却/自动回收；此前实测行级隔离不足 | 高：Python+Node+MariaDB+Redis 四件套，无池能力 |
| **Twenty** | **v2.74.0**（`twenty/v2.74.0`）；证据 `/tmp/twenty-validation-task_64e8ba5a2ef6/REPORT.md` | **AGPLv3** 核心 + `Enterprise` 文件商业许可（部分 SDK/UI MIT） | Node + React + PostgreSQL + Redis；Docker Compose | **仅参考/不集成**：无原生公海规则；按条记录 Row-level permissions 属付费 Organization 计划，免费版对象级角色无法表达“自己/本组/交接撤权” | 高：无池能力且行级权限付费 |
| **悟空 CRM（72crm）** | 无本地源码（既有 12-22 对比报告） | 公开源码但**限制商业/生产免费使用** | PHP/Java | **排除**（许可不符合零预算合规要求） | — |
| **尘锋 SCRM（任务原文“晨风 SCMP”）** | 闭源商业 SaaS；**本机未留存当年 28 度后台配置截图/导出原件**（既有对比报告已声明，未猜测） | 商业订阅，不适用开源许可 | 闭源 SaaS，按年/坐席付费 | **仅参考业务规则**（双池/多公海、库容上限、领取频率、逾期未跟进禁领、24h 未首跟/连续 7 天未跟回收、冷却防倒手、隐号/外呼保护、离职回池） | 不采购、不部署；规则吸收进经营中枢原生实现 |

**结论（复用清单）**：不直接部署 Cordys/Frappe/Twenty/芋道/悟空；不把 GPLv3/AGPL 源码复制进经营中枢。**直接复用**经营中枢现有 Node/React/Supabase 组件与 PostgREST 最小权限 RPC 模式；**接口复用**仅限 EspoCRM 四人试点（若后续需要读取试点客户/跟进，可用本轮验证的 `/api/v1` 契约）；**仅参考** Cordys（GPLv3 行为级）、芋道（MIT 规则拆分）、尘锋（门店风控）与 Twenty/Frappe（反面清单）。公海 4 表与规则按**方案 A 原生实现**，零新增预算/零重栈。

---

## 3. 最小集成实测（最有价值可复用接口：EspoCRM 10.1.8 经现有 espo-gate，合成数据）

- 脚本：`operations-console/scripts/crm-reuse-probe.mjs`（只使用 `POOL-PROBE-` 前缀合成数据；网关口令运行时从本机 `~/Library/EmployeeBPilot/state/credentials.json` 读取，不打印；Basic 合成夹具口令由环境变量传入，不写入仓库/文档/日志）。
- 覆盖：`App/user` 鉴权 → 新建合成 `Account` → 新建合成 `Contact`（关联 Account）→ 创建合成跟进 `Task`（`parentType=Account`, `parentId`, `description`=跟进 JSON）→ 回读校验 → 按 `parentId` 查询跟进 → 逆序 DELETE 清理。
- 运行命令（本机隔离环境）：
  ```sh
  cd operations-console
  PILOT_STATE="$HOME/Library/EmployeeBPilot/state" PROBE_ESPO_AUTH='<合成夹具 Basic 账号:口令>' node scripts/crm-reuse-probe.mjs
  ```
- 实际结果（2026-12-26，`/tmp/ops-crm-reuse-probe.log`）：**10/10 PASS**
  - `espo_auth_app_user` 200（fixture_admin，~260ms）、`espo_create_account` 200（~195ms）、`espo_create_contact` 200（~193ms）、`espo_create_followup_task` 200（~193ms）、`espo_read_followup_roundtrip` 200（~185ms）、`espo_contact_linked_to_account` 200、`espo_search_followups_by_account` 200 count=1、三个清理 DELETE 均 200。
  - 关键发现：**EspoCRM 10.1.8 的 Task 必填 `assignedUser`（`assignedUserId`）**，缺失返回 400 `validationFailure field=assignedUser`；跟进以 `Task(parentType=Account)` 保存与 EmployeeBPilot 现网合同一致。
  - 清理核验：随后按前缀 `POOL-PROBE` / `公海探针` 查询 Account/Contact/Task，残留均为 **0**；未改 pilot 代码、配置或其他数据。

---

## 4. 可点击 iPhone 企微员工原型（隔离静态，待审）

### 4.1 文件与预览

- 原型：`operations-console/docs/crm-pool/prototype/index.html`、`style.css`、`app.js`（纯静态、无后端、无 fetch/XHR、无真实外呼、全部合成数据；CSP `connect-src 'none'`、`script-src 'self'`）。
- 只读托管：`operations-console/scripts/crm-pool-prototype-host.mjs`（仅本机回环 + 私网地址，端口 `45961`；日志 `/tmp/crm-pool-prototype-45961.log`；PID `/tmp/crm-pool-prototype-45961.pid`）。
- **可访问预览**（2026-12-26 已实测 `healthz` 与首页 200）：
  - 私网（Tailscale，iPhone 装 Tailscale 后可直接打开）：**http://100.100.1.1:45961/**
  - 同场馆 Wi-Fi / 局域网：`http://192.168.68.213:45961/`、`http://192.168.8.42:45961/`
  - Mac 本机：`http://127.0.0.1:45961/`
  - 停止：`kill $(cat /tmp/crm-pool-prototype-45961.pid)`；重启：`nohup node scripts/crm-pool-prototype-host.mjs 45961 >/tmp/crm-pool-prototype-45961.log 2>&1 &`
  - 说明：该预览是**本机私网静态页**，不是生产域名；如需在手机企微内直接点开，需后续经审批挂到既有经营中枢/企微入口（未做）。

### 4.2 可点击流程

1. **今日跟进**：今日待跟 2 人 + 今日预约 1 个；顶部在库 18/20、今日待跟、预约到店计数。
2. **公海（领取前脱敏）**：显示 `姓名脱敏 + 138****XXXX`、按手机号合并订单数/票种/最近到店；底部 tab 切换。
3. **领取与并发唯一**：点「领取」→ 解锁完整手机号、在库 +1、进入客户详情；含「模拟并发」条目点击后提示「已被其他同事领取（并发唯一）」并刷新列表（不解锁、不泄露）；在库到 20/20 后其余领取按钮禁用并提示上限。
4. **一键拨号（模拟）→ 挂断返回**：底部弹层显示模拟拨号中 → 通话中（明确标注“仅界面模拟，不发起真实外呼”）→「挂断并返回记录」自动滚到跟进表单并提示记录。
5. **记录跟进**：拨打结果（已接通/未接通/空号/明确拒联）、意向等级、跟进记录、下次跟进时间 → 保存入时间线并留痕。
6. **预约到店**：到店时间 + 备注 → 保存后显示“已预约”、写入时间线并计入今日预约。
7. **退回公海**：必选原因（暂无意向/未接通/预算不符/其他）→ 退回后进入冷却（全局 3 天，原领取人 7 天内不可再领），在库名额释放，历史保留。
8. **空号/拒联停联**：跟进选「空号」/「明确拒联」保存，或点「空号/拒联·停联」确认后，客户进入「无效停联 · 不再分配」，释放名额、不能再拨号/跟进/回公海。

### 4.3 验证证据（仿真，不是真机）

- 脚本：`operations-console/scripts/verify-crm-prototype.mjs`（Playwright Chromium + iPhone 13 设备仿真，视口 390×844 @3x；本机 Playwright WebKit 启动挂起改用 Chromium 仿真，**真机 iPhone / 企微内置浏览器未测**）。
- 命令与结果（2026-12-26）：`PROTO_URL=http://127.0.0.1:45961/ node scripts/verify-crm-prototype.mjs` → **19/19 PASS**（`failed:0`）。
  - 覆盖：标题/初始统计（今日 2、预约 1、在库 18）；今日/公海无横向溢出（`scrollWidth 390 = clientWidth 390`）；公海手机号脱敏且全文不含完整号；领取解锁完整号 + 在库 19 + 24h 首跟提示；拨号弹层 → 通话中 → 挂断返回提示；跟进保存入时间线；预约保存并入卡片；并发领取被拒；第二次领取到 20/20；上限禁用领取按钮与提示；退回需选原因、冷却 3 天/原领取人 7 天、按钮禁用；空号保存即停联、不再分配、释放名额；无外部请求；无 console/page 错误。
- 截图与机器可读结果（外接盘）：`/Volumes/28AQUATICSCENTRE2T-DATA/crm-pool-prototype-shots/`
  - `01-today-iphone.png`、`02-pool-masked-iphone.png`、`03-dialer-iphone.png`、`04-customer-detail-iphone.png`、`05-pool-cooldown-iphone.png`、`06-mine-invalid-iphone.png`、`results.json`（1170×2532 像素，对应 390×844 @3x）。
- **未验/边界**：真机 iPhone 微信/企微内置浏览器、Tailscale 手机端实际打开、真实后端/数据库/定时回收任务（24h 未首跟、连续 7 天未跟的自动回收仅文案说明，原型不跑真实定时任务）、真实外呼/一键拨号手柄（仅模拟弹层）、真实客户数据与导入对账（模块 4 正式开发阶段再做）。

---

## 5. 待审事项与下一步（等拍板/审阅后再动模块 4 正式编码）

1. 原型交互与文案是否按此稿（今日跟进 / 公海脱敏领取 / 模拟拨号返回 / 记录 / 预约 / 退回冷却 / 空停联）进入正式开发。
2. 入口形态：模块 4 页面挂 `/assessment/crm-pool/`（经营端 4179 同一套登录与权限），还是先沿用 `/assessment/crm-pilot/` 独立路由；企微应用主页是否增加新入口或替换现有 CRM 试点入口。
3. 业务细节确认（可与正式开发并行）：在库上限 20 是否排除已成交/已无效停联（建议排除）；逾期未首跟/未跟进是否同时禁止新领取（建议仅提示或可选开关）；“已成交”由谁标记与是否释放名额；退回原因字典；管理层统计口径（库存/领取/跟进/意向/邀约到店/成交/超期/退回）。
4. 真实数据导入（689 行报表 / 排卡课 544 行 / 518 有效 / 325 去重候选）继续只在**模拟数据**上做预检、批次幂等、对账与回滚；真实导入须在正式开发完成并另行受控审批后执行，本轮未接触任何真实客户数据。
5. 本阶段未改生产配置、未部署、未发布、未接真实数据；模块 1–3 交付与验证见 `docs/MODULES-1-3-DELIVERY.md`。
