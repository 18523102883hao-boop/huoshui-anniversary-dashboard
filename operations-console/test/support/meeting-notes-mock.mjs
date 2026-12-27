import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

/**
 * 会议纪要 / 白板配图合成种子（仅本地单测、mock-server 与 E2E 使用；全部为虚构内容，不连接任何线上环境）。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buffer.length; i += 1) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

let cachedBoardPng = null;

/** 生成一张合成白板示意图（640×360 PNG），用于 E2E 真实图片加载与 naturalWidth 校验 */
export function createDemoBoardPng(width = 640, height = 360) {
  if (cachedBoardPng && width === 640 && height === 360) return cachedBoardPng;
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const idx = row + 1 + x * 3;
      let r = 246; let g = 249; let b = 253;
      if (y < 54) { r = 10; g = 88; b = 168; }
      // 顶部标题栏浅色装饰
      if (y >= 16 && y < 38 && x >= 24 && x < 260) { r = 255; g = 255; b = 255; }
      // 四个白板卡片区域
      const cards = [[32, 82, 270, 196], [346, 82, 614, 196], [32, 222, 270, 328], [346, 222, 614, 328]];
      for (let c = 0; c < cards.length; c += 1) {
        const [x1, y1, x2, y2] = cards[c];
        if (x >= x1 && x <= x2 && y >= y1 && y <= y2) {
          const border = x <= x1 + 4 || x >= x2 - 4 || y <= y1 + 4 || y >= y2 - 4;
          r = border ? (c % 2 === 0 ? 10 : 191) : 255;
          g = border ? (c % 2 === 0 ? 88 : 140) : 255;
          b = border ? (c % 2 === 0 ? 168 : 48) : 255;
          if (!border && y >= y1 + 22 && y <= y1 + 40 && x >= x1 + 20 && x <= x2 - 40) { r = 221; g = 235; b = 250; }
          if (!border && y >= y1 + 62 && y <= y1 + 76 && x >= x1 + 20 && x <= x2 - c * 22) { r = 228; g = 233; b = 240; }
          if (!border && y >= y1 + 88 && y <= y1 + 102 && x >= x1 + 20 && x <= x2 - 70) { r = 228; g = 233; b = 240; }
        }
      }
      raw[idx] = r; raw[idx + 1] = g; raw[idx + 2] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
  if (width === 640 && height === 360) cachedBoardPng = png;
  return png;
}

/** 构造一条持久化配图记录（含元数据与 base64 内容） */
export function createDemoAsset(noteId, assetId, altText = '会议白板图') {
  const buffer = createDemoBoardPng();
  return {
    assetId,
    mimeType: 'image/png',
    byteSize: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    altText,
    sortOrder: 0,
    contentBase64: buffer.toString('base64'),
    url: `/assessment/api/tasks/meetings/${noteId}/assets/${assetId}`
  };
}

function baseMeeting(overrides) {
  const versionSeed = JSON.stringify({
    noteId: overrides.noteId,
    title: overrides.title,
    summaryMd: overrides.summaryMd,
    transcriptText: overrides.transcriptText,
    chapters: overrides.chapters,
    quotes: overrides.quotes,
    assets: overrides.assets
  });
  const contentHash = createHash('sha256').update(versionSeed).digest('hex').slice(0, 32);
  return {
    noteId: '',
    source: 'getnote',
    title: '',
    noteUrl: '',
    noteType: 'meeting',
    recordedAt: '2026-12-22T02:00:00.000Z',
    durationSeconds: 1500,
    durationText: '约 25 分钟',
    participantsText: '约 3 人',
    contentTypeText: '工作会议',
    recordingInfo: {
      recordedAtText: '2026-12-22 10:00:00 ～ 2026-12-22 10:25:00',
      durationText: '约 25 分钟',
      participantsText: '约 3 人',
      contentTypeText: '工作会议'
    },
    summaryMd: '',
    transcriptText: '',
    chapters: [],
    quotes: [],
    triageStatus: 'auto_team',
    triageReason: '常规业务线索（仅提示，不代表可公开）：命中 28 度主体与常规业务关键词（泳池、营销、闭馆、开馆、会籍），默认仅总监可见',
    // 默认仅总监可见；仅 fixture 中显式覆盖为已由总监人工确认公开（team + 锁定）
    visibility: 'director_only',
    visibilityLockedByDirector: false,
    visibilityLockedAt: null,
    contentHash,
    sourceUpdatedAt: '2026-12-22T02:30:00.000Z',
    createdAt: '2026-12-22T02:30:00.000Z',
    updatedAt: '2026-12-22T02:30:00.000Z',
    assets: [],
    ...overrides
  };
}

/** 默认合成会议种子：1 场已由总监人工确认公开的常规会议 + 1 场默认仅总监可见待审常规会议 + 1 场待审敏感会议 */
export function buildDefaultMeetingSeed() {
  const assetRegular1 = createDemoAsset('gn_demo_weekly_01', 'asset_demo_weekly_01');
  const assetRegular2 = createDemoAsset('gm_demo_regular_02', 'asset_demo_regular_02');
  const assetSensitive = createDemoAsset('gm_demo_sensitive_03', 'asset_demo_sensitive_03');
  const meetings = [
    baseMeeting({
      noteId: 'gn_demo_weekly_01',
      title: '周一馆务例会 · 泳训与会籍协同',
      noteUrl: 'https://www.biji.com/note/gn_demo_weekly_01',
      recordedAt: '2026-12-22T02:00:00.000Z',
      durationSeconds: 1500,
      durationText: '约 25 分钟',
      summaryMd: `### 📑 智能总结

#### 录音信息
- **录音时间**：2026-12-22 10:00:00 ～ 2026-12-22 10:25:00
- **时长**：约 25 分钟
- **参与人数**：约 3 人
- **内容类型**：工作会议

![会议白板图](/assessment/api/tasks/meetings/gn_demo_weekly_01/assets/asset_demo_weekly_01)

#### 录音总结

本次馆务例会围绕闭馆期营销安排、会籍续费与泳训排班展开，明确各岗位交付节点。

**闭馆期营销安排**
* **线上发声**：闭馆改造期间持续在抖音、小红书、视频号发布改造进展。
* **开馆活动**：设计体验课引流与办卡优惠组合，提升开馆转化。

**会籍与泳训协同**
* **续费回访**：会籍部梳理 12 月到期学员续费名单并补齐回访话术。
* **排班保障**：泳训部提前锁定周末高峰时段教练排班与泳道分配。

### 📅 章节概要

[00:00:00](https://getnotes.seek:0) **闭馆期营销安排**

明确闭馆期线上发声节奏与开馆活动设计。

[00:08:30](https://getnotes.seek:510) **会籍续费与泳训排班协同**

确认续费回访名单与周末教练排班。

### ✨ 金句精选

- “闭馆期营销排班确认，前台与泳池巡检已安排（合成）。” (执行策略)
- “一个引流活动和一个转化活动组合推进（合成示例）。” (方法技巧)`,
      transcriptText: '🟢 说话人1 [00:00:00]\n本次馆务例会先同步闭馆期营销安排，再确认会籍续费名单与泳训排班。\n🟢 说话人2 [00:05:10]\n闭馆期间抖音、小红书、视频号都要持续更新改造进度。\n🟢 说话人1 [00:12:30]\n开馆活动用体验课引流，叠加办卡优惠完成转化。',
      chapters: [
        { startMs: 0, timeText: '00:00:00', title: '闭馆期营销安排' },
        { startMs: 510000, timeText: '00:08:30', title: '会籍续费与泳训排班协同' }
      ],
      quotes: [
        { text: '闭馆期营销排班确认，前台与泳池巡检已安排（合成）。', tag: '执行策略' },
        { text: '一个引流活动和一个转化活动组合推进（合成示例）。', tag: '方法技巧' }
      ],
      // 模拟旧版本已由总监人工确认公开（锁定）的会议；新同步会议默认 director_only
      visibility: 'team',
      visibilityLockedByDirector: true,
      visibilityLockedAt: '2026-12-22T02:40:00.000Z',
      assets: [assetRegular1]
    }),
    baseMeeting({
      noteId: 'gm_demo_regular_02',
      title: '闭馆期新媒体运营与体测小程序复盘',
      noteUrl: 'https://www.biji.com/note/gm_demo_regular_02',
      recordedAt: '2026-12-24T03:00:00.000Z',
      durationSeconds: 860,
      durationText: '约 14 分钟 20 秒',
      summaryMd: `### 📑 智能总结

#### 录音信息
- **录音时间**：2026-12-24 11:00:00 ～ 2026-12-24 11:14:20
- **时长**：约 14 分钟 20 秒
- **参与人数**：约 2 人
- **内容类型**：工作会议

![会议白板图](/assessment/api/tasks/meetings/gm_demo_regular_02/assets/asset_demo_regular_02)

#### 录音总结

围绕新媒体运营节奏、体测小程序体验优化与门店业绩复盘展开讨论。

**新媒体运营**
* **发布节奏**：保持每周固定频次更新抖音与视频号。
* **内容复盘**：按获客线索数量复盘内容效果。

**体测小程序**
* **体验优化**：简化教练端录入流程，提升体测效率。

**安全校验**：<img src=x onerror="window.__xss=1"> [不可点击](javascript:alert(1))

### 📅 章节概要

[00:00:00](https://getnotes.seek:0) **新媒体运营节奏**

确认抖音与视频号固定发布频次。

### ✨ 金句精选

- “新媒体排期按周跟进线索复盘（合成示例）。” (执行策略)`,
      transcriptText: '🟢 说话人1 [00:00:00]\n今天复盘新媒体运营节奏与体测小程序体验优化，并确认门店业绩目标。\n🟢 说话人2 [00:06:20]\n视频号直播可以常态化，先把每周发布排班定下来。',
      chapters: [{ startMs: 0, timeText: '00:00:00', title: '新媒体运营节奏' }],
      quotes: [{ text: '新媒体排期按周跟进线索复盘（合成示例）。', tag: '执行策略' }],
      assets: [assetRegular2]
    }),
    baseMeeting({
      noteId: 'gm_demo_sensitive_03',
      title: '组织架构调整与薪酬方案内部讨论',
      noteUrl: 'https://www.biji.com/note/gm_demo_sensitive_03',
      recordedAt: '2026-12-25T06:00:00.000Z',
      durationSeconds: 1100,
      durationText: '约 18 分钟',
      summaryMd: `### 📑 智能总结

#### 录音信息
- **录音时间**：2026-12-25 14:00:00 ～ 2026-12-25 14:18:20
- **时长**：约 18 分钟
- **参与人数**：约 2 人
- **内容类型**：工作会议

![会议白板图](/assessment/api/tasks/meetings/gm_demo_sensitive_03/assets/asset_demo_sensitive_03)

#### 录音总结

本场讨论涉及组织架构调整、岗位调整与薪酬方案，属于内部敏感人事内容，仅总监可见待审。

### 📅 章节概要

[00:00:00](https://getnotes.seek:0) **组织架构与薪酬方案**

仅总监可见的内部人事讨论。

### ✨ 金句精选

- “组织架构调整要先把岗位职责理清楚。” (战略洞见)`,
      transcriptText: '🟢 说话人1 [00:00:00]\n本场讨论组织架构调整、调岗安排与薪酬方案，内容敏感仅总监可见。',
      chapters: [{ startMs: 0, timeText: '00:00:00', title: '组织架构与薪酬方案' }],
      quotes: [{ text: '组织架构调整要先把岗位职责理清楚。', tag: '战略洞见' }],
      triageStatus: 'sensitive',
      triageReason: '分类提示：命中敏感人事/薪酬/架构关键词（组织架构调整、调岗、薪酬），默认仅总监可见待审',
      assets: [assetSensitive]
    })
  ];
  return { meetings };
}

/** 会议纪要 E2E 专用任务种子：初始全部存为草稿（0 条下发），用于验证「无任务下发也可看会议全貌」 */
export function buildMeetingScenarioTasks(nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();
  const hoursAgo = (h) => new Date(nowMs - h * 3600 * 1000).toISOString();
  const draft = (idx, overrides) => ({
    id: `22222222-2222-4222-8222-2222222222${String(idx).padStart(2, '0')}`,
    title: '',
    detail: '',
    assigneeUserId: null,
    assigneeName: '',
    assigneeRole: null,
    visibility: 'team',
    status: 'draft',
    dueDate: null,
    batchKey: null,
    sourceType: 'getnote',
    sourceNoteId: 'gn_demo_weekly_01',
    sourceTitle: '周一馆务例会 · 泳训与会籍协同',
    submitNote: '',
    evidence: '',
    submittedBy: null,
    submittedAt: null,
    reviewNote: '',
    reviewedAt: null,
    closedAt: null,
    createdBy: 'automation_ingester',
    createdAt: hoursAgo(2),
    updatedAt: hoursAgo(2),
    ...overrides
  });
  return [
    draft(1, {
      title: '整理闭馆期抖音与视频号发布排期',
      detail: '按每周固定频次排出闭馆期间的三平台发布计划。',
      assigneeUserId: 'demo_manager',
      assigneeName: '周经理',
      assigneeRole: 'manager',
      dueDate: '2026-12-30'
    }),
    draft(2, {
      title: '确认开馆体验课引流活动方案',
      detail: '拆分引流活动与办卡转化活动的执行节点。',
      assigneeUserId: 'marketing_ranmengting',
      assigneeName: '冉梦婷',
      assigneeRole: 'marketing',
      dueDate: '2026-12-31'
    }),
    draft(3, {
      title: '补齐 12 月到期学员续费回访名单',
      detail: '会籍部按到期日筛选高意向续费名单并补齐回访话术。',
      assigneeUserId: 'demo_manager',
      assigneeName: '周经理',
      assigneeRole: 'manager',
      dueDate: '2026-12-29'
    }),
    draft(4, {
      title: '仅总监跟进的年度预算内部测算草稿',
      detail: '仅总监可见的私密草稿，经理与市场部均不可见。',
      assigneeUserId: 'demo_admin',
      assigneeName: '杨馆长',
      assigneeRole: 'admin',
      visibility: 'director_only',
      dueDate: null,
      sourceNoteId: 'gn_demo_weekly_01'
    })
  ].map((item) => ({ ...item, updatedAt: nowIso }));
}

export { baseMeeting };
