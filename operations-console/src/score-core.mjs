import { parseAssessmentAttemptValue } from './shared/input.js';
import { decimalToNumber } from './shared/decimal.js';
import { requireProject, unitLabel } from './projects.mjs';

export const ENTRY_STATUSES = Object.freeze(['measured', 'unable', 'skipped']);

export class ScoreError extends Error {
  constructor(message, field = 'score') { super(message); this.name = 'ScoreError'; this.field = field; }
}

/**
 * 把教练输入的“成绩”转成系统可存的规范值。
 * 教练永远不输入项目码、单位、测次序号；这些来自批次上下文和项目目录。
 */
export function parseScore(projectCode, rawValue) {
  const project = requireProject(projectCode);
  const text = String(rawValue ?? '').trim();
  if (!text) throw new ScoreError('请填写测试成绩');
  const result = parseAssessmentAttemptValue(text, {...project, canonicalUnit:project.unit});
  if (!result.ok) throw new ScoreError(result.message);
  const value = result.value === null ? result.interpretation : decimalToNumber(result.value);
  return {
    value,
    displayValue: formatValue(value, project),
    unit: project.unit,
    inputUnit: project.unit,
    valueType: project.valueType
  };
}

export function parseTime(text) {
  const value = String(text ?? '').trim();
  const match = value.match(/^(\d{1,3}):([0-5]?\d)(?:\.(\d{1,3}))?$/);
  if (!match) return Number(value);
  return Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || '0'}`);
}

function round(value, precision) {
  const factor = 10 ** precision;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function formatValue(value, project) {
  if (project?.inputFormat === 'choice') return String(value);
  const precision = Math.max(0, Number(project?.displayPrecision ?? 1));
  if (project?.inputFormat === 'minutes_seconds') return formatTime(Number(value), precision);
  return String(Number(Number(value).toFixed(precision)));
}

export function formatTime(seconds, precision = 1) {
  if (!Number.isFinite(seconds)) return '';
  if (seconds < 60) return `${round(seconds, Math.max(precision, 1))}秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds - minutes * 60;
  const text = rest.toFixed(Math.max(precision, 1));
  return `${minutes}分${Number(rest) < 10 ? '0' : ''}${text.replace(/\.?0+$/, '')}秒`;
}

export function scoreHint(project) {
  if (!project) return '';
  if (project.inputFormat === 'choice') return `可选：${project.choiceOptions?.join(' / ') || ''}`;
  if (project.inputFormat === 'minutes_seconds') return '可填 45.2 秒，或 1:02.35';
  const unit = unitLabel(project);
  return unit ? `单位：${unit}` : '';
}

export function validateStatus(status, note) {
  const value = String(status || 'measured');
  if (!ENTRY_STATUSES.includes(value)) throw new ScoreError('状态不合法', 'status');
  if ((value === 'unable' || value === 'skipped') && !String(note || '').trim()) {
    throw new ScoreError('无法完成或缺测时必须填写原因', 'note');
  }
  return value;
}
