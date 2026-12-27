import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import {
  MEETING_ASSET_MAX_BYTES, triageMeetingNote, stripMeetingTodos, extractRecordingInfo, parseDurationSeconds,
  extractChapters, extractQuotes, parseAllowedAssetUrl, planMeetingImages, rewriteMeetingImageUrls,
  sniffMeetingImageMime, fetchMeetingImage, prepareMeetingNote, finalizeMeetingIngestPayload,
  buildMeetingSubjectSources, extractOwnershipMetadata, collectMeetingReviewText,
  sanitizeMeetingMarkdown, validateMeetingNoteId, validateMeetingAssetId, validateMeetingFilter,
  validateMeetingLimit, validateMeetingVisibilityPayload, decodeMeetingAsset, sinceDateToCreatedFrom,
  meetingAssetPublicUrl
} from '../src/meeting-notes-core.mjs';
import { parseTasksViewerPhones, isTasksViewerActor, canAccessTasks, resolveWebRole, resolveTaskActorId, TASKS_MARKETING_VIEWER_ID } from '../src/rbac-core.mjs';
import { createTasksUpstream } from '../src/tasks-upstream.mjs';
import { createHandler } from '../src/http-app.mjs';
import { hashPassword } from '../src/auth-core.mjs';
import { createMemoryStore } from './support/memory-store.mjs';
import { demoSeed, DEMO_ACCOUNTS } from './support/demo-seed.mjs';
import { createTasksMock, DEMO_TASK_ASSIGNEES } from './support/tasks-mock.mjs';
import { buildDefaultMeetingSeed, createDemoBoardPng } from './support/meeting-notes-mock.mjs';
import { parseCliArgs, parseEnvContent, createIngestPoster, processMeetingNote, runSync } from '../scripts/sync-getnote-meetings.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TEST_PASSWORD = 'MeetingNotes2026';

/* ============================== 1. 分诊与隐私门禁 ============================== */

test('meeting-notes-core 分诊：私人内容 skip、敏感/外部/模糊 director_only、28度常规业务 auto_team', () => {
  // 第 1 类：医疗看病/用药 → skip
  const medical = triageMeetingNote({
    title: '复诊记录',
    content: '今天去医院风湿科复诊，医生让我继续吃羟氯喹，下周抽血化验。',
    transcript: '挂号排队很久，医院人很多。'
  });
  assert.equal(medical.action, 'skip');
  assert.equal(medical.triageStatus, 'skip');
  assert.equal(medical.visibility, null);

  // 第 1 类：体检报告 / 家庭私事 → skip
  assert.equal(triageMeetingNote({ title: '年度体检', content: '上午去体检中心做体检，血压有点高。', transcript: '' }).action, 'skip');
  assert.equal(triageMeetingNote({ title: '家里的事', content: '周末和老公孩子回婆婆家吃饭，还聊到还房贷和物业费。', transcript: '' }).action, 'skip');

  // 第 2 类：敏感人事/薪酬/社保/架构 → director_only
  for (const text of [
    '本次讨论薪酬改革与薪资调整方案，重点核对底薪档位。',
    '内部后勤岗位职责与社保缴纳方案讨论（合成）。',
    '公司组织架构调整，涉及人员优化、调岗与裁员安排。',
    '运营经理人事变动，原经理离职后将进行职岗晋升评审。'
  ]) {
    const result = triageMeetingNote({ title: '内部会议', content: text, transcript: '' });
    assert.equal(result.action, 'store', text);
    assert.equal(result.visibility, 'director_only', text);
    assert.equal(result.triageStatus, 'sensitive', text);
    assert.match(result.triageReason, /敏感人事\/薪酬\/架构/);
  }

  // 反例：28 度晨会员工加薪及解雇名单——即使明确命中 28 度归属与晨会场景，也必须按敏感拦截为 director_only
  const hrCounterexample = triageMeetingNote({
    title: '28度晨会：员工加薪及解雇名单',
    content: '28度活水馆晨会同步员工加薪方案与解雇名单，并安排门店业绩复盘。',
    transcript: '今天晨会公布加薪名单和解雇名单。'
  });
  assert.equal(hrCounterexample.action, 'store');
  assert.equal(hrCounterexample.visibility, 'director_only');
  assert.equal(hrCounterexample.triageStatus, 'sensitive');
  assert.ok(hrCounterexample.hits.sensitive.includes('加薪'));
  assert.ok(hrCounterexample.hits.sensitive.includes('解雇'));
  assert.match(hrCounterexample.triageReason, /加薪|解雇/);

  // 第 2 类：非 28 度 / 外部跨项目 → director_only
  for (const text of [
    '今天去小吃铺和地摊看铺位选品，顺便聊了园区门口的位置。',
    '文旅园区景区配套的文创街区与文创集市改造方案。',
    '颐和公园金河社区海外独立站项目复盘。',
    '继续读《定位》理论，森水长河学习助手和蝴蝶生活项目也要用。'
  ]) {
    const result = triageMeetingNote({ title: '外部项目讨论', content: text, transcript: '' });
    assert.equal(result.visibility, 'director_only', text);
    assert.equal(result.triageStatus, 'external', text);
    assert.match(result.triageReason, /非28度\/外部/);
  }

  // 反例：某外部餐厅营销——含通用「营销」词也不能误判 team，按外部内容拦截为 director_only
  const restaurantMarketing = triageMeetingNote({
    title: '某外部餐厅营销方案复盘',
    content: '和餐厅老板讨论开业营销、抖音探店与门店业绩复盘，拟定推广排期。',
    transcript: '餐厅开业活动要提前预热。'
  });
  assert.equal(restaurantMarketing.visibility, 'director_only');
  assert.equal(restaurantMarketing.triageStatus, 'external');
  assert.match(restaurantMarketing.triageReason, /餐厅/);

  // 第 2 类：无法确认 28 度常规业务 → 失败关闭 director_only
  const unclear = triageMeetingNote({ title: '随便聊聊', content: '今天天气不错，大家中午一起点了个外卖，下午随便聊聊最近看的书。', transcript: '没什么特别的事。' });
  assert.equal(unclear.visibility, 'director_only');
  assert.equal(unclear.triageStatus, 'unclear');
  assert.match(unclear.triageReason, /失败关闭/);

  // 反例：仅「复盘」等通用词、未明确 28 度归属，不得误判 team
  const retroOnly = triageMeetingNote({ title: '复盘', content: '今天复盘一下本月工作安排和下一步计划，大家轮流发言。', transcript: '先做营销复盘。' });
  assert.equal(retroOnly.visibility, 'director_only');
  assert.equal(retroOnly.triageStatus, 'unclear');
  assert.match(retroOnly.triageReason, /未明确命中本馆主体归属/);
  // 仅含晨会/业绩等通用词、无 28 度归属，同样失败关闭
  const genericMorning = triageMeetingNote({ title: '团队晨会', content: '团队晨会强调会议纪律，复盘门店业绩与体测小程序使用情况。', transcript: '' });
  assert.equal(genericMorning.visibility, 'director_only');
  assert.equal(genericMorning.triageStatus, 'unclear');
  // 仅命中本馆主体归属但无常规业务场景词，同样不自动公开
  const ownershipOnly = triageMeetingNote({ title: '28度活水馆', content: '28度活水馆', transcript: '' });
  assert.equal(ownershipOnly.visibility, 'director_only');
  assert.equal(ownershipOnly.triageStatus, 'unclear');
  assert.match(ownershipOnly.triageReason, /未确认常规业务场景/);

  // P1 反例：归属证据与业务场景必须独立——泳训/会籍/永训等通用词不能证明本馆归属
  const externalClub = triageMeetingNote({
    title: '外部蓝鲸俱乐部泳训复盘',
    content: '蓝鲸俱乐部泳训课程营销与学员续费复盘，教练排班和门店业绩讨论。',
    transcript: '讨论泳训招生。'
  });
  assert.equal(externalClub.visibility, 'director_only');
  assert.equal(externalClub.triageStatus, 'external');
  const externalGym = triageMeetingNote({
    title: '第三方健身房会籍方案',
    content: '第三方健身房会籍卡销售与营销活动，门店业绩复盘。',
    transcript: '沟通健身房会籍销售。'
  });
  assert.equal(externalGym.visibility, 'director_only');
  assert.equal(externalGym.triageStatus, 'external');
  for (const sample of [
    { title: '仅泳训', content: '今天沟通泳训课程排班与教练安排，学员续费跟进。' },
    { title: '仅会籍', content: '今天沟通会籍续费与会员回访，销售业绩跟进。' },
    { title: '仅永训', content: '永训部课程排班与续费复盘。' }
  ]) {
    const result = triageMeetingNote({ ...sample, transcript: '' });
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.equal(result.triageStatus, 'unclear', sample.title);
    assert.match(result.triageReason, /通用词不能证明本馆归属/);
    assert.equal(result.hits.ownership.length, 0);
  }

  // P1 温度数值 / 他馆主体 / 他馆提及本馆 / 主体冲突：均不得作为自动公开依据（无正向主体证据 → unclear/director_only）
  const otherVenueCases = [
    { title: '蓝鲸游泳馆晨会：泳池水温保持28度', content: '蓝鲸游泳馆晨会：泳池水温保持28度，今日安排前台排班与营销。', transcript: '', expectStatus: 'unclear' },
    { title: '山海游泳馆泳训复盘，水温28°C', content: '山海游泳馆泳训复盘，水温28°C，今日安排课程与门店业绩。', transcript: '', expectStatus: 'unclear' },
    { title: '蓝鲸游泳馆晨会', content: '水温28度，今日安排泳池清洁与会员接待。', transcript: '', expectStatus: 'unclear' },
    { title: '蓝鲸游泳馆晨会提及本馆', content: '蓝鲸游泳馆晨会讨论28度活水馆营销排班方案。', transcript: '', expectStatus: 'unclear' },
    { title: '主体冲突', content: '28度活水馆与蓝鲸游泳馆联合晨会讨论营销排班。', transcript: '', expectStatus: 'unclear' }
  ];
  for (const sample of otherVenueCases) {
    const result = triageMeetingNote(sample);
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.equal(result.triageStatus, sample.expectStatus, sample.title);
    assert.notEqual(result.triageStatus, 'auto_team', sample.title);
  }
  // 数值单位变体（标题/正文/逐字稿分别出现 28度水温、28°C、28℃、28 度恒温等）均不得当作本馆品牌归属
  for (const sample of [
    { title: '山海游泳馆晨会', content: '泳池水温保持28度，今日安排游泳培训与前台排班。', transcript: '今日安排门店业绩复盘。' },
    { title: '蓝鲸游泳馆晨会', content: '水温 28 ℃，今日安排泳训课程。', transcript: '水温28°C，继续营销排班讨论。' },
    { title: '28度水温测试', content: '今日安排泳池水温28°C与28度恒温检查。', transcript: '水温保持28度。' },
    { title: '恒温设备晨会', content: '今日安排泳池水温28.0°C与28度恒温调试，营销排班跟进。', transcript: '水温28度。' }
  ]) {
    const result = triageMeetingNote({ ...sample, transcript: sample.transcript || '' });
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.notEqual(result.triageStatus, 'auto_team', sample.title);
    assert.equal(result.hits.ownership.includes('28度'), false, sample.title);
    assert.equal(result.hits.ownership.includes('28°'), false, sample.title);
  }
  // 本馆常规会正例：明确本馆主体（活水馆/28度）即使同时提到水温28度也仅为常规线索提示，仍默认仅总监可见
  const localWithTemperature = triageMeetingNote({
    title: '28度活水馆晨会：水温保持28度与营销排班',
    content: '28度活水馆晨会安排前台排班，泳池水温保持28度，今日安排门店业绩复盘。',
    transcript: '28度活水馆晨会确认前台排班与营销排班，水温28°C正常。'
  });
  assert.equal(localWithTemperature.visibility, 'director_only');
  assert.equal(localWithTemperature.triageStatus, 'auto_team');
  assert.ok(localWithTemperature.hits.ownership.length > 0);

  // P2 按句/分句与语义区分：28度晨会：营销排班。午餐去餐厅 → 内部日常提及；外部餐厅经营 → external
  const lunchAtRestaurant = triageMeetingNote({
    title: '28度晨会：前台排班',
    content: '28度活水馆晨会安排前台排班与泳训课程，午餐去餐厅聚餐，下午继续门店业绩复盘。',
    transcript: '28度晨会确认前台排班，午餐去餐厅吃饭，下午复盘门店业绩。'
  });
  assert.equal(lunchAtRestaurant.visibility, 'director_only');
  assert.equal(lunchAtRestaurant.triageStatus, 'auto_team');
  assert.match(lunchAtRestaurant.triageReason, /明确命中本馆主体归属/);
  const sentenceLunch = triageMeetingNote({ title: '28度晨会：营销排班。午餐去餐厅。', content: '', transcript: '' });
  assert.equal(sentenceLunch.visibility, 'director_only');
  assert.equal(sentenceLunch.triageStatus, 'auto_team');
  const commaLunch = triageMeetingNote({ title: '28度晨会：营销排班，午餐去餐厅。', content: '', transcript: '' });
  assert.equal(commaLunch.visibility, 'director_only');
  assert.equal(commaLunch.triageStatus, 'auto_team');
  for (const sample of [
    { title: '外部餐厅营销方案复盘', content: '和餐厅老板讨论开业营销、抖音探店与门店业绩复盘。', transcript: '餐厅开业活动要提前预热。' },
    { title: '外部餐厅业务复盘', content: '讨论餐厅营销方案与门店引流，餐厅老板希望做开业活动。', transcript: '餐厅业务下一步怎么推。' },
    { title: '28度晨会：营销排班。午餐去餐厅。外部餐厅经营。', content: '', transcript: '' },
    { title: '外部餐厅经营', content: '午餐去餐厅与外部餐厅经营讨论。', transcript: '' }
  ]) {
    const result = triageMeetingNote({ ...sample, transcript: sample.transcript || '' });
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.equal(result.triageStatus, 'external', sample.title);
    assert.match(result.triageReason, /餐厅/);
  }
  // 归属不明仍待审：仅常规词 + 日常吃饭，无本馆归属证据 → unclear/director_only
  const unclearMeal = triageMeetingNote({ title: '团队晨会', content: '团队晨会讨论前台排班与午餐去餐厅吃饭。', transcript: '' });
  assert.equal(unclearMeal.visibility, 'director_only');
  assert.equal(unclearMeal.triageStatus, 'unclear');
  // 归属词与常规场景词集合严格互斥
  assert.equal(lunchAtRestaurant.hits.ownership.includes('泳训'), false);
  assert.equal(lunchAtRestaurant.hits.ownership.includes('会籍'), false);

  // 第 3 类：明确 28 度归属 + 常规业务场景 + 无敏感/外部词 → 分类 auto_team 仅提示，默认 director_only
  for (const sample of [
    { title: '闭馆期营销排班演练', content: '围绕28度活水馆闭馆期营销排班、抖音小红书视频号演练与开馆活动展开，会籍与泳池运营同步安排。' },
    { title: '永训部排班复盘', content: '28度活水馆永训部课程排班复盘与续费沟通，教练排课与学员续费协同复盘。' },
    { title: '28度团队晨会', content: '28度活水馆团队晨会强调会议纪律，复盘门店业绩与体测小程序使用情况。' }
  ]) {
    const result = triageMeetingNote({ ...sample, transcript: '' });
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.equal(result.triageStatus, 'auto_team', sample.title);
    assert.match(result.triageReason, /明确命中本馆主体归属/);
  }
});

/* ============================== 1b. 第五轮复审：正向主体证据（元数据/明确本馆主体） ============================== */

test('meeting-notes-core 第五轮：可解释正向主体证据取代外馆后缀黑名单；温度逐次独立；引用/否定/冲突/不确定均待审', async () => {
  // 题目正例：正文与逐字稿均为「今日安排」时仍依据标题中的明确本馆主体给出 auto_team 分类提示，但默认仅总监可见（温度按出现位置独立判断）
  for (const title of ['28度晨会：水温检查和前台排班', '28度晨会：泳池水温保持28度', '28度活水馆晨会：水温保持28度与泳池检查']) {
    const result = triageMeetingNote({ title, content: '今日安排', transcript: '今日安排' });
    assert.equal(result.visibility, 'director_only', title);
    assert.equal(result.triageStatus, 'auto_team', title);
    assert.ok(result.hits.ownership.length > 0, title);
    assert.ok(result.hits.evidence.some((line) => line.startsWith('subject:')), title);
  }

  // 题目反例：仅提及/引用/对标/否定/外部主体，正文与逐字稿均为「今日安排」时一律不得自动公开
  for (const title of [
    '外部蓝鲸水上中心晨会：参考28度排班',
    '非28度项目晨会',
    '蓝鲸俱乐部晨会：对标28度运营',
    '蓝鲸健身房晨会：参考28度营销',
    // 随机外部主体与引用位置变体
    '青禾体育晨会：参考28度排班',
    '星澜会所晨会：对标28度运营',
    '外部某机构晨会：借鉴28度营销',
    '晨会：今日安排'
  ]) {
    const result = triageMeetingNote({ title, content: '今日安排', transcript: '今日安排' });
    assert.equal(result.visibility, 'director_only', title);
    assert.notEqual(result.triageStatus, 'auto_team', title);
  }

  // 正文/逐字稿仅引用本馆、引用位置变体（含句首引用）与否定/疑问/冲突/不确定变体
  for (const sample of [
    { title: '晨会：今日安排', content: '今日安排：参考28度排班。', transcript: '今日安排：对标28度运营。' },
    { title: '晨会：今日安排', content: '28度排班可以参考。', transcript: '今日安排。' },
    { title: '28度运营模式值得借鉴', content: '今日安排。', transcript: '今日安排。' },
    { title: '今日安排：28度排班', content: '今日安排', transcript: '今日安排' },
    { title: '不是28度晨会', content: '今日安排', transcript: '今日安排' },
    { title: '并非28度项目晨会', content: '今日安排', transcript: '今日安排' },
    { title: '28度晨会：本会议与28度无关', content: '今日安排', transcript: '今日安排' },
    { title: '28度晨会并非本馆项目', content: '今日安排', transcript: '今日安排' },
    { title: '28度晨会？', content: '今日安排', transcript: '今日安排' },
    { title: '28度晨会是否正常', content: '今日安排', transcript: '今日安排' },
    { title: '疑似28度晨会', content: '今日安排', transcript: '今日安排' },
    { title: '待确认的28度晨会', content: '今日安排', transcript: '今日安排' },
    { title: '28度活水馆与蓝鲸游泳馆联合晨会', content: '今日安排', transcript: '今日安排' }
  ]) {
    const result = triageMeetingNote({ ...sample, transcript: sample.transcript || '' });
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.notEqual(result.triageStatus, 'auto_team', sample.title);
  }

  // 可靠归属元数据（显式 venue/organization 字段）作为正向主体证据；元数据冲突/否定一律待审
  const metaPositive = triageMeetingNote({
    title: '今日安排', content: '今日安排：前台排班与泳池营销复盘。', transcript: '今日安排：前台排班与泳池营销。',
    ownershipMetadata: '28度活水游泳中心'
  });
  assert.equal(metaPositive.visibility, 'director_only');
  assert.equal(metaPositive.triageStatus, 'auto_team');
  assert.ok(metaPositive.hits.evidence.some((line) => line === 'metadata:28度活水游泳中心'));
  for (const ownershipMetadata of ['蓝鲸水上中心', '非28度项目', '水温28度']) {
    const metaConflict = triageMeetingNote({
      title: '28度晨会：水温检查和前台排班', content: '今日安排：前台排班。', transcript: '今日安排。',
      ownershipMetadata
    });
    assert.equal(metaConflict.visibility, 'director_only', ownershipMetadata);
    assert.equal(metaConflict.triageStatus, 'unclear', ownershipMetadata);
  }
  // 元数据正向 + 文本明确否定本馆 → 冲突失败关闭
  const metaPlusNegation = triageMeetingNote({
    title: '今日安排', content: '今日安排：非本馆项目。', transcript: '今日安排。',
    ownershipMetadata: '28度活水游泳中心'
  });
  assert.equal(metaPlusNegation.visibility, 'director_only');
  assert.equal(metaPlusNegation.triageStatus, 'unclear');

  // 脚本链路也需读取显式元数据字段：正例预检可公开；元数据冲突预检 director_only
  const metaNote = {
    note_id: 'gm_unit_meta_positive_01',
    display_title: '今日安排',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    venue: '28度活水游泳中心',
    content: '### 📑 智能总结\n\n#### 录音总结\n\n今日安排：前台排班与泳池营销复盘。',
    audio: { original: '今日安排：前台排班与泳池营销。' }
  };
  const metaDry = await processMeetingNote(metaNote, { dryRun: true });
  assert.equal(metaDry.visibility, 'director_only');
  assert.equal(metaDry.triageStatus, 'auto_team');
  const metaConflictDry = await processMeetingNote({
    ...metaNote,
    note_id: 'gm_unit_meta_conflict_01',
    display_title: '28度晨会：水温检查和前台排班',
    venue: '蓝鲸水上中心',
    content: '### 📑 智能总结\n\n#### 录音总结\n\n今日安排。',
    audio: { original: '今日安排。' }
  }, { dryRun: true });
  assert.equal(metaConflictDry.visibility, 'director_only');
  assert.equal(metaConflictDry.triageStatus, 'unclear');
});

/* ============================== 1c. 第六轮复审：五来源主办方独立提取 + 双向冲突 ============================== */

test('meeting-notes-core 第六轮：元数据/标题/摘要/章节/文稿主办方独立提取并双向判冲突，单条正向不能覆盖矛盾', () => {
  const triageRawNote = (note) => {
    const prepared = prepareMeetingNote(note);
    return triageMeetingNote({
      title: prepared.title,
      content: String(note.content ?? ''),
      transcript: prepared.transcriptText,
      extraText: collectMeetingReviewText(note, prepared),
      ownershipMetadata: extractOwnershipMetadata(note),
      subjectSources: buildMeetingSubjectSources(note, prepared)
    });
  };
  const baseNote = (overrides = {}) => ({
    note_id: 'gm_unit_r6_case',
    display_title: '今日安排',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '开场与业绩同步' }] },
    content: '### 📑 智能总结\n\n#### 录音总结\n\n今日安排前台排班与门店业绩复盘。',
    audio: { original: '今日安排前台排班。' },
    ...overrides
  });

  // 题目三例（每例均将元数据/标题/摘要/文稿主办方交叉矛盾）
  const case1 = triageRawNote(baseNote({
    note_id: 'gm_unit_r6_case1',
    display_title: '蓝鲸游泳馆晨会',
    venue: '28度活水馆',
    content: '### 📑 智能总结\n\n#### 录音总结\n\n本次会议由蓝鲸游泳馆召开，前台排班。',
    audio: { original: '本次会议由蓝鲸游泳馆召开，前台排班。' }
  }));
  assert.equal(case1.visibility, 'director_only');
  assert.equal(case1.triageStatus, 'unclear');
  assert.equal(case1.hits.conflict, true);
  assert.ok(case1.hits.ownership.length > 0);
  assert.ok(case1.hits.otherOrganizers.includes('蓝鲸游泳馆'));

  const case2 = triageRawNote(baseNote({
    note_id: 'gm_unit_r6_case2',
    display_title: '28度晨会：前台排班',
    content: '### 📑 智能总结\n\n#### 录音总结\n\n会议主办方：蓝鲸游泳馆。前台排班。',
    audio: { original: '会议主办方：蓝鲸游泳馆。前台排班。' }
  }));
  assert.equal(case2.visibility, 'director_only');
  assert.equal(case2.triageStatus, 'unclear');
  assert.equal(case2.hits.conflict, true);
  assert.ok(case2.hits.ownership.length > 0);
  assert.ok(case2.hits.otherOrganizers.includes('蓝鲸游泳馆'));

  const case3 = triageRawNote(baseNote({
    note_id: 'gm_unit_r6_case3',
    display_title: '蓝鲸游泳馆晨会',
    content: '### 📑 智能总结\n\n#### 录音总结\n\n28度晨会：前台排班。',
    audio: { original: '28度晨会：前台排班。' }
  }));
  assert.equal(case3.visibility, 'director_only');
  assert.equal(case3.triageStatus, 'unclear');
  assert.equal(case3.hits.conflict, true);
  assert.ok(case3.hits.ownership.length > 0);
  assert.ok(case3.hits.otherOrganizers.includes('蓝鲸游泳馆'));

  // 五来源交叉置换矩阵：任一来源本馆正向 + 任一来源（可同一来源）其他主办方/主体 → 全部冲突待审
  const sourceKeys = ['metadata', 'title', 'summary', 'chapters', 'transcript'];
  const neutralSources = {
    metadata: [],
    title: '今日安排',
    summary: '今日安排前台排班与门店业绩复盘。',
    chapters: '开场与业绩同步',
    transcript: '今日安排前台排班。'
  };
  const ownBySource = {
    metadata: ['28度活水馆'],
    title: '28度晨会：前台排班',
    summary: '本次会议由28度活水馆召开，前台排班。',
    chapters: '28度晨会：前台排班',
    transcript: '28度活水馆晨会：前台排班。'
  };
  const otherBySource = {
    metadata: ['蓝鲸游泳馆'],
    title: '蓝鲸游泳馆晨会：前台排班',
    summary: '会议主办方：蓝鲸游泳馆。前台排班。',
    chapters: '本次会议由蓝鲸游泳馆召开，前台排班。',
    transcript: '蓝鲸游泳馆晨会：前台排班。'
  };
  const mergeSourceValue = (key, ...values) => {
    if (key === 'metadata') return values.flat();
    return values.join('\n');
  };
  // 每个来源单独正向均成立（保留正常本馆来源证据能力）
  for (const ownSource of sourceKeys) {
    const sources = { ...neutralSources, [ownSource]: mergeSourceValue(ownSource, ownBySource[ownSource]) };
    const result = triageMeetingNote({
      title: sources.title, content: sources.summary, transcript: sources.transcript,
      extraText: sources.chapters, ownershipMetadata: sources.metadata, subjectSources: sources
    });
    assert.equal(result.visibility, 'director_only', `own only ${ownSource}`);
    assert.equal(result.triageStatus, 'auto_team', `own only ${ownSource}`);
  }
  // 5×5 交叉置换（含同来源叠加）：本馆正向一律不能覆盖其他来源/同来源矛盾
  let permutations = 0;
  for (const ownSource of sourceKeys) {
    for (const otherSource of sourceKeys) {
      let sources = { ...neutralSources, [ownSource]: mergeSourceValue(ownSource, ownBySource[ownSource]) };
      if (ownSource === otherSource) {
        sources = { ...sources, [ownSource]: mergeSourceValue(ownSource, ownBySource[ownSource], otherBySource[otherSource]) };
      } else {
        sources = { ...sources, [otherSource]: mergeSourceValue(otherSource, otherBySource[otherSource]) };
      }
      const result = triageMeetingNote({
        title: sources.title, content: sources.summary, transcript: sources.transcript,
        extraText: sources.chapters, ownershipMetadata: sources.metadata, subjectSources: sources
      });
      assert.equal(result.visibility, 'director_only', `${ownSource} vs ${otherSource}`);
      assert.equal(result.triageStatus, 'unclear', `${ownSource} vs ${otherSource}`);
      assert.equal(result.hits.conflict, true, `${ownSource} vs ${otherSource}`);
      assert.ok(result.hits.ownership.length > 0, `${ownSource} vs ${otherSource}`);
      assert.ok(result.hits.otherOrganizers.length > 0, `${ownSource} vs ${otherSource}`);
      permutations += 1;
    }
  }
  assert.equal(permutations, 25);

  // 陌生机构（无任何黑名单依赖）与否定/引用/非主体引用变体
  for (const title of [
    '云栖运动空间晨会：参考28度排班',
    '松风书院晨会：前台排班',
    '星港亲子中心晨会：对标28度运营',
    '外部蓝鲸水上中心晨会：参考28度排班'
  ]) {
    const otherOnly = triageMeetingNote({ title, content: '今日安排前台排班', transcript: '今日安排' });
    assert.equal(otherOnly.visibility, 'director_only', title);
    assert.notEqual(otherOnly.triageStatus, 'auto_team', title);
    const conflictWithMeta = triageMeetingNote({
      title, content: '今日安排前台排班', transcript: '今日安排', ownershipMetadata: '28度活水馆'
    });
    assert.equal(conflictWithMeta.visibility, 'director_only', `${title} + own metadata`);
    assert.equal(conflictWithMeta.triageStatus, 'unclear', `${title} + own metadata`);
    assert.equal(conflictWithMeta.hits.conflict, true, `${title} + own metadata`);
  }
  for (const sample of [
    { title: '28度排班值得参考', content: '今日安排', transcript: '今日安排' },
    { title: '学习28度运营模式', content: '今日安排', transcript: '今日安排' },
    { title: '观察：28度营销模式', content: '今日安排', transcript: '今日安排' },
    { title: '晨会：今日安排', content: '今日安排：对标28度排班', transcript: '今日安排' },
    { title: '今日安排', content: '参考28度排班', transcript: '今日安排' }
  ]) {
    const result = triageMeetingNote({ ...sample, transcript: sample.transcript || '' });
    assert.equal(result.visibility, 'director_only', sample.title);
    assert.notEqual(result.triageStatus, 'auto_team', sample.title);
  }
});

/* ============================== 1d. 第七轮复审：独立于会议名词的主办声明 + 简写标签/主动被动 + 主体无法确认 ============================== */

test('meeting-notes-core 第七轮：主办声明独立于会议名词，简写标签/主动被动/跨字段冲突与陌生主体均失败关闭，主体无法确认转总监待审', () => {
  const r7BaseNote = (overrides = {}) => ({
    note_id: 'gm_unit_r7_base',
    display_title: '今日安排',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '开场与业绩同步' }] },
    content: '### 📑 智能总结\n\n#### 录音总结\n\n今日安排前台排班与门店业绩复盘。',
    audio: { original: '今日安排前台排班。' },
    ...overrides
  });
  const triageR7 = (overrides = {}) => {
    const note = r7BaseNote({
      content: `### 📑 智能总结\n\n#### 录音总结\n\n${overrides.body ?? '今日安排前台排班与门店业绩复盘。'}`,
      audio: { original: overrides.audioOriginal ?? overrides.body ?? '今日安排前台排班。' },
      ...overrides
    });
    const prepared = prepareMeetingNote(note);
    return triageMeetingNote({
      title: prepared.title,
      content: String(note.content ?? ''),
      transcript: prepared.transcriptText,
      extraText: collectMeetingReviewText(note, prepared),
      ownershipMetadata: extractOwnershipMetadata(note),
      subjectSources: buildMeetingSubjectSources(note, prepared)
    });
  };

  // 题目三组带图案例的文本主体部分
  const r7CoreCases = [
    {
      name: 'case1-label',
      note: { display_title: '28度晨会', body: '主办：蓝鲸游泳馆。前台排班。' }
    },
    {
      name: 'case2-passive',
      note: { display_title: '28度晨会', body: '由蓝鲸游泳馆主办。前台排班。' }
    },
    {
      name: 'case3-venue-title-summary',
      note: { display_title: '蓝鲸游泳馆工作总结', venue: '28度活水馆', body: '主办：蓝鲸游泳馆。前台排班。' }
    }
  ];
  for (const item of r7CoreCases) {
    const result = triageR7(item.note);
    assert.equal(result.visibility, 'director_only', item.name);
    assert.equal(result.triageStatus, 'unclear', item.name);
    assert.equal(result.hits.conflict, true, item.name);
    assert.ok(result.hits.ownership.length > 0, item.name);
    assert.ok(result.hits.otherOrganizers.includes('蓝鲸游泳馆'), `${item.name}: ${JSON.stringify(result.hits.otherOrganizers)}`);
    assert.match(result.triageReason, /主体冲突/, item.name);
  }

  // 简写标签 / 标点 / 换行 / 主动被动变体（机构名全为随机陌生名，不依赖任何馆名枚举）
  const r7OrganizerVariants = [
    ['full-colon', '主办：云栖运动空间。前台排班。', '云栖运动空间'],
    ['half-colon-space', '主办: 松风书院。前台排班。', '松风书院'],
    ['strong-label', '主办方：星港亲子中心。前台排班。', '星港亲子中心'],
    ['unit-label', '主办单位：青禾体育。前台排班。', '青禾体育'],
    ['wei-label', '主办方为青禾体育。前台排班。', '青禾体育'],
    ['newline-after-colon', '主办：\n云栖运动空间。前台排班。', '云栖运动空间'],
    ['newline-with-bullet', '主办：\n- 松风书院。前台排班。', '松风书院'],
    ['paren-label', '（主办：星港亲子中心）前台排班。', '星港亲子中心'],
    ['bold-label', '**主办：** 青禾体育。前台排班。', '青禾体育'],
    ['meeting-label-prefix', '本次晨会主办方：青禾体育。前台排班。', '青禾体育'],
    ['meeting-noun-short-label', '晨会主办：松风书院。前台排班。', '松风书院'],
    ['passive-bare', '由云栖运动空间主办。前台排班。', '云栖运动空间'],
    ['passive-with-noun', '本次晨会由松风书院主办，前台排班。', '松风书院'],
    ['passive-newline', '由\n星港亲子中心主办。前台排班。', '星港亲子中心'],
    ['passive-verb-compound', '由青禾体育组织召开。前台排班。', '青禾体育'],
    ['active-bare', '青禾体育主办。前台排班。', '青禾体育'],
    ['active-host-meeting', '云栖运动空间主持召开晨会。前台排班。', '云栖运动空间'],
    ['active-colon-rest', '松风书院主办：前台排班。', '松风书院']
  ];
  for (const [name, body, expectedEntity] of r7OrganizerVariants) {
    const result = triageR7({ display_title: '28度晨会', body });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.conflict, true, name);
    assert.ok(result.hits.ownership.length > 0, name);
    assert.ok(result.hits.otherOrganizers.includes(expectedEntity), `${name}: ${JSON.stringify(result.hits.otherOrganizers)}`);
  }

  // 跨字段冲突：本馆证据与其他主办方分处元数据/标题/摘要/章节/逐字稿
  const r7CrossFieldCases = [
    ['metadata-vs-title-document', { venue: '28度活水馆', display_title: '云栖运动空间工作总结' }],
    ['title-vs-chapters-document', { display_title: '28度晨会：前台排班', chapter_titles: ['青禾体育工作总结'] }],
    ['summary-vs-transcript-passive', { display_title: '今日安排', body: '28度活水馆晨会：前台排班。', audioOriginal: '由松风书院主办。前台排班。' }],
    ['chapters-vs-transcript-active', { display_title: '今日安排', chapter_titles: ['28度晨会：前台排班'], body: '今日安排前台排班。', audioOriginal: '星港亲子中心主办。前台排班。' }],
    ['summary-vs-chapters-label', { display_title: '今日安排', body: '主办：28度活水馆。前台排班。', chapter_titles: ['本次晨会由云栖运动空间主办，前台排班。'] }],
    ['joint-list-conflict', { display_title: '28度晨会', body: '主办：28度活水馆、蓝鲸游泳馆。前台排班。' }],
    ['joint-conjunction-conflict', { display_title: '28度晨会', body: '主办：28度活水馆与松风书院。前台排班。' }],
    ['joint-passive-conflict', { display_title: '28度晨会', body: '由28度活水馆与蓝鲸游泳馆联合主办。前台排班。' }],
    ['joint-title-passive-conflict', { display_title: '28度晨会', body: '由28度活水馆与云栖运动空间联合主办。前台排班。' }]
  ];
  for (const [name, overrides] of r7CrossFieldCases) {
    const { chapter_titles: chapterTitles, audioOriginal, ...rest } = overrides;
    const result = triageR7({
      ...rest,
      chapter_timeline: { items: [{ start_ms: 0, title: chapterTitles?.[0] || '开场与业绩同步' }] },
      audioOriginal
    });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.conflict, true, name);
    assert.ok(result.hits.ownership.length > 0, name);
    assert.ok(result.hits.otherOrganizers.length > 0, name);
  }
  const jointPassiveResult = triageR7({ display_title: '28度晨会', body: '由28度活水馆与蓝鲸游泳馆联合主办。前台排班。' });
  assert.ok(jointPassiveResult.hits.otherOrganizers.includes('蓝鲸游泳馆'), JSON.stringify(jointPassiveResult.hits.otherOrganizers));

  // 仅外馆/陌生主体主办、无本馆主体证据 → 不自动公开
  for (const [name, overrides, expectedEntity] of [
    ['unknown-label-only', { display_title: '今日安排', body: '主办：青禾体育。前台排班。' }, '青禾体育'],
    ['unknown-passive-only', { display_title: '今日安排', body: '由松风书院主办。前台排班。' }, '松风书院'],
    ['unknown-active-only', { display_title: '今日安排', body: '云栖运动空间主持召开晨会。前台排班。' }, '云栖运动空间'],
    ['unknown-document-only', { display_title: '星港亲子中心工作总结', body: '今日安排前台排班。' }, '星港亲子中心']
  ]) {
    const result = triageR7(overrides);
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.ownership.length, 0, name);
    assert.ok(result.hits.otherOrganizers.includes(expectedEntity), `${name}: ${JSON.stringify(result.hits.otherOrganizers)}`);
  }

  // 存在主办声明但主体无法确认（代词/通用部门/占位/空标签/角色）→ 仅总监待审
  for (const [name, body] of [
    ['unresolved-pronoun', '主办：我们。前台排班。'],
    ['unresolved-store', '主办：本店。前台排班。'],
    ['unresolved-team-passive', '由团队主办。前台排班。'],
    ['unresolved-related-party', '由相关方主办。前台排班。'],
    ['unresolved-pending', '主办：待定。前台排班。'],
    ['unresolved-some-org', '主办：某机构。前台排班。'],
    ['unresolved-empty-unit', '主办单位：。前台排班。'],
    ['unresolved-empty-line', '主办：\n\n前台排班。'],
    ['unresolved-front-desk', '由前台组织晨会。前台排班。'],
    ['unresolved-manager', '由店长主持晨会。前台排班。']
  ]) {
    const result = triageR7({ display_title: '28度晨会', body });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.unresolvedOrganizer, true, name);
    assert.match(result.triageReason, /主办声明主体无法确认/, name);
    assert.notEqual(result.triageStatus, 'auto_team', name);
  }
  const unresolvedMeta = triageR7({ display_title: '28度晨会', venue: '门店', body: '今日安排前台排班。' });
  assert.equal(unresolvedMeta.visibility, 'director_only');
  assert.equal(unresolvedMeta.triageStatus, 'unclear');
  assert.equal(unresolvedMeta.hits.unresolvedOrganizer, true);

  // 本馆常规正例保留：含本馆主办声明、本馆工作总结标题及非主办语境的普通动词均给出 auto_team 分类提示，但仍默认仅总监可见
  for (const [name, overrides] of [
    ['own-warm-check', { display_title: '28度晨会：水温检查和前台排班', body: '今日安排。' }],
    ['own-temp-28', { display_title: '28度晨会：泳池水温保持28度', body: '今日安排。' }],
    ['own-title-work-summary', { display_title: '28度活水馆工作总结：前台排班', body: '今日安排。' }],
    ['own-label', { display_title: '28度晨会', body: '主办：28度活水馆。前台排班。' }],
    ['own-passive', { display_title: '28度晨会', body: '由28度活水馆主办。前台排班。' }],
    ['own-active', { display_title: '28度活水馆主办：前台排班', body: '今日安排。' }],
    ['own-topic-label', { display_title: '今日安排', body: '所属场馆：28度活水馆。前台排班。' }],
    ['own-non-organizer-training', { display_title: '28度晨会', body: '由教练组织学员训练。前台排班。' }],
    ['own-non-organizer-duty', { display_title: '28度晨会', body: '业绩归属前台，前台负责排班。' }],
    ['own-non-organizer-heading', { display_title: '28度晨会', body: '会议组织分工，今日安排前台排班。' }]
  ]) {
    const result = triageR7(overrides);
    assert.equal(result.visibility, 'director_only', `${name}: ${result.triageReason}`);
    assert.equal(result.triageStatus, 'auto_team', name);
  }
});

/* ============================== 1e. 第八轮复审：按来源原文 + 折叠软换行补充扫描，禁止跨字段拼接，主办/归属标记须完整解析且唯一指向本馆 ============================== */

test('meeting-notes-core 第八轮：断行主办声明与会议归属不明均失败关闭，按来源折叠软换行且不跨字段拼接，保留无声明本馆正例', () => {
  const triageR8 = ({
    title = '28度晨会',
    summaryBody = '今日安排前台排班与门店业绩复盘。',
    transcriptBody = null,
    venue = null,
    chapterTitles = ['开场与业绩同步']
  } = {}) => {
    const note = {
      note_id: 'gm_unit_r8_base',
      display_title: title,
      note_type: 'meeting',
      created_at: '2026-12-26 16:00:24',
      timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
      chapter_timeline: { items: chapterTitles.map((chapterTitle, index) => ({ start_ms: index * 60000, title: chapterTitle })) },
      content: `### 📑 智能总结\n\n#### 录音总结\n\n${summaryBody}`,
      audio: { original: transcriptBody === null ? summaryBody : transcriptBody },
      ...(venue ? { venue } : {})
    };
    const prepared = prepareMeetingNote(note);
    return triageMeetingNote({
      title: prepared.title,
      content: String(note.content ?? ''),
      transcript: prepared.transcriptText,
      extraText: collectMeetingReviewText(note, prepared),
      ownershipMetadata: extractOwnershipMetadata(note),
      subjectSources: buildMeetingSubjectSources(note, prepared)
    });
  };

  // 题目三例：换行替换为真实换行；摘要与文稿同时包含断行声明/会议归属不明
  const r8Case1 = triageR8({ summaryBody: '由蓝鲸游泳馆\n主办。' });
  assert.equal(r8Case1.visibility, 'director_only');
  assert.equal(r8Case1.triageStatus, 'unclear');
  assert.equal(r8Case1.hits.conflict, true);
  assert.ok(r8Case1.hits.ownership.length > 0);
  assert.ok(r8Case1.hits.otherOrganizers.includes('蓝鲸游泳馆'), JSON.stringify(r8Case1.hits.otherOrganizers));
  assert.ok(r8Case1.hits.otherEvidence.some((line) => line.includes('folded-')), JSON.stringify(r8Case1.hits.otherEvidence));

  const r8Case2 = triageR8({ summaryBody: '由\n蓝鲸游泳馆\n主办。' });
  assert.equal(r8Case2.visibility, 'director_only');
  assert.equal(r8Case2.triageStatus, 'unclear');
  assert.equal(r8Case2.hits.conflict, true);
  assert.ok(r8Case2.hits.otherOrganizers.includes('蓝鲸游泳馆'), JSON.stringify(r8Case2.hits.otherOrganizers));
  assert.ok(r8Case2.hits.otherEvidence.some((line) => line.includes('folded-')));

  const r8Case3 = triageR8({ summaryBody: '会议归属不明。前台排班。' });
  assert.equal(r8Case3.visibility, 'director_only');
  assert.equal(r8Case3.triageStatus, 'unclear');
  assert.equal(r8Case3.hits.unresolvedOrganizer, true);
  assert.match(r8Case3.triageReason, /主办声明主体无法确认/);
  assert.equal(r8Case3.triageStatus === 'auto_team', false);

  // 断行位置补全：由/机构名内部/机构与动词之间/动词内部/冒号前后/句末标点前/空白行/列表行等
  for (const [name, body] of [
    ['nl-after-org', '由蓝鲸游泳馆\n主办。'],
    ['nl-after-you', '由\n蓝鲸游泳馆\n主办。'],
    ['nl-around-org', '由\n蓝鲸游泳馆\n主办。'],
    ['nl-inside-org', '由蓝鲸\n游泳馆\n主办。'],
    ['nl-blank-line', '由蓝鲸游泳馆\n\n主办。'],
    ['nl-inside-verb', '由蓝鲸游泳馆主\n办。'],
    ['nl-leading', '\n由蓝鲸游泳馆主办。'],
    ['nl-before-punct', '由蓝鲸游泳馆主办\n。'],
    ['label-newline', '主办：\n蓝鲸游泳馆\n前台排班。'],
    ['label-newline-before-colon', '主办\n：\n蓝鲸游泳馆。'],
    ['strong-label-newline', '主办方\n：\n蓝鲸游泳馆。'],
    ['label-bullet-newline', '主办：\n- 蓝鲸游泳馆\n前台排班。'],
    ['active-newline', '蓝鲸\n游泳馆\n主办。'],
    ['active-host-newline', '蓝鲸游泳馆\n主持召开晨会。前台排班。'],
    ['ownership-newline-colon', '会议归属\n：\n蓝鲸游泳馆。'],
    ['ownership-newline-nocolon', '会议归属\n蓝鲸游泳馆。'],
    ['ownership-nocolon', '会议归属蓝鲸游泳馆。前台排班。']
  ]) {
    const result = triageR8({ summaryBody: body });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.conflict, true, name);
    assert.ok(result.hits.otherOrganizers.includes('蓝鲸游泳馆'), `${name}: ${JSON.stringify(result.hits.otherOrganizers)}`);
  }

  // 按来源独立折叠：同一断行声明仅出现在摘要 / 文稿 / 章节 / 标题+元数据，均不跨来源拼接即可捕获
  const summaryOnly = triageR8({ summaryBody: '由蓝鲸游泳馆\n主办。', transcriptBody: '今日安排前台排班。' });
  assert.equal(summaryOnly.visibility, 'director_only');
  assert.equal(summaryOnly.hits.conflict, true);
  const transcriptOnly = triageR8({ summaryBody: '今日安排前台排班。', transcriptBody: '由\n蓝鲸游泳馆\n主办。' });
  assert.equal(transcriptOnly.visibility, 'director_only');
  assert.equal(transcriptOnly.hits.conflict, true);
  assert.ok(transcriptOnly.hits.otherOrganizers.includes('蓝鲸游泳馆'));
  const chapterOnly = triageR8({
    summaryBody: '今日安排前台排班。', transcriptBody: '今日安排前台排班。',
    chapterTitles: ['由蓝鲸\n游泳馆\n主办。']
  });
  assert.equal(chapterOnly.visibility, 'director_only');
  assert.equal(chapterOnly.hits.conflict, true);
  assert.ok(chapterOnly.hits.otherOrganizers.includes('蓝鲸游泳馆'));
  const titleFoldedWithMeta = triageR8({
    title: '由\n蓝鲸游泳馆\n主办', venue: '28度活水馆',
    summaryBody: '今日安排前台排班。', transcriptBody: '今日安排前台排班。'
  });
  assert.equal(titleFoldedWithMeta.visibility, 'director_only');
  assert.equal(titleFoldedWithMeta.hits.conflict, true);

  // 混合多声明：本馆+其他机构冲突；全部指向本馆才可自动公开；任一不明/否定即待审
  for (const [name, body] of [
    ['mixed-passive-other', '由28度活水馆主办，由蓝鲸游泳馆承办。前台排班。'],
    ['mixed-labels-other', '主办：28度活水馆；承办：蓝鲸游泳馆。前台排班。'],
    ['mixed-period-other', '由28度活水馆主办。\n由蓝鲸游泳馆承办。'],
    ['mixed-newline-labels', '主办：28度活水馆\n承办：蓝鲸游泳馆'],
    ['mixed-newline-passive', '由28度活水馆\n主办\n由蓝鲸游泳馆\n承办'],
    ['mixed-cross-field-other', '由28度活水馆主办。前台排班。']
  ]) {
    const result = triageR8({ summaryBody: body, transcriptBody: name === 'mixed-cross-field-other' ? '由青禾体育承办。' : undefined });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.conflict, true, name);
    assert.ok(result.hits.otherOrganizers.length > 0, name);
  }
  for (const [name, body] of [
    ['mixed-own-passive', '由28度活水馆主办，由28度活水馆承办。前台排班。'],
    ['mixed-own-labels', '主办：28度活水馆；主办：28度活水馆。前台排班。']
  ]) {
    const result = triageR8({ summaryBody: body });
    assert.equal(result.visibility, 'director_only', `${name}: ${result.triageReason}`);
    assert.equal(result.triageStatus, 'auto_team', name);
  }
  for (const [name, body] of [
    ['mixed-own-unknown-label', '主办：28度活水馆；承办：不明。前台排班。'],
    ['mixed-own-unknown-passive', '由28度活水馆主办；由不明机构承办。前台排班。'],
    ['mixed-own-ownership-unknown', '由28度活水馆主办；会议归属不明。前台排班。'],
    ['mixed-own-pending', '主办：28度活水馆；会议归属待定。前台排班。']
  ]) {
    const result = triageR8({ summaryBody: body });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.unresolvedOrganizer, true, name);
    assert.match(result.triageReason, /主办声明主体无法确认/, name);
  }

  // 否定表述：否定本馆/他馆主办或声明与本馆无关均失败关闭
  for (const [name, body] of [
    ['neg-own-not', '不是由28度活水馆主办。前台排班。'],
    ['neg-own-not-is', '并非由28度活水馆主办。前台排班。'],
    ['neg-short', '不是28度活水馆主办。前台排班。'],
    ['neg-benguan', '非由本馆主办。前台排班。'],
    ['neg-other-not', '不是由蓝鲸游泳馆主办。前台排班。'],
    ['neg-inside-own', '28度晨会：不是本馆主办。前台排班。']
  ]) {
    const result = triageR8({ summaryBody: body });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.negation, true, name);
  }

  // 不明/占位/空标签/悬空标记：每个主办或会议归属标记无法完整解析或主体不唯一指向本馆时转总监待审
  for (const [name, body] of [
    ['unknown-ownership-buming', '会议归属不明。前台排班。'],
    ['unknown-ownership-weiming', '会议归属未明。前台排班。'],
    ['unknown-ownership-colon', '会议归属：不明。前台排班。'],
    ['unknown-ownership-pending', '会议归属待定。前台排班。'],
    ['unknown-ownership-unsure', '会议归属不清晰。前台排班。'],
    ['unknown-venue-buming', '所属场馆不明。前台排班。'],
    ['unknown-organizer-buming', '主办方不明。前台排班。'],
    ['unknown-organizer-short', '主办不明。前台排班。'],
    ['unknown-organizer-entity', '由不明机构主办。前台排班。'],
    ['unknown-organizer-pending', '主办方：待定。前台排班。'],
    ['unknown-ownership-dangling', '会议归属。前台排班。'],
    ['unknown-organizer-dangling', '主办方。前台排班。'],
    ['unknown-organizer-empty', '主办：。前台排班。'],
    ['unknown-ownership-empty', '会议归属：。前台排班。'],
    ['unknown-ownership-newline', '会议归属\n不明。前台排班。']
  ]) {
    const result = triageR8({ summaryBody: body });
    assert.equal(result.visibility, 'director_only', name);
    assert.equal(result.triageStatus, 'unclear', name);
    assert.equal(result.hits.unresolvedOrganizer, true, name);
    assert.match(result.triageReason, /主办声明主体无法确认/, name);
  }

  // 禁止跨字段拼接：摘要里的悬空归属标记不得与文稿里的本馆名称拼成有效声明
  const crossFieldA = triageR8({ summaryBody: '会议归属', transcriptBody: '28度活水馆。' });
  assert.equal(crossFieldA.visibility, 'director_only');
  assert.equal(crossFieldA.triageStatus, 'unclear');
  assert.equal(crossFieldA.hits.unresolvedOrganizer, true);
  const crossFieldB = triageR8({ summaryBody: '主办：', transcriptBody: '28度活水馆。' });
  assert.equal(crossFieldB.visibility, 'director_only');
  assert.equal(crossFieldB.triageStatus, 'unclear');
  assert.equal(crossFieldB.hits.unresolvedOrganizer, true);
  // buildMeetingSubjectSources 按来源保留原文（含真实换行），不输出跨字段拼接结果
  const rawNote = {
    note_id: 'gm_unit_r8_source_01',
    display_title: '28度晨会',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '由\n蓝鲸\n主办' }] },
    content: '### 📑 智能总结\n\n#### 录音总结\n\n由蓝鲸游泳馆\n主办。',
    audio: { original: '由\n蓝鲸游泳馆\n主办。' }
  };
  const rawPrepared = prepareMeetingNote(rawNote);
  const rawSources = buildMeetingSubjectSources(rawNote, rawPrepared);
  assert.equal(rawSources.title, '28度晨会');
  assert.ok(rawSources.summary.includes('由蓝鲸游泳馆\n主办'), rawSources.summary);
  assert.ok(rawSources.transcript.includes('由\n蓝鲸游泳馆\n主办'), rawSources.transcript);
  assert.ok(rawSources.chapters.includes('由\n蓝鲸\n主办'), rawSources.chapters);
  assert.equal(rawSources.folded, undefined);

  // 本馆无声明但明确本馆的常规会议保留常规线索分类提示（visibility 仍为 director_only）；本馆自身的断行主办声明也正确识别为本馆
  for (const [name, options] of [
    ['own-warm-check', { title: '28度晨会：水温检查和前台排班', summaryBody: '今日安排。', transcriptBody: '今日安排。' }],
    ['own-temp-28', { title: '28度晨会：泳池水温保持28度', summaryBody: '今日安排。', transcriptBody: '今日安排。' }],
    ['own-work-summary-title', { title: '28度活水馆工作总结：前台排班', summaryBody: '今日安排。', transcriptBody: '今日安排。' }],
    ['own-metadata-no-declaration', { title: '今日安排', venue: '28度活水馆', summaryBody: '今日安排前台排班与门店业绩复盘。', transcriptBody: '今日安排前台排班。' }],
    ['own-label-newline', { summaryBody: '主办：\n28度活水馆。前台排班。' }],
    ['own-passive-newline', { summaryBody: '由\n28度活水馆\n主办。前台排班。' }],
    ['own-passive-after-org-newline', { summaryBody: '由28度活水馆\n主办。前台排班。' }],
    ['own-active-host-newline', { summaryBody: '28度活水馆\n主持召开晨会。前台排班。' }],
    ['own-plain-multiline', { venue: '28度活水馆', title: '今日安排', summaryBody: '今日安排前台排班。\n门店业绩复盘。', transcriptBody: '今日安排前台排班。' }]
  ]) {
    const result = triageR8(options);
    assert.equal(result.visibility, 'director_only', `${name}: ${result.triageReason}`);
    assert.equal(result.triageStatus, 'auto_team', `${name}: ${JSON.stringify(result.hits)}`);
  }
});

/* ============================== 1f. 第九轮：取代自动公开，所有同步默认仅总监可见，分类仅提示 ============================== */

test('meeting-notes-core 第九轮：常规会议仅分类提示、预检/payload/脚本一律 director_only，forceVisibility 被忽略', async () => {
  const triage = triageMeetingNote({
    title: '28度晨会：水温检查和前台排班',
    content: '28度活水馆晨会安排前台排班与门店业绩复盘，泳池水温检查正常。',
    transcript: '28度活水馆晨会确认前台排班。'
  });
  assert.equal(triage.triageStatus, 'auto_team');
  assert.equal(triage.visibility, 'director_only');
  assert.match(triage.triageReason, /仅提示/);
  assert.match(triage.triageReason, /默认仅总监可见/);

  const note = {
    note_id: 'gm_unit_r9_default_hidden_01',
    display_title: '28度晨会：水温检查和前台排班',
    note_url: 'https://www.biji.com/note/gm_unit_r9_default_hidden_01',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '开场与业绩同步' }] },
    content: '### 📑 智能总结\n\n#### 录音总结\n\n28度活水馆晨会安排前台排班与门店业绩复盘，泳池水温检查正常。',
    audio: { original: '28度活水馆晨会确认前台排班。' }
  };
  const prepared = prepareMeetingNote(note);
  const finalized = finalizeMeetingIngestPayload(prepared, {
    triage: triageMeetingNote({ title: prepared.title, content: note.content, transcript: prepared.transcriptText }),
    contentComplete: true,
    forceVisibility: true
  });
  assert.equal(finalized.payload.triageStatus, 'auto_team');
  assert.equal(finalized.payload.visibility, 'director_only');
  assert.equal(finalized.payload.forceVisibility, false);
  assert.equal(finalized.payload.autoPublishBlocked, true);
  assert.equal(finalized.payload.forceVisibilityIgnored, true);

  // 预检：即使 classify 为常规线索且无配图，也必须显示 director_only / publishable=no
  const dry = await processMeetingNote(note, { dryRun: true, forceVisibility: true });
  assert.equal(dry.triageStatus, 'auto_team');
  assert.equal(dry.visibility, 'director_only');
  assert.equal(dry.publishable, 'no');
  assert.equal(dry.requestedVisibility, 'director_only');

  // --force-visibility 兼容参数被忽略，预检仍默认仅总监可见
  const cliLines = [];
  const cliDry = await runSync(['--note-id', note.note_id, '--dry-run', '--force-visibility'], {
    execGetnote: async () => ({ data: { note } }),
    log: (line) => cliLines.push(line)
  });
  const cliOutput = cliLines.join('\n');
  assert.equal(cliDry.exitCode, 0);
  assert.match(cliOutput, /triage=auto_team visibility=director_only/);
  assert.match(cliOutput, /publishable=no/);
  assert.equal(cliOutput.includes('visibility=team'), false);
  assert.equal(cliOutput.includes('publishable=yes'), false);

  // 真实写入：poster 收到的载荷只能是 director_only，绝不能带 team / forceVisibility=true
  const captured = [];
  const real = await processMeetingNote(note, {
    dryRun: false,
    forceVisibility: true,
    poster: async (payload) => {
      captured.push(payload);
      return { ok: true, applied: true, visibility: payload.visibility, visibilityLockedByDirector: false, forceVisibilityIgnored: true };
    }
  });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].visibility, 'director_only');
  assert.equal(captured[0].forceVisibility, false);
  assert.equal(real.visibility, 'director_only');
  assert.equal(real.publishable, 'no');
  assert.equal(real.forceVisibilityIgnored, true);
  assert.match(real.warnings.join(' '), /force_visibility_ignored/);
});

/* ============================== 2. 摘要解析与待办剥离 ============================== */

test('meeting-notes-core 解析：剥离末尾待办事项、录音信息/时长/章节/金句与白板图链接重写', () => {
  const raw = `### 📑 智能总结

#### 录音信息
- **录音时间**：2026-12-26 16:00:24 ～ 2026-12-26 16:25:28
- **时长**：约 25 分钟
- **参与人数**：约 2 人
- **内容类型**：工作会议

![](https://get-notes.umiwi.com/board.png?Expires=1&Signature=abc)

#### 录音总结

本次会议围绕闭馆期营销规划展开。

### 📅 章节概要

[00:00:00](https://getnotes.seek:0) **开场与业绩同步**

### ✨ 金句精选

- “以终为始，先想3月想要的结果。” (战略洞见)
- “闭馆期间也要做好线上沟通。” (执行策略)

### 📋 待办事项

- 会议主导者：整理录音发给大家。
- 参会员工：试用CRM系统并反馈。`;

  const stripped = stripMeetingTodos(raw);
  assert.equal(stripped.stripped, true);
  assert.equal(stripped.text.includes('待办事项'), false);
  assert.equal(stripped.text.includes('试用CRM系统'), false);
  assert.equal(stripped.text.includes('金句精选'), true);
  assert.equal(stripped.text.includes('章节概要'), true);

  const info = extractRecordingInfo(stripped.text);
  assert.equal(info.recordedAtText, '2026-12-26 16:00:24 ～ 2026-12-26 16:25:28');
  assert.equal(info.durationText, '约 25 分钟');
  assert.equal(info.participantsText, '约 2 人');
  assert.equal(info.contentTypeText, '工作会议');
  assert.equal(parseDurationSeconds('约 25 分钟'), 1500);
  assert.equal(parseDurationSeconds('9 分钟 41 秒'), 581);
  assert.equal(parseDurationSeconds('1 小时 2 分钟 3 秒'), 3723);
  assert.equal(parseDurationSeconds('', 1504332), 1504);

  // 无 chapter_timeline 时回退解析「章节概要」
  const chapters = extractChapters({}, stripped.text);
  assert.deepEqual(chapters, [{ startMs: 0, timeText: '00:00:00', title: '开场与业绩同步' }]);
  // 结构化 chapter_timeline 优先
  const structured = extractChapters({ chapter_timeline: { items: [{ start_ms: 85000, title: '线上排班安排' }, { start_ms: 141000, title: '活动组合' }] } }, stripped.text);
  assert.deepEqual(structured.map((c) => c.timeText), ['00:01:25', '00:02:21']);

  const quotes = extractQuotes(stripped.text);
  assert.equal(quotes.length, 2);
  assert.equal(quotes[0].tag, '战略洞见');
  assert.match(quotes[0].text, /以终为始/);
});

/* ============================== 3. 白板配图白名单 / 魔数 / 体积 / 防 SSRF ============================== */

test('meeting-notes-core 白板图：域名白名单、魔数、3 MiB 上限、重定向拒绝与内链重写', async () => {
  assert.equal(parseAllowedAssetUrl('https://get-notes.umiwi.com/a.png?sig=1'), 'https://get-notes.umiwi.com/a.png?sig=1');
  assert.ok(parseAllowedAssetUrl('https://img.biji.com/board.jpg'));
  for (const bad of [
    'http://get-notes.umiwi.com/a.png',
    'https://umiwi.com/a.png',
    'https://evilumiwi.com/a.png',
    'https://get-notes.umiwi.com.evil.com/a.png',
    'https://user:pass@get-notes.umiwi.com/a.png',
    'https://get-notes.umiwi.com:8443/a.png',
    'https://127.0.0.1/a.png',
    'file:///synthetic/asset.png',
    'javascript:alert(1)',
    ''
  ]) {
    assert.equal(parseAllowedAssetUrl(bad), null, bad);
  }

  const png = createDemoBoardPng();
  assert.equal(sniffMeetingImageMime(png), 'image/png');
  assert.equal(sniffMeetingImageMime(Buffer.from([0xFF, 0xD8, 0xFF, 0xE0])), 'image/jpeg');
  assert.equal(sniffMeetingImageMime(Buffer.from('GIF89a____')), 'image/gif');
  assert.equal(sniffMeetingImageMime(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])), 'image/webp');
  assert.equal(sniffMeetingImageMime(Buffer.from('<svg onload=alert(1)></svg>')), null);
  assert.equal(sniffMeetingImageMime(Buffer.from('<html></html>')), null);

  // 非白名单 URL 绝不发起 fetch
  let fetchCalled = 0;
  await assert.rejects(
    fetchMeetingImage('https://evil.example.com/a.png', { fetchImpl: async () => { fetchCalled += 1; return new Response(png); } }),
    { status: 400 }
  );
  assert.equal(fetchCalled, 0);

  // 正常 PNG 下载与校验
  let seenInit = null;
  const pngBase64 = png.toString('base64');
  const ok = await fetchMeetingImage('https://get-notes.umiwi.com/board.png?sig=1', {
    fetchImpl: async (_url, init) => { seenInit = init; return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } }); }
  });
  assert.equal(ok.mimeType, 'image/png');
  assert.equal(ok.byteSize, png.length);
  assert.equal(ok.contentBase64, pngBase64);
  assert.equal(ok.sha256, createHash('sha256').update(png).digest('hex'));
  assert.equal(seenInit.redirect, 'error');

  // 伪装 Content-Type 的 HTML 被魔数拦截
  await assert.rejects(
    fetchMeetingImage('https://get-notes.umiwi.com/evil.png', {
      fetchImpl: async () => new Response('<html>not image</html>', { status: 200, headers: { 'content-type': 'image/png' } })
    }),
    { status: 415 }
  );

  // 超过 3 MiB 上限（声明长度与流式超限两路）都被拒绝
  const huge = Buffer.alloc(MEETING_ASSET_MAX_BYTES + 1, 0x41);
  await assert.rejects(
    fetchMeetingImage('https://get-notes.umiwi.com/huge.png', {
      fetchImpl: async () => new Response(huge, { status: 200, headers: { 'content-length': String(huge.length) } })
    }),
    { status: 413 }
  );
  await assert.rejects(
    fetchMeetingImage('https://get-notes.umiwi.com/huge2.png', {
      fetchImpl: async () => new Response(new ReadableStream({
        start(controller) { controller.enqueue(huge.subarray(0, 1024 * 1024)); controller.enqueue(huge.subarray(1024 * 1024)); controller.close(); }
      }), { status: 200 })
    }),
    { status: 413 }
  );

  // 配图计划 + 正文重写：白名单图片改内链，非白名单/未下载图片移除
  const md = '正文\n\n![图1](https://get-notes.umiwi.com/board.png)\n![外部](https://evil.example.com/x.png)\n<img src="https://img.biji.com/b.jpg">';
  const plan = planMeetingImages('gm_synthetic_note_0001', md);
  assert.equal(plan.allowed.length, 2);
  assert.equal(plan.rejected.length, 1);
  assert.equal(plan.allowed[0].assetId, planMeetingImages('gm_synthetic_note_0001', md).allowed[0].assetId);
  const urlMap = new Map([[plan.allowed[0].sourceUrl, plan.allowed[0].publicUrl]]);
  const rewritten = rewriteMeetingImageUrls(md, urlMap);
  assert.match(rewritten, /!\[图1\]\(\/assessment\/api\/tasks\/meetings\/gm_synthetic_note_0001\/assets\/asset_[a-f0-9]{24}\)/);
  assert.equal(rewritten.includes('evil.example.com'), false);
  assert.equal(rewritten.includes('img.biji.com'), false);
  assert.equal(meetingAssetPublicUrl('note_abc', 'asset_123456'), '/assessment/api/tasks/meetings/note_abc/assets/asset_123456');
});

/* ============================== 4. 安全 Markdown 清洗（防 XSS） ============================== */

test('meeting-notes-core Markdown 清洗：禁用 javascript:/data:text/html/内联事件/原始 HTML', () => {
  const dirty = [
    '### 标题',
    '<script>alert(1)</script>',
    '<img src=x onerror="window.__xss=1">',
    '[危险链接](javascript:alert(1))',
    '[data链接](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
    '[vbscript](vbscript:msgbox(1))',
    '[安全链接](https://example.com/doc)',
    '![站内图](/assessment/api/tasks/meetings/gm_synthetic_note_0001/assets/asset_abcdef123456)',
    '![外链图](https://evil.example.com/x.png)',
    '![data图](data:image/svg+xml,<svg onload=alert(1)>)'
  ].join('\n');
  const clean = sanitizeMeetingMarkdown(dirty);
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/<img/i.test(clean), false);
  assert.equal(/onerror/i.test(clean), false);
  assert.equal(/javascript:/i.test(clean), false);
  assert.equal(/data:text\/html/i.test(clean), false);
  assert.equal(/vbscript:/i.test(clean), false);
  assert.equal(clean.includes('evil.example.com'), false);
  assert.equal(clean.includes('data:image/svg'), false);
  assert.equal(clean.includes('[危险链接]('), false);
  assert.equal(clean.includes('危险链接'), true);
  assert.match(clean, /\[安全链接\]\(https:\/\/example\.com\/doc\)/);
  assert.match(clean, /!\[站内图\]\(\/assessment\/api\/tasks\/meetings\/gm_synthetic_note_0001\/assets\/asset_abcdef123456\)/);

  // 前端 MeetingNotes.tsx 绝不使用 dangerouslySetInnerHTML / innerHTML 渲染会议内容
  return readFile(join(ROOT, 'web/src/components/MeetingNotes.tsx'), 'utf8').then((source) => {
    assert.equal(source.includes('dangerouslySetInnerHTML'), false);
    assert.equal(source.includes('innerHTML'), false);
    assert.equal(source.includes('eval('), false);
  });
});

/* ============================== 5. payload 构建 ============================== */

test('meeting-notes-core 构建入库 payload：剥离待办、重写白板图、保留逐字稿并遵守 skip', () => {
  const note = {
    note_id: 'gm_synthetic_note_0001',
    display_title: '闭馆期营销排班与工具应用复盘（合成）',
    note_url: 'https://www.biji.com/note/gm_synthetic_note_0001',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00', record_updated_at: '2026-12-27T11:12:07+08:00' },
    attachments: [{ type: 'audio', duration: 1504332 }],
    chapter_timeline: { items: [{ start_ms: 0, title: '开场与业绩同步' }, { start_ms: 85000, title: '闭馆期线上排班安排' }] },
    content: `### 📑 智能总结\n\n#### 录音信息\n- **录音时间**：2026-12-26 16:00:24 ～ 2026-12-26 16:25:28\n- **时长**：约 25 分钟\n- **参与人数**：约 2 人\n- **内容类型**：工作会议\n\n![](https://get-notes.umiwi.com/board.png?Signature=x)\n\n#### 录音总结\n\n28度活水馆闭馆期营销排班与会籍续费演练复盘（合成）。\n\n### ✨ 金句精选\n\n- “闭馆期间也要做好线上沟通。” (执行策略)\n\n### 📋 待办事项\n\n- 会议主导者：整理录音发给大家。`,
    audio: { original: '🟢 说话人1 [00:00:00]\n闭馆期营销排班确认（合成）。' }
  };
  const prepared = prepareMeetingNote(note);
  assert.equal(prepared.todoStripped, true);
  assert.equal(prepared.durationSeconds, 1500);
  assert.equal(prepared.chapters.length, 2);
  assert.equal(prepared.quotes.length, 1);
  assert.equal(prepared.imagePlan.allowed.length, 1);

  const triage = triageMeetingNote({ title: prepared.title, content: note.content, transcript: prepared.transcriptText });
  assert.equal(triage.visibility, 'director_only');
  const png = createDemoBoardPng();
  const assetId = prepared.imagePlan.allowed[0].assetId;
  const finalized = finalizeMeetingIngestPayload(prepared, {
    triage,
    contentComplete: true,
    downloadedAssets: [{
      ...prepared.imagePlan.allowed[0],
      mimeType: 'image/png', byteSize: png.length,
      sha256: createHash('sha256').update(png).digest('hex'), contentBase64: png.toString('base64')
    }]
  });
  assert.equal(finalized.payload.triageStatus, 'auto_team');
  assert.equal(finalized.payload.visibility, 'director_only');
  assert.equal(finalized.payload.forceVisibility, false);
  assert.equal(finalized.payload.autoPublishBlocked, true);
  assert.equal(finalized.payload.contentComplete, true);
  assert.equal(finalized.payload.incompleteReason, '');
  assert.equal(finalized.payload.summaryMd.includes('待办事项'), false);
  assert.equal(finalized.payload.summaryMd.includes('整理录音发给大家'), false);
  assert.match(finalized.payload.summaryMd, new RegExp(`/assessment/api/tasks/meetings/gm_synthetic_note_0001/assets/${assetId}`));
  assert.equal(finalized.payload.summaryMd.includes('get-notes.umiwi.com'), false);
  assert.equal(finalized.payload.transcriptChars, note.audio.original.length);
  assert.equal(finalized.payload.assets.length, 1);
  assert.equal(finalized.payload.assets[0].byteSize, png.length);

  // 未下载成功配图时正文图片引用被移除（避免裂图），资产为空；未声明完整时默认失败关闭 director_only
  const noAsset = finalizeMeetingIngestPayload(prepared, { triage, downloadedAssets: [], contentComplete: false, incompleteReason: 'image_fetch_failed:0:ASSET_FETCH_FAILED' });
  assert.equal(noAsset.payload.assets.length, 0);
  assert.equal(noAsset.payload.summaryMd.includes('!['), false);
  assert.equal(noAsset.payload.contentComplete, false);
  assert.equal(noAsset.payload.visibility, 'director_only');
  assert.match(noAsset.payload.incompleteReason, /image_fetch_failed/);
  // 默认不传 contentComplete 也必须是 false（失败关闭）
  assert.equal(finalizeMeetingIngestPayload(prepared, { triage, downloadedAssets: [] }).payload.contentComplete, false);

  // 私人内容 → skip（不生成 payload）
  const privatePrepared = prepareMeetingNote({ note_id: 'note_private_1', display_title: '复诊', content: '医院风湿科复诊，继续吃羟氯喹。' });
  const privateFinal = finalizeMeetingIngestPayload(privatePrepared, {});
  assert.equal(privateFinal.skip, true);

  // 参数校验
  assert.equal(validateMeetingNoteId('gm_synthetic_note_0001'), 'gm_synthetic_note_0001');
  assert.throws(() => validateMeetingNoteId('../evil'), { status: 400 });
  assert.equal(validateMeetingAssetId('asset_abcdef123456'), 'asset_abcdef123456');
  assert.throws(() => validateMeetingAssetId('bad-id'), { status: 400 });
  assert.equal(validateMeetingFilter(null), 'all');
  assert.equal(validateMeetingFilter('director_only'), 'director_only');
  assert.throws(() => validateMeetingFilter('private'), { status: 400 });
  assert.equal(validateMeetingLimit(undefined), 30);
  assert.throws(() => validateMeetingLimit(0), { status: 400 });
  assert.throws(() => validateMeetingLimit(101), { status: 400 });
  const vis = validateMeetingVisibilityPayload('gm_demo_regular_02', { action: 'set_visibility', visibility: 'director_only' });
  assert.deepEqual(vis.payload, { noteId: 'gm_demo_regular_02', visibility: 'director_only' });
  // 公开必须携带版本；撤回可不带版本立即执行
  assert.throws(() => validateMeetingVisibilityPayload('gm_demo_regular_02', { visibility: 'team' }), { status: 400 });
  const visWithVersion = validateMeetingVisibilityPayload('gm_demo_regular_02', { visibility: 'team', version: 'a'.repeat(32) });
  assert.deepEqual(visWithVersion.payload, { noteId: 'gm_demo_regular_02', visibility: 'team', version: 'a'.repeat(32) });
  const visRevokeStale = validateMeetingVisibilityPayload('gm_demo_regular_02', { visibility: 'director_only', version: 'stale' });
  assert.deepEqual(visRevokeStale.payload, { noteId: 'gm_demo_regular_02', visibility: 'director_only', version: 'stale' });
  assert.throws(() => validateMeetingVisibilityPayload('gm_demo_regular_02', { visibility: 'public' }), { status: 400 });
  assert.throws(() => validateMeetingVisibilityPayload('gm_demo_regular_02', { action: 'delete', visibility: 'team' }), { status: 400 });
  assert.equal(sinceDateToCreatedFrom('2026-12-21'), '2026-12-21T00:00:00+08:00');
  assert.throws(() => sinceDateToCreatedFrom('2026-02-31'), { status: 400 });

  // base64 解码与格式/大小校验
  const decoded = decodeMeetingAsset({ mimeType: 'image/png', byteSize: png.length, contentBase64: png.toString('base64') });
  assert.equal(decoded.buffer.length, png.length);
  assert.throws(() => decodeMeetingAsset({ mimeType: 'image/svg+xml', byteSize: 1, contentBase64: 'AAAA' }), { status: 404 });
  assert.throws(() => decodeMeetingAsset({ mimeType: 'image/png', byteSize: 999, contentBase64: png.toString('base64') }), { status: 404 });
});

/* ============================== 5b. 展示文本全量审查与不完整同步失败关闭 ============================== */

test('meeting-notes sync：chapter_timeline 全部展示文本纳入审查；逐字稿/配图独立失败、部分失败与恢复均失败关闭', async () => {
  const png = createDemoBoardPng();
  const contentTemplate = [
    '### 📑 智能总结',
    '',
    '#### 录音信息',
    '- **录音时间**：2026-12-26 16:00:24 ～ 2026-12-26 16:10:24',
    '- **时长**：约 10 分钟',
    '- **参与人数**：约 2 人',
    '- **内容类型**：工作会议',
    '',
    '![会议白板图](https://get-notes.umiwi.com/a.png)',
    '',
    '#### 录音总结',
    '',
    '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音、小红书、视频号同步发声。',
    '',
    '### ✨ 金句精选',
    '',
    '- “坚持做好服务。” (执行策略)'
  ].join('\n');
  const makeNote = (overrides = {}) => ({
    note_id: 'gm_unit_note_01',
    display_title: '闭馆期泳池营销复盘',
    note_url: 'https://www.biji.com/note/gm_unit_note_01',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '开场' }] },
    content: contentTemplate,
    audio: { original: '发言：今天确认闭馆期营销排期与会籍续费安排。' },
    ...overrides
  });
  const okFetch = async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });

  // 1) 正文/逐字稿均干净，仅 chapter_timeline 含「薪资调整」→ 仍必须审查拦截为 sensitive/director_only
  const chapterSensitive = makeNote({
    note_id: 'gm_unit_chapter_sensitive_01',
    chapter_timeline: { items: [{ start_ms: 0, title: '开场' }, { start_ms: 60000, title: '薪资调整与人员优化名单讨论' }] }
  });
  const chapterPreview = await processMeetingNote(chapterSensitive, { dryRun: true });
  assert.equal(chapterPreview.triageStatus, 'sensitive');
  assert.equal(chapterPreview.visibility, 'director_only');
  assert.match(chapterPreview.triageReason, /薪资调整/);
  const dryLines = [];
  const dryChapter = await runSync(['--note-id', chapterSensitive.note_id, '--dry-run'], {
    execGetnote: async (args) => ({ data: { note: chapterSensitive } }),
    log: (line) => dryLines.push(line)
  });
  assert.equal(dryChapter.exitCode, 0);
  assert.match(dryLines.join('\n'), /triage=sensitive visibility=director_only/);
  // 仅章节含外部餐厅营销词同样拦截为 external
  const chapterExternal = makeNote({
    note_id: 'gm_unit_chapter_external_01',
    chapter_timeline: { items: [{ start_ms: 0, title: '外部餐厅营销合作方案' }] }
  });
  const chapterExternalPreview = await processMeetingNote(chapterExternal, { dryRun: true });
  assert.equal(chapterExternalPreview.triageStatus, 'external');
  assert.equal(chapterExternalPreview.visibility, 'director_only');

  // 2) 逐字稿子命令超时/失败：绝不静默当作无逐字稿，首次不完整不得公开（contentComplete=false + director_only + exit 1）
  const noOriginalNote = makeNote({ note_id: 'gm_unit_transcript_fail_01', audio: { original: '' } });
  const transcriptFailLogs = [];
  const transcriptFailPayloads = [];
  const transcriptTimeoutExec = async (args) => {
    if (args[0] === 'note' && args[1] === 'transcript') throw new Error('ETIMEDOUT');
    return { data: { note: noOriginalNote } };
  };
  const transcriptFail = await runSync(['--note-id', noOriginalNote.note_id], {
    execGetnote: transcriptTimeoutExec,
    fetchImpl: okFetch,
    poster: async (payload) => {
      transcriptFailPayloads.push(payload);
      return {
        ok: true, applied: true, incomplete: payload.contentComplete !== true,
        visibility: payload.contentComplete ? payload.visibility : 'director_only',
        visibilityLockedByDirector: false, visibilityOverrideBlocked: false,
        transcriptChars: payload.transcriptChars, assetCount: payload.assets.length
      };
    },
    log: (line) => transcriptFailLogs.push(line)
  });
  assert.equal(transcriptFail.exitCode, 1);
  assert.equal(transcriptFail.incomplete, 1);
  assert.equal(transcriptFailPayloads.length, 1);
  assert.equal(transcriptFailPayloads[0].contentComplete, false);
  assert.equal(transcriptFailPayloads[0].visibility, 'director_only');
  assert.equal(transcriptFailPayloads[0].transcriptText, '');
  assert.match(transcriptFailPayloads[0].incompleteReason, /transcript_fetch_failed/);
  assert.match(transcriptFailLogs.join('\n'), /incomplete=yes/);
  assert.match(transcriptFailLogs.join('\n'), /transcript_fetch_failed/);

  // 恢复：transcript 子命令成功 → 完整 payload → 允许按分诊自动公开（auto_team/team）且 exit 0
  const transcriptOkExec = async (args) => {
    if (args[0] === 'note' && args[1] === 'transcript') return { data: { transcript: '闭馆期营销排期确认，会籍续费同步推进。' } };
    return { data: { note: noOriginalNote } };
  };
  const recoveredPayloads = [];
  const recovered = await runSync(['--note-id', noOriginalNote.note_id], {
    execGetnote: transcriptOkExec,
    fetchImpl: okFetch,
    poster: async (payload) => {
      recoveredPayloads.push(payload);
      return {
        ok: true, applied: true, incomplete: false, visibility: payload.visibility,
        visibilityLockedByDirector: false, visibilityOverrideBlocked: false,
        transcriptChars: payload.transcriptChars, assetCount: payload.assets.length
      };
    },
    log: () => {}
  });
  assert.equal(recovered.exitCode, 0);
  assert.equal(recovered.incomplete, 0);
  assert.equal(recoveredPayloads[0].contentComplete, true);
  assert.equal(recoveredPayloads[0].visibility, 'director_only');
  assert.match(recoveredPayloads[0].transcriptText, /闭馆期营销排期确认/);
  assert.equal(recoveredPayloads[0].assets.length, 1);

  // 3) 配图独立失败：逐字稿完整但白板图下载超时 → contentComplete=false、assets=0、director_only、exit 1
  const imageFailNote = makeNote({ note_id: 'gm_unit_image_fail_01' });
  const imageFailPayloads = [];
  const imageFail = await runSync(['--note-id', imageFailNote.note_id], {
    execGetnote: async () => ({ data: { note: imageFailNote } }),
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); },
    poster: async (payload) => {
      imageFailPayloads.push(payload);
      return {
        ok: true, applied: true, incomplete: payload.contentComplete !== true,
        visibility: payload.contentComplete ? payload.visibility : 'director_only',
        visibilityLockedByDirector: false, visibilityOverrideBlocked: false,
        transcriptChars: payload.transcriptChars, assetCount: payload.assets.length
      };
    },
    log: () => {}
  });
  assert.equal(imageFail.exitCode, 1);
  assert.equal(imageFailPayloads[0].contentComplete, false);
  assert.equal(imageFailPayloads[0].visibility, 'director_only');
  assert.equal(imageFailPayloads[0].assets.length, 0);
  assert.equal(imageFailPayloads[0].summaryMd.includes('get-notes.umiwi.com'), false);
  assert.equal(imageFailPayloads[0].summaryMd.includes('!['), false);
  assert.match(imageFailPayloads[0].incompleteReason, /image_fetch_failed:0/);
  assert.ok(imageFailPayloads[0].transcriptText.length > 0);

  // 4) 部分失败（两张白板图：首张成功、次张超时）：仅保留成功图但整体仍标记不完整且不公开
  const twoImageContent = contentTemplate.replace(
    '![会议白板图](https://get-notes.umiwi.com/a.png)',
    '![白板一](https://get-notes.umiwi.com/a.png)\n\n![白板二](https://img.biji.com/b.png)'
  );
  const partialImageNote = makeNote({ note_id: 'gm_unit_partial_img_01', content: twoImageContent });
  const partialPayloads = [];
  const partial = await runSync(['--note-id', partialImageNote.note_id], {
    execGetnote: async () => ({ data: { note: partialImageNote } }),
    fetchImpl: async (url) => {
      if (String(url).includes('/a.png')) return new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
      throw new Error('ETIMEDOUT');
    },
    poster: async (payload) => {
      partialPayloads.push(payload);
      return {
        ok: true, applied: true, incomplete: payload.contentComplete !== true,
        visibility: payload.contentComplete ? payload.visibility : 'director_only',
        visibilityLockedByDirector: false, visibilityOverrideBlocked: false,
        transcriptChars: payload.transcriptChars, assetCount: payload.assets.length
      };
    },
    log: () => {}
  });
  assert.equal(partial.exitCode, 1);
  assert.equal(partialPayloads[0].contentComplete, false);
  assert.equal(partialPayloads[0].visibility, 'director_only');
  assert.equal(partialPayloads[0].assets.length, 1);
  assert.match(partialPayloads[0].incompleteReason, /image_fetch_failed:1/);
  assert.match(partialPayloads[0].summaryMd, /\/assessment\/api\/tasks\/meetings\/gm_unit_partial_img_01\/assets\/asset_[a-f0-9]{24}/);
  assert.equal(partialPayloads[0].summaryMd.includes('img.biji.com'), false);

  // 5) 既有成功版本保护回执：SQL 返回 applied=false / preservedExisting=true 时脚本如实报告并保留原 visibility 与字数
  const preserved = await processMeetingNote(imageFailNote, {
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); },
    poster: async () => ({
      ok: true, applied: false, incomplete: true, preservedExisting: true,
      visibility: 'director_only', visibilityLockedByDirector: true, visibilityOverrideBlocked: false,
      transcriptChars: 88, assetCount: 1
    })
  });
  assert.equal(preserved.applied, false);
  assert.equal(preserved.preservedExisting, true);
  assert.equal(preserved.stored, 'preserved_existing');
  assert.equal(preserved.incomplete, true);
  assert.equal(preserved.visibility, 'director_only');
  assert.equal(preserved.transcriptChars, 88);
  assert.ok(preserved.warnings.some((line) => line.includes('incomplete(')));
});

/* ============================== 5c. 复审 P1/P2：空 data/空串/纯空白预检与空白摘要双层失败关闭 ============================== */

test('meeting-notes sync（复审 P1/P2）：success=true 空 data/空串/纯空白文稿与 success=false 双层判不完整，预检不误报 team', async () => {
  const png = createDemoBoardPng();
  const content = [
    '### 📑 智能总结',
    '',
    '#### 录音信息',
    '- **录音时间**：2026-12-26 16:00:24 ～ 2026-12-26 16:10:24',
    '- **时长**：约 10 分钟',
    '- **参与人数**：约 2 人',
    '- **内容类型**：工作会议',
    '',
    '![会议白板图](https://get-notes.umiwi.com/precheck.png)',
    '',
    '#### 录音总结',
    '',
    '28度活水馆闭馆期泳池营销与会籍续费复盘，抖音、小红书、视频号同步发声。'
  ].join('\n');
  const makeNote = (noteId, overrides = {}) => ({
    note_id: noteId,
    display_title: '闭馆期泳池营销复盘',
    note_url: `https://www.biji.com/note/${noteId}`,
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '开场' }] },
    content,
    audio: { original: '' },
    ...overrides
  });
  const okFetch = async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
  const variants = [
    { key: 'data_obj', transcriptResponse: { success: true, data: {} }, expected: /transcript_empty/ },
    { key: 'data_str', transcriptResponse: { success: true, data: '' }, expected: /transcript_empty/ },
    { key: 'data_ws', transcriptResponse: { success: true, data: { transcript: '  \n\t  ' } }, expected: /transcript_empty/ },
    { key: 'success_false', transcriptResponse: { success: false, error: { code: 1, message: 'timeout' } }, expected: /transcript_fetch_failed/ }
  ];
  for (const variant of variants) {
    const note = makeNote(`gm_unit_precheck_${variant.key}`);
    const exec = async (args) => (
      (args[0] === 'note' && args[1] === 'transcript') ? variant.transcriptResponse : { data: { note } }
    );
    const dryLogs = [];
    const dry = await runSync(['--note-id', note.note_id, '--dry-run'], { execGetnote: exec, log: (line) => dryLogs.push(line) });
    const dryOutput = dryLogs.join('\n');
    assert.equal(dry.exitCode, 1, variant.key);
    assert.equal(dry.counts.incomplete, 1, variant.key);
    assert.equal(dryOutput.includes('visibility=team'), false, `${variant.key} 预检不得误报 team`);
    assert.match(dryOutput, /triage=unclear visibility=director_only/, variant.key);
    assert.match(dryOutput, /incomplete_preview=/, variant.key);
    const captured = [];
    const realLogs = [];
    const real = await runSync(['--note-id', note.note_id], {
      execGetnote: exec,
      fetchImpl: okFetch,
      poster: async (payload) => {
        captured.push(payload);
        return {
          ok: true, applied: true, incomplete: payload.contentComplete !== true,
          visibility: payload.contentComplete ? payload.visibility : 'director_only',
          visibilityLockedByDirector: false, visibilityOverrideBlocked: false,
          transcriptChars: payload.transcriptChars, assetCount: payload.assets.length
        };
      },
      log: (line) => realLogs.push(line)
    });
    assert.equal(real.exitCode, 1, variant.key);
    assert.equal(real.results[0].incomplete, true, variant.key);
    assert.equal(real.results[0].visibility, 'director_only', variant.key);
    assert.equal(captured[0].contentComplete, false, variant.key);
    assert.equal(captured[0].visibility, 'director_only', variant.key);
    assert.match(captured[0].incompleteReason, variant.expected, variant.key);
    assert.equal(realLogs.join('\n').includes('visibility=team'), false, variant.key);
    assert.match(realLogs.join('\n'), /incomplete=yes/, variant.key);
  }

  // 纯空白摘要（逐字稿存在）同样预检/入库失败关闭，不得因标题命中 28度晨会而误报 team
  const blankSummaryNote = makeNote('gm_unit_blank_summary_01', {
    display_title: '28度晨会前台排班',
    content: '   \n\t  ',
    audio: { original: '28度活水馆晨会确认前台排班与午餐安排。' }
  });
  const dryBlankLogs = [];
  const dryBlank = await runSync(['--note-id', blankSummaryNote.note_id, '--dry-run'], {
    execGetnote: async () => ({ data: { note: blankSummaryNote } }),
    log: (line) => dryBlankLogs.push(line)
  });
  const dryBlankOutput = dryBlankLogs.join('\n');
  assert.equal(dryBlank.exitCode, 1);
  assert.equal(dryBlankOutput.includes('visibility=team'), false);
  assert.match(dryBlankOutput, /triage=unclear visibility=director_only/);
  assert.match(dryBlankOutput, /incomplete_preview=summary_empty/);
  const blankCaptured = [];
  const realBlank = await runSync(['--note-id', blankSummaryNote.note_id], {
    execGetnote: async () => ({ data: { note: blankSummaryNote } }),
    fetchImpl: okFetch,
    poster: async (payload) => {
      blankCaptured.push(payload);
      return {
        ok: true, applied: true, incomplete: true, visibility: 'director_only',
        visibilityLockedByDirector: false, visibilityOverrideBlocked: false,
        transcriptChars: payload.transcriptChars, assetCount: payload.assets.length
      };
    },
    log: () => {}
  });
  assert.equal(realBlank.exitCode, 1);
  assert.equal(blankCaptured[0].contentComplete, false);
  assert.equal(blankCaptured[0].visibility, 'director_only');
  assert.match(blankCaptured[0].incompleteReason, /summary_empty/);

  // core 层即使误传 contentComplete=true，空白逐字稿/空白摘要也不得生成完整 team 载荷
  const preparedBlankTranscript = prepareMeetingNote({
    note_id: 'gm_unit_core_blank_01',
    display_title: '28度晨会前台排班',
    content: '### 📑 智能总结\n\n#### 录音总结\n\n28度活水馆晨会前台排班与门店业绩复盘。',
    audio: { original: '' }
  });
  const coreBlankTranscript = finalizeMeetingIngestPayload(preparedBlankTranscript, { contentComplete: true, downloadedAssets: [] });
  assert.equal(coreBlankTranscript.payload.contentComplete, false);
  assert.equal(coreBlankTranscript.payload.visibility, 'director_only');
  assert.match(coreBlankTranscript.payload.incompleteReason, /transcript_empty/);
  const preparedBlankSummary = prepareMeetingNote({
    note_id: 'gm_unit_core_blank_02',
    display_title: '28度晨会前台排班',
    content: '   ',
    audio: { original: '逐字稿：28度晨会前台排班。' }
  });
  const coreBlankSummary = finalizeMeetingIngestPayload(preparedBlankSummary, { contentComplete: true, downloadedAssets: [] });
  assert.equal(coreBlankSummary.payload.contentComplete, false);
  assert.equal(coreBlankSummary.payload.visibility, 'director_only');
  assert.match(coreBlankSummary.payload.incompleteReason, /summary_empty/);

  // 配图未验证预检：文本完整但含白名单配图时 dry-run 不下载验证 → 明确 unverified、不得断言可公开
  const imagePreviewNote = makeNote('gm_unit_preview_image_01', {
    audio: { original: '28度活水馆闭馆期泳池营销会籍续费排期。' }
  });
  const imageDryLines = [];
  const imageDry = await runSync(['--note-id', imagePreviewNote.note_id, '--dry-run'], {
    execGetnote: async () => ({ data: { note: imagePreviewNote } }),
    log: (line) => imageDryLines.push(line)
  });
  const imageDryOutput = imageDryLines.join('\n');
  assert.equal(imageDry.exitCode, 0);
  assert.equal(imageDry.counts.incomplete, 0);
  assert.match(imageDryOutput, /triage=auto_team visibility=director_only/);
  assert.match(imageDryOutput, /images=allowed:1\/rejected:0\/unverified:1/);
  assert.match(imageDryOutput, /publishable=no/);
  assert.equal(imageDryOutput.includes('publishable=unverified'), false);
  assert.equal(imageDryOutput.includes('visibility=unverified'), false);
  assert.equal(imageDryOutput.includes('visibility=team'), false);
  // 无配图同内容预检正例：可明确显示 team / publishable=yes
  const noImageNote = makeNote('gm_unit_preview_no_image_01', {
    content: content.replace('![会议白板图](https://get-notes.umiwi.com/precheck.png)', ''),
    audio: { original: '28度活水馆闭馆期泳池营销会籍续费排期。' }
  });
  const noImageDryLines = [];
  const noImageDry = await runSync(['--note-id', noImageNote.note_id, '--dry-run'], {
    execGetnote: async () => ({ data: { note: noImageNote } }),
    log: (line) => noImageDryLines.push(line)
  });
  const noImageDryOutput = noImageDryLines.join('\n');
  assert.equal(noImageDry.exitCode, 0);
  assert.match(noImageDryOutput, /triage=auto_team visibility=director_only/);
  assert.match(noImageDryOutput, /images=allowed:0\/rejected:0/);
  assert.match(noImageDryOutput, /publishable=no/);
  // 模拟配图下载超时：首次真实同步隐藏为 director_only；后续失败原子保旧（既有建库/恢复链路由 5b 与双数据库套件覆盖）
  const timeoutNote = makeNote('gm_unit_image_timeout_preview_01', {
    audio: { original: '28度活水馆闭馆期泳池营销会籍续费排期。' }
  });
  const timeoutPayloads = [];
  const timeoutFirst = await runSync(['--note-id', timeoutNote.note_id], {
    execGetnote: async () => ({ data: { note: timeoutNote } }),
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); },
    poster: async (payload) => {
      timeoutPayloads.push(payload);
      return { ok: true, applied: true, incomplete: true, visibility: 'director_only', visibilityLockedByDirector: false, visibilityOverrideBlocked: false, transcriptChars: payload.transcriptChars, assetCount: payload.assets.length };
    },
    log: () => {}
  });
  assert.equal(timeoutFirst.exitCode, 1);
  assert.equal(timeoutPayloads[0].contentComplete, false);
  assert.equal(timeoutPayloads[0].visibility, 'director_only');
  assert.match(timeoutPayloads[0].incompleteReason, /image_fetch_failed:0/);
  const timeoutLogs = [];
  const timeoutPreserved = await runSync(['--note-id', timeoutNote.note_id], {
    execGetnote: async () => ({ data: { note: timeoutNote } }),
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); },
    poster: async () => ({ ok: true, applied: false, incomplete: true, preservedExisting: true, visibility: 'director_only', visibilityLockedByDirector: true, visibilityOverrideBlocked: false, transcriptChars: 42, assetCount: 1 }),
    log: (line) => timeoutLogs.push(line)
  });
  assert.equal(timeoutPreserved.exitCode, 1);
  assert.equal(timeoutPreserved.results[0].applied, false);
  assert.equal(timeoutPreserved.results[0].preservedExisting, true);
  assert.equal(timeoutPreserved.results[0].visibility, 'director_only');
  assert.match(timeoutLogs.join('\n'), /applied=no/);
  assert.match(timeoutLogs.join('\n'), /preserved_existing=yes/);
});

/* ============================== 6. RBAC WEB_TASKS_VIEWER_PHONES ============================== */

test('RBAC：WEB_TASKS_VIEWER_PHONES 仅放行指定市场部手机号，绝不对全部 marketing / 教练放开', () => {
  const phones = parseTasksViewerPhones('13800000006, 138-0000-0006,invalid,');
  assert.deepEqual([...phones].sort(), ['13800000006']);
  assert.equal(parseTasksViewerPhones('').size, 0);

  const admin = { role: 'admin', isAdmin: true, phone: '13800000000' };
  const manager = { role: 'manager', isManager: true, phone: '13800000004' };
  const marketingViewer = { role: 'marketing', phone: '13800000006' };
  const marketingOther = { role: 'marketing', phone: '13800000007' };
  const coach = { role: 'coach', phone: '13800000001' };

  // 总监与经理不依赖白名单
  assert.equal(isTasksViewerActor(admin, []), true);
  assert.equal(isTasksViewerActor(manager, []), true);
  assert.equal(canAccessTasks(admin, []), true);

  // 市场部：仅白名单手机号放行；未配置时失败关闭
  assert.equal(isTasksViewerActor(marketingViewer, phones), true);
  assert.equal(isTasksViewerActor(marketingOther, phones), false);
  assert.equal(isTasksViewerActor(marketingViewer, []), false);
  assert.equal(isTasksViewerActor(marketingViewer, null), false);

  // 教练即使手机号误配白名单也绝不放行
  assert.equal(isTasksViewerActor(coach, ['13800000001']), false);
  assert.equal(isTasksViewerActor(coach, phones), false);

  // 角色解析口径不变：市场部仍为 marketing，不会提升为 manager/admin
  assert.equal(resolveWebRole({ user: { phone: '13800000006', role: 'marketing' }, marketingPhones: ['13800000006'] }), 'marketing');
  assert.equal(resolveWebRole({ user: { phone: '13800000000', role: 'admin', isAdmin: true }, adminPhones: ['13800000000'] }), 'admin');

  // 白名单市场部负责人在任务/会议 RPC 中映射到受控责任人档案 ID；经理/总监沿用登录账号 ID
  assert.equal(TASKS_MARKETING_VIEWER_ID, 'marketing_ranmengting');
  assert.equal(resolveTaskActorId({ id: 'cb_marketing_actor_x', role: 'marketing' }), TASKS_MARKETING_VIEWER_ID);
  assert.equal(resolveTaskActorId({ id: 'pilot_coach_003', role: 'manager', isManager: true }), 'pilot_coach_003');
  assert.equal(resolveTaskActorId({ id: 'director_zhanghao', role: 'admin', isAdmin: true }), 'director_zhanghao');
});

/* ============================== 7. tasks-upstream 会议 RPC 调用 ============================== */

test('tasks-upstream：会议 RPC 复用既有三把令牌且角色隔离正确', async () => {
  const calls = [];
  const upstream = createTasksUpstream({
    baseUrl: 'https://tasks-upstream.invalid',
    apiKey: 'synthetic-api-key',
    tokens: { director: 'synthetic-director-jwt', manager: 'synthetic-manager-jwt' },
    fetchImpl: async (url, init) => {
      calls.push({ path: url.pathname, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      return Response.json({ ok: true, meetings: [] });
    }
  });
  await upstream.directorMeetingsList('director_only');
  await upstream.directorMeetingDetail('gm_synthetic_note_0001');
  await upstream.directorMeetingMutate('set_visibility', { noteId: 'gm_synthetic_note_0001', visibility: 'team', version: 'a'.repeat(32) });
  await upstream.directorMeetingAsset('gm_synthetic_note_0001', 'asset_abcdef123456');
  await upstream.managerMeetingsList({ id: 'cb_marketing_actor_x', role: 'marketing', tasksViewer: true, taskActorId: TASKS_MARKETING_VIEWER_ID }, 20);
  await upstream.managerMeetingDetail('gm_synthetic_note_0001', { id: 'cb_marketing_actor_x', role: 'marketing', tasksViewer: true, taskActorId: TASKS_MARKETING_VIEWER_ID });
  await upstream.managerMeetingAsset('gm_synthetic_note_0001', 'asset_abcdef123456');
  await upstream.listForActor({ id: 'cb_marketing_actor_x', role: 'marketing', tasksViewer: true, taskActorId: TASKS_MARKETING_VIEWER_ID });
  await assert.rejects(upstream.listForActor({ id: 'cb_marketing_actor_x', role: 'marketing' }), { status: 403 });

  assert.deepEqual(calls.map((c) => [c.path, c.auth]), [
    ['/rest/v1/rpc/assessment_director_meetings_list', 'Bearer synthetic-director-jwt'],
    ['/rest/v1/rpc/assessment_director_meeting_detail', 'Bearer synthetic-director-jwt'],
    ['/rest/v1/rpc/assessment_director_meeting_mutate', 'Bearer synthetic-director-jwt'],
    ['/rest/v1/rpc/assessment_director_meeting_asset_get', 'Bearer synthetic-director-jwt'],
    ['/rest/v1/rpc/assessment_manager_meetings_list', 'Bearer synthetic-manager-jwt'],
    ['/rest/v1/rpc/assessment_manager_meeting_detail', 'Bearer synthetic-manager-jwt'],
    ['/rest/v1/rpc/assessment_manager_meeting_asset_get', 'Bearer synthetic-manager-jwt'],
    ['/rest/v1/rpc/assessment_manager_tasks_list', 'Bearer synthetic-manager-jwt']
  ]);
  assert.deepEqual(calls[0].body, { p_filter: 'director_only' });
  assert.deepEqual(calls[2].body, { p_action: 'set_visibility', p_payload: { noteId: 'gm_synthetic_note_0001', visibility: 'team', version: 'a'.repeat(32) } });
  assert.deepEqual(calls[3].body, { p_note_id: 'gm_synthetic_note_0001', p_asset_id: 'asset_abcdef123456' });
  assert.deepEqual(calls[4].body, { p_actor_id: TASKS_MARKETING_VIEWER_ID, p_limit: 20 });
  assert.deepEqual(calls[5].body, { p_note_id: 'gm_synthetic_note_0001', p_actor_id: TASKS_MARKETING_VIEWER_ID });
  assert.deepEqual(calls[7].body, { p_actor_id: TASKS_MARKETING_VIEWER_ID });
});

test('tasks-upstream：会议公开版本过期 40001 映射为 409 CONFLICT，供前端提示重新查看且不自动重试', async () => {
  const calls = [];
  const upstream = createTasksUpstream({
    baseUrl: 'https://tasks-upstream.invalid',
    apiKey: 'synthetic-api-key',
    tokens: { director: 'synthetic-director-jwt', manager: 'synthetic-manager-jwt' },
    fetchImpl: async (url, init) => {
      calls.push({ path: url.pathname, body: JSON.parse(init.body) });
      return Response.json({ code: '40001', message: '会议内容已更新为较新版本，请重新查看并确认后再公开' }, { status: 400 });
    }
  });
  await assert.rejects(
    upstream.directorMeetingMutate('set_visibility', { noteId: 'gm_synthetic_note_0001', visibility: 'team', version: 'a'.repeat(32) }),
    (error) => error.status === 409 && error.code === 'CONFLICT' && error.field === 'version' && /内容已更新/.test(error.message)
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { p_action: 'set_visibility', p_payload: { noteId: 'gm_synthetic_note_0001', visibility: 'team', version: 'a'.repeat(32) } });
});

/* ============================== 8. BFF 会议接口 / 配图鉴权 / 双端角色 ============================== */

function buildAuthSeed() {
  const seed = demoSeed();
  const hashed = hashPassword(TEST_PASSWORD, { pepper: '', salt: '00112233445566778899aabbccddeeff' });
  seed.auth = {
    demo_admin: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_coach_a: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_manager_m: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false },
    demo_marketing_b: { ...hashed, isDefaultPassword: false, tokenVersion: 1, disabled: false }
  };
  return seed;
}

function buildScenarioTasks(nowMs = Date.parse('2026-12-27T02:00:00.000Z')) {
  const nowIso = new Date(nowMs).toISOString();
  const base = {
    detail: '', batchKey: null, sourceType: 'getnote', sourceNoteId: 'gn_demo_weekly_01',
    sourceTitle: '周一馆务例会 · 泳训与会籍协同', submitNote: '', evidence: '', submittedBy: null,
    submittedAt: null, reviewNote: '', reviewedAt: null, closedAt: null, createdBy: 'automation_ingester',
    createdAt: nowIso, updatedAt: nowIso
  };
  return [
    { ...base, id: '33333333-3333-4333-8333-333333333301', title: '整理闭馆期抖音与视频号发布排期', assigneeUserId: 'demo_manager', assigneeName: '周经理', assigneeRole: 'manager', visibility: 'team', status: 'open', dueDate: '2026-12-30' },
    { ...base, id: '33333333-3333-4333-8333-333333333302', title: '待审草稿：不可计入经理会议任务统计', assigneeUserId: 'demo_manager', assigneeName: '周经理', assigneeRole: 'manager', visibility: 'team', status: 'draft', dueDate: '2026-12-31' },
    { ...base, id: '33333333-3333-4333-8333-333333333303', title: '仅总监可见：不可计入经理会议任务统计', assigneeUserId: 'demo_admin', assigneeName: '杨馆长', assigneeRole: 'admin', visibility: 'director_only', status: 'open', dueDate: null },
    { ...base, id: '33333333-3333-4333-8333-333333333304', title: '确认开馆体验课引流活动方案', assigneeUserId: TASKS_MARKETING_VIEWER_ID, assigneeName: '冉梦婷', assigneeRole: 'marketing', visibility: 'team', status: 'open', dueDate: '2026-12-31' },
    { ...base, id: '33333333-3333-4333-8333-333333333305', title: '其他经理任务：不可计入本人统计', assigneeUserId: 'demo_manager_m', assigneeName: '钱经理', assigneeRole: 'manager', visibility: 'team', status: 'open', dueDate: '2026-12-28', sourceNoteId: 'gm_demo_regular_02', sourceTitle: '闭馆期新媒体运营与体测小程序复盘' }
  ];
}

async function startServer(overrides = {}) {
  const tasksMock = createTasksMock({
    assignees: [...DEMO_TASK_ASSIGNEES, { userId: TASKS_MARKETING_VIEWER_ID, name: '冉梦婷', role: 'marketing', active: true, sortOrder: 4 }],
    tasks: buildScenarioTasks(),
    meetings: buildDefaultMeetingSeed().meetings
  });
  const store = createMemoryStore(buildAuthSeed());
  const handler = createHandler({
    store,
    config: {
      secret: 'test-meeting-notes-secret',
      pepper: '',
      staticDir: join(ROOT, 'dist-web'),
      performanceDir: join(ROOT, 'performance'),
      tasksUpstream: tasksMock,
      tasksViewerPhones: ['13800000006'],
      adminPhones: ['13800000000'],
      managerPhones: ['13800000004', '13800000005'],
      marketingPhones: ['13800000006', '13800000007'],
      localPublicMount: true,
      sessionCacheTtlMs: 0,
      ...overrides
    }
  });
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, tasksMock, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function loginClient(base, phone) {
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, password: TEST_PASSWORD })
  });
  assert.equal(loginRes.status, 200, `login ${phone}`);
  const loginJson = await loginRes.json();
  const cookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  return {
    user: loginJson.data.user,
    cookie,
    async request(path, { method = 'GET', body } = {}) {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const buffer = Buffer.from(await res.arrayBuffer());
      let json = null;
      try { json = JSON.parse(buffer.toString('utf8')); } catch { json = null; }
      return { status: res.status, headers: res.headers, body: json, buffer, text: buffer.toString('utf8') };
    }
  };
}

test('BFF 会议接口与白板配图鉴权：白名单市场部可见、非白名单市场部/教练 403、经理端严格隔离 director_only/草稿', async () => {
  const srv = await startServer();
  try {
    const admin = await loginClient(srv.base, DEMO_ACCOUNTS.admin.phone);
    const manager = await loginClient(srv.base, DEMO_ACCOUNTS.manager.phone);
    const viewer = await loginClient(srv.base, DEMO_ACCOUNTS.marketing.phone);
    const marketingB = await loginClient(srv.base, DEMO_ACCOUNTS.marketingB.phone);
    const coach = await loginClient(srv.base, DEMO_ACCOUNTS.coachA.phone);

    // 1. /api/auth/me tasksViewer 标记：仅白名单市场部为 true；其余市场部/教练为 false
    assert.equal(admin.user.tasksViewer, true);
    assert.equal(manager.user.tasksViewer, true);
    assert.equal(viewer.user.tasksViewer, true);
    assert.equal(viewer.user.role, 'marketing');
    assert.equal(viewer.user.capabilities.crmPool, false);
    assert.equal(viewer.user.capabilities.assessment, false);
    assert.equal(marketingB.user.tasksViewer, false);
    assert.equal(coach.user.tasksViewer, false);

    // 2. 未登录一律 401
    for (const path of ['/api/tasks/meetings', '/api/tasks/meetings/gn_demo_weekly_01', '/api/tasks/meetings/gn_demo_weekly_01/assets/asset_demo_weekly_01']) {
      assert.equal((await fetch(`${srv.base}${path}`)).status, 401, path);
    }

    // 3. 非白名单市场部（湛娟模拟号）与教练：页面与全部会议接口（含配图、切换）一律 403
    for (const client of [marketingB, coach]) {
      for (const [method, path, body] of [
        ['GET', '/tasks'],
        ['GET', '/assessment/tasks'],
        ['GET', '/api/tasks'],
        ['GET', '/api/tasks/meetings'],
        ['GET', '/api/tasks/meetings/gn_demo_weekly_01'],
        ['GET', '/api/tasks/meetings/gn_demo_weekly_01/assets/asset_demo_weekly_01'],
        ['PATCH', '/api/tasks/meetings/gn_demo_weekly_01', { visibility: 'director_only' }]
      ]) {
        const res = await client.request(path, { method, body });
        assert.equal(res.status, 403, `${method} ${path}`);
      }
    }

    // 4. 白名单市场部（冉梦婷模拟号）：可进入任务盯办页面与 meeting 视图（manager 角色），
    //    但仍无权访问经营首页数据、客户公海、经理日报、业绩看板与电视大屏
    const viewerShell = await viewer.request('/assessment/tasks');
    assert.equal(viewerShell.status, 200);
    for (const forbidden of [
      '/performance', '/crm-pool', '/manager-reports', '/tv-control',
      '/api/hub/overview', '/api/performance/snapshot', '/api/crm-pool/bootstrap', '/api/manager-reports/overview', '/api/tv/snapshot'
    ]) {
      assert.equal((await viewer.request(forbidden)).status, 403, `白名单市场部访问 ${forbidden} 应 403`);
    }
    const viewerTasks = await viewer.request('/api/tasks');
    assert.equal(viewerTasks.status, 200);
    assert.equal(viewerTasks.body.data.role, 'manager');
    assert.ok(viewerTasks.body.data.tasks.some((t) => t.title === '确认开馆体验课引流活动方案' && t.isMine === true));
    assert.equal(viewerTasks.body.data.tasks.some((t) => t.status === 'draft' || t.visibility === 'director_only'), false);

    // 4b. 新策略默认仅总监可见：未人工公开的常规会议 regular_02 经理/白名单不可见；总监逐场公开后才可见
    const mgrDefaultList = await manager.request('/api/tasks/meetings');
    assert.deepEqual(mgrDefaultList.body.data.meetings.map((m) => m.noteId), ['gn_demo_weekly_01']);
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_regular_02')).status, 404);
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_regular_02/assets/asset_demo_regular_02')).status, 404);
    assert.equal((await viewer.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_demo_regular_02'), false);
    const dirDefault = await admin.request('/api/tasks/meetings');
    assert.deepEqual(dirDefault.body.data.counts, { all: 3, team: 1, director_only: 2 });
    const regular2Card = dirDefault.body.data.meetings.find((m) => m.noteId === 'gm_demo_regular_02');
    assert.equal(regular2Card.visibility, 'director_only');
    assert.equal(regular2Card.visibilityLockedByDirector, false);
    assert.match(regular2Card.triageReason, /仅提示/);
    assert.match(regular2Card.version, /^[0-9a-f]{32}$/);
    assert.equal(regular2Card.version, regular2Card.contentHash);
    assert.equal((await admin.request('/api/tasks/meetings/gm_demo_regular_02', { method: 'PATCH', body: { visibility: 'team' } })).status, 400);
    const publishRegular2 = await admin.request('/api/tasks/meetings/gm_demo_regular_02', { method: 'PATCH', body: { visibility: 'team', version: regular2Card.version } });
    assert.equal(publishRegular2.status, 200);
    assert.equal(publishRegular2.body.data.visibility, 'team');
    assert.equal(publishRegular2.body.data.version, regular2Card.version);

    // 5. 经理端会议列表：仅 team；不含 transcriptText / contentBase64 / triage / director_only 会议
    const mgrList = await manager.request('/api/tasks/meetings');
    assert.equal(mgrList.status, 200);
    assert.equal(mgrList.body.data.role, 'manager');
    assert.deepEqual(mgrList.body.data.meetings.map((m) => m.noteId).sort(), ['gm_demo_regular_02', 'gn_demo_weekly_01']);
    assert.equal(mgrList.text.includes('gm_demo_sensitive_03'), false);
    assert.equal(mgrList.text.includes('组织架构调整与薪酬方案'), false);
    assert.equal(mgrList.text.includes('transcriptText'), false);
    assert.equal(mgrList.text.includes('contentBase64'), false);
    assert.equal(mgrList.text.includes('triageStatus'), false);
    for (const meeting of mgrList.body.data.meetings) {
      assert.equal(meeting.visibility, 'team');
      assert.equal(meeting.transcriptChars > 0, true);
      assert.equal(meeting.assets[0].url, `/assessment/api/tasks/meetings/${meeting.noteId}/assets/${meeting.assets[0].assetId}`);
      assert.equal(Object.hasOwn(meeting.assets[0], 'contentBase64'), false);
    }

    // 6. 关联任务统计绝不计入 draft 或 director_only
    const weeklyForManager = mgrList.body.data.meetings.find((m) => m.noteId === 'gn_demo_weekly_01');
    assert.deepEqual(weeklyForManager.taskStats, { myOpen: 1, myPendingReview: 0, myDone: 0, teamOpen: 2, teamTotal: 2 });
    const viewerMeetings = await viewer.request('/api/tasks/meetings');
    assert.equal(viewerMeetings.status, 200);
    const weeklyForViewer = viewerMeetings.body.data.meetings.find((m) => m.noteId === 'gn_demo_weekly_01');
    assert.deepEqual(weeklyForViewer.taskStats, { myOpen: 1, myPendingReview: 0, myDone: 0, teamOpen: 2, teamTotal: 2 });
    // 经理任务列表带 sourceNoteId 供一键跳回来源会议纪要
    assert.equal(viewerTasks.body.data.tasks.find((t) => t.title.startsWith('确认开馆体验课')).sourceNoteId, 'gn_demo_weekly_01');

    // 7. 经理端详情：team 可读全文逐字稿；director_only 一律 404（SQL 层强制 visibility='team'）
    const mgrDetail = await manager.request('/api/tasks/meetings/gn_demo_weekly_01');
    assert.equal(mgrDetail.status, 200);
    assert.match(mgrDetail.body.data.meeting.transcriptText, /闭馆期间抖音/);
    assert.equal(mgrDetail.body.data.meeting.taskStats.myOpen, 1);
    const mgrSensitiveDetail = await manager.request('/api/tasks/meetings/gm_demo_sensitive_03');
    assert.equal(mgrSensitiveDetail.status, 404);
    assert.equal(mgrSensitiveDetail.text.includes('组织架构'), false);
    const mgrSensitiveDetailViewer = await viewer.request('/api/tasks/meetings/gm_demo_sensitive_03');
    assert.equal(mgrSensitiveDetailViewer.status, 404);

    // 8. 配图二进制：经理可读 team 图片且响应头安全；director_only 图片 404 且零字节泄露
    const png = createDemoBoardPng();
    const mgrAsset = await manager.request('/api/tasks/meetings/gn_demo_weekly_01/assets/asset_demo_weekly_01');
    assert.equal(mgrAsset.status, 200);
    assert.equal(mgrAsset.headers.get('content-type'), 'image/png');
    assert.equal(mgrAsset.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(mgrAsset.headers.get('content-security-policy'), "default-src 'none'");
    assert.equal(mgrAsset.headers.get('cache-control'), 'private, max-age=86400');
    assert.equal(mgrAsset.buffer.equals(png), true);
    const blockedAsset = await manager.request('/api/tasks/meetings/gm_demo_sensitive_03/assets/asset_demo_sensitive_03');
    assert.equal(blockedAsset.status, 404);
    assert.equal(blockedAsset.buffer.length < 512 && !blockedAsset.buffer.includes(png.subarray(0, 16)), true);
    assert.equal((await viewer.request('/api/tasks/meetings/gm_demo_sensitive_03/assets/asset_demo_sensitive_03')).status, 404);

    // 9. 总监端：可见全部会议（含已拦截）与筛选；列表不返回逐字稿/base64；详情与配图可取
    const dirAll = await admin.request('/api/tasks/meetings');
    assert.equal(dirAll.status, 200);
    assert.equal(dirAll.body.data.role, 'admin');
    assert.deepEqual(dirAll.body.data.counts, { all: 3, team: 2, director_only: 1 });
    assert.equal(dirAll.body.data.meetings.length, 3);
    assert.equal(dirAll.text.includes('transcriptText'), false);
    assert.equal(dirAll.text.includes('contentBase64'), false);
    const dirBlocked = await admin.request('/api/tasks/meetings?filter=director_only');
    assert.deepEqual(dirBlocked.body.data.meetings.map((m) => m.noteId), ['gm_demo_sensitive_03']);
    assert.equal(dirBlocked.body.data.meetings[0].triageStatus, 'sensitive');
    assert.match(dirBlocked.body.data.meetings[0].triageReason, /组织架构调整/);
    const dirTeam = await admin.request('/api/tasks/meetings?filter=team');
    assert.equal(dirTeam.body.data.meetings.length, 2);
    assert.equal((await admin.request('/api/tasks/meetings?filter=bad')).status, 400);
    const dirDetail = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03');
    assert.equal(dirDetail.status, 200);
    assert.match(dirDetail.body.data.meeting.transcriptText, /组织架构调整/);
    const sensitiveVersion = dirDetail.body.data.meeting.version;
    assert.match(sensitiveVersion, /^[0-9a-f]{32}$/);
    assert.equal(sensitiveVersion, dirDetail.body.data.meeting.contentHash);
    assert.equal(dirBlocked.body.data.meetings[0].version, sensitiveVersion);
    const dirAsset = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03/assets/asset_demo_sensitive_03');
    assert.equal(dirAsset.status, 200);
    assert.equal(dirAsset.buffer.equals(png), true);

    // 10. 总监一键切换公开：缺失版本 400、过期版本 409 且不改状态；携带当前版本成功；撤回无需版本立即执行
    const missingVersion = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { action: 'set_visibility', visibility: 'team' } });
    assert.equal(missingVersion.status, 400);
    const staleVersion = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { visibility: 'team', version: '0'.repeat(32) } });
    assert.equal(staleVersion.status, 409);
    assert.equal(staleVersion.body.code, 'CONFLICT');
    assert.match(staleVersion.body.message, /内容已更新/);
    const stillHiddenAfterStale = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03');
    assert.equal(stillHiddenAfterStale.body.data.meeting.visibility, 'director_only');
    assert.equal(stillHiddenAfterStale.body.data.meeting.visibilityLockedByDirector, false);
    const publish = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { action: 'set_visibility', visibility: 'team', version: sensitiveVersion } });
    assert.equal(publish.status, 200);
    assert.equal(publish.body.data.visibility, 'team');
    assert.equal(publish.body.data.visibilityLockedByDirector, true);
    assert.equal(publish.body.data.version, sensitiveVersion);
    const mgrAfterPublish = await manager.request('/api/tasks/meetings');
    assert.ok(mgrAfterPublish.body.data.meetings.some((m) => m.noteId === 'gm_demo_sensitive_03'));
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_sensitive_03')).status, 200);
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_sensitive_03/assets/asset_demo_sensitive_03')).status, 200);
    const revoke = await admin.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { visibility: 'director_only', version: 'stale-old-version' } });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.body.data.visibility, 'director_only');
    assert.equal((await manager.request('/api/tasks/meetings')).body.data.meetings.some((m) => m.noteId === 'gm_demo_sensitive_03'), false);
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_sensitive_03')).status, 404);
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_sensitive_03/assets/asset_demo_sensitive_03')).status, 404);

    // 11. 仅总监可切换会议公开范围；经理/市场部/非法输入被拒
    assert.equal((await manager.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { visibility: 'team' } })).status, 403);
    assert.equal((await viewer.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { visibility: 'team' } })).status, 403);
    assert.equal((await admin.request('/api/tasks/meetings/gm_demo_sensitive_03', { method: 'PATCH', body: { visibility: 'public' } })).status, 400);
    assert.equal((await admin.request('/api/tasks/meetings/does-not-exist-xyz')).status, 404);

    // 12. 市场部白名单账号可提交指派给自己的任务（manager 提交通道兼容 role='marketing'）
    const submit = await viewer.request('/api/tasks/33333333-3333-4333-8333-333333333304/submit', {
      method: 'POST', body: { submitNote: '已确认开馆体验课引流方案与排期', evidence: '飞书文档 #opening-2027' }
    });
    assert.equal(submit.status, 200);
    assert.equal(submit.body.data.status, 'pending_review');
    // 非白名单市场部仍 403
    assert.equal((await marketingB.request('/api/tasks/33333333-4333-4333-8333-333333333304/submit', {
      method: 'POST', body: { submitNote: '越权提交', evidence: '无权凭据' }
    })).status, 403);
  } finally {
    await srv.close();
  }
});

/* ============================== 9. 同步脚本与配置安全 ============================== */

test('sync-getnote-meetings：CLI 参数、env 解析、密钥不回显、dry-run 与写入上游调用', async () => {
  assert.deepEqual(parseCliArgs(['--note-id', 'gm_synthetic_note_0001', '--dry-run']), {
    noteId: 'gm_synthetic_note_0001', since: '', dryRun: true, forceVisibility: false, envPath: '', help: false
  });
  assert.equal(parseCliArgs(['--since', '2026-12-21', '--force-visibility', '--env', 'env/task-ingester.env']).forceVisibility, true);
  assert.equal(parseCliArgs(['--help']).help, true);
  assert.throws(() => parseCliArgs([]), /请指定/);
  assert.throws(() => parseCliArgs(['--note-id', 'a', '--since', '2026-12-21']), /不能同时/);
  assert.throws(() => parseCliArgs(['--unknown']), /未知参数/);

  const envText = '# comment\nexport TASK_INGEST_BASE="https://ingest.example.invalid"\nTASK_INGEST_API_KEY=synthetic-key\nTASK_INGEST_TOKEN=\'synthetic-token\'\n';
  const parsed = parseEnvContent(envText);
  assert.equal(parsed.TASK_INGEST_BASE, 'https://ingest.example.invalid');
  assert.equal(parsed.TASK_INGEST_TOKEN, 'synthetic-token');

  // 写入上游：只发 assessment_ingest_meeting_note，带 apikey 与 Bearer；错误信息不回显令牌/完整响应
  const calls = [];
  const poster = createIngestPoster({
    baseUrl: 'https://ingest.example.invalid',
    apiKey: 'synthetic-key',
    token: 'synthetic-token',
    fetchImpl: async (url, init) => {
      calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body), redirect: init.redirect });
      return Response.json({ ok: true, visibility: 'team', visibilityLockedByDirector: false, assetCount: 1 });
    }
  });
  const posted = await poster({ noteId: 'note_1', title: 'x' });
  assert.equal(posted.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ingest.example.invalid/rest/v1/rpc/assessment_ingest_meeting_note');
  assert.equal(calls[0].headers.apikey, 'synthetic-key');
  assert.equal(calls[0].headers.Authorization, 'Bearer synthetic-token');
  assert.equal(calls[0].redirect, 'error');
  assert.deepEqual(calls[0].body, { p_payload: { noteId: 'note_1', title: 'x' } });

  const failingPoster = createIngestPoster({
    baseUrl: 'https://ingest.example.invalid', apiKey: 'k', token: 'super-secret-token',
    fetchImpl: async () => new Response(JSON.stringify({ code: '42501', message: 'permission denied for function' }), { status: 403 })
  });
  await assert.rejects(failingPoster({}), (error) => {
    assert.match(error.message, /HTTP 403/);
    assert.equal(error.message.includes('super-secret-token'), false);
    return true;
  });

  // dry-run：仅拉取与打印摘要，绝不调用写入上游；不打印私人内容细节
  const note = {
    note_id: 'gm_synthetic_note_0001',
    display_title: '闭馆期营销排班与工具应用复盘（合成）',
    note_type: 'meeting',
    created_at: '2026-12-26 16:00:24',
    timestamps: { created_at: '2026-12-26T16:00:24+08:00' },
    chapter_timeline: { items: [{ start_ms: 0, title: '业绩冲刺' }] },
    content: '### 📑 智能总结\n\n#### 录音信息\n- **录音时间**：2026-12-26 16:00:24 ～ 16:25:28\n- **时长**：约 25 分钟\n- **参与人数**：约 2 人\n- **内容类型**：工作会议\n\n![](https://get-notes.umiwi.com/board.png)\n\n#### 录音总结\n\n28度活水馆闭馆期营销排班与会籍续费演练复盘（合成）。\n\n### 📋 待办事项\n\n- 整理录音。',
    audio: { original: '闭馆期营销排班确认，前台与泳池巡检已安排（合成）。' }
  };
  const privateNote = {
    note_id: 'gm_synthetic_private_0001',
    display_title: '私人复诊记录：羟氯喹用药',
    note_type: 'meeting',
    created_at: '2026-12-26 10:00:00',
    content: '今天去医院风湿科复诊，医生让我继续吃羟氯喹，下周抽血化验。',
    audio: { original: '' }
  };
  const lines = [];
  let posterCalled = 0;
  const fakeExec = async (args) => {
    if (args[0] === 'notes') return { data: { notes: [note, privateNote], has_more: false, next_cursor: '' } };
    const id = args[1];
    return { data: { note: id === note.note_id ? note : privateNote } };
  };
  const dry = await runSync(['--since', '2026-12-26', '--dry-run'], {
    execGetnote: fakeExec,
    poster: async () => { posterCalled += 1; return {}; },
    log: (line) => lines.push(line)
  });
  assert.equal(dry.exitCode, 0);
  assert.equal(posterCalled, 0);
  assert.equal(dry.counts.auto_team, 1);
  assert.equal(dry.counts.skip, 1);
  const output = lines.join('\n');
  // 预检含未下载验证的白名单配图：明确标记 unverified，绝不断言可公开（不出现 visibility=team）
  assert.match(output, /triage=auto_team visibility=director_only/);
  assert.match(output, /images=allowed:1\/rejected:0\/unverified:1/);
  assert.match(output, /publishable=no/);
  assert.equal(output.includes('publishable=unverified'), false);
  assert.equal(output.includes('visibility=unverified'), false);
  assert.equal(output.includes('visibility=team'), false);
  assert.match(output, /todo_stripped=yes/);
  assert.match(output, /triage=skip/);
  // 私人内容：标题/医院/羟氯喹等细节绝不出现在日志
  assert.equal(output.includes('羟氯喹'), false);
  assert.equal(output.includes('复诊记录'), false);
  assert.equal(output.includes('去医院'), false);

  // 真实写入分支：下载白板图（白名单 URL）→ 调用写入上游 → 锁定被保护时回显 visibilityOverrideBlocked
  const viewed = await processMeetingNote(note, {
    dryRun: false,
    fetchImpl: async () => new Response(createDemoBoardPng(), { status: 200, headers: { 'content-type': 'image/png' } }),
    poster: async (payload) => {
      assert.equal(payload.assets.length, 1);
      assert.equal(payload.contentComplete, true);
      assert.equal(payload.incompleteReason, '');
      assert.equal(payload.summaryMd.includes('待办事项'), false);
      assert.match(payload.summaryMd, /\/assessment\/api\/tasks\/meetings\/gm_synthetic_note_0001\/assets\/asset_[a-f0-9]{24}/);
      return { ok: true, visibility: 'director_only', visibilityLockedByDirector: true, visibilityOverrideBlocked: true };
    }
  });
  assert.equal(viewed.visibility, 'director_only');
  assert.equal(viewed.visibilityLockedByDirector, true);
  assert.equal(viewed.visibilityOverrideBlocked, true);
  assert.equal(viewed.incomplete, false);
  assert.equal(viewed.applied, true);
  assert.equal(viewed.imagesStored, 1);

  // 私人内容在真实写入分支也绝不调用 poster / fetch
  let privateTouched = false;
  const skipped = await processMeetingNote(privateNote, {
    dryRun: false,
    fetchImpl: async () => { privateTouched = true; return new Response('x'); },
    poster: async () => { privateTouched = true; return {}; }
  });
  assert.equal(skipped.action, 'skip');
  assert.equal(privateTouched, false);

  // --note-id 单场同步入口（供每小时自动化调用）
  const singleLines = [];
  const single = await runSync(['--note-id', note.note_id, '--dry-run'], { execGetnote: fakeExec, log: (line) => singleLines.push(line) });
  assert.equal(single.exitCode, 0);
  assert.match(singleLines.join('\n'), /共 1 条|note_id=gm_synthetic_note_0001/);
});

test('server.mjs 仅记录 tasksViewerWhitelist 数量，绝不打印手机号；部署迁移与回滚脚本静态契约完整', async () => {
  const serverSource = await readFile(join(ROOT, 'server.mjs'), 'utf8');
  assert.match(serverSource, /WEB_TASKS_VIEWER_PHONES/);
  assert.match(serverSource, /tasksViewerWhitelist: config\.tasksViewerPhones\.length/);
  assert.equal(/console\.log\([^)]*tasksViewerPhones(?!\.length)/.test(serverSource), false);

  const migration = await readFile(join(ROOT, 'sql/20261227_tasks_meeting_notes.sql'), 'utf8');
  for (const symbol of [
    'CREATE TABLE IF NOT EXISTS assessment_private.meeting_notes',
    'CREATE TABLE IF NOT EXISTS assessment_private.meeting_note_assets',
    'ENABLE ROW LEVEL SECURITY',
    'assessment_ingest_meeting_note(jsonb)',
    'assessment_director_meetings_list(text)',
    'assessment_director_meeting_detail(text)',
    'assessment_director_meeting_mutate(text, jsonb)',
    'assessment_director_meeting_asset_get(text, text)',
    'assessment_manager_meetings_list(text, integer)',
    'assessment_manager_meeting_detail(text, text)',
    'assessment_manager_meeting_asset_get(text, text)',
    "visibility = 'team'",
    'visibility_locked_by_director',
    'NOTIFY pgrst',
    'marketing_bff',
    'crm_pool_bff'
  ]) {
    assert.ok(migration.includes(symbol), `迁移缺少 ${symbol}`);
  }
  const rollback = await readFile(join(ROOT, 'deploy/tasks-meeting-notes-rollback.sql'), 'utf8');
  for (const symbol of [
    'DROP FUNCTION IF EXISTS public.assessment_ingest_meeting_note(jsonb)',
    'DROP TABLE IF EXISTS assessment_private.meeting_note_assets',
    'DROP TABLE IF EXISTS assessment_private.meeting_notes',
    'assessment_manager_tasks_list',
    'assessment_manager_task_submit',
    'assessment_ingest_task_draft',
    'NOTIFY pgrst'
  ]) {
    assert.ok(rollback.includes(symbol), `回滚缺少 ${symbol}`);
  }
  // 源码/SQL/脚本中不出现本机绝对路径或真实手机号（测试仅用 138000000xx 合成号段）
  for (const rel of [
    'src/meeting-notes-core.mjs', 'src/rbac-core.mjs', 'src/tasks-upstream.mjs', 'src/http-app.mjs',
    'server.mjs', 'scripts/sync-getnote-meetings.mjs', 'sql/20261227_tasks_meeting_notes.sql',
    'deploy/tasks-meeting-notes-rollback.sql'
  ]) {
    const content = await readFile(join(ROOT, rel), 'utf8');
    assert.equal(/\/Users\/|\/Volumes\/|\/private\/tmp\//.test(content), false, `${rel} 不得包含本机绝对路径`);
    assert.equal(/1[3-9]\d{9}/.test(content), false, `${rel} 不得包含硬编码手机号`);
  }
});
