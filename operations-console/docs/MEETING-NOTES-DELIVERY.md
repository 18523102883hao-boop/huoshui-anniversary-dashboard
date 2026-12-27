# 事项 86 · 任务盯办整合会议纪要 / 持久化白板图 / 折叠逐字文稿 交付说明

> 状态：**已按审批进入功能分支推送与 PR 审阅流程；未合并、未部署、未执行生产迁移或配置改动，未连接生产 Supabase / 腾讯云 / GetNote / 真实数据或真实密钥**。
> 分支：`feat/tasks-meeting-notes`；基线：`origin/main`（含 `6a514289b9f2a1722349b4ac5a0d3caa660cac0f`）。精确本地提交 SHA 见最终汇报。

## 1. 业务能力

- **经理端 `/assessment/tasks` 双层展示**：
  1. 「每日会议纪要与文稿」按会议时间倒序展示**总监已逐场确认公开（`visibility='team'`）**的整场会议：标题、录制时间/时长、官方结构化智能总结（录音信息 / 录音总结 / 章节时间线 / 金句精选）、持久化白板配图（点击放大预览）、默认折叠的「完整录音逐字文稿」抽屉（按需拉取详情全文并支持关键词筛选高亮）；得到大脑总结末尾自带的 `### 📋 待办事项` 段落自动剥离。
  2. 「我的执行任务 / 团队公开协作」保留既有筛选、提交凭据、验收状态与对他人任务硬脱敏；经理任务卡片可「查看来源会议纪要」一键跳回对应会议卡片；单场会议卡片下联动显示「本场下发给我的执行任务」，无任务时提示「本场暂无下发给本人的专项任务」。
  - 所有新同步与历史回填会议默认 `visibility='director_only'`；只有总监逐场人工确认公开后，经理两位与白名单市场部才能看到整场会议。即使总监尚未下发任何任务（全部仍在草稿箱），已公开会议仍可见；草稿箱任务与 `director_only` 任务、未公开会议及其纪要/章节/逐字稿/白板图永不泄露。
- **总监端**：保留既有待审草稿箱（拆单/编辑/下发/丢弃）与验收闭环；新增「会议纪要与文稿」区，按 `全部 / 已向经理公开 / 仅总监可见·待公开` 筛选并展示分类提示（仅作参考、不代表可公开）与总监确认标记；**所有新同步会议默认仅总监可见**，仅总监可逐场点击「向经理公开」/「撤回为仅总监可见」，公开与撤回同时覆盖纪要、章节、逐字稿与白板图；公开请求携带总监当前页面实际展示的版本（`version`/`contentHash`，由总监列表/详情返回），若后台已同步新版本则拒绝并提示重新查看最新内容后再确认（不自动重试），撤回始终可立即执行；会议卡片下对照展示本场关联任务草稿与下发状态，草稿可直接打开审定弹窗。
- **可见角色与白名单**：仅总监（`admin`）、两位经理（`manager`）与 `WEB_TASKS_VIEWER_PHONES` 命中的市场部负责人可访问 `/assessment/tasks` 与会议接口。市场部白名单负责人具备「任务盯办」侧栏/底栏入口（默认落点 `/assessment/tasks`），仅可看总监已公开（`team`）的会议/配图/逐字稿并提交指派给本人的任务；仍无权访问经营首页数据、客户公海、经理日报、业绩看板与电视大屏。未命中白名单的 `marketing`（如另一位市场部同事）与全部 `coach`/顾问访问页面、`/api/tasks/*`、会议详情与配图一律 `403`。`server.mjs` 启动日志仅输出 `tasksViewerWhitelist: <数量>`，不打印手机号。

## 2. 分类提示、默认仅总监可见与隐私门禁（第九轮取代自动公开方案）

`operations-console/src/meeting-notes-core.mjs`（同步脚本、BFF、单测共用）：

- **当前生效策略（第九轮，取代自动公开方案）**：所有新会与历史回填自动同步一律默认 `visibility='director_only'`，分诊结果（`triage_status` / `triage_reason`）**仅供分类提示，不构成公开依据**；预检、同步脚本、core payload 与 SQL 均禁止按文本、元数据或同步载荷自动公开（同步载荷传入 `visibility='team'`、`forceVisibility=true` 或 CLI `--force-visibility` 均被忽略/降级为仅总监可见）。仅经鉴权的总监（BFF admin 会话 + `assessment_director_reader` 角色）可逐场「向经理公开」/「撤回为仅总监可见」，公开/撤回覆盖纪要、章节、逐字稿与白板图；**公开采用版本并发保护（第十轮）**：总监列表/详情返回 `version`/`contentHash`（即 `content_hash`），前端公开时携带实际展示版本，SQL `assessment_director_meeting_mutate` 在同一条 `UPDATE ... WHERE note_id = ? AND content_hash = ?` 中原子比对并公开，缺失版本 400、版本过期 409（`CONFLICT`）且不改任何状态，旧 RPC 无旁路；撤回为 `director_only` 无需版本匹配、始终立即执行；前端收到 409 仅提示「会议内容已更新，请重新查看并确认」并刷新最新内容，不自动重试；经理端 SQL RPC 硬性只返回 `visibility='team'` 内容，两位经理与白名单市场部白名单市场部负责人仅见已公开内容，任务与草稿权限不变。旧自动公开记录（`visibility='team'` 且无 `visibility_locked_by_director=true`）迁移时转仅总监待审，已有人工公开/撤回决定保留；同版本重跑不得重置总监决定，内容指纹变化的新内容一律重置为仅总监待审（须总监重新确认），失败/不完整同步原子保旧。
- **第 1 类 private → skip（不落库）**：医疗就医/用药/体检（羟氯喹、风湿、医院、就诊、体检等）或家庭私事（无 28 度业务锚点）；`--dry-run` 与日志对私人内容只输出脱敏占位，不打印标题/细节。
- **第 2 类 → `visibility='director_only'`，附 `triage_status` / `triage_reason`**：
  - `sensitive`：薪酬改革、薪酬调整、薪资调整、调薪、加薪、涨薪、降薪、底薪、社保、公积金、工资、后勤人员岗位职责、组织架构调整、人员优化、辞退、裁员、解雇、开除、劝退、人事调整/变动、调岗、离职、晋升等（含「28度晨会员工加薪及解雇名单」反例：即使命中 28 度归属与晨会场景也优先按敏感拦截）；
  - `external`：小吃铺、地摊、园区门口、铺位选品、文旅园区、景区配套、文创街区/集市、颐和公园、金河社区、海外独立站、《定位》、森水长河、学习助手、蝴蝶生活，以及文旅/景区/文创/地产/独立站等硬排除词；餐饮/住宿等业态词在**同一分句内**前后 12 字出现营销/业务/经营/开业/探店/老板等外部经营语境词才拦截（如「外部餐厅营销/业务」「外部餐厅经营」），按句/分句切分避免把「28度晨会：营销排班。午餐去餐厅」误判为外部餐厅；健身房/俱乐部等外部同业组织仅在出现「外部/第三方/竞品/同行」等归属限定词时拦截（如「外部蓝鲸俱乐部泳训」「第三方健身房会籍」）；**不再依赖追加外馆后缀黑名单**。
  - `unclear`：缺少可解释的正向本馆主体证据，或主体证据不可靠。正向证据仅来自两类：① **归属元数据**（`note.venue / venueName / venue_name / organization / organizationName / store / storeName` 或 `metadata.venue / metadata.venueName / metadata.organization / metadata.store` 等显式字段指向 28度/活水馆）或 ② **明确本馆作为会议主体的句子**（句首 `28度晨会/28度活水馆…`、会议主题/归属标签、明确围绕/在本馆召开等）。**单纯提及、参考/对标/学习等引用位置、温度数值（按每次出现独立判断，同一句「28度晨会：泳池水温保持28度」首个 28度 为主体、第二个为温度）、否定/排除、他馆主体与本馆混淆、联合主体冲突、疑问/待确认/不确定表述均不能作为公开依据**；泳训、永训、会籍等通用词亦不能证明本馆主体。含「外部蓝鲸水上中心晨会：参考28度排班」「非28度项目晨会」「蓝鲸俱乐部晨会：对标28度运营」「蓝鲸健身房晨会：参考28度营销」「青禾体育晨会：参考28度排班」、正文/逐字稿仅引用、否定及不确定变体，均失败关闭为仅总监可见。
  - **第六轮：多来源分别提取 + 双向冲突判定**：`buildMeetingSubjectSources` 把 **元数据、标题、摘要、章节（`chapter_timeline` 等）、逐字稿** 五类来源分开送入主体分析，每类独立抽取明确主办方（句首 `<机构> + 晨会/早会/例会/周会/月会/复盘会/会议/经营会/总结会/培训会`、`本次会议由/在/于 <机构> 召开/主办/组织/承办/举行/举办/主持/进行/负责`、`会议主办方/组织方/承办方/召开方/会议归属/所属场馆/所属门店/所属机构：<机构>` 等标签）与本馆主体。**双向判定**：只要任一来出现其他机构明确主办/主体证据，同时任一来源（含元数据）出现本馆主体证据，即判主体冲突；冲突、否定、排除、不确定均失败关闭为 `director_only/unclear`，**单条正向证据不得覆盖其他来源的矛盾**。不依赖具体馆名黑名单，任意陌生机构名均可被泛化抽取。三个核心冲突用例（均带图）：① `venue=28度活水馆` + 标题「蓝鲸游泳馆晨会」+ 正文「本次会议由蓝鲸游泳馆召开，前台排班」；② 无元数据 + 标题「28度晨会」+ 正文「会议主办方：蓝鲸游泳馆。前台排班」；③ 标题「蓝鲸游泳馆晨会」+ 正文「28度晨会：前台排班」→ 均判定 `conflict=true`、`otherOrganizers` 含「蓝鲸游泳馆」、`unclear/director_only`。
  - **第八轮：按来源保留原文 + 来源内折叠软换行补充扫描 + 主办/会议归属标记完整解析**：`analyzeSubjectSource` 对每个来源（标题/摘要/章节/逐字稿）保留原文扫描，并额外仅在该来源内部扫描 `foldSoftLineBreaks` 折叠软换行后的文本（去掉换行及紧随列表符号，可重连「由蓝鲸游泳馆\n主办」「由\n蓝鲸游泳馆\n主办」「主\n办」「会议归属\n不明」等断行）；元数据逐值独立处理；**绝不跨字段/跨来源拼接**。每个主办或会议归属标记（`主办/承办/组织/召开/举办/主持/协办/统筹` 及 `主办方/主办单位/承办方/会议归属/所属场馆/所属门店/所属机构/归属` 等）必须完整解析出主体且主体唯一指向本馆，否则失败关闭 `director_only/unclear`：其他机构/本馆并列/联合/省略「等」→ 冲突 `conflict`；`不明/未明/待定/未知/未确定/不清楚/由不明机构主办`、空标签、悬空标记（如「会议归属」「主办方。」）及通用代词/部门 → `unresolvedOrganizer=true`、`triage_reason` 含「主办声明主体无法确认」；否定扩展覆盖 `不是由28度…主办`、`并非由本馆主办`、`不是由蓝鲸…主办` 等。混合多声明逐条核验：全部指向本馆（如两次均 28度活水馆）仅可判为常规业务线索（第九轮起仍默认仅总监可见，须总监逐场公开）；任一条指向他馆/不明即待审。无主办/归属声明但明确本馆的常规会议（如「28度晨会：水温检查和前台排班」、`venue=28度活水馆` + 普通会议正文）同样仅作常规线索分类提示、默认仅总监可见。
  - **第七轮：主办声明识别独立于会议名词 + 主体无法确认转总监待审**：不再要求句中出现「会议/晨会」等会议名词——`主办：<机构>`、`主办方/主办单位/承办方/承办：<机构>` 等简写或强标签（支持全半角冒号、空格、破折号、括号 `【主办】`/`（主办：…）`、Markdown 粗体、列表符号及标签后换行/换行后列表再接机构名）、被动句 `由 <机构> 主办/承办/组织/召开/举办/举行/主持/协办/统筹`（含 `由\n<机构>主办`）、主动句 `<机构>主办/主持召开…/主办：前台排班`（按分句/冒号片段锚定，动词后须收束或接会议/活动，避免把「前台负责排班」「教练组织学员训练」误判为主办声明）、以及独立于会议名词的标题文档类主体 `<机构>工作总结/工作汇报/工作复盘/述职报告/工作报告`（如「蓝鲸游泳馆工作总结」）统一泛化抽取，不依赖任何馆名黑名单。三组带图核心案例：① 标题「28度晨会」+ 摘要/文稿「主办：蓝鲸游泳馆。前台排班。」；② 标题「28度晨会」+ 摘要/文稿「由蓝鲸游泳馆主办。前台排班。」；③ `venue=28度活水馆` + 标题「蓝鲸游泳馆工作总结」+ 摘要/文稿「主办：蓝鲸游泳馆。前台排班。」→ 均 `conflict=true`、`otherOrganizers` 含「蓝鲸游泳馆」、`director_only/unclear`。**存在主办声明但主体无法确认**（代词/通用部门或角色/占位词/空标签，如「主办：我们」「由团队主办」「主办：待定」「主办单位：。」「由前台组织晨会」「由店长主持晨会」，或并列主体拆开后无法确认）→ `unresolvedOrganizer=true`，`triage_reason` 含「主办声明主体无法确认」，转 `director_only/unclear` 待总监复核；并列主办（`A、B`、`A与B`、`A与B联合主办`）拆分为多个主体，本馆与其他机构同时出现即冲突。保留本馆常规正例（`主办：28度活水馆。前台排班。`、`由28度活水馆主办。前台排班。`、`28度活水馆工作总结：前台排班`、`28度晨会：水温检查和前台排班` 等仅作为常规线索分类提示；第九轮起一律默认仅总监可见，须总监逐场确认公开）。
- **第 3 类（仅分类提示）**：必须**同时独立命中**有效正向本馆主体证据（归属元数据或明确本馆作为会议主体，且所有来源合并后无其他主办方冲突、无引用/否定/不确定）与 28 度常规业务场景词（晨会/闭馆开馆/营销直播运营/体测小程序/门店业绩复盘/泳池排班/续费/前台等；泳训/永训/会籍仅作为场景词，不能替代主体证据），且未触发敏感、外部排除词；归属与场景词表严格互斥。满足时仅返回 `triage_status='auto_team'` 作为历史分类提示码、`visibility='director_only'`，`triage_reason` 明确标注「常规业务线索（仅提示，不代表可公开）…默认仅总监可见，须总监逐场确认公开」。**第九轮起不再自动公开**：保留本馆常规会分类正例（「28度晨会：水温检查和前台排班」「28度晨会：泳池水温保持28度」「28度活水馆晨会：水温保持28度与营销排班」），但均默认仅总监可见，仅在总监逐场点击「向经理公开」后对经理与白名单市场部可见。
- **展示文本全量审查**：`collectMeetingReviewText` 将标题、原始正文/清洗摘要、逐字稿、`chapter_timeline` 章节标题、解析后的章节/金句/录音信息/配图替代文本全部纳入分诊（例如正文与逐字稿均干净、仅 `chapter_timeline` 含「薪资调整」时仍判 `sensitive` → `director_only`）。
- **预检与不完整同步失败关闭（脚本 + core + 数据库三层）**：`contentComplete` 默认 `false`。逐字稿子命令失败/超时（含 `success=false`）、`success=true` 但 `data={}` / 空串 / 纯空白文稿（换行/制表符/空格）、或清洗后摘要/文稿为空串/纯空白，以及任一白名单配图下载失败（含部分失败）均标记不完整。`--dry-run` 预检对所有会议一律输出 `visibility=director_only`、`publishable=no`（含白名单配图时仍显示 `images=allowed:N/rejected:M/unverified:N`，但不再输出 `visibility=unverified` / `publishable=unverified`，绝不出现 `visibility=team` 或 `publishable=yes`）；不完整时额外输出 `incomplete_preview=...`、`triage=unclear` 且退出码 `1`。core `finalizeMeetingIngestPayload` 无论 `contentComplete`、`triage` 或 `forceVisibility` 参数为何，始终输出 `visibility='director_only'`、`forceVisibility=false`，并以 `autoPublishBlocked` 标记同步载荷中的自动公开企图被拦截；SQL 层独立复核空白文稿/摘要（`[[:space:]]` 覆盖换行/制表符）与完整性。首次不完整同步保留 `director_only` 并把 `auto_team` 分诊降级为 `unclear`；既有成功版本遇到不完整或降级载荷时 SQL 原子保留原主档、原配图、原可见范围/锁定与内容指纹，不更新、不删除，返回 `applied:false / preservedExisting:true`；同步脚本对不完整同步输出 `incomplete=yes` 并以退出码 `1` 提示重试。完整恢复后仍默认 `director_only`，仅总监逐场人工确认后才可公开（或恢复人工撤回/锁定状态）。
- **总监人工决定、内容版本与失败保旧（第九轮核心）**：网页端总监切换公开/隐藏后写 `visibility_locked_by_director=true` 与 `visibility_locked_at=now()`，这是唯一的公开/撤回路径；`--force-visibility` 已废弃，仅兼容旧自动化参数，不改变可见范围。SQL 在 `meeting_notes.content_hash` 记录内容指纹（标题、来源链接、类型、录制时间、时长、参会人、内容类型、录音信息、纪要、逐字稿、章节、金句、白板图 assetId/sha256/alt/排序，与迁移回填口径一致）：① **同版本重跑**（指纹一致）保留总监人工公开 `team` 或人工撤回 `director_only` 的决定与锁定时间，同步载荷中的 `visibility='team'`、`forceVisibility=true` 均不能覆盖；② **内容变化**（任一被指纹覆盖字段变化，含白板图替换）使旧公开确认失效：若原为人工公开 `team`，重置为 `director_only` + 解除公开锁（`contentChanged=true`、`requiresDirectorReview=true`），必须总监重新确认后才可再次公开；若原为人工撤回 `director_only` 锁定，则继续保持 `director_only` 并保留撤回锁；③ **失败/不完整同步**原子保留既有成功版本、配图、可见范围与锁定，不更新内容指纹；④ 首次同步与历史回填一律 `director_only`，`triage_status` 仅作提示。

### 元数据可信度限制（第六轮明确披露）

- **非密码学可信**：`venue / organization / store / metadata.*` 等归属字段来自同步输入（GetNote 导出或上游载荷），本系统只做字段读取与主体冲突比对，**不验证其来源真实性、签名或是否被人工误填/污染**。元数据写成本馆不代表该会议真的在本馆召开；元数据写错馆或混入外部机构时会判冲突/非本馆而失败关闭（第九轮起即使分类为常规线索也默认仅总监可见，须总监人工确认公开）。
- **元数据不能单独覆盖文本矛盾**：元数据正向 + 任一文本来源出现其他主办方 → 冲突失败关闭；元数据正向 + 文本否定/疑问/温度或排除表述 → 同样待审；元数据含外部机构 → 冲突 `unclear/director_only`。因此不会出现「单条正向元数据覆盖标题/摘要/章节/逐字稿矛盾」。
- **缺失或过时**：上游常不提供这些显式字段；缺失时仅依靠标题/摘要/章节/逐字稿中明确本馆作为会议主体的句式，若正文只有泛化词则失败关闭待总监人工复核。过时/复用的元数据与真实会议不符时也可能产生误判，最终以总监人工复核与锁定为兜底。
- **解析边界**：泛化抽取依赖中文句式与标点（句首主体、召开/主办归属句、主办方标签），对无标点口语转写、代词指代（「这边/我们店」）、反讽或复杂嵌套语义可能漏抽或误抽；因此所有无法确认或冲突情形均失败关闭为仅总监可见，而不是自动公开。

### 历史参考资料（已按脱敏要求移除）

> 此前轮次在本机留下的历史只读预览记录包含真实会议标题与内容，按仓库脱敏要求不随代码提交；本版验收仅使用离线合成数据，未接入 GetNote/真实数据/生产，不保留任何真实会议标题、字数或逐条统计。当前版本（第九轮起）所有新同步与历史回填均默认仅总监可见，分类仅作提示，公开须总监逐场确认。

## 3. 持久化白板配图与数据库架构

- 迁移：`sql/20261227_tasks_meeting_notes.sql`；回滚：`deploy/tasks-meeting-notes-rollback.sql`（均单事务、幂等、末尾 `DO $verify$` 自检 + `NOTIFY pgrst, 'reload schema'`）。
- 新表：`assessment_private.meeting_notes`（第九轮新增 `content_hash` 内容指纹列，并对已有旧表 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`）、`assessment_private.meeting_note_assets`；RLS 开启且 **0 条 policy**；schema/表/序列/函数权限从 `PUBLIC, anon, authenticated, service_role` 及 `marketing_bff, crm_pool_bff`（若存在）收回。
- **第九轮迁移历史数据策略**（迁移内幂等执行并由末尾自检约束）：① 回填既有记录 `content_hash`；② 旧自动公开记录（`visibility='team' AND NOT visibility_locked_by_director`）一律 `UPDATE` 为 `director_only`、`visibility_locked_by_director=false`、`visibility_locked_at=NULL` 转总监待审；③ 已由总监人工公开（`team` + lock=true）或人工撤回（`director_only` + lock=true）的记录与锁定时间原样保留；④ 迁移自检新增 `content_hash` 列存在且不得存在 `visibility='team' AND NOT visibility_locked_by_director` 的记录。
- 复用既有 3 个最小权限角色（零新增 JWT 密钥）：
  - `assessment_ingest_meeting_note(jsonb)` → 仅 `assessment_task_ingester`；
  - 4 个总监端 RPC（列表/详情/切换/配图）→ 仅 `assessment_director_reader`；总监列表/详情返回 `version` 与 `contentHash`（`content_hash`）；`assessment_director_meeting_mutate` 公开（`team`）必须在同一条 `UPDATE` 中匹配 `content_hash = version`（支持 `version`/`contentHash`/`expectedVersion`/`content_hash` 载荷键），缺失版本抛 `22023`（BFF 400）、过期版本抛 `40001`（BFF 映射 `CONFLICT` 409），不更新任何字段；撤回（`director_only`）不要求版本匹配、立即写入锁定；迁移自检额外确认该 RPC 函数体包含 `content_hash` 比对与 `40001` 拒绝分支；
  - 3 个经理端 RPC（列表/详情/配图）→ 仅 `assessment_manager_reader`，SQL 层硬性强制 `visibility='team'`；`director_only` 的摘要、逐字稿与图片字节在数据库层直接拒绝；关联任务统计只计 `visibility='team'` 且 `open/pending_review/done`，绝不计入 `draft` 或 `director_only`。
  - 全部新增公开 RPC 均为 `SECURITY DEFINER` + `SET search_path = pg_catalog`；列表不返回 `transcript_text` / `content_base64`，逐字稿走详情按需读取。
- **同步原子性与失败关闭（`assessment_ingest_meeting_note`）**：
  - `contentComplete` 默认 `false`（失败关闭）；`applied/incomplete/preservedExisting/visibilityOverrideBlocked` 明确回执；
  - 数据库层独立复核完整性：即使调用方传 `contentComplete=true`，只要 `transcriptText` 或 `summaryMd` 为空串/纯空白（`^[[:space:]]*$`，覆盖空格/换行/制表符）即判不完整，`incompleteReason` 标注 `transcript_empty` / `summary_empty`；
  - 既有 `note_id` 收到不完整载荷（`contentComplete=false`、空白文稿/摘要、或 complete 载荷但逐字稿/配图/摘要被降级为空）时，RPC 在任何 UPDATE/DELETE 之前提前返回并原子保留既有成功版本（含原 `visibility` 与 `visibility_locked_by_director` 人工锁定决定），配图一行不动；
  - **所有完整/不完整同步一律禁止自动公开**：SQL 忽略载荷中的 `visibility='team'` 与 `forceVisibility=true`（返回 `autoPublishBlocked` / `forceVisibilityIgnored`），首次写入一律 `visibility='director_only'`；`triage_status='auto_team'` 仅作提示，不完整时仍降级为 `'unclear'`；
  - 既有记录按 `content_hash` 判断版本：同版本重跑保留总监人工公开/撤回决定与锁定（`decisionPreserved=true`、`contentChanged=false`）；内容变化使公开确认失效（公开 `team` → `director_only` + 解锁，`contentChanged=true`、`requiresDirectorReview=true`；人工撤回锁定保持 `director_only` + 锁定）；不完整/降级载荷提前返回原子保留原主档、配图、可见范围、锁定与内容指纹（`applied:false / preservedExisting:true`）；
  - **配图实际字节校验与行锁串行化（第十一轮）**：`assessment_ingest_meeting_note` 在任何写入前预校验全部配图（≤12 张，逐张 base64 格式/大小上限、`decode` 后 `octet_length` 与声明 `byteSize` 比对、`encode(sha256(decode(...)),'hex')` 与声明 `sha256` 比对），任一不一致（含补新图沿用旧摘要、部分图不一致）抛 `22023` 回滚整条 RPC，绝不产生部分更新并保留既有版本/配图/公开或撤回锁定/内容指纹；合法时版本指纹使用实际解码字节 sha256+长度。存在既有会议时先 `SELECT ... FOR UPDATE` 锁定该行再读取当前可见范围/锁定/内容指纹并判定，保证原生 PostgreSQL 独立双连接并发下：同版本同步不会用旧快照 `team` 覆盖并发撤回；变更同步与旧版本公开并发最终必落到新版本 `director_only`（旧版本公开 409/`40001` 或已被变更重置）；撤回始终立即生效；
  - 仅完整同步才清理过期配图；总监人工公开/撤回决定是唯一公开路径，且无法被同步载荷或 `--force-visibility` 覆盖。
- 既有任务口径最小兼容：`task_assignees` / `tasks` 的 CHECK 允许 `role='marketing'`，`director_only` 严禁指派给 `manager` 或 `marketing`；迁移种子新增受控责任人档案 `marketing_ranmengting`（白名单市场部负责人，市场部负责人，仅姓名/角色/别名，无手机号）。`assessment_manager_tasks_list` / `assessment_manager_task_submit` / `assessment_ingest_task_draft` 最小调整以兼容该角色；经理任务列表补充 `sourceNoteId` 供跳回来源会议；回滚脚本恢复三份原始函数与原始约束。
- 白板配图：同步脚本仅允许 `https` 的 `*.umiwi.com` / `*.biji.com`（禁止账号密码、自定义端口、重定向），流式限制 `<= 3 MiB`，按魔数校验 PNG/JPEG/WebP/GIF 后将 base64 存入 `meeting_note_assets`；**SQL 入库层（第十一轮）独立用数据库内置 `decode`/`octet_length`/`encode(sha256(decode(...)),'hex')` 按实际解码图片字节重算长度与 SHA-256，与声明 `byteSize`/`sha256` 任一不一致立即报错回滚整条 RPC（写入任何主档/配图前完成预校验，既有成功版本、配图、可见范围与锁定原样保留）**，内容指纹也使用实际解码字节的 SHA-256 与长度（迁移回填同步改为按实际解码字节重算既有记录）；并把 `summary_md` 的临时签名外链改写为 `/assessment/api/tasks/meetings/<note_id>/assets/<asset_id>`；未成功持久化的外链图片引用会从正文移除，绝不裂图/热链。
- BFF `GET /api/tasks/meetings/:noteId/assets/:assetId`：校验登录会话与会议可见权限后输出二进制流，响应头包含 `Content-Type`、`X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'`、`Cache-Control: private, max-age=86400`；复用现有 4179 与 Nginx `/assessment/api/tasks/...` 分流，无 Nginx 变更。
- Markdown 安全：前端 `MeetingNotes.tsx` 使用纯 React 节点白名单渲染，不使用 HTML 注入；链接仅允许 `https://`，图片仅从受鉴权的持久化资产区加载；服务端 `sanitizeMeetingMarkdown` 再次移除原始 HTML 标签并把 `javascript:` / `data:text/html` / `vbscript:` 链接降级为纯文本（纵深防御）。

## 4. 同步脚本

`operations-console/scripts/sync-getnote-meetings.mjs`（已纳入 `deploy/build-release.sh` 发布包）：

- `--note-id <note_id>`：单场同步（供每小时 `GetNote会议秘书` 自动化调用）；
- `--since <YYYY-MM-DD>`：批量回填（默认 Asia/Shanghai 当日 00:00 起，按游标翻页）；
- `--dry-run`：仅调用本机 `getnote` CLI 拉取并打印分类提示/图片/字数摘要，不写数据库、不下载图片、无需上游配置；所有会议固定输出 `visibility=director_only`、`publishable=no`（含白名单配图仅额外显示 `images=.../unverified:N`），绝不输出 `visibility=team`、`visibility=unverified`、`publishable=yes` 或 `publishable=unverified`；
- `--force-visibility`：已废弃，仅为兼容旧自动化参数保留解析，不会改变可见范围，也不能覆盖总监逐场决定（实际同步载荷恒为 `visibility='director_only'`、`forceVisibility=false`）；
- `--env <path>`：默认读取 `TASK_INGEST_ENV` 或 `$HOME/.config/coachmate/task-ingester.env` 中的 `TASK_INGEST_BASE / TASK_INGEST_API_KEY / TASK_INGEST_TOKEN`；只通过 `https://<host>/rest/v1/rpc/assessment_ingest_meeting_note` 写入，日志与报错绝不回显密钥/令牌或私密内容。
- **失败语义**：`getnote note transcript` 回退失败/超时不再静默当作空逐字稿（返回 `transcriptFailed=true`）；逐字稿与白板配图独立失败、部分配图失败均置 `contentComplete=false` 且 `incompleteReason` 记录原因（`transcript_fetch_failed` / `image_fetch_failed:<序号>:<错误码>`），输出 `incomplete=yes`；既有版本被 SQL 原子保留时输出 `applied=no / preserved_existing=yes`；只要存在不完整条目脚本退出码为 `1` 以便每小时自动化告警重试，完整恢复后退出码恢复 `0`。

## 5. 修改文件清单

新增：
- `operations-console/src/meeting-notes-core.mjs`
- `operations-console/sql/20261227_tasks_meeting_notes.sql`
- `operations-console/deploy/tasks-meeting-notes-rollback.sql`
- `operations-console/scripts/sync-getnote-meetings.mjs`
- `operations-console/web/src/components/MeetingNotes.tsx`
- `operations-console/test/support/meeting-notes-mock.mjs`
- `operations-console/test/meeting-notes.test.mjs`
- `operations-console/test/meeting-notes-db-runner.mjs`
- `operations-console/test/meeting-notes-db.mjs`
- `operations-console/test/meeting-notes-native-db.mjs`
- `operations-console/e2e/meeting-notes.spec.ts`
- `operations-console/e2e/meeting-notes.playwright.config.ts`
- `operations-console/docs/MEETING-NOTES-DELIVERY.md`
- `operations-console/docs/meeting-notes/screenshots/*.png`（18 张双端截图）

修改：
- `operations-console/src/rbac-core.mjs`（`parseTasksViewerPhones` / `isTasksViewerActor` / `canAccessTasks` / `TASKS_MARKETING_VIEWER_ID` / `resolveTaskActorId`）
- `operations-console/src/tasks-upstream.mjs`（7 个会议 RPC 客户端 + 白名单市场部 `taskActorId` 映射）
- `operations-console/src/http-app.mjs`（任务盯办白名单放行、`tasksViewer` 能力、会议列表/详情/切换/配图路由与二进制响应头、`/tasks` 静态壳鉴权）
- `operations-console/server.mjs`（`WEB_TASKS_VIEWER_PHONES` 读取与启动日志 `tasksViewerWhitelist` 数量）
- `operations-console/web/src/lib/types.ts`、`operations-console/web/src/lib/api.ts`
- `operations-console/web/src/App.tsx`、`operations-console/web/src/components/AppLayout.tsx`（白名单市场部默认落点与侧栏/底栏入口）
- `operations-console/web/src/pages/TasksPage.tsx`（双端会议区、关联任务联动、来源会议跳转、市场部责任人标签）
- `operations-console/web/src/styles/global.css`（会议纪要双端样式）
- `operations-console/test/support/tasks-mock.mjs`（会议 mock 方法、市场部责任人、`sourceNoteId`、`taskActorId`、重置种子）
- `operations-console/scripts/mock-server.mjs`（会议纪要 E2E 隔离场景 `MOCK_TASKS_SCENARIO=meeting-notes` 与 `POST /__mock__/reset`）
- `operations-console/deploy/build-release.sh`（发布包纳入同步脚本）
- `operations-console/package.json`（新增 `test:e2e:meeting-notes`）

## 6. 验证结果（本地真实执行）

| 门槛 | 命令 | 结果 |
|---|---|---|
| TypeScript 类型检查 | `npm run typecheck` | 退出码 `0` |
| 全量单测（含新增 meeting-notes-core / RBAC / BFF 会议接口与图片鉴权 / 同步脚本 / SQL 静态契约） | `npm test` | **277 tests / 277 pass / 0 fail** |
| PGlite 真实 SQL + 真实 BFF 集成 | `PGLITE_MODULE=<本机 PGlite 入口> node test/meeting-notes-db.mjs` | **ALL PASSED (pglite): 723 checks** |
| 原生 PostgreSQL 17 + 真实 BFF 集成 | `MEETING_NOTES_PG_URL=postgresql://<user>@127.0.0.1:<port>/<db> node test/meeting-notes-native-db.mjs` | **ALL PASSED (native-postgresql): 730 checks**（含独立双连接交错 7 项） |
| Playwright 双端真实浏览器（桌面 1440×900 + 手机 iPhone 390×844，场景 1/2/3） | `ASSESSMENT_SCREENSHOT_DIR=<截图目录> npx playwright test --config e2e/meeting-notes.playwright.config.ts` | **8 passed / 0 failed**（4 用例 × 双端） |
| 既有任务盯办 + 营销回归 E2E | `E2E_USE_MOCK_SERVER=1 npx playwright test --config e2e/playwright.config.ts e2e/tasks.spec.ts e2e/marketing.spec.ts` | **8 passed / 6 skipped（按项目互斥跳过）/ 0 failed** |
| 发布包 | `npm run package` | 通过；tar 含同步脚本、迁移、回滚与 `meeting-notes-core.mjs` |
| 真实只读干跑 | `node scripts/sync-getnote-meetings.mjs --since 2026-12-21 --dry-run` | **历史记录，非本版复跑**：原 7 场统计缺执行时刻与提交 SHA 来源，无法归属本版；本版仅使用离线合成数据，未接入 GetNote/真实数据、未重跑真实预检 |

### 复审整改补充证据（合成反例 + 超时/部分失败覆盖；第九轮起取代自动公开，旧轮次中 team/自动公开描述仅为历史记录）

- 第十一轮复审（会议同步 SQL 按实际解码图片字节校验 SHA-256/长度、行锁串行化与原生双连接受控交错；全部离线合成数据，未接入 GetNote/真实数据/生产）：
  - 资产校验与版本实际值：`assessment_ingest_meeting_note` 在任何主档/配图写入前预校验全部 `assets`，使用数据库内置 `decode(v_b64,'base64')`、`octet_length(...)`、`encode(sha256(decode(...)),'hex')` 对实际解码图片字节重算长度与 SHA-256，分别与声明 `byteSize`、`sha256` 核对；任一不一致抛 `22023` 整笔回滚（不触碰既有主档、配图、可见范围/锁定与内容指纹）。合法载荷的内容指纹改用实际解码字节的 sha256 与 length（`jsonb_build_object('sha', encode(sha256(decode(...)),'hex'), 'size', octet_length(decode(...)), ...)`）；迁移回填也改为按实际解码图片字节重算所有既有记录 `content_hash`，迁移自检新增检查 ingest 函数体包含 `sha256(decode` 与 `FOR UPDATE`。
  - 行锁串行化：存在既有会议时，ingest 先 `SELECT ... FROM meeting_notes WHERE note_id=? FOR UPDATE` 锁定该行再读取当前可见范围/锁定/内容指纹并计算判定；总监 mute 的公开仍用单条 `UPDATE ... WHERE content_hash=?` 行锁+版本比对。原生 PostgreSQL 17 独立双连接（受控事务交错，监控 `pg_stat_activity.wait_event_type='Lock'` 确认阻塞点）验证：① 总监连接先持锁撤回（未提交），同版同步连接等待撤回提交后读到 `director_only`+锁定并保留决定（`decisionPreserved=true`），未用旧快照 `team` 覆盖撤回，三位查看者保持 404；② 同版同步先持锁保留 `team`，撤回连接等待后仍立即生效为 `director_only`；③ 变更同步 V2 先持锁未提交，旧页携带 V1 版本公开等待，同步提交后公开因实际新版本 H2 不匹配被 `40001` 拒绝，最终 V2 待审且三位查看者不可见；④ 总监先持锁公开 V2 未提交，变更同步 V3 等待，公开提交后同步读到内容已变化重置为 V3 `director_only`+解锁，不保留 `team`。
  - 资产回归（PGlite 与原生 PG 同步覆盖）：`gm_test_r11_reuse_sha` 补新图沿用旧 `sha256`（实际解码字节为另一张 PNG）被拒绝，旧公开版本、旧图字节、内容指纹与快照逐字段一致；声明 `byteSize` 与实际解码长度不一致同样拒绝保旧；`gm_test_r11_partial` 两张配图中首图有效新图、次图实际字节与声明摘要不符，整笔拒绝且原两张配图字节/主档/可见范围/指纹未变（无部分更新）；`gm_test_r11_replace` 正常换图（声明摘要与长度匹配实际字节）生成新版本并重置 `director_only` 待审，旧版本公开返回 409，三位查看者（经理周/钱与白名单市场部负责人）列表排除且详情/配图 404，总监详情返回新版本且可见新图字节，按新版本确认公开后三位可见新图字节，撤回后恢复 404。迁移幂等、回滚两次、重迁与权限矩阵回归全部通过。
  - 验证汇总：`npm run typecheck` 退出码 0；`npm test` 277/277；PGlite 723 checks、原生 PostgreSQL 17+BFF 730 checks（含原生独立双连接交错 7 项）；双端 Playwright 8 passed（桌面 1440×900 + iPhone 390×844）；`npm run package` 通过。
  - 残余风险（第十一轮）：① SQL 校验的是「声明摘要/长度与实际解码字节一致」及大小/格式上限，若上游同时伪造实际图片字节与匹配摘要（且通过脚本侧域名/魔数校验），数据库无法判断图片语义内容是否合规，仍依赖来源白名单与总监逐场复核；② 数据库未在 SQL 层嗅探 PNG/JPEG/WebP/GIF 魔数（脚本侧已有魔数校验），直接绕过脚本向 ingester RPC 提交任意符合大小上限且摘要自洽的字节会被存储但默认仅总监可见；③ 行锁仅针对已存在会议行，首次并发插入由 ON CONFLICT 决定最终内容且恒为 `director_only`；超级用户绕过 RPC 直改表不在防护范围；④ 依赖 PostgreSQL 内置 `sha256(bytea)`（PostgreSQL 11+，本版原生 17 与 PGlite 均通过）。
- 第十轮复审（总监公开版本并发保护：旧页不得发布后台已更新的敏感新版本；全部离线合成数据，未接入 GetNote/真实数据/生产）：
  - 离线复现（修复前基线与 SQL 行为）：总监读取 V1 详情后后台同步敏感 V2（内容变化 → SQL 按内容指纹重置 `director_only` 并生成新版本 H2），旧页仅凭 V1 页面发 `PATCH {visibility:'team'}` 在修复前返回 200 并把 V2 直接写成 `team`（`R10_REPRO` 记录：`detailHasVersion:false, patchStatus:200, storedVisibility:team, summaryHasV2:true`）。
  - 修复：总监列表/详情 DTO 返回 `version` 与 `contentHash`（= `content_hash`）；前端 `MeetingNoteItem` 保存版本，公开时 `tasksApi.setMeetingVisibility(noteId, visibility, version)` 携带当前展示版本；`validateMeetingVisibilityPayload` 对 `team` 强制要求版本（缺失 400 `INVALID_INPUT`），撤回允许无版本或携带旧版本；`assessment_director_meeting_mutate` 用单条 `UPDATE ... WHERE note_id=? AND content_hash=?` 原子比对并公开，缺失版本 `22023`、过期版本 `40001`（`mapTasksRpcError` 映射为 409 `CONFLICT` + `field=version` + 中文提示），`ingester`、经理端 RPC 及直接表权限均无旁路；撤回 `director_only` 无需版本立即生效；前端捕获 409 仅提示「会议内容已更新，请重新查看并确认」并 GET 刷新最新版本供总监复核确认，绝不自动重试 PATCH；迁移自检检查 RPC 函数体包含 `content_hash` 与 `40001`。
  - 端到端验证（PGlite/原生 PG 各 707 checks；全部合成）：`gm_test_r10_race` 总监详情/列表版本 H1→同步敏感 V2→旧页携带 H1 PATCH 得 409 且仍 `director_only`、V2 未被公开；BFF 缺失版本 400；直接以 `assessment_director_reader` 调用旧 RPC 缺失版本得 `22023`、携带过期 H1 或 `contentHash=H1` 得 `40001` 均不改状态；同步载荷伪造 team/forceVisibility 仍不能公开；旧页拒绝后两位经理（周/钱）与白名单市场部负责人列表均无该会议且详情/白板图 404，而总监详情返回 V2 内容与新版本 H2；总监按 H2 重新确认公开成功，三位查看者完整可见摘要/章节/逐字稿/白板图；撤回携带过期 H1 或直接 RPC 不带版本均立即成功并恢复三位 404；直接 RPC 携带 H2 可重新公开。`gm_test_r10_same` 验证同版本重跑后仍可用同版本公开、公开后同版本重跑保留决定、无版本撤回立即执行。`gm_test_r10_image_only` 验证同标题/摘要/逐字稿/章节/金句、仅同一 assetId 的白板图字节（sha256/byteSize/base64）变化也生成新版本并重置待审，旧版本 409、新版本公开后经理端取到新图字节且旧内容 404。`gm_test_r10_concurrent` 以 `Promise.all` 并发执行 V2 同步与旧页 H1 公开：无论谁先提交（PGlite 复跑为 409；允许 200 后立即被 V2 重置），最终行必须为 V2 内容、`director_only`、未锁定，三位查看者不可见，总监重新读取最终版本后公开成功。回归双库 BFF、迁移回滚、任务/草稿权限、类型检查与打包全部通过。
  - 双端 UI 与 e2e：修复 `e2e/meeting-notes.spec.ts` 导航时序（`loginUi` 等待 `/api/auth/login` 响应、登录卡片消失、`app-main` 与导航挂载并等待 `networkidle`；`navItemTexts` 等待导航项挂载稳定；非白名单市场部/教练显式等待预期导航项），并在场景 3 通过 mock 合成 `POST /__mock__/meetings/:id/bump` 模拟 V2 同步：旧页点击公开携带 V1 版本 → toast「会议内容已更新」、卡片刷新为 V2 版本与内容、PATCH 计数始终 1（无自动重试）、状态仍仅总监可见；再次手动点击携带 V2 版本后成功，经理端可见 V2 内容；撤回再次立即 404。双端 Playwright 连续复跑两次均 8 passed（桌面 1440×900 + iPhone 390×844）。
  - 残余风险（第十轮）：① 版本即内容指纹而非签名令牌，任何持有总监会话的客户端均可读取当前版本后公开（符合仅总监可公开的权限模型）；② 旧调用方若未升级传版本，所有公开请求会被拒绝（400/409），属于预期兼容收紧，撤回不受影响；③ 任意被指纹覆盖的展示字段/白板图变化都会导致待审，若上游仅修正元数据也可能需要总监重新确认（安全优先）；④ 并发公开与同步竞态最终一定落到新版本待审（或 409），不会让旧内容公开；⑤ 仅 mock-server 合成 E2E 场景暴露 `/__mock__/meetings/:id/bump`，默认 mock-server 不启用，不涉及真实同步接口。
- 第九轮复审（业务负责人已确认取代自动公开方案：所有新会与历史回填自动同步默认仅总监可见，分类仅作提示，仅经鉴权总监可逐场公开/撤回，全部离线合成数据，未接入 GetNote/真实数据/生产）：
  - 预检/脚本/core：`triageMeetingNote` 对常规业务会议仍给出 `triage_status='auto_team'` 分类提示，但 `visibility='director_only'`，`triage_reason` 明确「常规业务线索（仅提示，不代表可公开）…默认仅总监可见，须总监逐场确认公开」；`finalizeMeetingIngestPayload` 无论 `forceVisibility` 参数为何均输出 `visibility='director_only'`、`forceVisibility:false` 并标记 `autoPublishBlocked`；`--dry-run` 对常规正例（含图/无图）固定输出 `triage=auto_team visibility=director_only … publishable=no`，含白名单配图仅额外显示 `images=allowed:N/rejected:M/unverified:N`，绝不出现 `visibility=team`、`visibility=unverified`、`publishable=yes` 或 `publishable=unverified`；`--force-visibility` 仅兼容旧自动化参数解析、被忽略且不改变可见范围；单测新增第九轮专项（`meeting-notes-core 第九轮`）。
  - SQL 默认隐藏、内容指纹与人工决定：`assessment_ingest_meeting_note` 首次写入/未人工确认/内容变化一律 `director_only`，同步载荷中的 `visibility='team'` 与 `forceVisibility=true` 被忽略（`autoPublishBlocked=true`、`forceVisibilityIgnored=true`）；新增 `meeting_notes.content_hash` 覆盖标题、来源链接、类型、录制时间、时长、参会人、内容类型、录音信息、纪要、逐字稿、章节、金句及白板图 assetId/sha256/alt/排序；同版本重跑保留总监人工公开/撤回决定与锁定（`decisionPreserved=true`），任一内容变化使旧公开确认失效并重置待审（`contentChanged=true`、`requiresDirectorReview=true`；人工撤回锁定继续保留），不完整/降级同步原子保旧。迁移幂等转换旧自动公开记录为待审、回填内容指纹、保留人工锁定记录与锁定时间；迁移自检新增 `content_hash` 列存在且禁止 `visibility='team' AND NOT visibility_locked_by_director`。
  - PGlite/原生 PostgreSQL 17+BFF 端到端（各 680 checks）：`gm_test_r9_regular` 常规会议预检与首次 SQL 同步均默认 `director_only`；两位经理与白名单市场部负责人列表均不包含该会议且详情/白板图 404，总监详情与白板图 200；伪造 `visibility='team'+forceVisibility=true` 载荷仍不能公开；总监逐场公开后三位均可见完整摘要（`R9-SUMMARY-MARK`）、章节、逐字稿（`R9-TRANSCRIPT-MARK`）与白板图字节（PNG 一致），非总监（经理两人、白名单市场部负责人、非白名单市场部、教练）PATCH 全部 403，任务列表仍无草稿/私密任务、草稿箱权限不变；总监撤回即时恢复列表/详情/配图 404；同版本重跑在撤回后保留 `director_only`+锁定；摘要/文稿变化、仅章节变化、仅白板图变化分别把已公开会议重置为 `director_only` 待总监重新确认（即使载荷伪造 team/forceVisibility），重新确认后新内容可见；已公开版本遇不完整同步原子保旧且仍可读；人工撤回后内容变化仍保持 `director_only`+撤回锁定。历史迁移专项：`gm_test_legacy_auto_pub`（未锁定旧自动公开）迁移后转 `director_only` 待审且指纹回填；`gm_test_legacy_manual_pub` 人工公开保留、同版本重跑保持 `team`、内容变化重置待审、总监重新确认后可公开；`gm_test_legacy_manual_revoke` 人工撤回保留、同版本重跑保持 `director_only`+锁定；回滚两次幂等、回滚清理会议对象/恢复任务权限、正向重迁回归全部通过。
  - 双端操作提示与截图：总监端会议卡片/筛选/空态改为「仅总监可见·待公开」「分类提示：…」「分类提示（仅作参考，不自动公开）」「总监已确认」，说明强调所有新同步默认仅总监可见、分类结果仅作提示不自动公开、仅总监逐场公开/撤回覆盖纪要/章节/逐字稿/白板图；经理端仅展示「总监已逐场确认公开」的会议。mock 会议种子改为 1 场总监已确认公开 + 1 场常规业务默认仅总监可见待审 + 1 场敏感待审；双端 Playwright 8 passed（含常规会议默认隐藏标签/原因校验，经总监逐场公开后经理与白名单市场部负责人可见，待审会议公开/撤回即时 404），18 张截图已刷新。
  - 残余风险（第九轮）：① 分类规则误判已不会导致误公开（所有同步默认隐藏），但常规会议需总监逐场人工确认，增加审核工作量；② 内容指纹覆盖全部展示字段与白板图字节摘要，未展示的来源附件/上游元数据变化不触发重置；同标题同内容重跑视为同版本并保留决定；③ 历史迁移仅将带 `visibility_locked_by_director=true` 的记录视为人工确认，若历史上存在绕过网页端直改数据库的未锁定 `team` 记录会被保守转待审；④ 失败保旧与人工决定以总监最终复核为兜底；本版仅离线合成，未接触真实数据/GetNote/生产、不推送。
- 第八轮复审（按来源原文 + 折叠软换行补充扫描、禁止跨字段拼接、主办/会议归属标记完整解析且唯一指向本馆，全部离线合成数据，未接入 GetNote/真实数据/生产）：
  - 三组带图端到端（`gm_test_r8_case1/2/3`，每例 1 张合成白名单配图；单测 `meeting-notes-core 第八轮` 同步覆盖）：① 标题「28度晨会」+ 摘要/文稿「由蓝鲸游泳馆\n主办。」；② 标题「28度晨会」+ 摘要/文稿「由\n蓝鲸游泳馆\n主办。」；③ 标题「28度晨会」+ 摘要/文稿「会议归属不明。前台排班。」。预检均 `visibility=director_only`、`publishable=no`（无 `visibility=team`）；SQL 落库 `director_only` + `triage_status='unclear'`，前两例 `triage_reason` 含「主体冲突」且 `otherOrganizers` 含「蓝鲸游泳馆」，第三例 `unresolvedOrganizer=true`、`triage_reason` 含「主办声明主体无法确认」；每例配图已持久化（资产数 1）；**经理端列表不含该会议 ID/文本、经理端详情 404、经理端配图 404、总监端详情 200 且配图 200**。
  - 断行位置/混合多声明/否定/不明变体（单测 17 组断行位置 + 混合多声明/否定/不明 20+ 组；PGlite/原生 PG 端到端 `gm_test_r8_break_mixed`、`gm_test_r8_negation`、`gm_test_r8_unknown_synonym`、`gm_test_r8_unknown_only`、`gm_test_r8_crossfield` 带图）：折行涵盖「由/机构名内部/机构与动词之间/动词内部/冒号前后/句末标点前/空行/列表行/标题与元数据跨字段」；混合声明含本馆+他馆（逗号、分号、句号/换行、标签换行、被动换行、跨字段）→ `主体冲突`，本馆+不明/待定/不明机构 → `主办声明主体无法确认`；否定覆盖 `不是由28度活水馆主办`、`并非由本馆主办`、`不是由蓝鲸游泳馆主办` 等 → `否定/排除表述`；不明/悬空/空标签覆盖 `会议归属不明/未明/待定/不清晰`、`所属场馆不明`、`主办方不明/不明`、`由不明机构主办`、`会议归属`/`主办方。`/`主办：。`/`会议归属：。`；全部 `director_only/unclear`，经理列表排除、详情与配图 404、总监 200；`gm_test_r8_unknown_only`（无本馆主体证据）验证不明标记同样转总监待审。
  - 禁止跨字段拼接：单测验证摘要「会议归属」/「主办：」与文稿「28度活水馆。」不会被拼接成有效本馆声明，结果仍 `unresolvedOrganizer=true`、`director_only/unclear`；`gm_test_r8_crossfield`（摘要「会议归属」+ 文稿「28度活水馆。前台排班。」）带图端到端同样待审（经理列表排除/图文 404/总监 200）。`buildMeetingSubjectSources` 仍按来源保留含真实换行的原文，不输出拼接或折叠后的替代原文。来源内折叠可捕获仅摘要、仅文稿、仅章节或标题换行的断行声明（单测覆盖）。
  - （历史轮次记录，当时 auto_public 策略；第九轮已改为默认 director_only 且须总监逐场公开）本馆常规正例（带图端到端 `gm_test_r8_positive` 本馆断行声明「由\n28度活水馆\n主办。前台排班。」+ `gm_test_r8_positive_nodecl` 无任何主办/归属声明的「28度活水馆闭馆期泳池营销复盘」；单测 9 组）：预检 `triage=auto_team visibility=unverified`、`publishable=unverified`（不断言可公开），真实同步后 SQL `team/auto_team`，经理端列表包含、详情与配图 200、总监 200；`28度晨会：水温检查和前台排班`、`28度晨会：泳池水温保持28度`、`28度活水馆工作总结：前台排班`、`venue=28度活水馆` 普通正文、本馆换行标签/被动/主动句、混合双本馆声明均 `auto_team/team`。
  - 人工撤回与重同步：`gm_test_r8_positive_nodecl` 自动公开后总监人工撤回为 `director_only` → 经理详情/配图 404、列表排除；随后重同步同一完整载荷仍保持 `director_only` 且 `visibility_locked_by_director=true`、经理端持续 404。`gm_test_r8_case1` 冲突待审重同步保持 `director_only` 且快照不变 → 人工公开后经理列表/详情/配图 200，重同步保持 `team`+锁定 → 人工撤回后重同步保持 `director_only`+锁定、经理端恢复 404。
  - 历史各轮反例、敏感/外部拦截、不完整同步保旧、权限矩阵与回滚重迁全部随全量套件复跑通过（`npm test` 275 tests / 275 pass；PGlite 与原生 PostgreSQL 17 各 621 checks；双端 Playwright 8 passed；`npm run package` 通过）。
  - 残余风险（第八轮明确披露）：① 来源内折叠软换行按「去掉换行及紧随列表符号」实现，会把同来源内无标点的相邻行连成一行，可能将原本独立的业务短语误连为主办声明（失败关闭仅增加待审，不会错误公开），或把跨行名称与后续行拼接后在证据字符串中呈现较长实体（`otherOrganizers` 仍包含原始行/折叠后的可解释主体）；② 故意不跨字段拼接，因此主办声明若被拆到两个不同字段（如标题只写「由」、摘要开头写机构名）不会被合并识别，只会因悬空标记或缺少本馆主体而待审或被拦截；③ 中文规则对无标点口语、英文/多词机构名、代词、反讽、`主办蓝鲸` 这类无分隔符简写仍可能漏抽或误判，所有不确定/冲突均待总监人工复核；④ 元数据仍非密码学可信（详见「元数据可信度限制」）。
- 第七轮复审（主办声明独立于会议名词 + 简写标签/主动被动/跨字段冲突 + 主体无法确认，全部离线合成数据，未接入 GetNote/真实数据/生产）：
  - 三组带图端到端（`test/meeting-notes-db-runner.mjs` 的 `gm_test_r7_case1/2/3`，每例含 1 张合成白名单配图；单测 `meeting-notes-core 第七轮` 同步覆盖）：预检 `visibility=director_only`、`publishable=no`（不出现 `visibility=team`）；实际 SQL 落库 `director_only` + `triage_status='unclear'`，`triage_reason` 含「主体冲突」，`otherOrganizers` 含「蓝鲸游泳馆」；**经理端列表不含该会议 ID 与文本、经理端详情 404、经理端配图 404**；**总监端详情 200 且配图 200**。三组分别覆盖简写标签「主办：」、无会议名词被动句「由…主办」、`venue=28度活水馆` + 标题文档主体「蓝鲸游泳馆工作总结」+ 标签跨字段。
  - 标点/换行/陌生主体/跨字段变体（单测 18 组简写/标点/换行/主动被动变体 + 9 组跨字段/并列主办；PGlite/原生 PG 端到端 `gm_test_r7_punct_newline`、`gm_test_r7_chapter_cross`、`gm_test_r7_metadata_vs_doc`、`gm_test_r7_unknown_only` 带图）：全半角冒号、空格、`主办方/主办单位`、括号/粗体/列表、标签后换行及换行列表、标签与机构名跨行、`由\n<机构>主办`、主动句 `…主办`/`…主持召开晨会`/`…主办：前台排班`、随机陌生机构（云栖运动空间、松风书院、星港亲子中心、青禾体育）及元数据/标题/摘要/章节/逐字稿交叉冲突均判 `director_only/unclear`（有本馆证据时 `conflict=true`；无本馆证据时 `ownership=[]`、理由含「未明确命中本馆主体归属」），经理列表排除、详情与配图 404、总监 200；`gm_test_r7_unknown_only` 同时验证标题「松风书院工作总结」被泛化抽取为其他主体。
  - 主体无法确认（`gm_test_r7_unresolved` 带图 + 单测 10 组）：`主办：我们。`、`由团队主办。`、`主办：待定。`、`主办：某机构。`、`主办单位：。`、`主办：\n\n前台排班。`、`由前台组织晨会。`、`由店长主持晨会。`、元数据 `venue=门店` 等均 `unresolvedOrganizer=true`、`triage_reason` 含「主办声明主体无法确认」、SQL `director_only/unclear`、经理列表排除/详情 404/配图 404、总监 200。
  - （历史轮次记录，当时 auto_public 策略；第九轮已改为默认 director_only 且须总监逐场公开）本馆常规正例回归（`gm_test_r7_positive` 带图 + 单测 10 组）：`28度晨会：水温检查和前台排班`、`28度晨会：泳池水温保持28度`、`28度活水馆工作总结：前台排班`、`主办：28度活水馆。前台排班。`、`由28度活水馆主办。前台排班。`、`28度活水馆主办：前台排班`、`所属场馆：28度活水馆。前台排班。` 以及非主办语境（`由教练组织学员训练`、`业绩归属前台，前台负责排班`、`会议组织分工`）均 `auto_team/team`；带图正例预检明确 `triage=auto_team visibility=unverified`、`publishable=unverified`（不断言可公开），真实同步后 SQL `team/auto_team`，经理端列表包含、详情与配图 200、总监 200。
  - 重同步与人工锁定回归（第七轮 `gm_test_r7_case1`）：冲突会议重复同步保持 `director_only` 且快照不变，经理列表/详情/配图仍不可见；总监人工公开后经理列表包含、详情与配图 200，后续同步保持 `team` 且 `visibility_locked_by_director=true`；人工撤回后后续同步保持 `director_only` 且锁定，经理列表排除、详情与配图恢复 404。
  - 第六轮及更早轮次的历史反例、敏感/外部拦截、不完整同步保旧、权限矩阵与回滚重迁全部随全量套件复跑通过（`npm test` 274 tests / 274 pass；PGlite 与原生 PostgreSQL 17 各 555 checks；双端 Playwright 8 passed）。
  - 残余风险（第七轮明确披露）：① 主办声明采用可解释的中文规则/句式抽取，仍可能漏抽无标点口语转写（其中来源内软换行断行已在第八轮补充覆盖）、英文/多词机构名、代词与反讽等，也可能把含「组织/召开/主持/归属」等词的业务短语误判为主办声明；所有不确定/冲突均失败关闭待总监人工复核，不会自动公开。② 通用部门/角色（如「由店长主持晨会」）按主体无法确认处理，可能增加本馆常规会议的待审量，属预期失败关闭成本。③ 元数据仍非密码学可信（详见上文「元数据可信度限制」）。后续如需降低待审量，应以离线合成反例优先补充句式，不引入具体馆名枚举。
- 第六轮复审（多来源主办方提取与双向冲突判定，全部离线合成数据，未接入 GetNote/真实数据/生产）：
  - 三个核心冲突用例（单测 `meeting-notes-core 第六轮` + PGlite/原生 PG 端到端 `gm_test_r6_case1/2/3`，每例含 1 张合成白名单配图）：预检均输出 `visibility=director_only`、`publishable=no`；实际 SQL 落库 `director_only` + `triage_status='unclear'` 且 `triage_reason` 含主体冲突说明，标题/摘要/逐字稿中其他主办方（蓝鲸游泳馆）提取正确；配图已持久化（资产数 ≥1）；**经理端列表不含该会议 ID/条目、经理端详情 404、经理端配图 404**；总监端详情 200 且配图 200 可人工复核。未知元数据正向+其他机构主办、仅陌生机构、仅非主体引用均按预期待审。
  - 跨来源置换：单测 5×5 交叉置换矩阵（元数据/标题/摘要/章节/逐字稿两两组合，本馆证据与外部主办方分处不同来源）全部判主体冲突 → `director_only/unclear`；单来源仅本馆主体、其他来源无矛盾时全部 `auto_team/team`；仅章节出现外部主办方、仅逐字稿出现外部主办方、仅元数据指向外部机构均被捕获。数据库端到端补充 5 组置换用例（`perm_meta_title`、`perm_title_summary`、`perm_summary_chapters`、`perm_chapters_transcript`、`perm_transcript_metadata`）均验证预检 `director_only/publishable=no`、SQL `director_only/unclear`、经理列表排除、详情与配图 404、总监 200。
  - 陌生机构与非主体引用：`云栖运动空间晨会`、`松风书院晨会`、`星港亲子中心晨会`、`外部蓝鲸水上中心晨会` 等随机/陌生机构名（即便同时带 `venue=28度活水馆` 或正文含 28度）均按主体冲突待审；`云栖运动空间晨会：参考28度排班` 等仅引用/对标/否定变体判 `unclear/director_only`。回归确认未新增任何具体馆名黑名单。
  - 重同步与人工决策（PGlite/原生 PG）：冲突会议首次落库 `director_only` 后重同步仍 `director_only` 且经理 404；总监人工公开后重同步保持 `team` 并带 `visibility_locked_by_director=true`，经理列表可见且详情/配图 200；总监人工撤回后重同步保持 `director_only`，经理详情/配图再次 404。历史本馆常规正例（`28度晨会：水温检查和前台排班`、`28度晨会：泳池水温保持28度`）与敏感/外部拦截、不完整同步保旧回归全通过（当轮全量 `npm test` 273 tests、双库各 496 checks、双端 Playwright 8 passed；第七轮复跑后 274 tests/555 checks，第八轮复跑后 275 tests/621 checks）。
  - 元数据可信度限制见第 2 节专段；历史 7 场统计表仍标注无法归属本版、未重跑。
- 第五轮复审（正向主体证据，单测 + PGlite/原生 PG 端到端预检→SQL→BFF 经理可见性，全部离线合成数据）：
  - 移除 `OTHER_VENUE_SUFFIX_RE` 外馆后缀黑名单；归属改为可解释正向主体证据：可靠归属元数据（`extractOwnershipMetadata` 读取显式 `venue/venueName/organization/store/metadata.*` 字段，如 `venue=28度活水游泳中心` → `auto_team/team`，`venue=蓝鲸水上中心` → 主体冲突 `unclear/director_only`）或明确本馆作为会议主体的句子（句首 `28度晨会/28度活水馆…`、主题归属标签、明确围绕/在本馆召开）；证据输出于 `hits.evidence`。
  - 题目正例：`28度晨会：水温检查和前台排班`、`28度晨会：泳池水温保持28度`（正文/逐字稿均仅「今日安排」）→ 预检 `triage=auto_team visibility=team/publishable=yes`、实际 SQL 落库 `team/auto_team`、经理端详情 200；温度按每次出现独立判断，首个 28度 为主体、第二个「水温保持28度」不影响公开。
  - 题目反例（正文/逐字稿均仅「今日安排」）：`外部蓝鲸水上中心晨会：参考28度排班`、`非28度项目晨会`、`蓝鲸俱乐部晨会：对标28度运营`、`蓝鲸健身房晨会：参考28度营销` 均预检 `visibility=director_only/publishable=no`、实际 SQL `director_only/unclear`、经理端 404 待审。
  - 通用回归：随机外部主体（`青禾体育晨会：参考28度排班`）、引用位置（`28度排班可以参考`、`28度运营模式值得借鉴`、`今日安排：28度排班`、`晨会：今日安排` + 正文/逐字稿仅引用）、否定（`不是28度晨会`、`并非28度项目晨会`、`28度晨会：本会议与28度无关`、`28度晨会并非本馆项目`）、不确定（`28度晨会？`、`28度晨会是否正常`、`疑似28度晨会`、`待确认的28度晨会`）、主体冲突（`28度活水馆与蓝鲸游泳馆联合晨会`、元数据冲突、元数据正向+文本否定）均 `director_only/unclear` 待审，经理端 404；历史本馆常规会与敏感拦截回归全通过。
- 第四轮复审 P1/P2 合成正反例（单测 + PGlite/原生 PG 端到端 script→SQL→BFF，全部离线合成数据）：
  - 本馆主体与数值/他馆边界：`蓝鲸游泳馆晨会：泳池水温保持28度`、`山海游泳馆泳训复盘，水温28°C`、`水温 28 ℃`、`28.0°C`、`28度恒温` 等温度/他馆变体均判定无有效本馆归属并被拦截（第五轮起改为正向主体证据后，他馆单独出现按缺少本馆主体证据归入 `unclear/director_only`；`蓝鲸游泳馆晨会提及28度活水馆`、`28度活水馆与蓝鲸游泳馆联合晨会` 按主体冲突 `unclear/director_only`；经理端详情 404）；保留正例 `28度活水馆晨会：水温保持28度与营销排班` → `auto_team/team`，经理端 200 可见。
  - 按句/分句语义区分：`28度晨会：营销排班。午餐去餐厅。` 及逗号分句变体 → `auto_team/team`；`28度晨会：营销排班。午餐去餐厅。外部餐厅经营。`、`午餐去餐厅与外部餐厅经营讨论` → `external/director_only`；无本馆归属的 `团队晨会讨论前台排班，午餐去餐厅` → `unclear/director_only` 仍待审。
  - （历史轮次记录，当时策略；第九轮已改为固定 `visibility=director_only`、`publishable=no` 且由总监逐场公开）配图未验证预检与超时保旧：含白名单配图的 `--dry-run` 明确输出 `images=allowed:N/rejected:M/unverified:N`、`visibility=unverified`、`publishable=unverified`、`incomplete=no`，绝不出现 `visibility=team`；无配图同内容正例输出 `visibility=team`、`publishable=yes`；模拟配图下载超时首次真实同步 `contentComplete=false`+`visibility=director_only`（数据库落库 `director_only`、经理端 404），后续失败重跑 `applied=false/preservedExisting=true` 保留既有成功版本（单测 5b/5c 与 PGlite/原生 PG 的 `script_partial_*`/`b1-b3` 覆盖）。
  - 离线约束：本轮未调用 `getnote` CLI、未读取真实录音/真实 GetNote 数据、未访问生产；历史 7 场表已在文中标注无法归属本版且未重跑。

- 合成反例（`test/meeting-notes.test.mjs`）：`复盘`（未明确本馆归属）→ `unclear/director_only`；`某外部餐厅营销方案复盘`/`外部餐厅业务复盘` → `external/director_only`；`28度晨会：员工加薪及解雇名单` → `sensitive/director_only`；仅 `28度` 无常规业务场景 → `unclear/director_only`；仅 `chapter_timeline` 含「薪资调整与人员优化名单」→ `sensitive/director_only`；仅章节含外部餐厅营销 → `external/director_only`。
- 第三轮复审 P1/P2 合成正反例（单测 + PGlite/原生 PG 端到端 script→SQL→BFF）：
  - 归属证据与业务场景严格独立：归属词仅 `28度 / 28° / 活水馆`，`泳训 / 永训 / 会籍` 仅为常规场景词；`外部蓝鲸俱乐部泳训` → `external/director_only`；`第三方健身房会籍` → `external/director_only`；`仅泳训`、`仅会籍` → `unclear/director_only`；四类均由经理端详情/配图 404 验证不可见。
  - 餐厅语境区分：`28度晨会：前台排班`（正文含「午餐去餐厅聚餐，下午复盘门店业绩」）→ `auto_team/team`，经理端详情/配图 200 可见；`外部餐厅业务复盘`/`外部餐厅营销`（餐厅+业务/营销/老板/开业等外部经营语境）→ `external/director_only`；无本馆归属的「团队晨会讨论前台排班与午餐去餐厅」→ `unclear/director_only` 仍待审。
  - 空/纯空白文稿与摘要双层不完整：脚本对 transcript 子命令 `success=true` 但 `data={}`、`data=""`、`data.transcript="   \n\t "` 以及 `success=false` 四类预检均输出 `triage=unclear visibility=director_only ... incomplete_preview=...`（绝不出现 `visibility=team`，退出码 1）；首次真实同步落库 `director_only/unclear` 且 `transcript_chars=0`、经理端 404；后续失败重跑 `applied=false/preservedExisting=true` 快照逐字节不变；有效恢复后 `auto_team/team`、逐字稿与配图可见；核心层与 SQL 层独立复核空白文稿/空白摘要（含 `contentComplete=true` 强制降级、纯空白换行/制表符），首次仅总监、既有成功版本与人工公开/撤回锁定均保留。
- 同步失败语义（单测进程内注入 + PGlite/原生 PG 真实 SQL 集成）：逐字稿子命令超时独立失败 → `contentComplete=false`、`incomplete=yes`、退出码 1、首次落库 `director_only/unclear`；配图下载超时独立失败 → 同上且正文外链移除；两张配图首张成功次张失败（部分失败）→ 仅持久化成功图但整体仍不公开且退出码 1；完整恢复后 `contentComplete=true`、按分诊恢复 `team` 且退出码 0。
- 原子保留与人工决定（PGlite 当前 723 checks / 原生 PG 730 checks）：首轮敏感逐字稿 + 1 图落库 `director_only`（含逐字稿与配图字节），次轮逐字稿超时 + 配图失败（可用正文本身会被判 team）→ `applied=false/preservedExisting=true`，主档、逐字稿、配图、`visibility` 快照逐字节一致；即使调用方误标 `contentComplete=true` 但载荷为空白/缺配图的降级请求同样被 SQL 拒绝覆盖；总监人工公开后不完整/空白同步与完整敏感同步均保持 `team` 并带锁定；总监人工撤回后完整 `auto_team` 同步与空白载荷仍保持 `director_only`；不完整载荷仍仅 `assessment_task_ingester` 可执行（权限矩阵与显式跨角色拒绝回归全通过）。

双端截图（仓内相对路径，共 18 张）：
- 场景 1 经理端 / 白名单市场部负责人模拟号：`docs/meeting-notes/screenshots/meeting-s1-{manager,viewer}-{desktop,mobile}.png`
- 场景 2 总监 / 经理 / 白名单市场部负责人模拟号：`docs/meeting-notes/screenshots/meeting-s2-{director,manager,viewer}-{desktop,mobile}.png`
- 场景 3 经理不可见 / 总监公开 / 经理可见 / 经理撤回后不可见：`docs/meeting-notes/screenshots/meeting-s3-{manager-hidden,director-published,manager-visible,manager-revoked}-{desktop,mobile}.png`

## 7. 上线所需最小步骤（待 PR 审阅通过后由运维/协调者按审批执行）

1. **环境变量**（写入生产 root-only env，例如 `<受控 root-only env 文件>`，不写入代码/仓库）：
   - 新增 `WEB_TASKS_VIEWER_PHONES=<市场部负责人白名单手机号>`（逗号分隔；仅配入白名单市场部负责人手机号，绝不配入其他市场部同事）；
   - 确认既有 `PERFORMANCE_UPSTREAM_BASE / API_KEY / DIRECTOR_TOKEN / MANAGER_TOKEN` 已配置（本次复用其 `assessment_director_reader` / `assessment_manager_reader` 角色令牌；写入同步复用既有 `TASK_INGEST_BASE / API_KEY / TOKEN`，零新增 JWT 密钥、零 Nginx 变更）。
2. **数据库迁移**（维护窗口先备份 `pg_dump -n assessment_private`）：
   - 执行 `operations-console/sql/20261227_tasks_meeting_notes.sql`（幂等；末尾自检失败自动回滚）。
3. **发布与重启**：部署新制品并重启 4179 BFF；核对启动日志出现 `tasksViewerWhitelist:1`（只应有数量，不应出现手机号）。
4. **回填与自动化**：
   - 先干跑核对：`node operations-console/scripts/sync-getnote-meetings.mjs --since 2026-12-21 --dry-run`；
   - 确认后回填：`node operations-console/scripts/sync-getnote-meetings.mjs --since 2026-12-21`（默认不覆盖总监手动锁定）；
   - 每小时 `GetNote会议秘书` 自动化改为调用：`node operations-console/scripts/sync-getnote-meetings.mjs --note-id <note_id>`（env 默认读取既有 task-ingester 配置）。
5. **回滚**：如需撤销，执行 `operations-console/deploy/tasks-meeting-notes-rollback.sql`（幂等，会删除本迁移新增的会议表与市场部责任人数据并恢复既有任务函数/约束，不触碰既有 admin/manager 任务）；随后回退上一版制品并重启。

## 8. 已知边界

- 白名单市场部负责人在任务/会议 RPC 中使用受控责任人档案 ID `marketing_ranmengting`（迁移种子；BFF 对命中 `WEB_TASKS_VIEWER_PHONES` 的 `marketing` 账号映射），不依赖其 CloudBase 用户 ID 命名；若未来更换市场部负责人，只需调整 env 白名单并同步更新该种子姓名/别名即可。
- 得到大脑图片外链若下载失败或魔数/大小/域名不合规，该图不落库并从正文移除，不会产生外链热链或裂图；会议其余摘要/逐字稿仍正常入库。
- 分诊按关键词与业务锚点规则执行，敏感/外部/模糊一律失败关闭为 `director_only`，总监可在网页端人工复核后一键公开或撤回。
