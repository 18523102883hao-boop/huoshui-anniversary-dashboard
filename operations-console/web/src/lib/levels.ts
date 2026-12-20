import type { LevelStyle } from './types';

/** 与 src/student-levels.mjs 100% 同步的 8 级泳级映射 */
export const STUDENT_LEVELS: LevelStyle[] = [
  { code: 'manatee', text: '海牛级', bg: 'rgba(56, 189, 248, 0.16)', fg: '#7dd3fc' },
  { code: 'sea_lion', text: '海狮级', bg: 'rgba(96, 165, 250, 0.18)', fg: '#93c5fd' },
  { code: 'seal', text: '海豹级', bg: 'rgba(167, 139, 250, 0.18)', fg: '#c4b5fd' },
  { code: 'dolphin', text: '海豚级', bg: 'rgba(52, 211, 153, 0.16)', fg: '#6ee7b7' },
  { code: 'flying_fish', text: '飞鱼级', bg: 'rgba(251, 191, 36, 0.16)', fg: '#fcd34d' },
  { code: 'marlin', text: '旗鱼级', bg: 'rgba(251, 146, 60, 0.18)', fg: '#fdba74' },
  { code: 'shark', text: '鲨鱼级', bg: 'rgba(251, 113, 133, 0.18)', fg: '#fda4af' },
  { code: 'swim_team', text: '游泳队', bg: 'rgba(34, 211, 238, 0.20)', fg: '#67e8f9' }
];

const UNKNOWN: LevelStyle = { code: 'unknown', text: '未分级', bg: 'rgba(148, 179, 214, 0.14)', fg: '#9bb2d4' };
const ALIASES: Record<string, string> = {
  l1: 'manatee', beginner: 'manatee',
  l2: 'sea_lion', intermediate: 'sea_lion',
  l3: 'seal', advanced: 'seal',
  l4: 'dolphin', elite: 'dolphin'
};

export function levelStyle(value?: string | null): LevelStyle {
  const raw = String(value ?? '').trim();
  if (!raw) return UNKNOWN;
  const byCode = STUDENT_LEVELS.find((level) => level.code === raw || level.text === raw);
  if (byCode) return byCode;
  const alias = ALIASES[raw.toLowerCase()];
  if (alias) return STUDENT_LEVELS.find((level) => level.code === alias) ?? UNKNOWN;
  return UNKNOWN;
}

export function levelText(value?: string | null): string {
  return levelStyle(value).text;
}

export const LEVEL_FILTERS = [{ value: '', label: '全部泳级' }, ...STUDENT_LEVELS.map((level) => ({ value: level.code, label: level.text }))];
