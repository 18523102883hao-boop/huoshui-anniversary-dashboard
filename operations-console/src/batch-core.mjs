import { getProject, isProjectHidden, projectGroups } from './projects.mjs';

export const BATCH_STATUSES = Object.freeze(['draft', 'active', 'closed']);
export const MAX_PROJECTS = 30;

/**
 * 过滤批次内需要展示和录入的项目：
 * 已暂停项目（如 50米跑）仅在该批次已存在录入记录时保留，空批次或未录入时自动隐藏。
 */
export function visibleBatchProjectIds(projectIds = [], entries = []) {
  const recorded = new Set((entries || []).map((entry) => entry?.projectId).filter(Boolean));
  return (projectIds || []).filter((code) => !isProjectHidden(code) || recorded.has(code));
}

export function normalizeProjectIds(input) {
  if (!Array.isArray(input)) throw new Error('至少选择一个体测项目');
  const unique = [...new Set(input.map((item) => String(item || '').trim()).filter(Boolean))];
  if (!unique.length) throw new Error('至少选择一个体测项目');
  if (unique.length > MAX_PROJECTS) throw new Error(`一个批次最多选择 ${MAX_PROJECTS} 项`);
  const current = new Set(projectGroups().flatMap(group => group.projects.map(project => project.code)));
  for (const code of unique) if (!current.has(code)) throw new Error(`未知体测项目：${code}`);
  return unique;
}

export function normalizeBusinessDate(value) {
  const text = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new Error('测评日期格式应为 YYYY-MM-DD');
  const date = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) throw new Error('测评日期不合法');
  return text;
}

export function latestEntries(entries) {
  const latest = new Map();
  for (const entry of entries) {
    if (!entry || !entry.studentId || !entry.projectId) continue;
    const key = `${entry.studentId}\u0000${entry.projectId}`;
    const previous = latest.get(key);
    const attempt = Number(entry.attemptNo) || 1;
    const previousAttempt = Number(previous?.attemptNo) || 0;
    const updated = String(entry.updatedAt || '');
    const previousUpdated = String(previous?.updatedAt || '');
    if (!previous || attempt > previousAttempt || (attempt === previousAttempt && updated >= previousUpdated)) latest.set(key, entry);
  }
  return [...latest.values()];
}

export function summarizeStudent(student, projectIds, entryMap) {
  let measuredProjects = 0;
  let explainedProjects = 0;
  let missingWithReason = false;
  let lastMeasuredAt = null;
  for (const projectId of projectIds) {
    const entry = entryMap.get(`${student.id}\u0000${projectId}`);
    if (!entry) continue;
    if (entry.status === 'measured') {
      measuredProjects += 1;
      if (!lastMeasuredAt || String(entry.updatedAt || '') > lastMeasuredAt) lastMeasuredAt = String(entry.updatedAt || '');
    } else if (entry.status === 'unable' || entry.status === 'skipped') {
      explainedProjects += 1;
      if (String(entry.note || '').trim()) missingWithReason = true;
    }
  }
  const totalProjects = projectIds.length;
  const status = measuredProjects === totalProjects && totalProjects > 0
    ? 'complete'
    : measuredProjects > 0
      ? 'partial'
      : explainedProjects > 0
        ? 'explained'
        : 'untested';
  return {
    studentId: student.id,
    studentName: student.name || '',
    coachId: student.coachId || '',
    coachName: student.coachName || '',
    level: student.level || '',
    birthDate: student.birthDate || '',
    age: student.age == null ? null : Number(student.age) || null,
    totalProjects,
    measuredProjects,
    explainedProjects,
    pendingProjects: Math.max(0, totalProjects - measuredProjects - explainedProjects),
    missingWithReason,
    status,
    lastMeasuredAt
  };
}

/**
 * 只统计服务端已落库的条目；不把“打开页面/选中项目”算作已测。
 */
export function buildStats({ studentIds = [], projectIds = [], entries = [], studentsById = new Map(), coachNames = new Map() }) {
  const latest = latestEntries(entries);
  const entryMap = new Map(latest.map((entry) => [`${entry.studentId}\u0000${entry.projectId}`, entry]));
  const students = studentIds.map((id) => {
    const record = studentsById.get(id) || { id, name: '', coachId: '', coachName: '' };
    const name = record.name || '';
    return { ...record, id, name, coachName: record.coachName || coachNames.get(record.coachId) || '' };
  });
  const rows = students.map((student) => summarizeStudent(student, projectIds, entryMap));
  const byStudent = new Map(rows.map((row) => [row.studentId, row]));

  const overview = {
    totalStudents: rows.length,
    tested: rows.filter((row) => row.measuredProjects > 0).length,
    complete: rows.filter((row) => row.status === 'complete').length,
    partial: rows.filter((row) => row.status === 'partial').length,
    untested: rows.filter((row) => row.status === 'untested').length,
    explainedOnly: rows.filter((row) => row.status === 'explained').length,
    missingWithReason: rows.filter((row) => row.missingWithReason).length,
    totalEntries: latest.length
  };

  const byProject = projectIds.map((projectId) => {
    const project = getProject(projectId);
    let measured = 0; let explained = 0;
    for (const row of rows) {
      const entry = entryMap.get(`${row.studentId}\u0000${projectId}`);
      if (entry?.status === 'measured') measured += 1;
      else if (entry?.status === 'unable' || entry?.status === 'skipped') explained += 1;
    }
    return {
      projectId,
      projectName: project?.name || projectId,
      unit: project?.unit || null,
      total: rows.length,
      measured,
      explained,
      pending: Math.max(0, rows.length - measured - explained),
      progress: rows.length ? Math.round((measured / rows.length) * 1000) / 10 : 0
    };
  });

  const coachGroups = new Map();
  for (const row of rows) {
    const key = row.coachId || '';
    const group = coachGroups.get(key) || { coachId: key, coachName: row.coachName || '未分配教练', total: 0, tested: 0, complete: 0, missingWithReason: 0 };
    group.total += 1;
    if (row.measuredProjects > 0) group.tested += 1;
    if (row.status === 'complete') group.complete += 1;
    if (row.missingWithReason) group.missingWithReason += 1;
    coachGroups.set(key, group);
  }

  return {
    overview,
    byProject,
    byCoach: [...coachGroups.values()].sort((a, b) => b.total - a.total || a.coachName.localeCompare(b.coachName, 'zh-CN')),
    students: rows,
    latestEntries: latest
  };
}

export function buildBatchDocument({ id, name, businessDate, projectIds, roster, actor, scopeCoachIds = null, now = new Date().toISOString() }) {
  if (!id) throw new Error('批次编号为空');
  if (!Array.isArray(roster) || roster.length === 0) throw new Error('当前范围内没有可录入的学员');
  return {
    _id: id,
    id,
    name,
    businessDate,
    projectIds: [...projectIds],
    studentIds: roster.map((student) => student.id),
    scope: { type: scopeCoachIds ? 'coaches' : 'all', coachIds: scopeCoachIds || [] },
    ownerCoachId: actor.id,
    ownerCoachName: actor.name,
    status: 'active',
    schemaVersion: 1,
    isTestData: false,
    createdBy: actor.id,
    createdAt: now,
    updatedAt: now,
    revision: 1
  };
}

export function canAccessBatch(actor, batch) {
  if (!actor || !batch) return false;
  return actor.role === 'admin' || batch.ownerCoachId === actor.id;
}
