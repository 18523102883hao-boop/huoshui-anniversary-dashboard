import { createHash, randomUUID } from 'node:crypto';
import { StoreError } from '../../src/store-utils.mjs';
import { buildDefaultMeetingSeed } from './meeting-notes-mock.mjs';

export const DEMO_TASK_ASSIGNEES = Object.freeze([
  { userId: 'demo_admin', name: '杨馆长', role: 'admin', active: true, sortOrder: 1 },
  { userId: 'demo_manager', name: '周经理', role: 'manager', active: true, sortOrder: 2 },
  { userId: 'demo_manager_m', name: '钱经理', role: 'manager', active: true, sortOrder: 3 }
]);

function shanghaiToday(nowMs) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(nowMs));
}

function shiftDate(isoDate, deltaDays) {
  const [year, month, day] = isoDate.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return date.toISOString().slice(0, 10);
}

function shanghaiDateOf(isoTimestamp) {
  if (!isoTimestamp) return '';
  return shanghaiToday(Date.parse(isoTimestamp));
}

function hoursAgoIso(nowMs, hours) {
  return new Date(nowMs - hours * 3600 * 1000).toISOString();
}

/** 构造覆盖全流程的合成演示任务数据（含待审会议草稿、待验收、逾期、私密、已完成） */
export function buildDefaultTaskSeed(nowMs = Date.now()) {
  const today = shanghaiToday(nowMs);
  return [
    {
      id: '11111111-1111-4111-8111-111111111101',
      title: '复盘秋季续费转化名单并补齐跟进话术',
      detail: '从 11 月到期学员中筛选高意向续费名单，逐一确认回访话术与优惠档位。',
      assigneeUserId: 'demo_manager',
      assigneeName: '周经理',
      assigneeRole: 'manager',
      visibility: 'team',
      status: 'draft',
      dueDate: shiftDate(today, 2),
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
      createdAt: hoursAgoIso(nowMs, 52),
      updatedAt: hoursAgoIso(nowMs, 52)
    },
    {
      id: '11111111-1111-4111-8111-111111111102',
      title: '梳理双十二体验课排班与教练到岗清单',
      detail: '核对周六日两个高峰时段的教练排班与泳道分配，提前 48 小时锁定。',
      assigneeUserId: 'demo_manager_m',
      assigneeName: '钱经理',
      assigneeRole: 'manager',
      visibility: 'team',
      status: 'draft',
      dueDate: shiftDate(today, 3),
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
      createdAt: hoursAgoIso(nowMs, 5),
      updatedAt: hoursAgoIso(nowMs, 5)
    },
    {
      id: '11111111-1111-4111-8111-111111111103',
      title: '确认净水设备年度维保报价单',
      detail: '外部供应商会议摘录，待判断是否纳入内部跟踪。',
      assigneeUserId: null,
      assigneeName: '',
      assigneeRole: null,
      visibility: 'team',
      status: 'draft',
      dueDate: shiftDate(today, 5),
      batchKey: null,
      sourceType: 'local_whisper',
      sourceNoteId: 'lw_demo_vendor_02',
      sourceTitle: '外部供应商洽谈（待甄别）',
      submitNote: '',
      evidence: '',
      submittedBy: null,
      submittedAt: null,
      reviewNote: '',
      reviewedAt: null,
      closedAt: null,
      createdBy: 'automation_ingester',
      createdAt: hoursAgoIso(nowMs, 3),
      updatedAt: hoursAgoIso(nowMs, 3)
    },
    {
      id: '11111111-1111-4111-8111-111111111104',
      title: '核对物业地库指引牌更换排期',
      detail: '外部物业沟通纪要，如无需盯办可整场丢弃。',
      assigneeUserId: null,
      assigneeName: '',
      assigneeRole: null,
      visibility: 'team',
      status: 'draft',
      dueDate: null,
      batchKey: null,
      sourceType: 'local_whisper',
      sourceNoteId: 'lw_demo_vendor_02',
      sourceTitle: '外部供应商洽谈（待甄别）',
      submitNote: '',
      evidence: '',
      submittedBy: null,
      submittedAt: null,
      reviewNote: '',
      reviewedAt: null,
      closedAt: null,
      createdBy: 'automation_ingester',
      createdAt: hoursAgoIso(nowMs, 3),
      updatedAt: hoursAgoIso(nowMs, 3)
    },
    {
      id: '11111111-1111-4111-8111-111111111105',
      title: '完成 11 月在读学员生日资料核对',
      detail: '确保所有现役班学员出生日期与性别补全，满足国标体测自动算分。',
      assigneeUserId: 'demo_manager',
      assigneeName: '周经理',
      assigneeRole: 'manager',
      visibility: 'team',
      status: 'pending_review',
      dueDate: today,
      batchKey: null,
      sourceType: 'manual',
      sourceNoteId: null,
      sourceTitle: '',
      submitNote: '已完成 24 名在读学员生日与性别核对，并同步更新至学员名册。',
      evidence: '学员名册「缺生日/性别」筛选项当前已清零，核对台账见飞书文档 #2026-11-roster。',
      submittedBy: 'demo_manager',
      submittedAt: hoursAgoIso(nowMs, 2),
      reviewNote: '',
      reviewedAt: null,
      closedAt: null,
      createdBy: 'demo_admin',
      createdAt: hoursAgoIso(nowMs, 48),
      updatedAt: hoursAgoIso(nowMs, 2)
    },
    {
      id: '11111111-1111-4111-8111-111111111106',
      title: '核查周末体验课未到场回访表',
      detail: '对上周未到场的 6 组体验课家庭逐一电话回访并记录改期意愿。',
      assigneeUserId: 'demo_manager',
      assigneeName: '周经理',
      assigneeRole: 'manager',
      visibility: 'team',
      status: 'open',
      dueDate: shiftDate(today, -2),
      batchKey: null,
      sourceType: 'manual',
      sourceNoteId: null,
      sourceTitle: '',
      submitNote: '',
      evidence: '',
      submittedBy: null,
      submittedAt: null,
      reviewNote: '请补充未接通家长的二次回访时间与备注',
      reviewedAt: hoursAgoIso(nowMs, 18),
      closedAt: null,
      createdBy: 'demo_admin',
      createdAt: hoursAgoIso(nowMs, 96),
      updatedAt: hoursAgoIso(nowMs, 18)
    },
    {
      id: '11111111-1111-4111-8111-111111111107',
      title: '更新前台新客接待 SOP 展板',
      detail: '替换冬季恒温泳池水温说明与试课装备清单。',
      assigneeUserId: 'demo_manager_m',
      assigneeName: '钱经理',
      assigneeRole: 'manager',
      visibility: 'team',
      status: 'open',
      dueDate: shiftDate(today, 4),
      batchKey: null,
      sourceType: 'manual',
      sourceNoteId: null,
      sourceTitle: '',
      submitNote: '',
      evidence: '',
      submittedBy: null,
      submittedAt: null,
      reviewNote: '',
      reviewedAt: null,
      closedAt: null,
      createdBy: 'demo_admin',
      createdAt: hoursAgoIso(nowMs, 24),
      updatedAt: hoursAgoIso(nowMs, 24)
    },
    {
      id: '11111111-1111-4111-8111-111111111108',
      title: '评估下季度场馆续租与年度预算方案',
      detail: '仅总监跟进的内部经营财务测算，经理不可见。',
      assigneeUserId: 'demo_admin',
      assigneeName: '杨馆长',
      assigneeRole: 'admin',
      visibility: 'director_only',
      status: 'open',
      dueDate: shiftDate(today, 7),
      batchKey: null,
      sourceType: 'manual',
      sourceNoteId: null,
      sourceTitle: '',
      submitNote: '',
      evidence: '',
      submittedBy: null,
      submittedAt: null,
      reviewNote: '',
      reviewedAt: null,
      closedAt: null,
      createdBy: 'demo_admin',
      createdAt: hoursAgoIso(nowMs, 30),
      updatedAt: hoursAgoIso(nowMs, 30)
    },
    {
      id: '11111111-1111-4111-8111-111111111109',
      title: '汇总 11 月体测优秀学员光荣榜',
      detail: '筛选各泳级综合排名前三学员制作大厅海报。',
      assigneeUserId: 'demo_manager_m',
      assigneeName: '钱经理',
      assigneeRole: 'manager',
      visibility: 'team',
      status: 'done',
      dueDate: shiftDate(today, -1),
      batchKey: null,
      sourceType: 'manual',
      sourceNoteId: null,
      sourceTitle: '',
      submitNote: '光荣榜海报已定稿并张贴于大厅展示墙。',
      evidence: '门店大厅实拍图已发至管理群，原稿归档至共享盘。',
      submittedBy: 'demo_manager_m',
      submittedAt: hoursAgoIso(nowMs, 28),
      reviewNote: '排版清晰，已验收归档',
      reviewedAt: hoursAgoIso(nowMs, 20),
      closedAt: hoursAgoIso(nowMs, 20),
      createdBy: 'demo_admin',
      createdAt: hoursAgoIso(nowMs, 120),
      updatedAt: hoursAgoIso(nowMs, 20)
    }
  ];
}

/**
 * 内存版「任务盯办」上游模拟（100% 镜像 tasks-upstream.sql 的 3 条硬约束、多经理拆单与经理互看硬脱敏，
 * 以及会议纪要 / 白板配图 / 逐字文稿的 SQL 口径：经理端硬性只返回 visibility='team' 的会议，
 * 列表不含 transcriptText 与图片 contentBase64，关联任务统计绝不计入 draft 或 director_only 任务）。
 */
export function createTasksMock({ assignees = DEMO_TASK_ASSIGNEES, tasks = null, meetings = null, now = () => Date.now() } = {}) {
  const assigneeList = assignees.map((item) => ({ ...item }));
  const assigneeMap = new Map(assigneeList.map((item) => [item.userId, item]));
  const rows = (tasks ? tasks.map((item) => ({ ...item })) : buildDefaultTaskSeed(now()));
  const initialRows = rows.map((item) => ({ ...item }));
  const meetingRows = (meetings ? meetings.map((item) => structuredClone(item)) : buildDefaultMeetingSeed().meetings);
  const initialMeetings = structuredClone(meetingRows);

  function assertRowConstraints(row) {
    const title = String(row.title ?? '').trim();
    if (title.length < 1 || title.length > 160) {
      throw new StoreError('INVALID_INPUT', '任务标题须为 1–160 字', 400, 'title');
    }
    if (String(row.detail ?? '').length > 1000) {
      throw new StoreError('INVALID_INPUT', '任务说明不能超过 1000 字', 400, 'detail');
    }
    if (!['team', 'director_only'].includes(row.visibility)) {
      throw new StoreError('INVALID_INPUT', '可见范围仅支持团队公开或仅总监可见', 400, 'visibility');
    }
    // 约束 1：tasks_no_private_for_manager（manager 与 marketing 均不可承接 director_only）
    if (row.visibility === 'director_only' && (row.assigneeRole === 'manager' || row.assigneeRole === 'marketing')) {
      throw new StoreError('CONSTRAINT_VIOLATION', '「仅总监可见」任务不能指派给经理或市场部', 400, 'visibility');
    }
    // 约束 2：tasks_open_requires_assignee
    if ((row.status === 'open' || row.status === 'pending_review') && !row.assigneeUserId) {
      throw new StoreError('CONSTRAINT_VIOLATION', '下发任务必须指定至少一位责任人', 400, 'assigneeUserIds');
    }
    // 约束 3：tasks_pending_review_requires_proof
    if (row.status === 'pending_review') {
      const noteLen = String(row.submitNote ?? '').trim().length;
      const evLen = String(row.evidence ?? '').trim().length;
      if (noteLen < 2 || evLen < 2) {
        throw new StoreError('CONSTRAINT_VIOLATION', '提交完成必须填写成果说明与可核查凭据（各 2–500 字）', 400);
      }
    }
  }

  function resolveAssignee(userId) {
    const found = assigneeMap.get(String(userId));
    if (!found || !found.active) {
      throw new StoreError('INVALID_INPUT', `未知责任人: ${userId}`, 400, 'assigneeUserIds');
    }
    return found;
  }

  function compareDueAndCreated(a, b) {
    if (a.dueDate && b.dueDate && a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
    if (a.dueDate && !b.dueDate) return -1;
    if (!a.dueDate && b.dueDate) return 1;
    return String(b.createdAt).localeCompare(String(a.createdAt));
  }

  async function listForActor(actor) {
    const nowMs = now();
    const today = shanghaiToday(nowMs);
    const cutoff7d = shiftDate(today, -6);

    if (actor?.isAdmin || actor?.role === 'admin') {
      const active = rows.filter((row) => row.status !== 'discarded').map((row) => {
        const isOverdue = row.status === 'open' && Boolean(row.dueDate) && row.dueDate < today;
        const draftAgeHours = row.status === 'draft'
          ? Math.round(((nowMs - Date.parse(row.createdAt)) / 3600000) * 10) / 10
          : null;
        return { ...row, isOverdue, draftAgeHours };
      });
      const rank = (item) => {
        if (item.status === 'pending_review') return 1;
        if (item.status === 'open') return item.isOverdue ? 2 : 3;
        if (item.status === 'draft') return 4;
        if (item.status === 'done') return 5;
        return 6;
      };
      active.sort((a, b) => (rank(a) - rank(b)) || compareDueAndCreated(a, b));
      return {
        role: 'admin',
        today,
        assignees: assigneeList
          .filter((item) => item.active)
          .sort((a, b) => a.sortOrder - b.sortOrder || a.userId.localeCompare(b.userId))
          .map(({ userId, name, role }) => ({ userId, name, role })),
        counts: {
          draft: active.filter((item) => item.status === 'draft').length,
          overdue: active.filter((item) => item.isOverdue).length,
          pendingReview: active.filter((item) => item.status === 'pending_review').length,
          open: active.filter((item) => item.status === 'open').length,
          done7d: active.filter((item) => item.status === 'done' && item.closedAt && shanghaiDateOf(item.closedAt) >= cutoff7d).length,
          staleDraft48h: active.filter((item) => item.status === 'draft' && Date.parse(item.createdAt) <= nowMs - 48 * 3600 * 1000).length
        },
        tasks: active
      };
    }

    if (actor?.role === 'manager' || actor?.isManager === true || (actor?.role === 'marketing' && actor?.tasksViewer === true)) {
      const actorId = String(actor?.taskActorId || actor?.id);
      const known = assigneeMap.get(actorId);
      if (!known || !['manager', 'marketing'].includes(known.role) || !known.active) {
        throw new StoreError('FORBIDDEN', '仅经理账号可调用经理任务视图', 403);
      }
      const visible = rows
        .filter((row) => row.visibility === 'team' && ['open', 'pending_review', 'done'].includes(row.status))
        .map((row) => {
          const isMine = row.assigneeUserId === actorId;
          const isOverdue = isMine && row.status === 'open' && Boolean(row.dueDate) && row.dueDate < today;
          return {
            id: row.id,
            title: row.title,
            detail: row.detail,
            assigneeUserId: row.assigneeUserId,
            assigneeName: row.assigneeName,
            visibility: row.visibility,
            status: row.status,
            dueDate: row.dueDate,
            isMine,
            isOverdue,
            sourceType: row.sourceType,
            sourceNoteId: row.sourceNoteId || null,
            sourceTitle: row.sourceTitle,
            submitNote: isMine ? row.submitNote : '',
            evidence: isMine ? row.evidence : '',
            submittedAt: row.submittedAt,
            reviewNote: isMine ? row.reviewNote : '',
            reviewedAt: row.reviewedAt,
            closedAt: row.closedAt,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt
          };
        });
      const statusRank = (status) => (status === 'open' ? 1 : status === 'pending_review' ? 2 : 3);
      visible.sort((a, b) => (
        (Number(b.isMine) - Number(a.isMine)) ||
        (statusRank(a.status) - statusRank(b.status)) ||
        (Number(b.isOverdue) - Number(a.isOverdue)) ||
        compareDueAndCreated(a, b)
      ));
      return {
        role: 'manager',
        today,
        actorId,
        counts: {
          myOverdue: visible.filter((item) => item.isMine && item.isOverdue).length,
          myOpen: visible.filter((item) => item.isMine && item.status === 'open').length,
          myPendingReview: visible.filter((item) => item.isMine && item.status === 'pending_review').length,
          teamOpen: visible.filter((item) => item.status === 'open').length
        },
        tasks: visible
      };
    }

    throw new StoreError('FORBIDDEN', '当前账号无权访问任务盯办', 403);
  }

  async function mutateDirector(action, payload = {}) {
    const nowIso = new Date(now()).toISOString();
    const act = String(action || '').trim();

    if (act === 'create') {
      const title = String(payload.title ?? '').trim();
      const detail = String(payload.detail ?? '');
      const visibility = String(payload.visibility ?? 'team').trim() || 'team';
      const status = String(payload.status ?? 'open').trim() || 'open';
      if (status !== 'open' && status !== 'draft') {
        throw new StoreError('INVALID_INPUT', '无效的初始状态', 400, 'status');
      }
      const dueDate = payload.dueDate ? String(payload.dueDate).trim() : null;
      const sourceType = String(payload.sourceType ?? 'manual').trim() || 'manual';
      const sourceTitle = String(payload.sourceTitle ?? '');
      const createdBy = String(payload.createdBy ?? 'demo_admin').trim() || 'demo_admin';
      const sourceDedupeKey = payload.sourceDedupeKey ? String(payload.sourceDedupeKey).trim() || null : null;
      const assigneeIds = Array.isArray(payload.assigneeUserIds)
        ? [...new Set(payload.assigneeUserIds.map((v) => String(v).trim()).filter(Boolean))]
        : (payload.assigneeUserId ? [String(payload.assigneeUserId).trim()] : []);

      if (status === 'open' && assigneeIds.length === 0) {
        throw new StoreError('INVALID_INPUT', '下发任务必须指定至少一位责任人', 400, 'assigneeUserIds');
      }
      if (sourceDedupeKey) {
        if (status !== 'draft') throw new StoreError('INVALID_INPUT', '仅草稿支持幂等去重键', 400, 'sourceDedupeKey');
        const existing = rows.find((item) => item.sourceDedupeKey === sourceDedupeKey);
        if (existing) {
          return { ok: true, affectedIds: [existing.id], count: 0, deduped: true, existingStatus: existing.status };
        }
      }

      const toInsert = [];
      if (assigneeIds.length === 0) {
        const draftRow = {
          id: randomUUID(),
          title, detail, assigneeUserId: null, assigneeName: '', assigneeRole: null,
          visibility, status: 'draft', dueDate, batchKey: null,
          sourceType, sourceNoteId: null, sourceTitle,
          ...(sourceDedupeKey ? { sourceDedupeKey } : {}),
          submitNote: '', evidence: '', submittedBy: null, submittedAt: null,
          reviewNote: '', reviewedAt: null, closedAt: null,
          createdBy, createdAt: nowIso, updatedAt: nowIso
        };
        assertRowConstraints(draftRow);
        toInsert.push(draftRow);
      } else {
        const batchKey = assigneeIds.length > 1 ? randomUUID() : null;
        for (const aId of assigneeIds) {
          const assignee = resolveAssignee(aId);
          const item = {
            id: randomUUID(),
            title, detail,
            assigneeUserId: assignee.userId,
            assigneeName: assignee.name,
            assigneeRole: assignee.role,
            visibility, status, dueDate, batchKey,
            sourceType, sourceNoteId: null, sourceTitle,
            submitNote: '', evidence: '', submittedBy: null, submittedAt: null,
            reviewNote: '', reviewedAt: null, closedAt: null,
            createdBy, createdAt: nowIso, updatedAt: nowIso
          };
          assertRowConstraints(item);
          toInsert.push(item);
        }
      }
      rows.push(...toInsert);
      return { ok: true, affectedIds: toInsert.map((item) => item.id), count: toInsert.length };
    }

    if (act === 'update') {
      const idx = rows.findIndex((item) => item.id === payload.id && item.status !== 'discarded');
      if (idx === -1) throw new StoreError('NOT_FOUND', '任务不存在', 404);
      const current = rows[idx];
      const next = { ...current, updatedAt: nowIso };
      if (Object.prototype.hasOwnProperty.call(payload, 'title')) next.title = String(payload.title ?? '').trim();
      if (Object.prototype.hasOwnProperty.call(payload, 'detail')) next.detail = String(payload.detail ?? '');
      if (Object.prototype.hasOwnProperty.call(payload, 'visibility')) next.visibility = String(payload.visibility ?? '').trim() || current.visibility;
      if (Object.prototype.hasOwnProperty.call(payload, 'dueDate')) next.dueDate = payload.dueDate ? String(payload.dueDate).trim() : null;
      if (Object.prototype.hasOwnProperty.call(payload, 'assigneeUserId')) {
        const aId = payload.assigneeUserId ? String(payload.assigneeUserId).trim() : '';
        if (!aId) {
          next.assigneeUserId = null;
          next.assigneeName = '';
          next.assigneeRole = null;
        } else {
          const assignee = resolveAssignee(aId);
          next.assigneeUserId = assignee.userId;
          next.assigneeName = assignee.name;
          next.assigneeRole = assignee.role;
        }
      }
      assertRowConstraints(next);
      rows[idx] = next;
      return { ok: true, affectedIds: [next.id], count: 1 };
    }

    if (act === 'publish') {
      if (Array.isArray(payload.ids)) {
        const updates = [];
        for (const id of payload.ids) {
          const idx = rows.findIndex((item) => item.id === id && item.status === 'draft');
          if (idx === -1) continue;
          const row = rows[idx];
          if (!row.assigneeUserId) {
            throw new StoreError('INVALID_INPUT', `草稿「${row.title}」未指定责任人，无法批量下发`, 400);
          }
          const next = { ...row, status: 'open', updatedAt: nowIso };
          assertRowConstraints(next);
          updates.push({ idx, next });
        }
        for (const { idx, next } of updates) rows[idx] = next;
        return { ok: true, affectedIds: updates.map((u) => u.next.id), count: updates.length };
      }

      const idx = rows.findIndex((item) => item.id === payload.id && item.status === 'draft');
      if (idx === -1) throw new StoreError('NOT_FOUND', '草稿不存在或状态已变更', 404);
      const current = rows[idx];
      let assigneeIds;
      if (Array.isArray(payload.assigneeUserIds)) {
        assigneeIds = [...new Set(payload.assigneeUserIds.map((v) => String(v).trim()).filter(Boolean))];
      } else if (Object.prototype.hasOwnProperty.call(payload, 'assigneeUserId')) {
        const val = String(payload.assigneeUserId ?? '').trim();
        assigneeIds = val ? [val] : [];
      } else if (current.assigneeUserId) {
        assigneeIds = [current.assigneeUserId];
      } else {
        assigneeIds = [];
      }
      if (assigneeIds.length === 0) {
        throw new StoreError('INVALID_INPUT', '下发草稿必须指定至少一位责任人', 400, 'assigneeUserIds');
      }

      const title = Object.prototype.hasOwnProperty.call(payload, 'title') ? String(payload.title ?? '').trim() : current.title;
      const detail = Object.prototype.hasOwnProperty.call(payload, 'detail') ? String(payload.detail ?? '') : current.detail;
      const visibility = Object.prototype.hasOwnProperty.call(payload, 'visibility')
        ? (String(payload.visibility ?? '').trim() || current.visibility)
        : current.visibility;
      const dueDate = Object.prototype.hasOwnProperty.call(payload, 'dueDate')
        ? (payload.dueDate ? String(payload.dueDate).trim() : null)
        : current.dueDate;
      const batchKey = assigneeIds.length > 1 ? randomUUID() : null;

      const resolvedAssignees = assigneeIds.map((id) => resolveAssignee(id));
      const updatedFirst = {
        ...current,
        title, detail, visibility, dueDate,
        assigneeUserId: resolvedAssignees[0].userId,
        assigneeName: resolvedAssignees[0].name,
        assigneeRole: resolvedAssignees[0].role,
        batchKey,
        status: 'open',
        updatedAt: nowIso
      };
      assertRowConstraints(updatedFirst);

      const extras = [];
      for (let i = 1; i < resolvedAssignees.length; i += 1) {
        const assignee = resolvedAssignees[i];
        const extra = {
          id: randomUUID(),
          title, detail,
          assigneeUserId: assignee.userId,
          assigneeName: assignee.name,
          assigneeRole: assignee.role,
          visibility, status: 'open', dueDate, batchKey,
          sourceType: current.sourceType,
          sourceNoteId: current.sourceNoteId,
          sourceTitle: current.sourceTitle,
          submitNote: '', evidence: '', submittedBy: null, submittedAt: null,
          reviewNote: '', reviewedAt: null, closedAt: null,
          createdBy: current.createdBy,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        assertRowConstraints(extra);
        extras.push(extra);
      }
      rows[idx] = updatedFirst;
      rows.push(...extras);
      const affectedIds = [updatedFirst.id, ...extras.map((item) => item.id)];
      return { ok: true, affectedIds, count: affectedIds.length };
    }

    if (act === 'discard_draft') {
      const idx = rows.findIndex((item) => item.id === payload.id && item.status === 'draft');
      if (idx === -1) throw new StoreError('NOT_FOUND', '草稿不存在或状态已变更', 404);
      rows[idx] = { ...rows[idx], status: 'discarded', updatedAt: nowIso };
      return { ok: true, affectedIds: [rows[idx].id], count: 1 };
    }

    if (act === 'discard_meeting') {
      const srcNote = String(payload.sourceNoteId ?? '').trim();
      const srcTitle = String(payload.sourceTitle ?? '').trim();
      if (!srcNote && !srcTitle) {
        throw new StoreError('INVALID_INPUT', '缺少会议来源标识', 400);
      }
      const affectedIds = [];
      for (let i = 0; i < rows.length; i += 1) {
        const item = rows[i];
        if (item.status !== 'draft') continue;
        const matched = srcNote
          ? item.sourceNoteId === srcNote
          : (!item.sourceNoteId && item.sourceTitle === srcTitle);
        if (matched) {
          rows[i] = { ...item, status: 'discarded', updatedAt: nowIso };
          affectedIds.push(item.id);
        }
      }
      return { ok: true, affectedIds, count: affectedIds.length };
    }

    if (act === 'review') {
      const idx = rows.findIndex((item) => item.id === payload.id && item.status === 'pending_review');
      if (idx === -1) throw new StoreError('NOT_FOUND', '任务当前不处于待验收状态', 404);
      const decision = String(payload.decision ?? '').trim();
      const reviewNote = String(payload.reviewNote ?? '').trim();
      if (decision === 'approve') {
        rows[idx] = {
          ...rows[idx],
          status: 'done',
          reviewNote,
          reviewedAt: nowIso,
          closedAt: nowIso,
          updatedAt: nowIso
        };
      } else if (decision === 'reject') {
        if (reviewNote.length < 2 || reviewNote.length > 500) {
          throw new StoreError('INVALID_INPUT', '退回重做必须填写原因（2–500字）', 400, 'reviewNote');
        }
        // 退回重做严格保留原 dueDate 不变
        rows[idx] = {
          ...rows[idx],
          status: 'open',
          reviewNote,
          reviewedAt: nowIso,
          closedAt: null,
          updatedAt: nowIso
        };
      } else {
        throw new StoreError('INVALID_INPUT', '无效的验收操作', 400, 'decision');
      }
      return { ok: true, affectedIds: [rows[idx].id], count: 1 };
    }

    if (act === 'close') {
      const idx = rows.findIndex((item) => item.id === payload.id && ['open', 'pending_review'].includes(item.status));
      if (idx === -1) throw new StoreError('NOT_FOUND', '当前状态不可直接关闭', 404);
      rows[idx] = { ...rows[idx], status: 'done', closedAt: nowIso, updatedAt: nowIso };
      return { ok: true, affectedIds: [rows[idx].id], count: 1 };
    }

    if (act === 'cancel') {
      const idx = rows.findIndex((item) => item.id === payload.id && ['draft', 'open', 'pending_review'].includes(item.status));
      if (idx === -1) throw new StoreError('NOT_FOUND', '任务不可取消', 404);
      rows[idx] = { ...rows[idx], status: 'canceled', closedAt: nowIso, updatedAt: nowIso };
      return { ok: true, affectedIds: [rows[idx].id], count: 1 };
    }

    if (act === 'reopen') {
      const idx = rows.findIndex((item) => item.id === payload.id && ['done', 'canceled'].includes(item.status));
      if (idx === -1) throw new StoreError('NOT_FOUND', '任务不可重新打开', 404);
      const next = { ...rows[idx], status: 'open', closedAt: null, updatedAt: nowIso };
      assertRowConstraints(next);
      rows[idx] = next;
      return { ok: true, affectedIds: [rows[idx].id], count: 1 };
    }

    throw new StoreError('INVALID_INPUT', `不支持的任务操作: ${act}`, 400);
  }

  async function submitManager(taskId, actor, payload = {}) {
    const actorId = String(actor?.taskActorId || actor?.id || '');
    const known = assigneeMap.get(actorId);
    if (!known || !['manager', 'marketing'].includes(known.role) || !known.active) {
      throw new StoreError('FORBIDDEN', '无权操作经理任务', 403);
    }
    const submitNote = String(payload.submitNote ?? '').trim();
    const evidence = String(payload.evidence ?? '').trim();
    if (submitNote.length < 2 || submitNote.length > 500 || evidence.length < 2 || evidence.length > 500) {
      throw new StoreError('INVALID_INPUT', '提交完成必须填写成果说明与可核查凭据（各 2–500 字）', 400);
    }
    const idx = rows.findIndex((item) => (
      item.id === taskId &&
      item.assigneeUserId === actorId &&
      item.visibility === 'team' &&
      item.status === 'open'
    ));
    if (idx === -1) {
      throw new StoreError('FORBIDDEN', '仅可提交指派给自己的进行中公开任务', 403);
    }
    const nowIso = new Date(now()).toISOString();
    const next = {
      ...rows[idx],
      status: 'pending_review',
      submitNote,
      evidence,
      submittedBy: actorId,
      submittedAt: nowIso,
      updatedAt: nowIso
    };
    assertRowConstraints(next);
    rows[idx] = next;
    return { ok: true, id: taskId, status: 'pending_review' };
  }

  /* ------------------------- 会议纪要与白板配图（镜像 SQL 口径） ------------------------- */

  function meetingSort(a, b) {
    const ta = a.recordedAt ? Date.parse(a.recordedAt) : 0;
    const tb = b.recordedAt ? Date.parse(b.recordedAt) : 0;
    if (ta !== tb) return tb - ta;
    const ca = a.createdAt ? Date.parse(a.createdAt) : 0;
    const cb = b.createdAt ? Date.parse(b.createdAt) : 0;
    if (ca !== cb) return cb - ca;
    return String(b.noteId).localeCompare(String(a.noteId));
  }

  function assetMetaList(row) {
    return (row.assets || [])
      .slice()
      .sort((a, b) => (a.sortOrder - b.sortOrder) || String(a.assetId).localeCompare(String(b.assetId)))
      .map((asset) => ({
        assetId: asset.assetId,
        mimeType: asset.mimeType,
        byteSize: asset.byteSize,
        altText: asset.altText,
        sortOrder: asset.sortOrder,
        url: `/assessment/api/tasks/meetings/${row.noteId}/assets/${asset.assetId}`
      }));
  }

  function directorMeetingDto(row) {
    return {
      noteId: row.noteId,
      title: row.title,
      noteUrl: row.noteUrl || '',
      noteType: row.noteType || 'meeting',
      recordedAt: row.recordedAt || null,
      durationSeconds: row.durationSeconds ?? null,
      durationText: row.durationText || '',
      participantsText: row.participantsText || '',
      contentTypeText: row.contentTypeText || '',
      recordingInfo: row.recordingInfo || {},
      summaryMd: row.summaryMd || '',
      transcriptChars: String(row.transcriptText || '').length,
      transcriptAvailable: String(row.transcriptText || '').length > 0,
      chapters: Array.isArray(row.chapters) ? row.chapters : [],
      quotes: Array.isArray(row.quotes) ? row.quotes : [],
      triageStatus: row.triageStatus,
      triageReason: row.triageReason || '',
      visibility: row.visibility,
      version: row.contentHash || row.content_hash || '',
      contentHash: row.contentHash || row.content_hash || '',
      visibilityLockedByDirector: row.visibilityLockedByDirector === true,
      visibilityLockedAt: row.visibilityLockedAt || null,
      sourceUpdatedAt: row.sourceUpdatedAt || null,
      createdAt: row.createdAt || null,
      updatedAt: row.updatedAt || null,
      assets: assetMetaList(row)
    };
  }

  function managerTaskStats(noteId, actorId) {
    const scoped = rows.filter((t) => t.sourceNoteId === noteId && t.visibility === 'team' && ['open', 'pending_review', 'done'].includes(t.status));
    const mine = scoped.filter((t) => t.assigneeUserId === actorId);
    return {
      myOpen: mine.filter((t) => t.status === 'open').length,
      myPendingReview: mine.filter((t) => t.status === 'pending_review').length,
      myDone: mine.filter((t) => t.status === 'done').length,
      teamOpen: scoped.filter((t) => t.status === 'open').length,
      teamTotal: scoped.length
    };
  }

  function managerMeetingDto(row, actorId) {
    return {
      noteId: row.noteId,
      title: row.title,
      noteUrl: row.noteUrl || '',
      noteType: row.noteType || 'meeting',
      recordedAt: row.recordedAt || null,
      durationSeconds: row.durationSeconds ?? null,
      durationText: row.durationText || '',
      participantsText: row.participantsText || '',
      contentTypeText: row.contentTypeText || '',
      recordingInfo: row.recordingInfo || {},
      summaryMd: row.summaryMd || '',
      transcriptChars: String(row.transcriptText || '').length,
      transcriptAvailable: String(row.transcriptText || '').length > 0,
      chapters: Array.isArray(row.chapters) ? row.chapters : [],
      quotes: Array.isArray(row.quotes) ? row.quotes : [],
      visibility: row.visibility,
      sourceUpdatedAt: row.sourceUpdatedAt || null,
      createdAt: row.createdAt || null,
      updatedAt: row.updatedAt || null,
      assets: assetMetaList(row),
      taskStats: managerTaskStats(row.noteId, actorId)
    };
  }

  function assertManagerMeetingActor(actorId) {
    const known = assigneeMap.get(String(actorId));
    if (!known || !['manager', 'marketing'].includes(known.role) || !known.active) {
      throw new StoreError('FORBIDDEN', '仅经理或任务盯办白名单账号可查看会议纪要', 403);
    }
  }

  function findMeeting(noteId) {
    const id = String(noteId ?? '').trim();
    const found = meetingRows.find((row) => row.noteId === id);
    if (!found) throw new StoreError('NOT_FOUND', '会议纪要不存在', 404);
    return found;
  }

  async function directorMeetingsList(filter = 'all') {
    const normalized = String(filter ?? 'all').trim() || 'all';
    if (!['all', 'team', 'director_only'].includes(normalized)) {
      throw new StoreError('INVALID_INPUT', '会议筛选参数无效', 400, 'filter');
    }
    const sorted = meetingRows.slice().sort(meetingSort);
    const counts = {
      all: meetingRows.length,
      team: meetingRows.filter((row) => row.visibility === 'team').length,
      director_only: meetingRows.filter((row) => row.visibility === 'director_only').length
    };
    const visible = normalized === 'all' ? sorted : sorted.filter((row) => row.visibility === normalized);
    return { today: shanghaiToday(now()), counts, meetings: visible.map(directorMeetingDto) };
  }

  async function directorMeetingDetail(noteId) {
    const row = findMeeting(noteId);
    return { ...directorMeetingDto(row), transcriptText: row.transcriptText || '' };
  }

  async function directorMeetingMutate(action, payload = {}) {
    if (String(action || '').trim() !== 'set_visibility') {
      throw new StoreError('INVALID_INPUT', '不支持的会议操作类型', 400, 'action');
    }
    const row = findMeeting(payload.noteId);
    const visibility = String(payload.visibility ?? '').trim();
    if (!['team', 'director_only'].includes(visibility)) {
      throw new StoreError('INVALID_INPUT', '会议可见范围仅支持向经理公开或仅总监可见', 400, 'visibility');
    }
    const versionRaw = payload.version ?? payload.contentHash ?? payload.expectedVersion ?? payload.content_hash;
    const version = typeof versionRaw === 'string' ? versionRaw.trim() : (typeof versionRaw === 'number' ? String(versionRaw) : '');
    const currentVersion = String(row.contentHash || row.content_hash || '');
    if (visibility === 'team') {
      if (!version) {
        throw new StoreError('INVALID_INPUT', '公开会议必须携带当前查看的内容版本，请重新查看并确认', 400, 'version');
      }
      if (!currentVersion || version !== currentVersion) {
        throw new StoreError('CONFLICT', '会议内容已更新为较新版本，请重新查看并确认后再公开', 409, 'version');
      }
    }
    const nowIso = new Date(now()).toISOString();
    row.visibility = visibility;
    row.visibilityLockedByDirector = true;
    row.visibilityLockedAt = nowIso;
    row.updatedAt = nowIso;
    return {
      ok: true, noteId: row.noteId, visibility, visibilityLockedByDirector: true, updatedAt: nowIso,
      version: currentVersion, contentHash: currentVersion
    };
  }

  /** 仅 mock-server 合成场景使用：模拟该会议被同步为新版本 V2（内容变化 → 重置为待审并生成新版本号） */
  async function bumpMeetingContent(noteId, payload = {}) {
    const row = findMeeting(noteId);
    const marker = String(payload.marker || 'R10-V2').slice(0, 40);
    const markerText = `${marker} 新版本内容`;
    const summary = String(row.summaryMd || '');
    row.summaryMd = summary.includes('#### 录音总结\n\n')
      ? summary.replace('#### 录音总结\n\n', `#### 录音总结\n\n${markerText}\n\n`)
      : `${markerText}\n\n${summary}`;
    row.transcriptText = `${marker} 新版本主持稿\n${row.transcriptText || ''}`;
    row.contentHash = createHash('sha256').update(`${row.contentHash || ''}:${marker}:${now()}:${Math.random()}`).digest('hex').slice(0, 32);
    row.visibility = 'director_only';
    row.visibilityLockedByDirector = false;
    row.visibilityLockedAt = null;
    row.updatedAt = new Date(now()).toISOString();
    return { ok: true, noteId: row.noteId, version: row.contentHash, contentHash: row.contentHash, visibility: row.visibility };
  }

  async function directorMeetingAsset(noteId, assetId) {
    const row = findMeeting(noteId);
    const asset = (row.assets || []).find((item) => item.assetId === String(assetId ?? '').trim());
    if (!asset) throw new StoreError('NOT_FOUND', '会议配图不存在', 404);
    return {
      noteId: row.noteId, assetId: asset.assetId, mimeType: asset.mimeType,
      byteSize: asset.byteSize, sha256: asset.sha256, contentBase64: asset.contentBase64
    };
  }

  async function managerMeetingsList(actor, limit = 30) {
    const actorId = String(actor?.taskActorId || actor?.id || '');
    assertManagerMeetingActor(actorId);
    const cap = Math.min(Math.max(Number.isInteger(Number(limit)) ? Number(limit) : 30, 1), 100);
    const teamRows = meetingRows.filter((row) => row.visibility === 'team').sort(meetingSort);
    return {
      today: shanghaiToday(now()),
      actorId,
      counts: { team: teamRows.length },
      meetings: teamRows.slice(0, cap).map((row) => managerMeetingDto(row, actorId))
    };
  }

  async function managerMeetingDetail(noteId, actor) {
    const actorId = String(actor?.taskActorId || actor?.id || '');
    assertManagerMeetingActor(actorId);
    const id = String(noteId ?? '').trim();
    const row = meetingRows.find((item) => item.noteId === id && item.visibility === 'team');
    if (!row) throw new StoreError('NOT_FOUND', '会议纪要不存在或未向经理公开', 404);
    return { ...managerMeetingDto(row, actorId), transcriptText: row.transcriptText || '' };
  }

  async function managerMeetingAsset(noteId, assetId) {
    const id = String(noteId ?? '').trim();
    const row = meetingRows.find((item) => item.noteId === id && item.visibility === 'team');
    const asset = row ? (row.assets || []).find((item) => item.assetId === String(assetId ?? '').trim()) : null;
    if (!row || !asset) throw new StoreError('NOT_FOUND', '会议配图不存在或未公开', 404);
    return {
      noteId: row.noteId, assetId: asset.assetId, mimeType: asset.mimeType,
      byteSize: asset.byteSize, sha256: asset.sha256, contentBase64: asset.contentBase64
    };
  }

  /** 本地隔离预览/E2E：恢复初始任务与会议种子 */
  function reset() {
    rows.length = 0;
    for (const item of initialRows) rows.push({ ...item });
    meetingRows.length = 0;
    for (const item of structuredClone(initialMeetings)) meetingRows.push(item);
    return { ok: true };
  }

  return {
    listForActor,
    mutateDirector,
    submitManager,
    directorMeetingsList,
    directorMeetingDetail,
    directorMeetingMutate,
    directorMeetingAsset,
    managerMeetingsList,
    managerMeetingDetail,
    managerMeetingAsset,
    bumpMeetingContent,
    reset,
    _rows: rows,
    _meetings: meetingRows
  };
}
