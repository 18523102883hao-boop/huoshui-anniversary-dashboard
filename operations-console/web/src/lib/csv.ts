import type { BatchDetail, ProjectMeta } from './types';

/** CSV 工具：模板生成、解析预检、成绩导出、小程序分卷导出（全部本地完成，零外部依赖） */

const UNIT_LABELS: Record<string, string> = { s: '秒', cm: '厘米', kg: '公斤', count: '次', ml: '毫升', bmi: 'BMI' };

function unitLabel(project: ProjectMeta): string {
  if (project.unitLabel) return project.unitLabel;
  return project.unit ? UNIT_LABELS[project.unit] || project.unit : '';
}

export function csvCell(value: unknown): string {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function toCsv(rows: unknown[][]): string {
  return `﻿${rows.map((row) => row.map(csvCell).join(',')).join('\r\n')}`;
}

export function downloadText(filename: string, content: string, mime = 'text/csv;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function heading(project: ProjectMeta): string {
  if (project.inputFormat === 'choice') return `${project.name}（优/中/差）`;
  const unit = unitLabel(project);
  return unit ? `${project.name}（${unit}）` : project.name;
}

export interface TemplateStudent {
  id: string;
  name: string;
  coachName?: string;
  levelText?: string;
  birthDate?: string;
  age?: number | null;
}

const BIRTH_DATE_TEMPLATE_HEADER = '出生日期（如2018-05-01）';
const AGE_TEMPLATE_HEADER = '年龄（岁）';
const BIRTH_DATE_HEADER_ALIASES = new Set([BIRTH_DATE_TEMPLATE_HEADER, '出生日期', '生日']);
const AGE_HEADER_ALIASES = new Set([AGE_TEMPLATE_HEADER, '年龄']);

/** 带名单模板：包含当前登录人有权访问的学员、已有出生日期/年龄（缺失留白）与当前批次有效项目 */
export function buildTemplateCsv(batchId: string, projects: ProjectMeta[], students: TemplateStudent[]): string {
  const rows: unknown[][] = [
    ['学员姓名', BIRTH_DATE_TEMPLATE_HEADER, AGE_TEMPLATE_HEADER, '批次编号', ...projects.map(heading)],
    ...students.map((student) => [
      student.name,
      student.birthDate || '',
      student.age != null && Number.isFinite(Number(student.age)) ? String(student.age) : '',
      batchId,
      ...projects.map(() => '')
    ])
  ];
  return toCsv(rows);
}

export interface ParsedRow { row: number; studentId: string; projectId: string; score: string }
export interface ParsedProfileUpdate {
  row: number;
  studentId: string;
  studentName: string;
  birthDate?: string;
  age?: number;
  summary: string;
}
export interface ParseResult {
  entries: ParsedRow[];
  profileUpdates: ParsedProfileUpdate[];
  errors: { row: number; message: string }[];
  conflicts: { row: number; name: string; candidates: TemplateStudent[]; summary: string }[];
  blankSkipped: number;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function validateCalendarDate(year: number, month: number, day: number): string | null {
  const maxYear = new Date().getUTCFullYear() + 1;
  if (year < 1920 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) return null;
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** 宽容解析多种出生日期写法（YYYY-MM-DD / YYYY/M/D / YYYY.M.D / YYYY年M月D日 / YYYYMMDD / Excel 日期数字） */
export function parseFlexibleBirthDate(raw: string): { value?: string; error?: string } {
  const text = String(raw || '').trim();
  if (!text) return {};
  const sepMatch = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/.exec(text);
  if (sepMatch) {
    const formatted = validateCalendarDate(Number(sepMatch[1]), Number(sepMatch[2]), Number(sepMatch[3]));
    return formatted ? { value: formatted } : { error: `出生日期「${text}」不是有效日期，请检查年月日` };
  }
  const compactMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
  if (compactMatch) {
    const formatted = validateCalendarDate(Number(compactMatch[1]), Number(compactMatch[2]), Number(compactMatch[3]));
    return formatted ? { value: formatted } : { error: `出生日期「${text}」不是有效日期，请检查年月日` };
  }
  if (/^\d{4,5}$/.test(text)) {
    const serial = Number(text);
    if (serial >= 7306 && serial <= 55000) {
      const epoch = Date.UTC(1899, 11, 30) + serial * 86400000;
      const date = new Date(epoch);
      const formatted = validateCalendarDate(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
      if (formatted) return { value: formatted };
    }
  }
  return { error: `出生日期「${text}」格式无法识别，请填写如 2018-05-01` };
}

/** 解析整数年龄（支持如 8、8岁、8周岁） */
export function parseFlexibleAge(raw: string): { value?: number; error?: string } {
  const text = String(raw || '').trim().replace(/(?:周岁|岁)$/u, '').trim();
  if (!text) return {};
  if (!/^\d+$/.test(text)) return { error: `年龄「${raw}」须为整数，例如 8` };
  const value = Number(text);
  if (!Number.isInteger(value) || value < 2 || value > 95) {
    return { error: `年龄「${raw}」须在 2–95 岁之间` };
  }
  return { value };
}

function splitLine(line: string, separator: string): string[] {
  const cells: string[] = [];
  let value = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { value += '"'; index += 1; }
      else quoted = !quoted;
    } else if (!quoted && char === separator) { cells.push(value.trim()); value = ''; }
    else value += char;
  }
  if (quoted) throw new Error('引号不完整，请使用下载的模板重新填写');
  return [...cells, value.trim()];
}

/** 在当前批次可见名单中精确匹配，支持可选出生日期/年龄补全，重名时按文件行单独确认。 */
export function parseSheetCsv(
  text: string,
  batchId: string,
  projects: ProjectMeta[],
  students: TemplateStudent[],
  selections: Record<number, string> = {}
): ParseResult {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (!lines[0]?.trim()) throw new Error('文件内容为空，请下载模板后填写');
  const separator = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitLine(lines[0], separator);
  const required = ['学员姓名', ...projects.map(heading)];
  const allowed = new Set([...required, '学员编号', '批次编号', ...BIRTH_DATE_HEADER_ALIASES, ...AGE_HEADER_ALIASES]);
  if (headers.some((header) => !allowed.has(header)) || new Set(headers).size !== headers.length ||
      required.some((header) => !headers.includes(header))) {
    throw new Error('表头与本批次不一致，请下载本批次模板并保留学员姓名和项目列');
  }
  const nameIndex = headers.indexOf('学员姓名');
  const codeIndex = headers.indexOf('学员编号');
  const batchIndex = headers.indexOf('批次编号');
  const birthDateIndex = headers.findIndex((header) => BIRTH_DATE_HEADER_ALIASES.has(header));
  const ageIndex = headers.findIndex((header) => AGE_HEADER_ALIASES.has(header));
  const projectColumns = projects.map((project) => headers.indexOf(heading(project)));
  const roster = new Map(students.map((student) => [student.id, student]));
  const byName = new Map<string, TemplateStudent[]>();
  for (const student of students) {
    const name = student.name.trim();
    const matches = byName.get(name) ?? [];
    matches.push(student);
    byName.set(name, matches);
  }
  const result: ParseResult = { entries: [], profileUpdates: [], errors: [], conflicts: [], blankSkipped: 0 };
  const assignedRows = new Map<string, number>();
  for (let index = 1; index < lines.length; index += 1) {
    if (!lines[index].trim()) continue;
    const row = index + 1;
    const fail = (message: string) => result.errors.push({ row, message: `第 ${row} 行 · ${message}` });
    let cells: string[];
    try { cells = splitLine(lines[index], separator); }
    catch (error) { fail((error as Error).message); continue; }
    if (cells.length > headers.length && cells.slice(headers.length).some(Boolean)) { fail('超出模板列数'); continue; }
    const scores = projectColumns.flatMap((column, i) => {
      if (!cells[column]) { result.blankSkipped += 1; return []; }
      return [{ project: projects[i], score: cells[column] }];
    });
    const rawBirthDate = birthDateIndex >= 0 ? (cells[birthDateIndex] || '') : '';
    const rawAge = ageIndex >= 0 ? (cells[ageIndex] || '') : '';
    const parsedBirth = rawBirthDate ? parseFlexibleBirthDate(rawBirthDate) : {};
    const parsedAge = rawAge ? parseFlexibleAge(rawAge) : {};
    if (parsedBirth.error) { fail(parsedBirth.error); continue; }
    if (!parsedBirth.value && parsedAge.error) { fail(parsedAge.error); continue; }

    const hasProfileInput = Boolean(parsedBirth.value || parsedAge.value !== undefined);
    if (!scores.length && !hasProfileInput) continue;

    const name = cells[nameIndex];
    const code = codeIndex >= 0 ? cells[codeIndex] : '';
    const batch = batchIndex >= 0 ? cells[batchIndex] : '';
    if (batch && batch !== batchId) { fail('批次编号不属于当前批次'); continue; }

    const matches = byName.get(name) ?? [];
    let student: TemplateStudent | undefined;
    if (code) {
      student = roster.get(code) ?? (code.startsWith('ID-') ? roster.get(code.slice(3)) : undefined);
      if (!student || student.name.trim() !== name) { fail('姓名与学员编号不匹配，或学员不在本批次可见名单中'); continue; }
    } else if (matches.length === 1) {
      student = matches[0];
    } else if (matches.length > 1) {
      student = matches.find((candidate) => candidate.id === selections[row]);
      if (!student) {
        // 如果这行没有新成绩，且预填的出生日期/年龄跟所有同名候选都一致，无需打扰教练重名确认
        const anyRealProfileChange = matches.some((candidate) => {
          const existingBirth = String(candidate.birthDate || '').trim();
          const existingAge = candidate.age != null ? Number(candidate.age) : null;
          if (parsedBirth.value && parsedBirth.value !== existingBirth) return true;
          if (!parsedBirth.value && parsedAge.value !== undefined && !existingBirth && parsedAge.value !== existingAge) return true;
          return false;
        });
        if (!scores.length && !anyRealProfileChange) continue;
        const parts = scores.map(({ project, score }) => `${project.name} ${score}`);
        if (parsedBirth.value) parts.push(`出生日期 ${parsedBirth.value}`);
        else if (parsedAge.value !== undefined) parts.push(`年龄 ${parsedAge.value} 岁`);
        result.conflicts.push({ row, name, candidates: matches, summary: parts.join('、') });
        continue;
      }
    } else {
      fail(name ? `本批次可见名单中找不到「${name}」，请核对姓名和批次` : '请填写学员姓名');
      continue;
    }

    // 计算当前学员真正需要写入的资料补全（空白绝不覆盖，与现有值一致时自动忽略）
    const existingBirth = String(student.birthDate || '').trim();
    const existingAge = student.age != null ? Number(student.age) : null;
    let profileUpdate: ParsedProfileUpdate | null = null;
    if (parsedBirth.value && parsedBirth.value !== existingBirth) {
      profileUpdate = {
        row,
        studentId: student.id,
        studentName: student.name,
        birthDate: parsedBirth.value,
        summary: `出生日期 ${parsedBirth.value}`
      };
    } else if (!parsedBirth.value && parsedAge.value !== undefined && !existingBirth && parsedAge.value !== existingAge) {
      profileUpdate = {
        row,
        studentId: student.id,
        studentName: student.name,
        age: parsedAge.value,
        summary: `年龄 ${parsedAge.value} 岁`
      };
    }

    if (!scores.length && !profileUpdate) continue;

    const firstRow = assignedRows.get(student.id);
    if (firstRow !== undefined) { fail(`与第 ${firstRow} 行对应同一学员，请合并成绩或重新选择`); continue; }
    assignedRows.set(student.id, row);
    if (profileUpdate) result.profileUpdates.push(profileUpdate);
    for (const { project, score } of scores) {
      result.entries.push({ row, studentId: student.id, projectId: project.code, score });
    }
  }
  return result;
}

/** 导出成绩：基于服务端已切片的 latestEntries（教练只会拿到本人名下学员） */
export function buildScoreCsv(detail: BatchDetail): string {
  const nameOf = new Map(detail.stats.students.map((student) => [student.studentId, student.studentName]));
  const rows: unknown[][] = [['学员姓名', '项目', '成绩', '单位', '状态', '录入时间']];
  for (const entry of detail.stats.latestEntries) {
    rows.push([
      nameOf.get(entry.studentId) || '',
      entry.projectName,
      entry.status === 'measured' ? entry.displayValue : '',
      entry.unitLabel,
      entry.status === 'measured' ? '已测' : entry.status === 'unable' ? '无法完成' : '本次不测',
      entry.updatedAt
    ]);
  }
  return toCsv(rows);
}

/** 小程序测评导入文件：列结构与小程序导入页一致，每 1000 条自动分卷 */
export function buildImportVolumes(detail: BatchDetail, projectMap: Map<string, ProjectMeta>): { name: string; content: string; count: number }[] {
  const IMPORT_HEADER = ['学员匹配码', '测评日期', '包代码', '项目代码', '测次序号', '状态', '数值', '单位', '学员姓名', '监护人手机号', '无效原因'];
  const rows = detail.stats.latestEntries.map((entry) => {
    const project = projectMap.get(entry.projectId);
    return [
      entry.studentId,
      detail.batch.businessDate,
      '',
      entry.projectId,
      entry.attemptNo,
      entry.status === 'measured' ? '有效' : entry.status === 'unable' ? '无法完成' : '未测',
      entry.status === 'measured' ? (entry.value ?? '') : '',
      entry.status === 'measured' && project ? unitLabel(project) : '',
      detail.stats.students.find((student) => student.studentId === entry.studentId)?.studentName || '',
      '',
      entry.note || ''
    ];
  });
  if (!rows.length) return [];
  const volumes: { name: string; content: string; count: number }[] = [];
  for (let index = 0; index < rows.length; index += 1000) {
    const slice = rows.slice(index, index + 1000);
    volumes.push({
      name: `小程序导入_${detail.batch.name}_${volumes.length + 1}.csv`,
      content: toCsv([IMPORT_HEADER, ...slice]),
      count: slice.length
    });
  }
  return volumes;
}

export interface RosterProfileStudent {
  id: string;
  name: string;
  coachName?: string;
  gender?: string;
  birthDate?: string;
  age?: number | null;
}

export interface ParsedRosterProfileRow {
  row: number;
  studentId: string;
  studentName: string;
  birthDate?: string;
  age?: number;
  gender?: 'male' | 'female';
  summary: string;
}

export interface RosterProfileParseResult {
  updates: ParsedRosterProfileRow[];
  errors: { row: number; message: string }[];
  conflicts: { row: number; name: string; candidates: RosterProfileStudent[]; summary: string }[];
  unchangedSkipped: number;
}

const GENDER_HEADER_ALIASES = new Set(['性别（男/女）', '性别']);

function normalizeRosterGender(raw: string): { value?: 'male' | 'female'; error?: string } {
  const text = String(raw || '').trim().toLowerCase();
  if (!text) return {};
  if (['male', 'm', '男', '男生', '1'].includes(text)) return { value: 'male' };
  if (['female', 'f', '女', '女生', '2'].includes(text)) return { value: 'female' };
  return { error: `性别「${raw}」无法识别，请填“男”或“女”` };
}

function canonicalGender(raw?: string): 'male' | 'female' | '' {
  const text = String(raw || '').trim().toLowerCase();
  if (['male', 'm', '男', '男生', '1'].includes(text)) return 'male';
  if (['female', 'f', '女', '女生', '2'].includes(text)) return 'female';
  return '';
}

/** 导出缺生日/资料学员 CSV 模板（已预填学员编号、姓名、归属教练与已有性别/生日） */
export function buildMissingProfileTemplateCsv(students: RosterProfileStudent[]): string {
  const rows: unknown[][] = [
    ['学员编号', '学员姓名', '归属教练', '性别（男/女）', BIRTH_DATE_TEMPLATE_HEADER, AGE_TEMPLATE_HEADER],
    ...students.map((student) => [
      `ID-${student.id}`,
      student.name,
      student.coachName || '',
      canonicalGender(student.gender) === 'male' ? '男' : canonicalGender(student.gender) === 'female' ? '女' : '',
      student.birthDate || '',
      student.age != null && Number.isFinite(Number(student.age)) ? String(student.age) : ''
    ])
  ];
  return toCsv(rows);
}

/** 解析学员名册批量补全 CSV（兼容带学员编号模板，也兼容教务手头“学员姓名+出生日期”花名册） */
export function parseRosterProfileCsv(
  text: string,
  students: RosterProfileStudent[],
  selections: Record<number, string> = {}
): RosterProfileParseResult {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n');
  if (!lines[0]?.trim()) throw new Error('文件内容为空，请先下载模板或准备含“学员姓名”和“出生日期/年龄”的 CSV');
  const separator = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitLine(lines[0], separator);
  const nameIndex = headers.indexOf('学员姓名') >= 0 ? headers.indexOf('学员姓名') : headers.indexOf('姓名');
  const codeIndex = headers.indexOf('学员编号');
  const birthDateIndex = headers.findIndex((header) => BIRTH_DATE_HEADER_ALIASES.has(header));
  const ageIndex = headers.findIndex((header) => AGE_HEADER_ALIASES.has(header));
  const genderIndex = headers.findIndex((header) => GENDER_HEADER_ALIASES.has(header));
  if (nameIndex < 0 && codeIndex < 0) {
    throw new Error('缺少「学员姓名」或「学员编号」列，请核对表头');
  }
  if (birthDateIndex < 0 && ageIndex < 0 && genderIndex < 0) {
    throw new Error('未识别到「出生日期」「年龄」或「性别」列，请使用导出的模板表头');
  }

  const roster = new Map(students.map((student) => [student.id, student]));
  const byName = new Map<string, RosterProfileStudent[]>();
  for (const student of students) {
    const key = student.name.trim();
    const list = byName.get(key) ?? [];
    list.push(student);
    byName.set(key, list);
  }

  const result: RosterProfileParseResult = { updates: [], errors: [], conflicts: [], unchangedSkipped: 0 };
  const assignedRows = new Map<string, number>();

  for (let index = 1; index < lines.length; index += 1) {
    if (!lines[index].trim()) continue;
    const row = index + 1;
    const fail = (message: string) => result.errors.push({ row, message: `第 ${row} 行 · ${message}` });
    let cells: string[];
    try { cells = splitLine(lines[index], separator); }
    catch (error) { fail((error as Error).message); continue; }

    const rawBirth = birthDateIndex >= 0 ? (cells[birthDateIndex] || '') : '';
    const rawAge = ageIndex >= 0 ? (cells[ageIndex] || '') : '';
    const rawGender = genderIndex >= 0 ? (cells[genderIndex] || '') : '';
    if (!rawBirth && !rawAge && !rawGender) { result.unchangedSkipped += 1; continue; }

    const parsedBirth = rawBirth ? parseFlexibleBirthDate(rawBirth) : {};
    const parsedAge = rawAge ? parseFlexibleAge(rawAge) : {};
    const parsedGender = rawGender ? normalizeRosterGender(rawGender) : {};
    if (parsedBirth.error) { fail(parsedBirth.error); continue; }
    if (!parsedBirth.value && parsedAge.error) { fail(parsedAge.error); continue; }
    if (parsedGender.error) { fail(parsedGender.error); continue; }

    const name = nameIndex >= 0 ? (cells[nameIndex] || '').trim() : '';
    const code = codeIndex >= 0 ? (cells[codeIndex] || '').trim() : '';
    let student: RosterProfileStudent | undefined;
    if (code) {
      student = roster.get(code) ?? (code.startsWith('ID-') ? roster.get(code.slice(3)) : undefined);
      if (!student || (name && student.name.trim() !== name)) {
        fail('学员编号与姓名不匹配，或该学员不在当前可见名册中');
        continue;
      }
    } else if (name) {
      const matches = byName.get(name) ?? [];
      if (matches.length === 1) {
        student = matches[0];
      } else if (matches.length > 1) {
        student = matches.find((candidate) => candidate.id === selections[row]);
        if (!student) {
          const parts: string[] = [];
          if (parsedBirth.value) parts.push(`出生日期 ${parsedBirth.value}`);
          else if (parsedAge.value !== undefined) parts.push(`年龄 ${parsedAge.value} 岁`);
          if (parsedGender.value) parts.push(`性别 ${parsedGender.value === 'male' ? '男' : '女'}`);
          result.conflicts.push({ row, name, candidates: matches, summary: parts.join('、') });
          continue;
        }
      } else {
        fail(`当前可见名册中找不到「${name}」，请核对姓名`);
        continue;
      }
    } else {
      fail('请填写学员姓名或学员编号');
      continue;
    }

    const existingBirth = String(student.birthDate || '').trim();
    const existingAge = student.age != null ? Number(student.age) : null;
    const existingGender = canonicalGender(student.gender);

    const nextBirth = parsedBirth.value && parsedBirth.value !== existingBirth ? parsedBirth.value : undefined;
    const nextAge = !parsedBirth.value && parsedAge.value !== undefined && !existingBirth && parsedAge.value !== existingAge
      ? parsedAge.value
      : undefined;
    const nextGender = parsedGender.value && parsedGender.value !== existingGender ? parsedGender.value : undefined;

    if (!nextBirth && nextAge === undefined && !nextGender) {
      result.unchangedSkipped += 1;
      continue;
    }

    const firstRow = assignedRows.get(student.id);
    if (firstRow !== undefined) {
      fail(`与第 ${firstRow} 行对应同一学员，请保留一行`);
      continue;
    }
    assignedRows.set(student.id, row);

    const summaryParts: string[] = [];
    if (nextBirth) summaryParts.push(`出生日期 ${nextBirth}`);
    if (nextAge !== undefined) summaryParts.push(`年龄 ${nextAge} 岁`);
    if (nextGender) summaryParts.push(`性别 ${nextGender === 'male' ? '男' : '女'}`);
    result.updates.push({
      row,
      studentId: student.id,
      studentName: student.name,
      ...(nextBirth ? { birthDate: nextBirth } : {}),
      ...(nextAge !== undefined ? { age: nextAge } : {}),
      ...(nextGender ? { gender: nextGender } : {}),
      summary: summaryParts.join('、')
    });
  }
  return result;
}
