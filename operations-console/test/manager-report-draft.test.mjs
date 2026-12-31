import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  MANAGER_DRAFT_SOURCE_TITLE, MANAGER_DRAFT_WARNING, alertsDedupeKey, alertsTotal, bannerDedupeKey,
  buildAlertsDraft, buildBannerDraft, buildManagerDraftCreatePayload, capDedupeKey, draftNoticeText,
  encodeDedupeSegment, isValidDateString, isValidDedupeKey, nextDayDate, validateManagerDraft
} from '../web/src/lib/manager-report-draft.ts';
import { buildManagerReportsOverview } from '../src/manager-reports-core.mjs';
import { buildSyntheticManagerReportsBundle, SYNTHETIC_DEFAULT_DATE } from './support/manager-reports-mock.mjs';

/**
 * P2-1 经理日报 · 红条 / 一线异常 → 追办草稿 纯函数与源码契约单测：
 * - 预填标题 / 依据正文 / 默认次日截止 / 可见范围 / 确定性去重键；
 * - 去重键长度 <= 160 且 100% 满足冻结后端 validateSourceDedupeKey 字符集（真实 id/部门含中文，需确定性转义）；
 * - 三段式门禁：取消零写入、人工确认才写入待审草稿、重复确认识别幂等去重。
 */

function overviewFixture() {
  return buildManagerReportsOverview({
    asOfDate: SYNTHETIC_DEFAULT_DATE,
    generatedAt: '2026-12-21T01:00:00.000Z',
    ...buildSyntheticManagerReportsBundle()
  });
}

test('截止日默认次日：普通日、跨月、跨年与闰年边界，非法输入返回空串', () => {
  assert.equal(nextDayDate('2026-12-21'), '2026-12-22');
  assert.equal(nextDayDate('2026-12-31'), '2027-01-01');
  assert.equal(nextDayDate('2028-02-28'), '2028-02-29');
  assert.equal(nextDayDate('2028-02-29'), '2028-03-01');
  assert.equal(nextDayDate('2026-04-30'), '2026-05-01');
  assert.equal(nextDayDate(''), '');
  assert.equal(nextDayDate('2026/12/21'), '');
  assert.equal(isValidDateString('2026-02-30'), false);
  assert.equal(isValidDateString('2026-12-21'), true);
});

test('去重键：ASCII 片段与规格字面完全一致，中文片段确定性转义且通过后端字符集校验', () => {
  // 全 ASCII：与规格字面 mgr-report:banner:${banner.id} / mgr-report:alerts:${asOfDate}:${dept} 完全一致
  assert.equal(bannerDedupeKey({ id: 'target-diff-2026-12' }), 'mgr-report:banner:target-diff-2026-12');
  assert.equal(alertsDedupeKey('2026-12-21', 'sales'), 'mgr-report:alerts:2026-12-21:sales');

  // 真实红条 id 含中文部门（cross-泳训部-2026-12-18-2026-12-19）→ 确定性转义为合法 ASCII
  const chineseBanner = bannerDedupeKey({ id: 'cross-泳训部-2026-12-18-2026-12-19' });
  assert.notEqual(chineseBanner, bannerDedupeKey({ id: 'cross-会籍部-2026-12-18-2026-12-19' }));
  assert.equal(chineseBanner, bannerDedupeKey({ id: 'cross-泳训部-2026-12-18-2026-12-19' }));
  assert.ok(chineseBanner.startsWith('mgr-report:banner:'));
  assert.equal(isValidDedupeKey(chineseBanner), true, chineseBanner);
  assert.match(chineseBanner, /^[A-Za-z0-9:_.-]+$/);

  // 真实部门名（泳训部 / 会籍部）转义后仍唯一、稳定、合法
  const swimAlerts = alertsDedupeKey('2026-12-21', '泳训部');
  const salesAlerts = alertsDedupeKey('2026-12-21', '会籍部');
  assert.notEqual(swimAlerts, salesAlerts);
  assert.equal(swimAlerts, alertsDedupeKey('2026-12-21', '泳训部'));
  assert.ok(swimAlerts.startsWith('mgr-report:alerts:2026-12-21:'));
  assert.equal(isValidDedupeKey(swimAlerts), true, swimAlerts);
  assert.equal(isValidDedupeKey(salesAlerts), true, salesAlerts);

  // 转义单射：字面下划线（__）不会与 _u<hex>_ 冲突
  assert.notEqual(encodeDedupeSegment('_u6cf3_'), encodeDedupeSegment('泳'));
  assert.equal(encodeDedupeSegment('_u6cf3_'), '__u6cf3__');
  assert.equal(encodeDedupeSegment('泳'), '_u6cf3_');

  // 超长键确定性截断至 <= 160 且仍合法、可区分
  const longId = `cross-泳训部-${'2026-12-18-'.repeat(30)}`;
  const longKey = bannerDedupeKey({ id: longId });
  assert.ok(longKey.length <= 160);
  assert.equal(isValidDedupeKey(longKey), true);
  assert.equal(longKey, bannerDedupeKey({ id: longId }));
  assert.notEqual(longKey, capDedupeKey(`${longKey.slice(0, 100)}x`));
  assert.equal(capDedupeKey('short-key').length, 'short-key'.length);
});

test('核账红条草稿：预填标题/汇报日期/部门/经理/差额口径/逐单线索与默认次日截止', () => {
  const overview = overviewFixture();
  const banner = overview.reconciliation.redBanners.find((item) => item.id.startsWith('cross-泳训部-'));
  assert.ok(banner, '合成夹具应包含泳训部跨日红条');
  const draft = buildBannerDraft(overview, banner);

  assert.equal(draft.kind, 'banner');
  assert.ok(draft.title.startsWith('核账追办｜'));
  assert.ok(draft.title.includes('泳训部'));
  assert.ok(draft.title.length <= 160);
  for (const piece of ['汇报日期：' + banner.date, '核账截点：2026-12-21', '部门：泳训部', '经理：周经理', '异常类型：跨日疑似错位', '差额：' + banner.diffAmount, '经理/快报口径：', '系统口径：', '逐单与核对线索：']) {
    assert.ok(draft.detail.includes(piece), `依据明细应包含「${piece}」`);
  }
  assert.ok(banner.details.dealClues.some((clue) => draft.detail.includes(clue)));
  assert.ok(draft.detail.includes('不自动对齐'));
  assert.equal(draft.dueDate, '2026-12-22');
  assert.equal(draft.visibility, 'team');
  assert.equal(draft.sourceTitle, MANAGER_DRAFT_SOURCE_TITLE);
  assert.equal(draft.sourceDedupeKey, bannerDedupeKey(banner));
  assert.equal(isValidDedupeKey(draft.sourceDedupeKey), true);
  assert.ok(draft.detail.length <= 1000);
});

test('一线异常草稿：漏报 / 连续 0 单 / 高过程低成交名单与去重键，三类总人数为 0 时不出草稿按钮', () => {
  const overview = overviewFixture();
  const swim = overview.managers.find((item) => item.dept === '泳训部');
  const sales = overview.managers.find((item) => item.dept === '会籍部');
  const market = overview.managers.find((item) => item.dept === '市场部');

  assert.equal(alertsTotal(swim), 3 + 3 + 1);
  assert.equal(alertsTotal(sales), 1 + 1 + 1);
  assert.equal(alertsTotal(market), 0);
  assert.equal(alertsTotal({ frontlineAlerts: { missedYesterday: [], zeroDealStreak3d: [], highActivityLowSales: [] } }), 0);

  const draft = buildAlertsDraft(overview.asOfDate, swim);
  assert.equal(draft.kind, 'alerts');
  assert.ok(draft.title.startsWith('一线异常追办｜泳训部·周经理｜2026-12-21'));
  assert.ok(draft.title.length <= 160);
  assert.ok(draft.detail.includes('汇报日期：' + swim.submission.latestReportDate));
  assert.ok(draft.detail.includes('部门：泳训部 ｜ 经理：周经理'));
  assert.ok(draft.detail.includes('一线昨日漏报（3 人）：教练丙、教练丁、教练乙'));
  assert.ok(draft.detail.includes('教练丙（20 天）'));
  assert.ok(draft.detail.includes('教练乙（资源 14 · 电话 36 · 体验 4 · 私教 10 · 月累 0 元）'));
  assert.equal(draft.dueDate, '2026-12-22');
  assert.equal(draft.visibility, 'team');
  assert.equal(draft.sourceDedupeKey, alertsDedupeKey('2026-12-21', '泳训部'));
  assert.equal(isValidDedupeKey(draft.sourceDedupeKey), true);
  // 同一截点同一部门重复生成 → 去重键恒等；不同部门 / 不同截点不同
  assert.equal(buildAlertsDraft(overview.asOfDate, swim).sourceDedupeKey, draft.sourceDedupeKey);
  assert.notEqual(buildAlertsDraft(overview.asOfDate, sales).sourceDedupeKey, draft.sourceDedupeKey);
  assert.notEqual(buildAlertsDraft('2026-12-22', swim).sourceDedupeKey, draft.sourceDedupeKey);
});

test('人工确认前校验与入参组装：必填标题、合法截止日、仅草稿零责任人、可清空截止日', () => {
  assert.equal(validateManagerDraft({ title: '   ', detail: '', dueDate: '', visibility: 'team' }), '请填写草稿标题');
  assert.match(validateManagerDraft({ title: '追办', detail: '', dueDate: '2026-02-30', visibility: 'team' }), /截止日/);
  assert.match(validateManagerDraft({ title: '追办', detail: 'x'.repeat(1001), dueDate: '', visibility: 'team' }), /1000/);
  assert.match(validateManagerDraft({ title: '追办', detail: '', dueDate: '', visibility: 'public' }), /可见范围/);
  assert.equal(validateManagerDraft({ title: '追办', detail: '依据', dueDate: '', visibility: 'team' }), '');
  assert.equal(validateManagerDraft({ title: '追办', detail: '依据', dueDate: '2026-12-22', visibility: 'director_only' }), '');

  const payload = buildManagerDraftCreatePayload({
    title: '  核账追办｜泳训部  ',
    detail: '依据明细',
    dueDate: '2026-12-22',
    visibility: 'director_only',
    sourceDedupeKey: 'mgr-report:banner:target-diff-2026-12'
  });
  assert.deepEqual(payload, {
    title: '核账追办｜泳训部',
    detail: '依据明细',
    assigneeUserIds: [],
    visibility: 'director_only',
    status: 'draft',
    dueDate: '2026-12-22',
    sourceType: 'chat',
    sourceTitle: MANAGER_DRAFT_SOURCE_TITLE,
    sourceDedupeKey: 'mgr-report:banner:target-diff-2026-12'
  });

  const cleared = buildManagerDraftCreatePayload({ title: '追办', detail: '', dueDate: '   ', visibility: 'team', sourceDedupeKey: 'mgr-report:banner:target-diff-2026-12' });
  assert.equal(cleared.dueDate, null);
  assert.equal(cleared.visibility, 'team');
  assert.equal(cleared.assigneeUserIds.length, 0);
  assert.equal(cleared.status, 'draft');

  assert.equal(draftNoticeText(false, '核账追办｜A').includes('未重复创建'), false);
  assert.ok(draftNoticeText(false, '核账追办｜A').includes('待审草稿箱'));
  assert.ok(draftNoticeText(true, '核账追办｜A').includes('未重复创建'));
});

test('页面源码契约：三段式弹窗 / 取消零写入 / 人工确认 / 顶部状态条 / 保留只读警示文案', async () => {
  const page = await readFile(new URL('../web/src/pages/ManagerReportsPage.tsx', import.meta.url), 'utf8');
  for (const testId of [
    'mgr-banner-create-draft', 'mgr-alerts-create-draft', 'mgr-draft-title',
    'mgr-draft-detail', 'mgr-draft-due', 'mgr-draft-visibility', 'mgr-draft-cancel', 'mgr-draft-confirm',
    'mgr-draft-notice', 'mgr-draft-error'
  ]) {
    assert.ok(page.includes(`data-testid="${testId}"`), `缺少 data-testid="${testId}"`);
  }
  assert.ok(page.includes('testId="mgr-draft-modal"'), '模态框须通过 ModalDialog testId="mgr-draft-modal" 暴露');
  assert.ok(page.includes('type="date"'), '截止日须为 type=date');
  assert.ok(page.includes('<ModalDialog'), '必须复用 ModalDialog');
  assert.ok(page.includes('href="/assessment/tasks?focus=drafts"'), '状态条需提供待审草稿箱直达链接');
  assert.ok(page.includes('前往任务盯办审核并下发 ›'), '状态条需包含「前往任务盯办审核并下发 ›」');
  assert.ok(page.includes('取消（零写入）'), '取消按钮文案须为 取消（零写入）');
  assert.ok(page.includes('人工确认入草稿'), '确认按钮文案须为 人工确认入草稿');
  assert.ok(page.includes('alertsTotal(drawer.manager) > 0'), '下方一线异常抽屉仅在三类异常总人数 > 0 时提供生成追办草稿按钮');
  // 现有 E2E 契约：抽屉底部只读警示文案必须原样保留
  assert.ok(page.includes('只读核对说明：本页面不提供“自动对齐 / 自动改目标 / 自动扣分”。差额核清前严禁覆盖任何一方数据。'));
  // 零写入约束：取消按钮只关闭弹窗，不触发任何 API
  assert.ok(page.includes('onClick={closeDraft}'));
  assert.ok(page.includes('tasksApi.create(payload)'));
  const lib = await readFile(new URL('../web/src/lib/manager-report-draft.ts', import.meta.url), 'utf8');
  assert.ok(lib.includes("status: 'draft'"), '入参必须固定 status=draft（仅入待审草稿箱）');
  assert.ok(lib.includes('sourceTitle: MANAGER_DRAFT_SOURCE_TITLE'));
});

test('规格文案常量与后端字符集约束保持一致', () => {
  assert.equal(MANAGER_DRAFT_WARNING, '未点击确认前不会写入任何内容；确认后仅存入任务盯办『待审草稿箱』，不会自动下发或发送消息。');
  assert.equal(MANAGER_DRAFT_SOURCE_TITLE, '经理日报 · 追办草稿');
  assert.ok(MANAGER_DRAFT_WARNING.length > 0);
});
