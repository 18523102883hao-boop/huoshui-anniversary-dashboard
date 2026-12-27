import { createHash } from 'node:crypto';
import { StoreError } from './store-utils.mjs';

/**
 * 会议纪要（GetNote / 得到大脑）纯核心逻辑：分诊、隐私门禁、摘要清洗、白板配图持久化计划与安全校验。
 * 本模块不访问网络、不访问数据库：同步脚本、BFF、单测与 SQL 契约共用同一口径。
 */

export const MEETING_VISIBILITIES = Object.freeze(['team', 'director_only']);
export const MEETING_TRIAGE_STATUSES = Object.freeze(['auto_team', 'sensitive', 'external', 'unclear']);
export const MEETING_TRIAGE_LABELS = Object.freeze({
  auto_team: '28度常规业务线索 · 仅提示（待总监公开）',
  sensitive: '敏感人事/薪酬/架构内容 · 自动拦截',
  external: '非28度/外部内容 · 自动拦截',
  unclear: '业务归属不明 · 失败关闭'
});
export const MEETING_ASSET_MIME_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const MEETING_ASSET_MAX_BYTES = 3 * 1024 * 1024;
export const MEETING_ASSET_MAX_COUNT = 12;
export const MEETING_ASSET_HOST_SUFFIXES = Object.freeze(['.umiwi.com', '.biji.com']);
export const MEETING_SUMMARY_MAX_CHARS = 200000;
export const MEETING_TRANSCRIPT_MAX_CHARS = 600000;
export const MEETING_PUBLIC_ASSET_PREFIX = '/assessment/api/tasks/meetings/';

const NOTE_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;
const ASSET_ID_RE = /^[a-z0-9_]{6,64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function invalid(message, field = '') {
  return new StoreError('INVALID_INPUT', message, 400, field);
}

/* ----------------------------------------------------------------------------
 * 1. 自动分诊与隐私门禁
 * -------------------------------------------------------------------------- */

/** 强医疗/就医词：命中且无明确业务锚点时直接判定为私人内容（skip，不落库） */
const PRIVATE_MEDICAL_KEYWORDS = Object.freeze([
  '羟氯喹', '风湿', '医院', '就诊', '看病', '挂号', '门诊', '住院', '复诊', '处方',
  '体检', '吃药', '用药', '开药', '药房', '药店', '化验', '化验单', '验血', '诊断', '病历',
  '急诊', '手术', '怀孕', '产检', '疫苗', '免疫科', '皮肤科', '骨科', '口腔科', '眼科',
  '牙科', '妇科', '儿科', '精神科', '心理咨询', '肿瘤', '癌症', '拍片', '核磁', 'B超'
]);

/** 强家庭私事词：如明显属于家庭私事且无业务锚点则跳过 */
const PRIVATE_FAMILY_STRONG_KEYWORDS = Object.freeze([
  '离婚', '相亲', '谈恋爱', '产假', '陪产', '家长会', '婆媳', '家务事', '家庭私事', '亲戚借钱',
  '还房贷', '物业费', '生日聚会', '同学聚会'
]);

/** 一般家庭/生活词：仅在无任何业务锚点且出现较多时判定为私人内容 */
const PRIVATE_FAMILY_WORDS = Object.freeze([
  '老公', '老婆', '丈夫', '妻子', '儿子', '女儿', '孩子', '婆婆', '公公', '丈母娘', '岳父', '岳母',
  '我爸', '我妈', '爸爸', '妈妈', '家里', '亲戚', '朋友聚餐', '买菜', '做饭', '体检报告'
]);

/** 敏感人事 / 薪酬 / 社保 / 架构词：命中即 director_only（含加薪/解雇等变体） */
const SENSITIVE_KEYWORDS = Object.freeze([
  '薪酬改革', '薪酬调整', '薪资调整', '调薪', '加薪', '涨薪', '降薪', '底薪', '社保', '公积金', '工资',
  '绩效工资', '年终奖', '薪酬', '薪资', '后勤人员岗位职责', '组织架构调整', '组织架构', '人员优化',
  '辞退', '裁员', '解雇', '开除', '劝退', '人事调整', '人事变动', '人员调整', '调岗', '离职', '晋升',
  '职岗晋升', '劳动合同', '劳动仲裁', '竞业限制', '定岗定编', '优化名单', '裁员名单', '解雇名单'
]);

/** 非 28 度 / 外部跨项目硬排除词：出现即 director_only（项目专名与非餐饮类外部业态） */
const EXTERNAL_HARD_KEYWORDS = Object.freeze([
  '小吃铺', '地摊', '园区门口', '铺位选品', '文旅园区', '景区配套', '文创街区', '文创集市',
  '颐和公园', '金河社区', '海外独立站', '《定位》', '定位理论', '森水长河', '学习助手', '蝴蝶生活',
  '文旅', '景区', '文创', '商铺', '铺位', '地产', '楼盘', '跨境电商', '独立站'
]);

/**
 * 语境相关的外部业态名词（餐饮/住宿等）：仅在附近出现外部经营/营销语境词时才判外部，
 * 以区分「28度晨会前台排班午餐去餐厅」这类内部日常提及与「外部餐厅营销/业务」。
 */
const EXTERNAL_CONTEXT_NOUNS = Object.freeze([
  '餐厅', '饭店', '餐饮', '小吃店', '奶茶店', '咖啡厅', '咖啡馆', '火锅店', '烧烤店', '酒楼', '酒店', '民宿', '旅行社'
]);

const EXTERNAL_CONTEXT_KEYWORDS = Object.freeze([
  '营销', '业务', '经营', '开店', '开业', '探店', '招商', '加盟', '连锁', '合作', '项目', '副业',
  '门面', '铺面', '选品', '推广', '引流', '投放', '定价', '客单价', '营收', '营业额', '菜单',
  '装修', '抽成', '承包', '老板', '合伙'
]);

/**
 * 外部同业组织名词（健身房/俱乐部等）：仅在附近出现明确「外部/第三方/竞品/同行」等归属限定词时判外部，
 * 避免把 28 度会议中举例提及「健身房/健身产业」误判为外部业务；无本馆归属时仍会按 unclear 失败关闭。
 */
const EXTERNAL_ORG_NOUNS = Object.freeze([
  '俱乐部', '健身房', '健身中心', '瑜伽馆', '舞蹈室', '拳击馆', '美容院', '洗浴中心', '足疗店'
]);

const EXTERNAL_ORG_MARKERS = Object.freeze([
  '外部', '第三方', '竞品', '同行', '其他', '别家', '另外一家', '对面的'
]);

/**
 * 可解释的正向主体证据 + 多来源双向冲突判定（失败关闭；第九轮起仅用于分类提示，不自动公开）：
 * 常规线索分类必须同时满足：
 *   1) 至少一个来源（元数据 / 标题 / 摘要 / 章节 / 文稿）给出明确本馆主体或主办方证据；
 *   2) 所有来源均未出现其他主办方/主体、否定、联合主体冲突、疑问或不确定表述；
 * 任一来源出现矛盾（哪怕其他来源存在正向证据）一律仅总监待审；不依赖任何具体馆名黑名单。
 * 无论分类结果如何，所有新会与历史回填默认仅总监可见，公开只能由总监逐场人工确认。
 * 温度按每次出现独立判断（28度晨会：泳池水温保持28度 首个 28度 为主体，第二个为水温）。
 */
const TEMPERATURE_CONTEXT_RE = /水温|温度|池水|恒温|加热|调节|调到|控温|室温|气温|摄氏|°\s*[CF]|℃|左右|上下/;
const METADATA_NEGATION_RE = /(?:非|不是|并非)\s*(?:本馆|28\s*(?:度|°)|活水)|非本馆|与?本馆无关/;

/** 句首/分句首明确以本馆为会议或业务主体（保留本馆常规会正例与业务主体句首表达） */
const OWN_SUBJECT_HEAD_RE = /^(?:[【\[（("“'《]\s*)?(?:(?:今天|今日|本次|本周|本日|上午|下午|晚上|周[一二三四五六日天]|\d{1,2}月\d{1,2}[日号])\s*)?(?:28\s*(?:度|°)\s*(?:活水馆|活水泳训|活水|泳训中心|泳训部|永训部|会籍部|团队|馆务|门店|晨会|早会|例会|周会|月会|会议|经营会|复盘会?|营销|运营|排班|总结|分享|培训|课程|项目计划|项目|专项|工作安排)|活水馆\s*(?:活水泳训|泳训中心|泳训部|永训部|会籍部|团队|馆务|门店|晨会|早会|例会|周会|月会|会议|经营会|复盘会?|营销|运营|排班|总结|分享|培训|课程|项目计划|项目|专项|工作安排)?)/;

/** 明确主题/归属标签（本馆正向）；其他机构的标签由通用主办方提取器识别 */
const OWN_TOPIC_LABEL_RE = /^(?:[【\[（("“'《]\s*)?(?:(?:本次|今天|今日|本场)\s*)?(?:会议主题|会议议题|会议主体|会议归属|主题|议题|主体|归属|主办方|组织方|承办方|召开方|所属门店|所属场馆|所属机构|门店|场馆)\s*[：:]\s*(?:28\s*(?:度|°)|活水馆)(?!\s*(?:[CF℃]|摄氏|水温|温度|水|恒温))/;

/** 明确本馆作为会议讨论/安排对象的主体句（围绕/聚焦/针对/关于本馆；不包含「讨论/提及」等易被外馆引用的动词） */
const OWN_SUBJECT_ABOUT_RE = /^(?:[【\[（("“'《]\s*)?(?:(?:本次|今天|今日|本场)\s*)?(?:会议|晨会|例会|周会|月会|复盘会)?\s*(?:主要)?(?:围绕|聚焦|针对|关于)\s*(?:28\s*(?:度|°)|活水馆)(?!\s*(?:[CF℃]|摄氏|水温|温度|水|恒温))/;

/** 引用/对标/学习/案例等非主体语境：本馆词处于此类语境时不作为正向主体证据 */
const SUBJECT_REFERENCE_RE = /参考|借鉴|对标|参照|学习|模仿|复制|照搬|对比|比较|标杆|模板|样例|案例|示例|反面/;

/** 明确否定/排除本馆或与本馆无关的表述：命中即失败关闭 */
const SUBJECT_NEGATION_RE = /非本馆|不是本馆|并非本馆|不属于本馆|排除本馆|与?本馆无关|(?:非|不是|并非|没有)\s*(?:由|在|于)?\s*28\s*(?:度|°)|(?:非|不是|并非|没有)\s*(?:由|在|于)?\s*活水馆?|28\s*(?:度|°)\s*(?:无关|除外|并不|不是|非)|非\s*活水馆|活水馆\s*(?:无关|除外)|与\s*28\s*(?:度|°)\s*无关|不涉及本馆|不包含本馆|(?:不是|并非|非)\s*由\s*[^，。；;\n]{0,24}?(?:组织召开|主持召开|主办|承办|组织|召开|举办|举行|主持|协办|统筹)/;

/** 主体不确定/疑问变体：仅总监待审 */
const SUBJECT_UNCERTAIN_RE = /不确定|待确认|存疑|疑似|是否|可能(?:是|为|属于)|也许|大概|[？?]/;

/** 本馆与他馆联合/共同主体等冲突表述 */
const SUBJECT_JOINT_CONFLICT_RE = /(?:28\s*(?:度|°)|活水馆)[^。；;\n]{0,12}(?:与|和|及|跟)[^。；;\n]{0,14}(?:联合|共同|一起|双方|合作)/;

const MEETING_NOUN_PATTERN = '晨会|早会|例会|周会|月会|复盘会|会议|经营会|总结会|培训会';
/** 分句首「<机构/主体>+会议类名词」主体提取（不依赖具体馆名：任何陌生机构名都会作为其他主体被提取） */
const START_SUBJECT_RE = new RegExp(`^(.{1,24}?)(?:${MEETING_NOUN_PATTERN})`);
/** 标题/文档类主体（独立于会议名词）：如「蓝鲸游泳馆工作总结」「XX述职报告」；必须带明确文档/工作总结类后缀，避免把普通业务短语误抽为机构 */
const DOCUMENT_SUBJECT_RE = /^(.{1,24}?)(?:工作总结|工作汇报|工作复盘|工作述职|述职报告|工作报告|年度总结|季度总结|月度总结|周总结|半年度总结|半年总结|阶段总结|运营总结|经营总结|培训总结|项目总结|复盘报告|总结报告)(?:[：:].*)?$/;
/** 明确「会议由/在/于 X 召开/主办/组织/承办/举行/举办/主持/进行/负责」主办方提取（保留既有带会议名词句式） */
const HOSTED_BY_RE = new RegExp(`(?:本次|今天|今日|本场)?(?:${MEETING_NOUN_PATTERN})\\s*(?:由|在|于)\\s*([^，。；;,\\n]{1,24}?)\\s*(?:召开|主办|组织|承办|举行|举办|主持|进行|负责)`, 'g');
/** 主办/承办类动词：识别主动/被动主办声明时独立于会议名词，不要求出现「会议/晨会」等词 */
const ORGANIZER_VERB_PATTERN = '组织召开|主持召开|主办|承办|协办|统筹|组织|召开|举办|举行|主持';
const ORGANIZER_PASSIVE_VERB_PATTERN = '组织召开|主持召开|主办|承办|协办|统筹|组织|召开|举办|举行|主持';
const ORGANIZER_STRONG_LABEL_PATTERN = '会议主办方|会议主办单位|会议组织方|主办方|主办单位|主办机构|组织方|组织单位|承办方|承办单位|承办机构|召开方|召开单位|举办方|举办单位|协办方|协办单位|统筹方|会议归属|所属场馆|所属门店|所属机构';
const ORGANIZER_SEP_LABEL_PATTERN = '归属|主办|承办|组织|召开|举办|协办|统筹';
const ORGANIZER_SHORT_LABEL_PATTERN = '主办|承办|组织|召开|举办|协办|统筹';
const ORGANIZER_LABEL_PREFIX = '(?:^|[\\s*>#•·\\-–—【\\[（(，,;；])';
const ORGANIZER_LABEL_LEAD = `(?:本次|本场|今天|今日)?(?:${MEETING_NOUN_PATTERN})?`;
const ORGANIZER_STRONG_LABEL_RE = new RegExp(`${ORGANIZER_LABEL_PREFIX}${ORGANIZER_LABEL_LEAD}(?:${ORGANIZER_STRONG_LABEL_PATTERN})\\s*(?:是|为|[：:\\-—–】\\]]|\\s)?\\s*([^\\n\\s，。；;,!?！？：:（）()]{1,24})`, 'g');
/** 简写/归属标签（「主办：X」「承办: X」「主办 蓝鲸游泳馆」「归属：X」「所属场馆：X」）必须有显式分隔符，避免误伤正文里的普通动词/短语 */
const ORGANIZER_SHORT_LABEL_RE = new RegExp(`${ORGANIZER_LABEL_PREFIX}${ORGANIZER_LABEL_LEAD}(?:${ORGANIZER_SEP_LABEL_PATTERN})\\s*(?:(?:是|为|[：:\\-—–】\\]])\\s*|\\s+)([^\\n\\s，。；;,!?！？：:（）()]{1,24})`, 'g');
/** 主办标签后无有效主体（如「主办：。」或行尾单独「主办：」）→ 存在主办声明但主体无法确认 */
const ORGANIZER_EMPTY_LABEL_RE = new RegExp(`${ORGANIZER_LABEL_PREFIX}${ORGANIZER_LABEL_LEAD}(?:${ORGANIZER_STRONG_LABEL_PATTERN}|${ORGANIZER_SEP_LABEL_PATTERN})\\s*(?:是|为|[：:\\-—–】\\]])\\s*(?=$|[，,。；;！!？?\\n])`, 'g');
/** 被动主办声明独立于会议名词：「由 X 主办/承办/组织召开…」（仅匹配主办/组织类动词，且动词后须收束或接会议/活动） */
/** 「主办/会议归属」等标记 + 不明/待定/未确定等状态（即使没有冒号分隔）也视为存在但无法解析的主办声明 */
const ORGANIZER_MARKER_UNKNOWN_RE = /(?:会议主办方|会议主办单位|会议组织方|主办方|主办单位|主办机构|组织方|组织单位|承办方|承办单位|承办机构|召开方|召开单位|举办方|举办单位|协办方|协办单位|统筹方|会议归属|所属场馆|所属门店|所属机构|主办|承办|协办|统筹|归属)\s*(?:不明|未明|未明确|不明确|无法确认|无法确定|无法解析|待核实|待确认|待定|未知|不详|未定|未确定|未确认|尚未确定|尚未确认|不能确定|难以确认|暂无|不清)/g;
/** 强标签/归属标记后没有任何主体且句末收束（如「主办方。」「会议归属」）→ 存在标记但未解析出主体 */
const ORGANIZER_DANGLING_LABEL_RE = new RegExp(`${ORGANIZER_LABEL_PREFIX}${ORGANIZER_LABEL_LEAD}(?:${ORGANIZER_STRONG_LABEL_PATTERN})\\s*(?=$|[，,。；;！!？?\\n])`, 'g');
const ORGANIZER_PASSIVE_RE = new RegExp(`由\\s*([^，。；;,!?！？\\n]{1,24}?)\\s*(?:${ORGANIZER_PASSIVE_VERB_PATTERN})(?:了)?(?=\\s*(?:[，,。；;！!？?：:]|$|(?:本次|本场|今天|今日)?(?:${MEETING_NOUN_PATTERN}|活动|培训)))`, 'g');
/** 主动主办声明独立于会议名词：「X 主办」「X 主持召开晨会」「X 主办：前台排班」（按分句/冒号片段锚定） */
const ORGANIZER_ACTIVE_RE = new RegExp(`^(?:(?:本次|本场|今天|今日)?(?:${MEETING_NOUN_PATTERN}|活动|培训)\\s*)?([\\u4e00-\\u9fa5A-Za-z0-9][^，。；;,!?！？\\n]{0,23}?)\\s*(?:${ORGANIZER_VERB_PATTERN})(?:了)?(?:\\s*(?:本次|本场|今天|今日)?(?:${MEETING_NOUN_PATTERN}|活动|培训))?(?:[：:].*)?$`);
/** 主体分句切分（含与/和/及后接另一会议主体的场景，如「28度晨会与蓝鲸游泳馆晨会」） */
const SUBJECT_CLAUSE_SPLIT_RE = new RegExp(`[，,、+＋/|&]|(?:与|和|及)(?=[^，。；;!?！？\\n]{0,24}(?:${MEETING_NOUN_PATTERN}))`);
/** 无法指认具体机构的占位/代词主体：出现在明确主办声明中时判「主体无法确认」而非当作具体他馆名 */
const UNRESOLVED_ORGANIZER_RE = /^(?:不明|未明|未明确|不明确|不清|未确定|未确认|尚未|不能确定|难以确认|无法确认|无法确定|无法解析|待核实|待确认|待定|未知|不详|未定|暂无|无(?:$|主办方|机构|单位|人)|TBD|N\/A|N\.A\.?|某|相关|有关|其他|其它|外部|第三方|合作方|协办方|主办方|承办方|组织方|组委会|多方|友商|同行|临时|线上|线下)/i;
const GENERIC_SUBJECT_PREFIX_PATTERN = /^(?:今日|今天|本次|本场|本周|本月|每月|每日|每周|月度|年度|季度|上午|下午|晚上|全体|全员|团队|部门|内部|馆务|门店|员工|同事|伙伴|各位|大家|我们|咱们|我司|本公司|本馆|本店|公司|工作|运营|市场|销售|前台|教练|教学|客服|综合|管理|安全|卫生|服务|泳池|水质|救生|票务|财务|人事|行政|后勤|工程|保洁|保安|店长|主管|经理|馆长|负责人|晨会|早会|例会|周会|月会)/;

/** 非具体机构名的通用前缀（不当作其他主办方） */
const GENERIC_SUBJECT_PREFIXES = new Set([
  '团队', '全员', '全体', '部门', '内部', '馆务', '门店', '员工', '同事', '伙伴', '各位', '大家',
  '我们', '咱们', '我司', '本公司', '本馆', '本店', '公司', '本周', '本月', '今日', '今天', '本次',
  '本场', '每周', '每日', '年度', '季度', '月度', '日常', '工作', '运营', '市场', '销售', '前台',
  '教练', '教学', '客服', '综合', '管理', '安全', '卫生', '服务', '晨会', '早会', '例会', '周会', '月会',
  '会议', '活动', '培训', '店长', '主管', '经理', '馆长', '负责人'
]);

/** 28 度常规业务场景词（与归属证据严格互斥，必须独立命中）：仅在有效本馆主体证据存在时参与常规线索分类提示（不自动公开） */
const REGULAR_BUSINESS_KEYWORDS = Object.freeze([
  '晨会', '闭馆', '开馆', '营销', '直播', '运营', '体测', '小程序', '门店', '业绩', '复盘',
  '抖音', '小红书', '视频号', '公众号', '泳池', '游泳', '教练', '学员', '销售', 'CRM', '票务',
  '前台', '场馆', '水质', '救生', '排班', '排课', '续费', '体验课', '试课', '获客', '私域',
  '美团', '大众点评', '教研', '会籍', '泳训', '永训'
]);

function collectHits(text, keywords) {
  const source = String(text ?? '');
  const hits = [];
  for (const keyword of keywords) {
    if (source.includes(keyword)) hits.push(keyword);
  }
  return hits;
}

/** 读取显式可靠归属元数据字段（仅接受明确的场馆/组织字段，不读取任意正文/标题） */
export function extractOwnershipMetadata(note) {
  const source = note && typeof note === 'object' ? note : {};
  const candidates = [
    source.venue, source.venueName, source.venue_name,
    source.organization, source.organizationName, source.organization_name,
    source.store, source.storeName, source.store_name,
    source.metadata?.venue, source.metadata?.venueName, source.metadata?.organization, source.metadata?.store
  ];
  return candidates.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
}

/** 构建多来源主体证据输入：元数据 / 标题 / 摘要 / 章节 / 文稿 分别独立提取 */
export function buildMeetingSubjectSources(note, prepared = null) {
  const source = note && typeof note === 'object' ? note : {};
  const content = String(source.content ?? '');
  const chapterTitles = [];
  if (Array.isArray(source.chapter_timeline?.items)) {
    for (const item of source.chapter_timeline.items) {
      if (item?.title) chapterTitles.push(String(item.title));
    }
  }
  if (Array.isArray(prepared?.chapters)) {
    for (const chapter of prepared.chapters) {
      if (chapter?.title) chapterTitles.push(String(chapter.title));
    }
  }
  const titleParts = [source.display_title, source.title, prepared?.title]
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim());
  return {
    metadata: extractOwnershipMetadata(note),
    title: [...new Set(titleParts)].join('\n'),
    summary: content,
    chapters: [...new Set(chapterTitles)].join('\n'),
    transcript: String(prepared?.transcriptText || source.audio?.original || '')
  };
}

function collectOwnTokens(text) {
  const source = String(text ?? '');
  const tokens = [];
  if (/28\s*度/.test(source)) tokens.push('28度');
  if (/28\s*°/.test(source)) tokens.push('28°');
  if (source.includes('活水馆')) tokens.push('活水馆');
  if (tokens.length === 0 && /活水/.test(source)) tokens.push('活水');
  return tokens;
}

function normalizeMetadataValues(raw) {
  const values = [];
  if (typeof raw === 'string') values.push(...raw.split(/[；;]/));
  else if (Array.isArray(raw)) values.push(...raw);
  else if (raw && typeof raw === 'object') values.push(...Object.values(raw));
  return values.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim());
}

/** 保留句末标点的句子切分（用于主体识别与疑问/不确定判断） */
function splitSentencesPreserve(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n');
  const parts = source.split(/(?<=[。！？!?；;\n])/);
  const sentences = [];
  for (const part of parts) {
    for (const line of part.split('\n')) {
      const trimmed = line.trim();
      if (trimmed) sentences.push(trimmed);
    }
  }
  return sentences;
}

/** 预处理待分析文本：统一换行、去掉 Markdown 粗体标记、拼接被换行拆开的主办标签与机构名 */
function prepareSubjectText(text) {
  let normalized = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\*\*/g, '');
  // 「主办：」「主办方：」等标签行尾换行后紧跟机构名（允许列表/引用/空白前缀）
  normalized = normalized.replace(
    new RegExp(`((?:本次|本场|今天|今日)?(?:${ORGANIZER_STRONG_LABEL_PATTERN}|${ORGANIZER_SEP_LABEL_PATTERN})\\s*(?:是|为|[：:\\-—–]))[ \\t]*\\n+[ \\t]*(?:[-*•·][ \\t]*)?`, 'g'),
    '$1'
  );
  // 单独成行的标签后换行紧跟机构名：「主办方\\n蓝鲸…」「- 主办\\n蓝鲸…」
  normalized = normalized.replace(
    new RegExp(`^[ \\t]*(?:[-*•·]?[ \\t]*)((?:本次|本场|今天|今日)?(?:${ORGANIZER_STRONG_LABEL_PATTERN}|${ORGANIZER_SEP_LABEL_PATTERN}))[ \\t]*\\n+[ \\t]*(?:[-*•·][ \\t]*)?`, 'gm'),
    '$1：'
  );
  // 「由」后换行再接主办机构：「由\\n蓝鲸游泳馆主办」
  normalized = normalized.replace(
    new RegExp(`由[ \\t]*\\n+[ \\t]*(?=[^\\n，。；;,!?！？]{1,24}?(?:${ORGANIZER_PASSIVE_VERB_PATTERN}))`, 'g'),
    '由'
  );
  return normalized;
}

function normalizeSubjectEntity(raw, { declaration = false } = {}) {
  let text = String(raw ?? '')
    .trim()
    .replace(/^[\s>*#\-–—•·!\[\]()（）"'“”‘’《》【】]+/, '')
    .replace(/^(?:是|为|由|在|于|的|：|:|\s)+/, '')
    .replace(/[\s。；;，,*#!]+$/, '')
    .replace(/["”’」』）)\]】]+$/, '')
    .trim();
  if (declaration) {
    text = text.replace(/(?:联合|共同|一起)$/, '').replace(/[\s*#!]+$/, '').trim();
  }
  // 过滤列表符号、标题井号、Markdown 图片/链接、字段冒号等非机构实体前缀
  if (!/[\u4e00-\u9fa5A-Za-z0-9]/.test(text)) return '';
  if (declaration) {
    if (/[*#!\[\]<>|]/.test(text)) return '';
    if (/[：:]/.test(text)) return '';
    return text;
  }
  if (/[*#!\[\]()（）【】<>|：:]/.test(text)) return '';
  return text;
}

/** 拆开明确主办声明中的并列主体（如「28度活水馆与蓝鲸游泳馆」「A、B」），使联合主办不会被误判为单一本馆主体 */
function expandDeclarationEntity(raw) {
  const text = String(raw ?? '').trim();
  const segments = text.split(/([、与和及跟或])/);
  if (segments.length < 3) return [raw];
  const out = [];
  let current = segments[0] ?? '';
  for (let index = 1; index < segments.length; index += 2) {
    const sep = segments[index];
    const next = segments[index + 1] ?? '';
    const left = current.trim();
    const right = next.trim();
    const leftCompact = left.replace(/[\s"“”‘’]/g, '');
    const rightCompact = right.replace(/[\s"“”‘’]/g, '');
    if (leftCompact.length >= 2 && rightCompact.length >= 2) {
      out.push(left);
      current = next;
    } else {
      current = `${current}${sep}${next}`;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out.length > 1 ? out : [raw];
}

/** 通用部门/角色/时间/业务前缀或占位词，不视为可指认的具体机构 */
function isGenericSubjectEntity(text, { declaration = false } = {}) {
  if (GENERIC_SUBJECT_PREFIXES.has(text)) return true;
  if (declaration && UNRESOLVED_ORGANIZER_RE.test(text)) return true;
  if (declaration && /^(?:某|相关|有关)/.test(text)) return true;
  return GENERIC_SUBJECT_PREFIX_PATTERN.test(text);
}

/**
 * 实体归类：本馆主体 / 其他机构主体 / 否定 / 温度误命中 / 通用或占位词（仅明确主办声明中作为 unresolvedOrganizer，其余场景忽略）
 */
function classifySubjectEntity(raw, { declaration = false } = {}) {
  const text = normalizeSubjectEntity(raw, { declaration });
  if (!text) return declaration ? { kind: 'unresolved', text: '' } : null;
  if (SUBJECT_NEGATION_RE.test(text) || METADATA_NEGATION_RE.test(text) || /^(?:非|不是|并非|无|没有)/.test(text)) {
    return { kind: 'negation', text };
  }
  const tokens = collectOwnTokens(text);
  if (tokens.length > 0) {
    if (TEMPERATURE_CONTEXT_RE.test(text)) {
      return declaration ? { kind: 'unresolved', text } : { kind: 'temperature', text };
    }
    // 明确声明中的「本馆等」「本馆或其他」表明主体不唯一，不允许自动公开
    if (declaration && /等(?:机构|单位|场馆|店|方|人)?$|以及其他|或(?:其他|他馆|其它)/.test(text)) {
      return { kind: 'unresolved', text };
    }
    return { kind: 'own', tokens, text };
  }
  if (isGenericSubjectEntity(text, { declaration })) {
    return declaration ? { kind: 'unresolved', text } : null;
  }
  return { kind: 'other', text };
}

function pushUnique(list, value) {
  if (!list.includes(value)) list.push(value);
}

/** 识别标题/文档类主体（如「蓝鲸游泳馆工作总结」；与本馆/他馆无关的通用词由归类过滤） */
function extractDocumentSubject(sourceName, clause) {
  const cleaned = String(clause ?? '').replace(/[。！？!?；;\s]+$/g, '').trim();
  if (!cleaned) return '';
  const match = DOCUMENT_SUBJECT_RE.exec(cleaned);
  return match ? match[1] : '';
}

/** 仅在单个来源内部折叠软换行（不跨字段/来源拼接）：去掉换行及紧随的列表符号，供原文之外的补充扫描 */
export function foldSoftLineBreaks(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]*\n+[ \t]*(?:[-*•·][ \t]*)?/g, '')
    .trim();
}

function createSubjectPassResult(sourceName) {
  return {
    source: sourceName,
    ownTokens: new Set(),
    ownEvidence: [],
    otherEntities: new Set(),
    otherEvidence: [],
    unresolvedOrganizer: false,
    unresolvedEvidence: [],
    conflict: false,
    negation: false,
    uncertain: false
  };
}

function mergeSubjectPasses(first, second) {
  return {
    source: first.source,
    ownTokens: new Set([...first.ownTokens, ...second.ownTokens]),
    ownEvidence: [...new Set([...first.ownEvidence, ...second.ownEvidence])],
    otherEntities: new Set([...first.otherEntities, ...second.otherEntities]),
    otherEvidence: [...new Set([...first.otherEvidence, ...second.otherEvidence])],
    unresolvedOrganizer: first.unresolvedOrganizer || second.unresolvedOrganizer,
    unresolvedEvidence: [...new Set([...first.unresolvedEvidence, ...second.unresolvedEvidence])],
    conflict: first.conflict || second.conflict,
    negation: first.negation || second.negation,
    uncertain: first.uncertain || second.uncertain
  };
}

/** 单次来源扫描：folded=true 表示扫描的是折叠软换行后的补充文本，仅用于证据标记，不与其它来源拼接 */
function analyzeSubjectSourcePass(sourceName, text, folded = false) {
  const result = createSubjectPassResult(sourceName);
  const tag = (origin) => (folded ? `folded-${origin}` : origin);
  const rawText = prepareSubjectText(text);
  if (!rawText.trim()) return result;
  if (SUBJECT_JOINT_CONFLICT_RE.test(rawText)) result.conflict = true;
  if (SUBJECT_NEGATION_RE.test(rawText)) result.negation = true;

  for (const sentence of splitSentencesPreserve(rawText)) {
    const sentenceJoint = SUBJECT_JOINT_CONFLICT_RE.test(sentence);
    const sentenceNegation = SUBJECT_NEGATION_RE.test(sentence) || METADATA_NEGATION_RE.test(sentence);
    if (sentenceJoint) result.conflict = true;
    if (sentenceNegation) result.negation = true;
    if (sentenceNegation) continue;

    const sentenceReference = SUBJECT_REFERENCE_RE.test(sentence);
    const sentenceUncertain = SUBJECT_UNCERTAIN_RE.test(sentence);

    // 主办/会议归属标记存在但后面没有可识别主体（空值/标点/行尾/不明状态）→ 主办声明主体无法确认
    if ([...sentence.matchAll(ORGANIZER_EMPTY_LABEL_RE)].length > 0) {
      result.unresolvedOrganizer = true;
      pushUnique(result.unresolvedEvidence, `organizer:${sourceName}:${tag('empty-label')}:${sentence.replace(/\s+/g, ' ').slice(0, 80)}`);
    }
    for (const markerMatch of sentence.matchAll(ORGANIZER_MARKER_UNKNOWN_RE)) {
      result.unresolvedOrganizer = true;
      pushUnique(result.unresolvedEvidence, `organizer:${sourceName}:${tag('marker-unknown')}:${markerMatch[0].replace(/\s+/g, ' ').slice(0, 40)}`);
    }
    for (const danglingMatch of sentence.matchAll(ORGANIZER_DANGLING_LABEL_RE)) {
      result.unresolvedOrganizer = true;
      pushUnique(result.unresolvedEvidence, `organizer:${sourceName}:${tag('dangling-label')}:${danglingMatch[0].replace(/\s+/g, ' ').slice(0, 40)}`);
    }

    const entities = [];
    const clauses = sentence.split(SUBJECT_CLAUSE_SPLIT_RE).map((part) => part.trim()).filter(Boolean);
    for (const clause of clauses) {
      // 主动主办声明按分句及冒号片段识别（「蓝鲸游泳馆主办」「28度晨会：蓝鲸游泳馆主办」「主办：蓝鲸…」由标签处理）
      let activeMatched = false;
      for (const segment of clause.split(/[：:]/).map((part) => part.trim()).filter(Boolean)) {
        const activeText = segment.replace(/[。！？!?；;\s]+$/g, '');
        const active = ORGANIZER_ACTIVE_RE.exec(activeText);
        if (active) {
          // 「晨会主办」「主持召开晨会」这类分句只有会议/活动词或主办动词本身，是标签/动词前缀而非机构主体
          if (!/^(?:晨会|早会|例会|周会|月会|复盘会|会议|经营会|总结会|培训会|活动|培训|组织召开|主持召开|主办|承办|协办|统筹|组织|召开|举办|举行|主持)$/.test(active[1].trim())) {
            entities.push({ raw: active[1], origin: 'active', declaration: true });
          }
          activeMatched = true;
        }
      }
      if (!activeMatched) {
        const start = START_SUBJECT_RE.exec(clause);
        if (start) entities.push({ raw: start[1], origin: 'start', declaration: false });
        const docEntity = extractDocumentSubject(sourceName, clause);
        if (docEntity) entities.push({ raw: docEntity, origin: 'document', declaration: false });
      }
    }
    for (const match of sentence.matchAll(HOSTED_BY_RE)) {
      entities.push({ raw: match[1], origin: 'hosted', declaration: true });
    }
    for (const match of sentence.matchAll(ORGANIZER_PASSIVE_RE)) {
      entities.push({ raw: match[1], origin: 'passive', declaration: true });
    }
    for (const match of sentence.matchAll(ORGANIZER_STRONG_LABEL_RE)) {
      entities.push({ raw: match[1], origin: 'label', declaration: true });
    }
    for (const match of sentence.matchAll(ORGANIZER_SHORT_LABEL_RE)) {
      entities.push({ raw: match[1], origin: 'label', declaration: true });
    }

    for (const entity of entities) {
      const expandedEntities = entity.declaration
        ? expandDeclarationEntity(entity.raw).map((raw) => ({ ...entity, raw }))
        : [entity];
      for (const expanded of expandedEntities) {
        const classified = classifySubjectEntity(expanded.raw, { declaration: expanded.declaration });
        if (!classified) continue;
        if (classified.kind === 'negation') {
          result.negation = true;
          continue;
        }
        if (classified.kind === 'temperature') continue;
        if (classified.kind === 'unresolved') {
          result.unresolvedOrganizer = true;
          if (sentenceUncertain) result.uncertain = true;
          pushUnique(result.unresolvedEvidence, `organizer:${sourceName}:${tag(expanded.origin)}:${(classified.text || String(expanded.raw ?? '')).replace(/\s+/g, ' ').slice(0, 40)}`);
          continue;
        }
        if (classified.kind === 'own') {
          // 本馆词处于参考/对标/学习等引用语境或疑问/不确定语境时，不作为正向主体证据
          if (sentenceReference) continue;
          if (sentenceUncertain) {
            result.uncertain = true;
            continue;
          }
          for (const token of classified.tokens) result.ownTokens.add(token);
          pushUnique(result.ownEvidence, `subject:${sourceName}:${tag(expanded.origin)}:${sentence.replace(/\s+/g, ' ').slice(0, 80)}`);
        } else {
          // 其他机构主体：即使句中出现「对标/参考28度」也仍然记录为该来源的主办方证据
          if (sentenceUncertain) {
            result.uncertain = true;
            continue;
          }
          result.otherEntities.add(classified.text);
          pushUnique(result.otherEvidence, `other:${sourceName}:${tag(expanded.origin)}:${classified.text}`);
        }
      }
    }

    const ownMatch = OWN_SUBJECT_HEAD_RE.exec(sentence)
      || OWN_TOPIC_LABEL_RE.exec(sentence)
      || OWN_SUBJECT_ABOUT_RE.exec(sentence);
    if (ownMatch) {
      if (sentenceUncertain) {
        result.uncertain = true;
      } else if (!sentenceReference) {
        for (const token of collectOwnTokens(ownMatch[0])) result.ownTokens.add(token);
        pushUnique(result.ownEvidence, `subject:${sourceName}:${tag('pattern')}:${sentence.replace(/\s+/g, ' ').slice(0, 80)}`);
      }
    }
  }
  return result;
}

/** 提取单个来源（标题 / 摘要 / 章节 / 文稿）：保留原文扫描，并额外扫描仅在本来源内部折叠软换行后的文本，合并证据（绝不跨来源拼接） */
function analyzeSubjectSource(sourceName, text) {
  const raw = String(text ?? '');
  const rawResult = analyzeSubjectSourcePass(sourceName, raw, false);
  const folded = foldSoftLineBreaks(raw);
  const rawTrimmed = raw.replace(/\r\n?/g, '\n').trim();
  if (!folded || folded === rawTrimmed) return rawResult;
  const foldedResult = analyzeSubjectSourcePass(sourceName, folded, true);
  return mergeSubjectPasses(rawResult, foldedResult);
}

function analyzeMetadataSource(metadata) {
  const result = createSubjectPassResult('metadata');
  for (const rawValue of normalizeMetadataValues(metadata)) {
    const foldedValue = foldSoftLineBreaks(rawValue);
    const values = [rawValue];
    if (foldedValue && foldedValue !== rawValue.trim() && !values.includes(foldedValue)) values.push(foldedValue);
    for (const value of values) {
      if (METADATA_NEGATION_RE.test(value)) {
        result.negation = true;
        continue;
      }
      if (TEMPERATURE_CONTEXT_RE.test(value)) {
        result.conflict = true;
        continue;
      }
      const classified = classifySubjectEntity(value, { declaration: true });
      if (!classified) {
        result.unresolvedOrganizer = true;
        pushUnique(result.unresolvedEvidence, `organizer:metadata:unresolved:${value}`);
        continue;
      }
      if (classified.kind === 'negation') {
        result.negation = true;
        continue;
      }
      if (classified.kind === 'unresolved') {
        result.unresolvedOrganizer = true;
        pushUnique(result.unresolvedEvidence, `organizer:metadata:unresolved:${classified.text || value}`);
        continue;
      }
      if (classified.kind === 'own') {
        for (const token of classified.tokens) result.ownTokens.add(token);
        pushUnique(result.ownEvidence, `metadata:${value}`);
      } else {
        result.otherEntities.add(classified.text);
        pushUnique(result.otherEvidence, `other:metadata:${classified.text}`);
      }
    }
  }
  return result;
}

/**
 * 多来源主体证据双向冲突判定：
 * - 分别提取元数据 / 标题 / 摘要 / 章节 / 文稿的明确主办方或主体；
 * - 任意来源组合同时出现本馆主体与其他主体、联合主体冲突、否定或不确定 → conflict/negation/uncertain，单条正向证据不能覆盖矛盾。
 * 兼容旧调用：collectOwnershipEvidence(text, ownershipMetadata) 时将 text 作为 summary 来源。
 */
export function collectOwnershipEvidence(sourcesOrText, ownershipMetadata = null) {
  let sources;
  if (typeof sourcesOrText === 'string') {
    sources = { title: '', summary: sourcesOrText, chapters: '', transcript: '', metadata: ownershipMetadata };
  } else if (sourcesOrText && typeof sourcesOrText === 'object') {
    sources = {
      title: sourcesOrText.title ?? '',
      summary: sourcesOrText.summary ?? '',
      chapters: sourcesOrText.chapters ?? '',
      transcript: sourcesOrText.transcript ?? '',
      metadata: sourcesOrText.metadata ?? ownershipMetadata ?? null
    };
  } else {
    sources = { title: '', summary: '', chapters: '', transcript: '', metadata: ownershipMetadata ?? null };
  }

  const perSource = [];
  const metadataResult = analyzeMetadataSource(sources.metadata);
  if (metadataResult.ownTokens.size || metadataResult.otherEntities.size || metadataResult.negation || metadataResult.conflict || metadataResult.unresolvedOrganizer) {
    perSource.push(metadataResult);
  }
  for (const name of ['title', 'summary', 'chapters', 'transcript']) {
    const result = analyzeSubjectSource(name, sources[name]);
    if (result.ownTokens.size || result.otherEntities.size || result.ownEvidence.length || result.otherEvidence.length || result.unresolvedOrganizer || result.unresolvedEvidence.length || result.conflict || result.negation || result.uncertain) {
      perSource.push(result);
    }
  }

  const ownershipTokens = new Set();
  const otherEntities = new Set();
  const evidence = [];
  const otherEvidence = [];
  const unresolvedEvidence = [];
  let conflict = false;
  let negation = false;
  let uncertain = false;
  let unresolvedOrganizer = false;
  for (const result of perSource) {
    for (const token of result.ownTokens) ownershipTokens.add(token);
    for (const entity of result.otherEntities) otherEntities.add(entity);
    for (const item of result.ownEvidence) pushUnique(evidence, item);
    for (const item of result.otherEvidence) pushUnique(otherEvidence, item);
    for (const item of (result.unresolvedEvidence || [])) pushUnique(unresolvedEvidence, item);
    conflict = conflict || result.conflict;
    negation = negation || result.negation;
    uncertain = uncertain || result.uncertain;
    unresolvedOrganizer = unresolvedOrganizer || result.unresolvedOrganizer === true;
  }
  // 双向冲突：只要任意来源存在本馆正向证据，同时任意来源（含同一来源）存在其他主办方/主体 → 冲突
  if (ownershipTokens.size > 0 && otherEntities.size > 0) conflict = true;

  return {
    ownershipHits: [...ownershipTokens],
    otherEntities: [...otherEntities],
    evidence,
    otherEvidence,
    unresolvedOrganizer,
    unresolvedEvidence,
    conflict,
    negation,
    uncertain,
    sources: perSource.map((item) => ({
      source: item.source,
      own: [...item.ownTokens],
      other: [...item.otherEntities],
      conflict: item.conflict,
      negation: item.negation,
      uncertain: item.uncertain,
      unresolvedOrganizer: item.unresolvedOrganizer === true
    }))
  };
}

/** 按句/分句切分，避免跨句误把「午餐去餐厅」与另一句的「营销排班」关联为外部餐厅经营 */
function splitClauses(text) {
  return String(text ?? '')
    .split(/[\n\r。！？!?；;，,、]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** 收集语境相关的外部业态命中：在同一个分句内，名词前后 12 字窗口出现外部经营/营销语境词才命中 */
function collectContextualExternalHits(text, nouns, contextKeywords) {
  const hits = [];
  for (const clause of splitClauses(text)) {
    for (const noun of nouns) {
      let index = clause.indexOf(noun);
      while (index !== -1) {
        const windowText = clause.slice(Math.max(0, index - 12), index + noun.length + 12);
        const context = contextKeywords.find((keyword) => windowText.includes(keyword));
        if (context) {
          hits.push(`${noun}+${context}`);
          break;
        }
        index = clause.indexOf(noun, index + noun.length);
      }
    }
  }
  return [...new Set(hits)];
}

/**
 * 分诊分类（仅作提示，失败关闭）：
 * - 第 1 类：私人内容 → skip（不落库，dry-run 不输出标题与细节）；
 * - 第 2 类：敏感人事/薪酬/架构、非本馆外部内容、缺少正向本馆主体证据、多来源主体冲突/否定/不确定、未确认常规业务场景 → unclear 提示；
 * - 第 3 类：所有来源均无矛盾且至少一处正向本馆主办方/主体证据 + 常规业务场景词 → 常规线索（triageStatus=auto_team 仅作历史分类提示）。
 * 所有新会与历史回填默认 visibility='director_only'，分类结果不构成公开依据；仅总监逐场人工确认方可公开。
 */
export function triageMeetingNote({ title = '', content = '', transcript = '', extraText = '', ownershipMetadata = null, subjectSources = null } = {}) {
  const workText = `${String(title ?? '')}\n${String(content ?? '')}`;
  const fullText = `${workText}\n${String(transcript ?? '').slice(0, MEETING_TRANSCRIPT_MAX_CHARS)}\n${String(extraText ?? '')}`;
  const effectiveSources = subjectSources && typeof subjectSources === 'object'
    ? subjectSources
    : { title: String(title ?? ''), summary: String(content ?? ''), chapters: String(extraText ?? ''), transcript: String(transcript ?? ''), metadata: ownershipMetadata };

  const medicalHits = collectHits(fullText, PRIVATE_MEDICAL_KEYWORDS);
  const familyStrongHits = collectHits(fullText, PRIVATE_FAMILY_STRONG_KEYWORDS);
  const familyWordHits = collectHits(fullText, PRIVATE_FAMILY_WORDS);
  const subjectEvidence = collectOwnershipEvidence(effectiveSources);
  const ownershipHits = subjectEvidence.ownershipHits;
  const regularHits = collectHits(fullText, REGULAR_BUSINESS_KEYWORDS);
  const businessHits = [...new Set([...ownershipHits, ...regularHits])];

  const privateScore = medicalHits.length * 5 + familyStrongHits.length * 4 + familyWordHits.length;
  const businessScore = businessHits.length * 3;
  const isPrivate = (
    (medicalHits.length >= 1 && businessHits.length === 0) ||
    medicalHits.length >= 2 ||
    (familyStrongHits.length >= 1 && businessHits.length === 0) ||
    (familyWordHits.length >= 3 && businessHits.length === 0) ||
    (privateScore >= 6 && privateScore > businessScore)
  );

  if (isPrivate) {
    return {
      action: 'skip',
      visibility: null,
      triageStatus: 'skip',
      triageReason: '私人内容（医疗/家庭私事），按要求跳过不落库',
      hits: { medical: medicalHits.length, family: familyStrongHits.length + familyWordHits.length, business: businessHits.length }
    };
  }

  const externalHits = [
    ...collectHits(fullText, EXTERNAL_HARD_KEYWORDS),
    ...collectContextualExternalHits(fullText, EXTERNAL_CONTEXT_NOUNS, EXTERNAL_CONTEXT_KEYWORDS),
    ...collectContextualExternalHits(fullText, EXTERNAL_ORG_NOUNS, EXTERNAL_ORG_MARKERS)
  ];
  if (externalHits.length > 0) {
    return {
      action: 'store',
      visibility: 'director_only',
      triageStatus: 'external',
      triageReason: `命中非28度/外部内容关键词：${externalHits.slice(0, 6).join('、')}`,
      hits: { external: externalHits, business: businessHits.slice(0, 6) }
    };
  }

  const sensitiveHits = collectHits(fullText, SENSITIVE_KEYWORDS);
  if (sensitiveHits.length > 0) {
    return {
      action: 'store',
      visibility: 'director_only',
      triageStatus: 'sensitive',
      triageReason: `命中敏感人事/薪酬/架构关键词：${sensitiveHits.slice(0, 6).join('、')}`,
      hits: { sensitive: sensitiveHits, business: businessHits.slice(0, 6) }
    };
  }

  // 某来源出现他馆/其他主办方即视为矛盾，即使其他来源有正向本馆证据也不得判为常规线索/自动公开
  const otherOrganizerPresent = subjectEvidence.otherEntities.length > 0;
  const subjectBlockReasons = [];
  if (subjectEvidence.conflict || (ownershipHits.length > 0 && otherOrganizerPresent)) subjectBlockReasons.push('主体冲突');
  if (subjectEvidence.negation) subjectBlockReasons.push('否定/排除表述');
  if (subjectEvidence.uncertain) subjectBlockReasons.push('不确定/疑问表述');
  if (subjectEvidence.unresolvedOrganizer) {
    subjectBlockReasons.push(ownershipHits.length === 0 ? '主办声明主体无法确认（未明确命中本馆主体归属）' : '主办声明主体无法确认');
  }
  if (subjectBlockReasons.length > 0) {
    return {
      action: 'store',
      visibility: 'director_only',
      triageStatus: 'unclear',
      triageReason: `主体证据不可靠（${subjectBlockReasons.join('、')}），不确定仅总监可见`,
      hits: {
        ownership: ownershipHits.slice(0, 6),
        otherOrganizers: subjectEvidence.otherEntities.slice(0, 6),
        evidence: subjectEvidence.evidence.slice(0, 6),
        otherEvidence: subjectEvidence.otherEvidence.slice(0, 6),
        unresolvedEvidence: subjectEvidence.unresolvedEvidence.slice(0, 6),
        business: regularHits.slice(0, 6),
        conflict: subjectEvidence.conflict,
        negation: subjectEvidence.negation,
        uncertain: subjectEvidence.uncertain,
        unresolvedOrganizer: subjectEvidence.unresolvedOrganizer,
        sources: subjectEvidence.sources
      }
    };
  }

  if (ownershipHits.length === 0) {
    return {
      action: 'store',
      visibility: 'director_only',
      triageStatus: 'unclear',
      triageReason: '未明确命中本馆主体归属（需可靠归属元数据或明确本馆作为会议主体：28度/28°/活水馆；单纯提及、引用对标、温度数值、否定、冲突及不确定均不自动公开），泳训、永训、会籍等通用词不能证明本馆归属，按失败关闭仅总监可见',
      hits: {
        ownership: [],
        otherOrganizers: subjectEvidence.otherEntities.slice(0, 6),
        evidence: [],
        otherEvidence: subjectEvidence.otherEvidence.slice(0, 6),
        unresolvedEvidence: subjectEvidence.unresolvedEvidence.slice(0, 6),
        business: regularHits.slice(0, 6),
        unresolvedOrganizer: subjectEvidence.unresolvedOrganizer,
        sources: subjectEvidence.sources
      }
    };
  }

  if (regularHits.length === 0) {
    return {
      action: 'store',
      visibility: 'director_only',
      triageStatus: 'unclear',
      triageReason: '仅命中本馆主体归属但未确认常规业务场景（晨会/闭馆开馆/营销直播运营/体测小程序/门店业绩等），按失败关闭仅总监可见',
      hits: { ownership: ownershipHits.slice(0, 6), evidence: subjectEvidence.evidence.slice(0, 6), business: [] }
    };
  }

  return {
    action: 'store',
    // 分类仅作提示：即便命中常规业务线索，也一律默认仅总监可见，须总监逐场确认公开
    visibility: 'director_only',
    triageStatus: 'auto_team',
    triageReason: `常规业务线索（仅提示，不代表可公开）：明确命中本馆主体归属（${ownershipHits.slice(0, 4).join('、')}）且属于常规业务场景（${regularHits.slice(0, 6).join('、')}），默认仅总监可见，须总监逐场确认公开`,
    hits: { ownership: ownershipHits.slice(0, 6), evidence: subjectEvidence.evidence.slice(0, 6), business: regularHits.slice(0, 6) }
  };
}

/**
 * 汇总所有会展示在经理端/总监端的文本（标题、原始正文、清洗后摘要、逐字稿、
 * chapter_timeline 章节标题、解析后章节/金句/录音信息/配图替代文本），确保分诊审查不遗漏任何展示字段。
 */
export function collectMeetingReviewText(note, prepared = null) {
  const parts = [];
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) parts.push(value);
  };
  const source = note && typeof note === 'object' ? note : {};
  push(source.title);
  push(source.display_title);
  if (prepared?.title) push(prepared.title);
  push(source.content);
  if (prepared?.summaryMd) push(prepared.summaryMd);
  if (prepared?.transcriptText) push(prepared.transcriptText);
  const timelineItems = Array.isArray(source.chapter_timeline?.items) ? source.chapter_timeline.items : [];
  for (const item of timelineItems) push(String(item?.title ?? ''));
  for (const chapter of Array.isArray(prepared?.chapters) ? prepared.chapters : []) {
    push(String(chapter?.title ?? ''));
    push(String(chapter?.timeText ?? ''));
  }
  for (const quote of Array.isArray(prepared?.quotes) ? prepared.quotes : []) {
    push(String(quote?.text ?? ''));
    push(String(quote?.tag ?? ''));
  }
  const info = prepared?.recordingInfo || {};
  for (const value of Object.values(info)) push(String(value ?? ''));
  for (const asset of Array.isArray(prepared?.imagePlan?.allowed) ? prepared.imagePlan.allowed : []) {
    push(String(asset?.altText ?? ''));
  }
  return parts.join('\n');
}

/* ----------------------------------------------------------------------------
 * 2. 摘要解析：剥离末尾「待办事项」、录音信息、章节与金句
 * -------------------------------------------------------------------------- */

function headingTitleForMatch(rawTitle) {
  return String(rawTitle ?? '').replace(/[^\u4e00-\u9fa5A-Za-z]/g, '');
}

/** 剥离得到大脑总结末尾自带的「待办事项」段落，避免与总监下发的执行任务混淆 */
export function stripMeetingTodos(markdown) {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const out = [];
  let stripped = false;
  let index = 0;
  while (index < lines.length) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(lines[index].trim());
    if (heading) {
      const cleanTitle = headingTitleForMatch(heading[2]);
      if (cleanTitle === '待办事项' || cleanTitle === '待办事项清单') {
        stripped = true;
        const level = heading[1].length;
        let next = index + 1;
        while (next < lines.length) {
          const nextHeading = /^(#{1,6})\s+/.exec(lines[next].trim());
          if (nextHeading && nextHeading[1].length <= level) break;
          next += 1;
        }
        index = next;
        continue;
      }
    }
    out.push(lines[index]);
    index += 1;
  }
  return {
    stripped,
    text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  };
}

/** 读取指定关键词的标题段落（如 录音信息 / 金句精选） */
function extractHeadingSection(markdown, keyword) {
  const text = String(markdown ?? '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(lines[index].trim());
    if (!heading) continue;
    const clean = headingTitleForMatch(heading[2]);
    if (!clean.includes(keyword)) continue;
    const level = heading[1].length;
    const body = [];
    for (let next = index + 1; next < lines.length; next += 1) {
      const nextHeading = /^(#{1,6})\s+/.exec(lines[next].trim());
      if (nextHeading && nextHeading[1].length <= level) break;
      body.push(lines[next]);
    }
    return body.join('\n').trim();
  }
  return '';
}

/** 解析「录音信息」四要素 */
export function extractRecordingInfo(markdown) {
  const info = { recordedAtText: '', durationText: '', participantsText: '', contentTypeText: '' };
  const section = extractHeadingSection(markdown, '录音信息');
  for (const rawLine of section.split('\n')) {
    const match = /^\s*[-*]\s*\*\*(.+?)\*\*\s*[：:]\s*(.+?)\s*$/.exec(rawLine);
    if (!match) continue;
    const key = match[1].trim();
    const value = match[2].trim().slice(0, 300);
    if (key.includes('录音时间')) info.recordedAtText = value;
    else if (key === '时长') info.durationText = value;
    else if (key.includes('参与人数')) info.participantsText = value;
    else if (key.includes('内容类型')) info.contentTypeText = value;
  }
  return info;
}

/** 将「约 25 分钟 / 9 分钟 41 秒 / 1 小时 2 分钟」解析为秒；缺失时回退附件时长 */
export function parseDurationSeconds(durationText, fallbackMs = null) {
  const text = String(durationText ?? '');
  const hours = /(\d+)\s*小时/.exec(text);
  const minutes = /(\d+)\s*分钟/.exec(text);
  const seconds = /(\d+)\s*秒/.exec(text);
  if (hours || minutes || seconds) {
    return (hours ? Number(hours[1]) * 3600 : 0) + (minutes ? Number(minutes[1]) * 60 : 0) + (seconds ? Number(seconds[1]) : 0);
  }
  const fallback = Number(fallbackMs);
  if (Number.isFinite(fallback) && fallback > 0) return Math.round(fallback / 1000);
  return null;
}

export function formatTimestamp(totalSeconds) {
  const safe = Math.max(0, Math.trunc(Number(totalSeconds) || 0));
  const pad = (value) => String(value).padStart(2, '0');
  return `${pad(Math.floor(safe / 3600))}:${pad(Math.floor((safe % 3600) / 60))}:${pad(safe % 60)}`;
}

/** 章节时间线：优先取 GetNote 结构化 chapter_timeline，缺失时回退解析「章节概要」 */
export function extractChapters(note, summaryMd) {
  const rawItems = note?.chapter_timeline?.items;
  if (Array.isArray(rawItems) && rawItems.length > 0) {
    return rawItems.slice(0, 200).map((item) => {
      const startMs = Math.max(0, Math.trunc(Number(item?.start_ms) || 0));
      return {
        startMs,
        timeText: formatTimestamp(startMs / 1000),
        title: String(item?.title ?? '').trim().slice(0, 200)
      };
    }).filter((item) => item.title.length > 0);
  }
  const section = extractHeadingSection(summaryMd, '章节概要');
  const chapters = [];
  const lineRe = /^\[(\d{2}):(\d{2}):(\d{2})\]\(https:\/\/getnotes\.seek:\d+\)\s*\*\*(.+?)\*\*\s*$/;
  for (const line of section.split('\n')) {
    const match = lineRe.exec(line.trim());
    if (!match) continue;
    const totalSeconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
    chapters.push({
      startMs: totalSeconds * 1000,
      timeText: formatTimestamp(totalSeconds),
      title: match[4].trim().slice(0, 200)
    });
  }
  return chapters.slice(0, 200);
}

/** 金句精选：解析 `- “金句” (分类)` 列表 */
export function extractQuotes(summaryMd) {
  const section = extractHeadingSection(summaryMd, '金句精选');
  const quotes = [];
  for (const rawLine of section.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('-') && !line.startsWith('*')) continue;
    const body = line.replace(/^[-*]\s+/, '').trim();
    if (!body) continue;
    const tagged = /^(.+?)\s*[（(]([^()（）]{1,30})[)）]\s*$/.exec(body);
    if (tagged) {
      quotes.push({ text: tagged[1].trim().slice(0, 500), tag: tagged[2].trim() });
    } else {
      quotes.push({ text: body.slice(0, 500), tag: '' });
    }
    if (quotes.length >= 50) break;
  }
  return quotes;
}

/* ----------------------------------------------------------------------------
 * 3. 白板配图：域名白名单（防 SSRF）、魔数校验、体积限制与链接重写
 * -------------------------------------------------------------------------- */

/** 校验得到大脑图片外链：仅 HTTPS、白名单后缀 *.umiwi.com / *.biji.com、禁止账号与自定义端口 */
export function parseAllowedAssetUrl(raw) {
  let url;
  try { url = new URL(String(raw ?? '').trim()); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  const host = url.hostname.toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(host) || host.startsWith('.') || host.endsWith('.') || host.includes('..')) return null;
  const allowed = MEETING_ASSET_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
  if (!allowed) return null;
  return url.href;
}

export function meetingAssetId(noteId, sourceUrl) {
  const digest = createHash('sha256').update(`${noteId}\n${sourceUrl}`).digest('hex');
  return `asset_${digest.slice(0, 24)}`;
}

export function meetingAssetPublicUrl(noteId, assetId) {
  return `${MEETING_PUBLIC_ASSET_PREFIX}${noteId}/assets/${assetId}`;
}

const MD_IMAGE_RE = /!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HTML_IMAGE_RE = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi;

/** 扫描正文中的图片引用（markdown 图片与 <img>），同一 URL 只保留首次出现 */
export function extractMeetingImageRefs(content) {
  const refs = [];
  const seen = new Set();
  const text = String(content ?? '');
  for (const match of text.matchAll(MD_IMAGE_RE)) {
    const rawUrl = String(match[2] ?? '').trim();
    if (!rawUrl || seen.has(rawUrl)) continue;
    seen.add(rawUrl);
    refs.push({ url: rawUrl, altText: String(match[1] ?? '').trim().slice(0, 200) });
  }
  for (const match of text.matchAll(HTML_IMAGE_RE)) {
    const rawUrl = String(match[1] ?? '').trim();
    if (!rawUrl || seen.has(rawUrl)) continue;
    seen.add(rawUrl);
    refs.push({ url: rawUrl, altText: '' });
  }
  return refs;
}

/** 生成白板配图持久化计划：允许域名分配确定 assetId；非白名单 URL 直接拒绝且绝不下载 */
export function planMeetingImages(noteId, content) {
  const refs = extractMeetingImageRefs(content);
  const allowed = [];
  const rejected = [];
  let sortOrder = 0;
  for (const ref of refs) {
    const safeUrl = parseAllowedAssetUrl(ref.url);
    if (!safeUrl) {
      const host = (() => { try { return new URL(ref.url).hostname.slice(0, 80); } catch { return 'invalid-url'; } })();
      rejected.push({ host, reason: '域名不在 *.umiwi.com / *.biji.com HTTPS 白名单内' });
      continue;
    }
    const assetId = meetingAssetId(noteId, safeUrl);
    allowed.push({
      assetId,
      sourceUrl: safeUrl,
      altText: ref.altText || '会议白板图',
      sortOrder,
      publicUrl: meetingAssetPublicUrl(noteId, assetId)
    });
    sortOrder += 1;
    if (allowed.length > MEETING_ASSET_MAX_COUNT) {
      allowed.pop();
      rejected.push({ host: (() => { try { return new URL(safeUrl).hostname; } catch { return 'invalid-url'; } })(), reason: `单场会议配图超过 ${MEETING_ASSET_MAX_COUNT} 张上限` });
    }
  }
  return { allowed, rejected };
}

/** 重写正文图片链接为站内持久化地址；未成功持久化的图片引用一律移除，避免外链失效/裂图 */
export function rewriteMeetingImageUrls(markdown, urlMap) {
  let text = String(markdown ?? '');
  text = text.replace(MD_IMAGE_RE, (whole, alt, url) => {
    const mapped = urlMap.get(String(url).trim());
    return mapped ? `![${alt || '会议白板图'}](${mapped})` : '';
  });
  text = text.replace(HTML_IMAGE_RE, (whole, url) => {
    const mapped = urlMap.get(String(url).trim());
    return mapped ? `![会议白板图](${mapped})` : '';
  });
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** 识别图片真实格式（只信魔数，不信 Content-Type 与外链后缀） */
export function sniffMeetingImageMime(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47
      && bytes[4] === 0x0D && bytes[5] === 0x0A && bytes[6] === 0x1A && bytes[7] === 0x0A) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
  if (bytes.length >= 6) {
    const gifMagic = bytes.subarray(0, 6).toString('ascii');
    if (gifMagic === 'GIF87a' || gifMagic === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

/**
 * 下载并校验单张白板配图：仅白名单 HTTPS 域名、禁止重定向、3 MiB 上限、PNG/JPEG/WebP/GIF 魔数校验。
 * 返回可直接写入 meeting_note_assets 的字段（含 base64）。
 */
export async function fetchMeetingImage(rawUrl, { fetchImpl = globalThis.fetch, timeoutMs = 12000, maxBytes = MEETING_ASSET_MAX_BYTES } = {}) {
  const safeUrl = parseAllowedAssetUrl(rawUrl);
  if (!safeUrl) throw new StoreError('INVALID_ASSET_URL', '会议配图链接不在允许的白名单域名内', 400);
  if (typeof fetchImpl !== 'function') throw new StoreError('ASSET_FETCH_FAILED', '会议配图下载失败', 502);
  let response;
  try {
    response = await fetchImpl(safeUrl, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'image/png,image/jpeg,image/webp,image/gif;q=0.9' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new StoreError('ASSET_FETCH_FAILED', '会议配图下载失败', 502);
  }
  if (!response?.ok) {
    try { await response?.body?.cancel?.(); } catch { /* ignore */ }
    throw new StoreError('ASSET_FETCH_FAILED', '会议配图下载失败', 502);
  }
  const declared = Number(response.headers?.get?.('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw new StoreError('ASSET_TOO_LARGE', '会议配图超过 3 MiB 上限', 413);
  }
  if (!response.body) throw new StoreError('ASSET_EMPTY', '会议配图为空', 502);
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buf = Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      try { await response.body.cancel?.(); } catch { /* ignore */ }
      throw new StoreError('ASSET_TOO_LARGE', '会议配图超过 3 MiB 上限', 413);
    }
    chunks.push(buf);
  }
  const buffer = Buffer.concat(chunks, total);
  if (buffer.length === 0) throw new StoreError('ASSET_EMPTY', '会议配图为空', 502);
  const mimeType = sniffMeetingImageMime(buffer);
  if (!mimeType) throw new StoreError('ASSET_TYPE_INVALID', '会议配图格式仅支持 PNG/JPEG/WebP/GIF', 415);
  return {
    mimeType,
    byteSize: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    contentBase64: buffer.toString('base64')
  };
}

/* ----------------------------------------------------------------------------
 * 4. 安全 Markdown 清洗（纵深防御：前端仍以 React 节点白名单渲染，绝不使用 innerHTML）
 * -------------------------------------------------------------------------- */

const SAFE_LINK_RE = /^https:\/\/[^\s<>"']+$/i;
const SAFE_IMAGE_RE = /^\/assessment\/api\/tasks\/meetings\/[A-Za-z0-9_-]{4,80}\/assets\/[a-z0-9_]{6,64}$/;

export function isSafeMeetingLinkUrl(raw) {
  const url = String(raw ?? '').trim();
  return SAFE_LINK_RE.test(url);
}

export function isSafeMeetingImageUrl(raw) {
  return SAFE_IMAGE_RE.test(String(raw ?? '').trim());
}

/**
 * 清洗会议摘要 Markdown：
 * - 移除一切原始 HTML 标签（脚本/内联事件/iframe/object 等不可能存活）；
 * - 链接仅允许 https://，javascript: / data: / vbscript: / file: 等危险协议降级为纯文本；
 * - 图片仅允许已持久化的站内资产地址，其它外链图片一律移除。
 */
export function sanitizeMeetingMarkdown(markdown) {
  let text = String(markdown ?? '').replace(/\r\n/g, '\n');
  // 防止控制字符与注释混淆
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
  // 移除原始 HTML 标签（含 <script>、<img onerror> 等）
  text = text.replace(/<[^>]*>/g, '');
  // 处理 markdown 图片：仅保留站内持久化资产
  text = text.replace(MD_IMAGE_RE, (whole, alt, url) => (isSafeMeetingImageUrl(url) ? `![${alt || '会议白板图'}](${String(url).trim()})` : ''));
  // 处理 markdown 链接：仅允许 https://（负向后行断言避免误伤已保留的站内图片标记 ![...](...)）
  text = text.replace(/(?<!!)\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (whole, label, url) => {
    const safeUrl = String(url ?? '').trim();
    if (isSafeMeetingLinkUrl(safeUrl)) return `[${label}](${safeUrl})`;
    return label;
  });
  // 去除残留的裸危险协议（仅针对紧随括号/引号/空白后的协议写法，避免误伤普通描述文本）
  text = text.replace(/(?:javascript|vbscript|data\s*:\s*text\/html)\s*:/gi, (match) => match.replace(':', '：'));
  return text;
}

/* ----------------------------------------------------------------------------
 * 5. 从 GetNote 原始笔记构建可入库 payload
 * -------------------------------------------------------------------------- */

function parseRecordedAt(note) {
  const candidates = [note?.timestamps?.created_at, note?.created_at];
  for (const candidate of candidates) {
    const raw = String(candidate ?? '').trim();
    if (!raw) continue;
    let parsed;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)) parsed = new Date(`${raw.replace(' ', 'T')}+08:00`);
    else parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString();
  }
  return null;
}

function sanitizeSourceUpdatedAt(note) {
  const raw = String(note?.timestamps?.record_updated_at ?? note?.updated_at ?? '').trim();
  if (!raw) return null;
  const parsed = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw.replace(' ', 'T')}+08:00` : raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function sanitizeNoteUrl(note) {
  const raw = String(note?.note_url ?? '').trim();
  if (!raw || raw.length > 500) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    const host = url.hostname.toLowerCase();
    if (!(host === 'biji.com' || host.endsWith('.biji.com') || host === 'umiwi.com' || host.endsWith('.umiwi.com'))) return '';
    return url.href;
  } catch {
    return '';
  }
}

/**
 * 预处理一条 GetNote 会议笔记：
 * - 剥离待办事项；
 * - 解析录音信息、时长、章节时间线、金句；
 * - 规划白板配图资产（尚未下载）；
 * - 汇总逐字文稿（优先 audio.original，缺失时可传入 transcriptText）。
 */
export function prepareMeetingNote(note, { transcriptText = '' } = {}) {
  const source = note && typeof note === 'object' ? note : {};
  const noteId = String(source.note_id ?? source.id ?? '').trim();
  if (!NOTE_ID_RE.test(noteId)) throw invalid('会议编号格式无效', 'noteId');
  const title = String(source.display_title ?? source.title ?? '').trim().slice(0, 200) || '未命名会议';
  const content = String(source.content ?? '');
  const stripped = stripMeetingTodos(content);
  const summaryMd = stripped.text;
  const recordingInfo = extractRecordingInfo(summaryMd);
  const audioAttachment = Array.isArray(source.attachments)
    ? source.attachments.find((item) => item && item.type === 'audio' && Number(item.duration) > 0)
    : null;
  const durationSeconds = parseDurationSeconds(recordingInfo.durationText, audioAttachment?.duration ?? null);
  const transcript = String(source.audio?.original || transcriptText || '').trim().slice(0, MEETING_TRANSCRIPT_MAX_CHARS);
  const chapters = extractChapters(source, summaryMd);
  const quotes = extractQuotes(summaryMd);
  const imagePlan = planMeetingImages(noteId, summaryMd);
  return {
    noteId,
    title,
    noteUrl: sanitizeNoteUrl(source),
    noteType: String(source.note_type || 'meeting').slice(0, 40) || 'meeting',
    recordedAt: parseRecordedAt(source),
    durationSeconds: durationSeconds === null ? null : Math.min(86400, Math.max(0, durationSeconds)),
    durationText: recordingInfo.durationText.slice(0, 120),
    participantsText: recordingInfo.participantsText.slice(0, 200),
    contentTypeText: recordingInfo.contentTypeText.slice(0, 120),
    recordingInfo,
    summaryMd,
    todoStripped: stripped.stripped,
    transcriptText: transcript,
    chapters,
    quotes,
    imagePlan,
    sourceUpdatedAt: sanitizeSourceUpdatedAt(source)
  };
}

/**
 * 合并已下载图片与分诊结果，生成 assessment_ingest_meeting_note 的完整 payload。
 * downloadedAssets: [{ assetId, sourceUrl, altText, sortOrder, mimeType, byteSize, sha256, contentBase64 }]
 * contentComplete 默认 false（失败关闭）：只有同步侧确认逐字稿获取成功且所有白名单配图均下载校验成功时才能传 true；
 * 即使传入 true，若清洗后的文稿或摘要为空串/纯空白仍在 core 层降级为不完整；
 * 所有新同步载荷一律 visibility='director_only'（分类仅提示，forceVisibility 参数被忽略），
 * SQL 层仍独立禁止同步载荷自动公开并按内容指纹保留总监人工决定。
 */
export function finalizeMeetingIngestPayload(prepared, {
  downloadedAssets = [], triage, forceVisibility = false, contentComplete = false, incompleteReason = ''
} = {}) {
  if (!prepared?.noteId) throw invalid('缺少会议预处理结果', 'noteId');
  const resolvedTriage = triage || triageMeetingNote({ title: prepared.title, content: prepared.summaryMd, transcript: prepared.transcriptText });
  if (resolvedTriage.action === 'skip') {
    return { skip: true, noteId: prepared.noteId, triage: resolvedTriage };
  }
  const urlMap = new Map();
  const assets = [];
  const seenAssetIds = new Set();
  for (const raw of Array.isArray(downloadedAssets) ? downloadedAssets : []) {
    const assetId = String(raw?.assetId ?? '');
    const sourceUrl = parseAllowedAssetUrl(raw?.sourceUrl);
    if (!ASSET_ID_RE.test(assetId) || !sourceUrl || seenAssetIds.has(assetId)) continue;
    const mimeType = String(raw?.mimeType ?? '');
    const byteSize = Number(raw?.byteSize);
    const contentBase64 = String(raw?.contentBase64 ?? '');
    const sha256 = String(raw?.sha256 ?? '');
    if (!MEETING_ASSET_MIME_TYPES.includes(mimeType)) continue;
    if (!Number.isInteger(byteSize) || byteSize < 1 || byteSize > MEETING_ASSET_MAX_BYTES) continue;
    if (!BASE64_RE.test(contentBase64) || contentBase64.length > 4400000) continue;
    if (!SHA256_RE.test(sha256)) continue;
    if (Buffer.from(contentBase64, 'base64').length !== byteSize) continue;
    if (assets.length >= MEETING_ASSET_MAX_COUNT) break;
    seenAssetIds.add(assetId);
    urlMap.set(sourceUrl, meetingAssetPublicUrl(prepared.noteId, assetId));
    assets.push({
      assetId,
      sourceUrl,
      mimeType,
      byteSize,
      sha256,
      contentBase64,
      altText: String(raw?.altText ?? '会议白板图').trim().slice(0, 200) || '会议白板图',
      sortOrder: Math.max(0, Math.min(999, Math.trunc(Number(raw?.sortOrder) || assets.length)))
    });
  }
  const rewritten = rewriteMeetingImageUrls(prepared.summaryMd, urlMap);
  const safeSummary = sanitizeMeetingMarkdown(rewritten).slice(0, MEETING_SUMMARY_MAX_CHARS);
  const safeTranscript = String(prepared.transcriptText ?? '').slice(0, MEETING_TRANSCRIPT_MAX_CHARS);
  const requestedComplete = contentComplete === true;
  const blankReasons = [];
  if (!safeTranscript.trim()) blankReasons.push('transcript_empty');
  if (!safeSummary.trim()) blankReasons.push('summary_empty');
  const reasonParts = requestedComplete
    ? [...blankReasons]
    : [...String(incompleteReason || 'sync_incomplete').split(';'), ...blankReasons];
  const uniqueReasons = [...new Set(reasonParts.map((part) => String(part).trim()).filter(Boolean))];
  const complete = requestedComplete && blankReasons.length === 0;
  const safeIncompleteReason = complete ? '' : (uniqueReasons.join(';').replace(/[\r\n]/g, ' ').slice(0, 160) || 'sync_incomplete');
  const payload = {
    noteId: prepared.noteId,
    source: 'getnote',
    title: prepared.title,
    noteUrl: prepared.noteUrl,
    noteType: prepared.noteType,
    recordedAt: prepared.recordedAt,
    durationSeconds: prepared.durationSeconds,
    durationText: prepared.durationText,
    participantsText: prepared.participantsText,
    contentTypeText: prepared.contentTypeText,
    recordingInfo: prepared.recordingInfo,
    summaryMd: safeSummary,
    transcriptText: safeTranscript,
    transcriptChars: safeTranscript.length,
    chapters: Array.isArray(prepared.chapters) ? prepared.chapters : [],
    quotes: Array.isArray(prepared.quotes) ? prepared.quotes : [],
    triageStatus: resolvedTriage.triageStatus,
    triageReason: String(resolvedTriage.triageReason ?? '').slice(0, 300),
    // 任何同步（完整/不完整）都不携带 team 可见范围：分类仅供提示，公开只能由总监逐场人工确认
    visibility: 'director_only',
    forceVisibility: false,
    autoPublishBlocked: resolvedTriage.visibility === 'team' || resolvedTriage.triageStatus === 'auto_team' || forceVisibility === true,
    forceVisibilityIgnored: forceVisibility === true,
    contentComplete: complete,
    incompleteReason: safeIncompleteReason,
    assets,
    sourceUpdatedAt: prepared.sourceUpdatedAt
  };
  return { skip: false, payload, triage: resolvedTriage, assets, contentComplete: complete };
}

/* ----------------------------------------------------------------------------
 * 6. 请求参数校验（BFF 与上游共用）
 * -------------------------------------------------------------------------- */

export function validateMeetingNoteId(value) {
  const text = String(value ?? '').trim();
  if (!NOTE_ID_RE.test(text)) throw invalid('会议编号格式无效', 'noteId');
  return text;
}

export function validateMeetingAssetId(value) {
  const text = String(value ?? '').trim();
  if (!ASSET_ID_RE.test(text)) throw invalid('会议配图编号格式无效', 'assetId');
  return text;
}

export function validateMeetingFilter(value) {
  const text = String(value ?? '').trim() || 'all';
  if (text === 'all' || text === 'team' || text === 'director_only') return text;
  throw invalid('会议筛选仅支持全部、已公开或仅总监可见', 'filter');
}

export function validateMeetingLimit(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 30;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1 || num > 100) throw invalid('会议列表数量上限须为 1–100 的整数', 'limit');
  return num;
}

export function validateMeetingVisibilityPayload(noteIdParam, body) {
  const noteId = validateMeetingNoteId(noteIdParam);
  const payload = body && typeof body === 'object' ? body : {};
  const action = String(payload.action ?? 'set_visibility').trim() || 'set_visibility';
  if (action !== 'set_visibility') throw invalid('不支持的会议操作类型', 'action');
  const visibility = String(payload.visibility ?? '').trim();
  if (!MEETING_VISIBILITIES.includes(visibility)) {
    throw invalid('会议可见范围仅支持向经理公开或仅总监可见', 'visibility');
  }
  const versionRaw = payload.version ?? payload.contentHash ?? payload.expectedVersion ?? payload.content_hash;
  const version = typeof versionRaw === 'string' ? versionRaw.trim() : (typeof versionRaw === 'number' ? String(versionRaw) : '');
  if (visibility === 'team' && !version) {
    throw invalid('公开会议必须携带当前查看的内容版本，请重新查看并确认', 'version');
  }
  if (version.length > 80) throw invalid('会议内容版本格式无效', 'version');
  return {
    action: 'set_visibility',
    noteId,
    visibility,
    version,
    payload: { noteId, visibility, ...(version ? { version } : {}) }
  };
}

/** 解码并校验 RPC 返回的图片 base64（BFF 输出二进制流前的最后一道检查） */
export function decodeMeetingAsset(asset) {
  const mimeType = String(asset?.mimeType ?? '');
  const contentBase64 = String(asset?.contentBase64 ?? '');
  if (!MEETING_ASSET_MIME_TYPES.includes(mimeType)) throw new StoreError('NOT_FOUND', '会议配图不存在', 404);
  if (!BASE64_RE.test(contentBase64) || contentBase64.length > 4400000) throw new StoreError('NOT_FOUND', '会议配图不存在', 404);
  const buffer = Buffer.from(contentBase64, 'base64');
  if (!buffer.length || buffer.length > MEETING_ASSET_MAX_BYTES) throw new StoreError('NOT_FOUND', '会议配图不存在', 404);
  const declaredSize = Number(asset?.byteSize);
  if (Number.isFinite(declaredSize) && declaredSize > 0 && buffer.length !== declaredSize) {
    throw new StoreError('NOT_FOUND', '会议配图不存在', 404);
  }
  return { buffer, mimeType };
}

/** 供同步脚本 / 测试使用：GetNote 列表创建时间过滤的 RFC3339 边界（Asia/Shanghai 当日 00:00:00） */
export function sinceDateToCreatedFrom(since) {
  const text = String(since ?? '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) throw invalid('--since 日期格式须为 YYYY-MM-DD', 'since');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    throw invalid(`--since 日期「${text}」不是有效日期`, 'since');
  }
  return `${text}T00:00:00+08:00`;
}
