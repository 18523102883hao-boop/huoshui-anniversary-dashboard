/** 体测网页 P0 的纯函数：解析、校验、导出，不访问网络。 */
export const COLUMNS = [
  { code: 'student_code', header: '学员匹配码', required: true },
  { code: 'measured_date', header: '测评日期', required: true },
  { code: 'package_code', header: '包代码', required: false },
  { code: 'project_code', header: '项目代码', required: true },
  { code: 'attempt_no', header: '测次序号', required: true },
  { code: 'status', header: '状态', required: true },
  { code: 'value', header: '数值', required: false },
  { code: 'unit', header: '单位', required: false },
  { code: 'student_name', header: '学员姓名', required: false },
  { code: 'guardian_phone', header: '监护人手机号', required: false },
  { code: 'invalid_reason', header: '无效原因', required: false }
];
const HEADER = new Map(COLUMNS.map(column => [column.header, column.code]));
const STATUS = new Set(['有效', '未测', '无法完成', '无效重测', '已停止']);
const UNITS = new Set(['秒', '米', '厘米', '公斤', '次', '毫升', 'BMI']);
const SHOULDER = 'fitness.shoulder_flexibility';
const SHOULDER_VALUES = new Set(['优', '中', '差']);

export function normalizeCell(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[​-‍﻿]/g, '')
    .replace(/　/g, ' ')
    .trim();
}

export function parseDelimited(text) {
  const source = String(text || '').replace(/\r\n?/g, '\n');
  const lines = source.split('\n').filter(line => line.trim().length > 0);
  if (!lines.length) return { rows: [], warnings: ['没有可解析的内容'] };
  const delimiter = lines[0].includes('\t') ? '\t' : lines[0].includes(';') ? ';' : ',';
  const rows = lines.map(line => parseLine(line, delimiter));
  const header = rows[0].map(normalizeCell);
  const codes = header.map(value => HEADER.get(value) || null);
  const warnings = [];
  const unknown = header.filter((value, index) => value && !codes[index]);
  if (unknown.length) warnings.push(`存在未知列：${unknown.join('、')}（会被忽略）`);
  for (const code of COLUMNS.filter(column => column.required).map(column => column.code)) {
    if (!codes.includes(code)) warnings.push(`缺少必需列：${COLUMNS.find(column => column.code === code).header}`);
  }
  const dataRows = rows.slice(1).map((cells, index) => {
    const raw = {};
    codes.forEach((code, position) => { if (code && raw[code] === undefined) raw[code] = normalizeCell(cells[position]); });
    return { rowNo: index + 2, ...raw };
  });
  return { rows: dataRows, warnings, delimiter };
}

function parseLine(line, delimiter) {
  const cells = []; let current = ''; let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { current += '"'; i += 1; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) { cells.push(current); current = ''; }
    else current += char;
  }
  cells.push(current);
  return cells;
}

export function normalizeDate(value) {
  const raw = normalizeCell(value);
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return validDate(raw) ? raw : '';
  if (/^\d{4}\/\d{1,2}\/\d{1,2}$/.test(raw)) {
    const [y, m, d] = raw.split('/').map(Number);
    const key = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return validDate(key) ? key : '';
  }
  if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(raw)) {
    const [m, d, y] = raw.split('/').map(Number);
    const key = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    return validDate(key) ? key : '';
  }
  if (/^(?:202[0-9]|203[0-5])年\d{1,2}月\d{1,2}日$/.test(raw)) {
    const match = raw.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日$/);
    const key = `${match[1]}-${String(match[2]).padStart(2, '0')}-${String(match[3]).padStart(2, '0')}`;
    return validDate(key) ? key : '';
  }
  if (/^\d{5}$/.test(raw)) {
    const serial = Number(raw);
    if (serial > 20000 && serial < 80000) {
      const date = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
      return date.toISOString().slice(0, 10);
    }
  }
  return '';
}

function validDate(value) {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function emptyRow() {
  return Object.fromEntries(COLUMNS.map(column => [column.code, '']));
}

export function validateRows(rows, { today = new Date().toISOString().slice(0, 10), allowFuture = false } = {}) {
  const seen = new Map();
  return rows.map((input, index) => {
    const row = { ...emptyRow(), ...input };
    const errors = [];
    const warnings = [];
    const code = normalizeCell(row.student_code);
    const project = normalizeCell(row.project_code);
    const status = normalizeCell(row.status);
    const date = normalizeDate(row.measured_date);
    row.student_code = code;
    row.measured_date = date || normalizeCell(row.measured_date);
    row.project_code = project;
    row.status = status;
    row.attempt_no = normalizeCell(row.attempt_no);
    row.value = normalizeCell(row.value);
    row.unit = normalizeCell(row.unit);
    if (!code) errors.push({ field: 'student_code', message: '缺少学员匹配码' });
    if (!date) errors.push({ field: 'measured_date', message: '测评日期无效，请用 2026-11-21' });
    else if (!allowFuture && date > today) warnings.push({ field: 'measured_date', message: '测评日期在未来，请核对' });
    if (!project) errors.push({ field: 'project_code', message: '缺少项目代码' });
    if (!status) errors.push({ field: 'status', message: '缺少状态' });
    else if (!STATUS.has(status)) errors.push({ field: 'status', message: '状态只能是有效/未测/无法完成/无效重测/已停止' });
    const attempt = Number(row.attempt_no);
    if (!Number.isInteger(attempt) || attempt < 1 || attempt > 50) errors.push({ field: 'attempt_no', message: '测次序号必须是 1–50 的整数' });
    if (status === '有效') {
      if (!row.value) errors.push({ field: 'value', message: '有效记录缺少数值' });
      if (project === SHOULDER) {
        if (row.value && !SHOULDER_VALUES.has(row.value)) errors.push({ field: 'value', message: '肩柔度只能填 优/中/差' });
        if (row.unit) errors.push({ field: 'unit', message: '肩柔度档位不需要单位' });
      } else {
        if (!row.unit) errors.push({ field: 'unit', message: '有效记录缺少单位' });
        else if (!UNITS.has(row.unit)) errors.push({ field: 'unit', message: '单位不在白名单' });
        if (row.unit === '秒' && row.value && !/^\d+(?::\d{1,2})?$/.test(row.value)) warnings.push({ field: 'value', message: '秒值建议用 12.3 或 1:30 格式' });
      }
    } else if (['无法完成', '无效重测', '已停止'].includes(status) && !normalizeCell(row.invalid_reason)) {
      warnings.push({ field: 'invalid_reason', message: '建议填写无效原因' });
    }
    if (code && date && project && Number.isInteger(attempt)) {
      const key = `${code}\u0000${date}\u0000${project}\u0000${attempt}`;
      if (seen.has(key)) errors.push({ field: 'attempt_no', message: `与第 ${seen.get(key)} 行重复：同一学员/日期/项目/测次` });
      else seen.set(key, index + 2);
    }
    return { ...row, rowNo: index + 2, errors, warnings, statusText: errors.length ? '错误' : (status === '有效' ? '已填写' : '已说明') };
  });
}

export function summarize(validated) {
  const total = validated.length;
  const errors = validated.filter(row => row.errors.length).length;
  const complete = validated.filter(row => !row.errors.length && row.status === '有效').length;
  const explained = validated.filter(row => !row.errors.length && row.status !== '有效').length;
  const pending = validated.filter(row => !row.errors.length && !row.status).length;
  return { total, complete, explained, errors, pending };
}

export function toCsv(rows) {
  const header = COLUMNS.map(column => column.header);
  const lines = [header.map(csvCell).join(',')];
  for (const row of rows) lines.push(COLUMNS.map(column => csvCell(row[column.code])).join(','));
  return lines.join('\n') + '\n';
}

function csvCell(value) {
  const text = String(value ?? '');
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function templateCsv() { return COLUMNS.map(column => column.header).join(',') + '\n'; }
