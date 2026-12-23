import {
  defaultScoringConfig, evaluateLowFan, computeScoreBreakdown, WEIGHT_LABEL
} from './marketing-core.mjs';

/**
 * 营销增长中心初始种子（全部为内部整理的原创模板、业务知识要点与合成演示数据）：
 * - 四赛道关键词/痛点/卖点 + 28度产品/课程/水质/师资/常见问题/合规词；
 * - 抖音/小红书/朋友圈/分镜内容模板结构；
 * - 渠道码字典 DY-HJ01/XHS-ET01/PYQ-01/DT-01/ZJS-01/GZH-01；
 * - 评分权重默认 25/25/20/15/10/5（圆桌权重·待与原ICE口径对齐）。
 * 说明：演示选题/对标/宣传任务均标记为合成数据（example.com），不代表真实作品或真实客户。
 */

function shanghaiToday(nowMs) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(nowMs));
}

function dateOffset(nowMs, days) {
  const today = shanghaiToday(nowMs);
  const [y, m, d] = today.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function buildMarketingSeed(nowMs = Date.now(), options = {}) {
  const includeDemo = options.includeDemo !== false;
  const nowIso = new Date(nowMs).toISOString();
  const scoringConfig = defaultScoringConfig(nowIso);

  const channels = [
    { code: 'DY-HJ01', campaign: '抖音 · 会籍获客', platform: 'douyin', department: 'huiji', active: true, task_id: '', notes: '与 CRM 客户来源字段对齐预留', created_at: nowIso, updated_at: nowIso },
    { code: 'XHS-ET01', campaign: '小红书 · 儿童泳训', platform: 'xhs', department: 'yongxun', active: true, task_id: '', notes: '与 CRM 客户来源字段对齐预留', created_at: nowIso, updated_at: nowIso },
    { code: 'PYQ-01', campaign: '朋友圈 · 日常种草', platform: 'pyq', department: 'general', active: true, task_id: '', notes: '全员转发统一渠道码', created_at: nowIso, updated_at: nowIso },
    { code: 'DT-01', campaign: '抖音 · 本地推/团购', platform: 'douyin', department: 'general', active: true, task_id: '', notes: '投放与团购线索统一渠道码', created_at: nowIso, updated_at: nowIso },
    { code: 'ZJS-01', campaign: '直播间 · 到店转化', platform: 'shipinhao', department: 'general', active: true, task_id: '', notes: '直播与连麦活动使用', created_at: nowIso, updated_at: nowIso },
    { code: 'GZH-01', campaign: '公众号 · 品牌信任', platform: 'other', department: 'general', active: true, task_id: '', notes: '长图文与活动公告使用', created_at: nowIso, updated_at: nowIso }
  ];

  const knowledge = [
    {
      id: 'mk_seed_track_1', category: '四赛道', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '赛道一 · 硬核泳训（亲子泳训 / 技能进阶）',
      content: '关键词：孩子怕水、换气、泳姿纠正、儿童泳训分级、暑假学游泳、小班教学。\n痛点：孩子怕水不敢下水；学了很久不会换气；动作不标准家长看不懂。\n卖点：28度活水恒温环境、分级课程循序进阶、教练课前沟通与课后反馈。\n适配内容：动作拆解、课堂实录、教练口播纠错、家长常见问题答疑。'
    },
    {
      id: 'mk_seed_track_2', category: '四赛道', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '赛道二 · 康养与成人健身（成人游泳 / 减脂塑形）',
      content: '关键词：成人零基础、蛙泳、自由泳、颈椎肩颈、减脂、低冲击运动、恒温泳池。\n痛点：怕水怕呛、上班久坐肩颈僵硬、跑步伤膝盖、不知道怎么开始。\n卖点：28度恒温活水、零基础分步教学、小班陪伴式训练。\n适配内容：零基础第一课、成人学员变化记录（须本人授权）、教练动作示范、运动科普。'
    },
    {
      id: 'mk_seed_track_3', category: '四赛道', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '赛道三 · 生活方式（亲子陪伴 / 周末去处 / 场馆体验）',
      content: '关键词：周末带娃、亲子陪伴、夏天去哪玩、游泳馆环境、水质干净、恒温舒适。\n痛点：周末不知道带孩子去哪；担心泳池人多水脏；孩子玩手机缺少运动。\n卖点：28度恒温活水、干净明亮的环境、亲子共同运动时光。\n适配内容：场馆一日 vlog、周末亲子打卡、环境细节实拍、家长真实体验分享（须授权）。'
    },
    {
      id: 'mk_seed_track_4', category: '四赛道', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '赛道四 · 限时福利（体验课 / 寒暑假班 / 老带新）',
      content: '关键词：游泳体验课、寒假班、暑假班、老带新、团购、到店礼。\n痛点：第一次报名怕踩坑；不知道孩子能不能适应；价格不透明。\n卖点：先体验再决定、寒暑假集中进阶、老学员转介绍权益（以门店当期活动为准）。\n适配内容：活动规则口播、到店体验流程、名额倒计时提醒（不制造虚假稀缺）。'
    },
    {
      id: 'mk_seed_product', category: '产品', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '28度活水泳训 · 产品与服务结构',
      content: '产品线包含：会籍卡（畅玩/尊享等，以门店当期价目表为准）、泳训课程（儿童/成人、体验课、常规课、寒暑假班）、场馆服务（恒温泳池、更衣淋浴、家长等候区）。\n对客表达：先了解需求与年龄/基础，再推荐适配课程；价格与权益以门店当期公示与合同为准，不在公开内容中承诺未公布优惠。'
    },
    {
      id: 'mk_seed_course', category: '课程', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '课程体系 · 儿童泳训 / 成人泳训',
      content: '儿童泳训按水性与技能分级，从适应水性、呼吸换气、基本泳姿到进阶训练循序渐进；成人设零基础与提高方向，重点解决怕水、换气与动作效率。\n教学组织：小班制、课前热身与课后反馈；具体级别名称、课时与排期以门店当期课表为准。'
    },
    {
      id: 'mk_seed_water', category: '水质', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '场馆水质与恒温管理口径',
      content: '28度活水恒温泳池：强调恒温舒适、活水循环与每日水质检测公示，家长可在场馆查看当日检测记录。\n表达边界：涉及具体温度、余氯、换水频次等参数时，以场馆当日公示与负责人口径为准，不自行编造数字或做绝对化承诺。'
    },
    {
      id: 'mk_seed_coach', category: '师资', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '师资与课堂服务说明',
      content: '教练团队持证上岗（具体证书名称以门店公示为准），具备儿童与成人教学经验；课堂执行课前沟通、课中安全看护与课后反馈。\n内容建议：多拍教练与学员互动、纠正动作的真实片段，避免夸大师资头衔或使用未经核实的资质表述。'
    },
    {
      id: 'mk_seed_faq', category: '常见问题', business_line: 'general', status: 'active', source: '种子整理 · 待业务核对',
      title: '家长高频问题与脱敏回答要点',
      content: '1. 孩子怕水怎么办：先适应水性、家长陪伴与教练循序引导，不强迫下水。\n2. 冬天游泳会不会冷：恒温泳池+热身与课后保暖提示，以场馆当日温度公示为准。\n3. 学多久能学会：因年龄、水性与练习频率而异，不承诺固定周期。\n4. 多大适合学：按课程分级与孩子身心准备度评估，先体验再建议。\n5. 能不能先体验：可预约体验课，先了解环境与教练再决定。\n（首版只用手工脱敏录入的问题，不录入任何真实客户姓名与联系方式。）'
    },
    {
      id: 'mk_seed_compliance', category: '合规词', business_line: 'general', status: 'active', source: '内部内容审核要点',
      title: '发布前合规与隐私自查',
      content: '禁用绝对化/承诺性用语：最、第一、唯一、国家级、顶级、包学会、百分百、零风险、全网最低、永不、绝对安全等。\n不得承诺学习效果或提分/减脂具体斤数；不得制造焦虑或贬低同行；不得使用未经授权的学员/家长肖像与对话截图；涉及价格、优惠、名额以门店当期公示为准。发布前须人工审核。'
    }
  ].map((row) => ({ ...row, updated_by: 'seed', updated_at: nowIso }));

  const templates = [
    {
      id: 'ml_seed_douyin_oral', name: '抖音口播 · 30秒痛点开场', platform: 'douyin', format: '口播', business_line: 'general', status: 'active',
      source_asset: '自动化写作 Agent 口播结构提炼（原创整理）',
      structure: {
        gold3s: '用家长真实顾虑开场：「孩子一说下水就哭，是不是不适合学游泳？」',
        painPoint: '家长担心什么：怕水、怕呛、怕花了钱学不会',
        sellingPoint: '28度恒温活水环境 + 分级课程 + 教练循序引导',
        cta: '评论区留「体验」，预约一次到店体验课',
        shotTips: '正对镜头、半身景，前3秒字幕加大；中段穿插泳池实拍空镜'
      },
      body_md: '# 抖音口播模板（30秒）\n\n- 0–3s 黄金3秒：抛出家长真实顾虑（原话感）\n- 3–10s 痛点放大：说出家长最担心的事\n- 10–22s 卖点：结合场馆真实画面讲清 1 个核心差异 + 1 个课堂细节\n- 22–30s 行动引导：体验课/私信关键词/到店路线（不承诺效果）\n\n拍摄提示：竖屏 9:16、字幕清晰、口播语速适中；发布前按「合规词」自查。',
      updated_by: 'seed', updated_at: nowIso, created_at: nowIso
    },
    {
      id: 'ml_seed_douyin_storyboard', name: '抖音分镜 · 15秒课堂场景', platform: 'douyin', format: '分镜', business_line: 'yongxun', status: 'active',
      source_asset: 'short-video-scriptwriting 分镜方法提炼（原创整理）',
      structure: {
        gold3s: '第一镜：孩子探头看水面的紧张小表情 + 字幕「第一次下水」',
        storyboard: [
          { shot: '1', time: '0–3s', scene: '泳池边，孩子抓着家长的手', line: '第一次下水，孩子最怕的是什么？' },
          { shot: '2', time: '3–8s', scene: '教练蹲下与孩子平视沟通，示范吹泡泡', line: '先适应，不急着把头埋进水里' },
          { shot: '3', time: '8–12s', scene: '孩子尝试吹泡泡/扶池边漂浮', line: '一步步建立安全感' },
          { shot: '4', time: '12–15s', scene: '家长在等候区微笑/点赞', line: '想带娃试试，评论区留「体验」' }
        ],
        cta: '评论区留「体验」',
        shotTips: '手机横竖统一；每镜不超过5秒；不拍其他学员正脸'
      },
      body_md: '# 15秒分镜模板\n\n| 镜号 | 时长 | 画面 | 口播/字幕 |\n|---|---|---|---|\n| 1 | 0–3s | 泳池边紧张小表情 | 第一次下水最怕什么？ |\n| 2 | 3–8s | 教练平视示范吹泡泡 | 先适应不着急 |\n| 3 | 8–12s | 孩子尝试漂浮 | 一步步建立安全感 |\n| 4 | 12–15s | 家长微笑/场馆环境 | 评论区留「体验」 |\n\n合规提示：只用本馆已授权画面，避免拍到其他学员正脸。',
      updated_by: 'seed', updated_at: nowIso, created_at: nowIso
    },
    {
      id: 'ml_seed_xhs', name: '小红书图文 · 避坑清单', platform: 'xhs', format: '图文', business_line: 'yongxun', status: 'active',
      source_asset: '自动化写作 Agent 小红书流程提炼（原创整理）',
      structure: {
        title: '带娃学游泳前，这5件事先问清楚（少走弯路）',
        hook: '封面大字标题 + 真实场馆环境图（无其他学员正脸）',
        painPoint: '怕水、怕水质、怕报了名不合适',
        sellingPoint: '到馆先看水质公示、看教练怎么引导、再决定是否体验',
        cta: '收藏清单，评论区答疑；私信获取到店体验预约方式',
        tags: ['儿童游泳', '亲子运动', '学游泳避坑', '本地生活']
      },
      body_md: '# 小红书图文模板\n\n1. 标题：具体人群 + 明确收益 + 少量数字（如「5件事」）\n2. 封面：场馆实拍 + 大字标题，3秒看懂\n3. 正文：清单式 3–5 条，每条 1 个可验证细节\n4. 配图：环境、水质公示、教练沟通、课堂细节（均需授权）\n5. 结尾：引导收藏 + 评论区答疑，不写绝对化承诺\n\n标签：按平台平台规则选择 3–6 个精准标签。',
      updated_by: 'seed', updated_at: nowIso, created_at: nowIso
    },
    {
      id: 'ml_seed_pyq', name: '朋友圈 · 到店体验邀约', platform: 'pyq', format: '朋友圈', business_line: 'huiji', status: 'active',
      source_asset: '自动化写作 Agent 朋友圈流程提炼（原创整理）',
      structure: {
        hook: '第一行：一个具体场景或问题（不超过 20 字）',
        scene: '今天在馆里看到的一个小瞬间（真实、简短）',
        sellingPoint: '28度恒温活水 + 小班教学 + 先体验再决定',
        cta: '想带孩子/自己来体验的，私信我预约时间'
      },
      body_md: '# 朋友圈模板\n\n【第一行】场景/问题钩子\n【第二行】真实小片段（1–2 句，不夸张）\n【第三行】到店能获得什么（体验流程/环境）\n【第四行】行动引导：私信预约 + 渠道码说明（内部记录：PYQ-01）\n\n配图建议：1 张环境图 + 1 张细节图（不超过 3 张），避免刷屏。',
      updated_by: 'seed', updated_at: nowIso, created_at: nowIso
    }
  ];

  const benchmarks = [
    {
      id: 'mb_seed_1', platform: 'douyin', account_name: '示例对标 · 本地亲子泳训', account_id: 'demo-bench-01', url: 'https://example.com/demo/account-01',
      followers: null, likes_total: 12000, followers_status: 'missing', followers_label: '粉丝待核', category: '亲子泳训', business_line: 'yongxun',
      notes: '合成演示数据，非真实账号；粉丝数待人工核实', source: 'manual', last_checked_at: nowIso, evidence_url: '',
      captured_by: 'seed', captured_by_name: '合成演示', captured_at: nowIso, created_at: nowIso, updated_at: nowIso
    },
    {
      id: 'mb_seed_2', platform: 'xhs', account_name: '示例对标 · 会籍获客笔记', account_id: 'demo-bench-02', url: 'https://example.com/demo/account-02',
      followers: 4200, likes_total: 38000, followers_status: 'verified', followers_label: '粉丝已核实', category: '会籍获客', business_line: 'huiji',
      notes: '合成演示数据，非真实账号', source: 'manual', last_checked_at: nowIso, evidence_url: '',
      captured_by: 'seed', captured_by_name: '合成演示', captured_at: nowIso, created_at: nowIso, updated_at: nowIso
    }
  ];

  const topicDrafts = [
    {
      id: 'mt_seed_1', title: '孩子第一次下水怕水，教练用这 3 步安抚', source_type: 'collection', platform: 'douyin', platform_item_id: 'demo-7001',
      source_url: 'https://example.com/demo/7001', author_name: '示例作者A', author_fans: 1200, likes: 860, collects: 120, comments_count: 36,
      publish_date: dateOffset(nowMs, -3), evidence_note: '合成演示数据，非真实作品', notes: '可改编为「家长最怕的3件事」口播 + 教练平视沟通分镜',
      business_line: 'yongxun', status: 'selected', scores: { replicability: 90, businessRelevance: 95, leadValue: 85, contentPerformance: 80, productionEase: 90, timeliness: 85 }
    },
    {
      id: 'mt_seed_2', title: '第一次去游泳馆，怎么判断水质管理好不好', source_type: 'collection', platform: 'xhs', platform_item_id: 'demo-7002',
      source_url: 'https://example.com/demo/7002', author_name: '示例作者B', author_fans: null, likes: 3200, collects: 410, comments_count: 88,
      publish_date: dateOffset(nowMs, -2), evidence_note: '合成演示：粉丝数缺失，进入待核', notes: '适合做「到馆先看这3个公示」图文清单',
      business_line: 'general', status: 'idea', scores: { replicability: 85, businessRelevance: 90, leadValue: 88, contentPerformance: 92, productionEase: 80, timeliness: 80 }
    },
    {
      id: 'mt_seed_3', title: '成人减脂游泳计划：每周3次怎么安排', source_type: 'collection', platform: 'douyin', platform_item_id: 'demo-7003',
      source_url: 'https://example.com/demo/7003', author_name: '示例作者C', author_fans: 26000, likes: 1800, collects: 300, comments_count: 52,
      publish_date: dateOffset(nowMs, -5), evidence_note: '合成演示：粉丝数超阈值，不判低粉高赞', notes: '拆解选题角度即可，不作为低粉样本',
      business_line: 'huiji', status: 'idea', scores: { replicability: 75, businessRelevance: 70, leadValue: 65, contentPerformance: 78, productionEase: 76, timeliness: 60 }
    }
  ];

  const topics = topicDrafts.map((draft) => {
    const gate = evaluateLowFan({ authorFans: draft.author_fans, likes: draft.likes, publishDate: draft.publish_date }, scoringConfig, nowMs);
    const { total, breakdown } = computeScoreBreakdown(draft.scores, scoringConfig);
    return {
      ...draft,
      captured_at: nowIso, captured_by: 'seed', captured_by_name: '合成演示',
      fans_status: gate.fans_status, low_fan_status: gate.low_fan_status, low_fan_verified: gate.low_fan_verified,
      low_fan_label: gate.low_fan_label, low_fan_reasons: gate.low_fan_reasons, low_fan_ratio: gate.low_fan_ratio,
      is_preferred: gate.is_preferred, is_zero_fans: gate.is_zero_fans, days_since_publish: gate.days_since_publish,
      score_total: total, score_breakdown: breakdown, weight_label: WEIGHT_LABEL,
      count_history: [], created_by: 'seed', created_by_name: '合成演示', created_at: nowIso, updated_at: nowIso
    };
  });

  const tasks = [
    {
      id: '9f1c3e2a-7b4d-4c5e-8a6f-000000000101', title: '会籍获客短视频：第一次到馆体验流程', detail: '参考选题「第一次去游泳馆，怎么判断水质管理好不好」，用朋友圈模板拍一条 30 秒到馆体验视频，突出水质公示与环境细节。',
      status: 'open', visibility: 'team', due_date: dateOffset(nowMs, 5), department: 'huiji', topic_id: 'mt_seed_2', template_id: 'ml_seed_pyq', channel_code: 'PYQ-01',
      assignee_user_id: '', source_type: 'marketing', source_title: '营销增长中心演示任务', submit_note: '', evidence: '', submitted_by: null, submitted_at: null,
      review_note: '', reviewed_at: null, closed_at: null, created_by: 'demo_marketing', created_by_name: '市场部示例', created_at: nowIso, updated_at: nowIso
    },
    {
      id: '9f1c3e2a-7b4d-4c5e-8a6f-000000000102', title: '泳训部口播：孩子怕水，教练先做这3步', detail: '结合低粉高赞选题「孩子第一次下水怕水」与抖音口播模板拍摄 30 秒视频，发布前请按合规词自查。',
      status: 'open', visibility: 'team', due_date: dateOffset(nowMs, 7), department: 'yongxun', topic_id: 'mt_seed_1', template_id: 'ml_seed_douyin_oral', channel_code: 'DY-HJ01',
      assignee_user_id: '', source_type: 'marketing', source_title: '营销增长中心演示任务', submit_note: '', evidence: '', submitted_by: null, submitted_at: null,
      review_note: '', reviewed_at: null, closed_at: null, created_by: 'demo_marketing', created_by_name: '市场部示例', created_at: nowIso, updated_at: nowIso
    }
  ];
  // 渠道码与部门保持一致：示例任务 2 使用泳训渠道更合适
  tasks[1].channel_code = 'XHS-ET01';

  const comments = [
    { id: 'mc_seed_1', target_type: 'topic', target_id: 'mt_seed_1', author_id: 'seed_manager', author_name: '示例泳训经理', author_role: 'manager', department: 'yongxun', body: '这个选题家长很关心，建议口播开头直接用孩子怕水的真实场景。', created_at: nowIso }
  ];

  return {
    scoringConfig, channels, knowledge, templates,
    benchmarks: includeDemo ? benchmarks : [],
    topics: includeDemo ? topics : [],
    tasks: includeDemo ? tasks : [],
    comments: includeDemo ? comments : [],
    hotspots: []
  };
}
