/**
 * 学员 8 级泳级中文映射（与小程序 student.model.ts 保持 100% 一致）。
 * 服务端与前端（web/src/lib/levels.ts）共用同一份口径，禁止各自维护。
 */
export const STUDENT_LEVELS = Object.freeze([
  { code: 'manatee', text: '海牛级', aliases: ['L1', 'l1', 'beginner'], bg: 'rgba(56, 189, 248, 0.16)', fg: '#7dd3fc' },
  { code: 'sea_lion', text: '海狮级', aliases: ['L2', 'l2', 'intermediate'], bg: 'rgba(96, 165, 250, 0.18)', fg: '#93c5fd' },
  { code: 'seal', text: '海豹级', aliases: ['L3', 'l3', 'advanced'], bg: 'rgba(167, 139, 250, 0.18)', fg: '#c4b5fd' },
  { code: 'dolphin', text: '海豚级', aliases: ['L4', 'l4', 'elite'], bg: 'rgba(52, 211, 153, 0.16)', fg: '#6ee7b7' },
  { code: 'flying_fish', text: '飞鱼级', aliases: [], bg: 'rgba(251, 191, 36, 0.16)', fg: '#fcd34d' },
  { code: 'marlin', text: '旗鱼级', aliases: [], bg: 'rgba(251, 146, 60, 0.18)', fg: '#fdba74' },
  { code: 'shark', text: '鲨鱼级', aliases: [], bg: 'rgba(251, 113, 133, 0.18)', fg: '#fda4af' },
  { code: 'swim_team', text: '游泳队', aliases: [], bg: 'rgba(34, 211, 238, 0.20)', fg: '#67e8f9' }
]);

export const UNKNOWN_LEVEL = Object.freeze({ code: 'unknown', text: '未分级', bg: 'rgba(148, 179, 214, 0.14)', fg: '#9bb2d4' });

const index = new Map();
for (const level of STUDENT_LEVELS) {
  index.set(level.code, level);
  index.set(level.text, level);
  for (const alias of level.aliases) index.set(String(alias).toLowerCase(), level);
}

/** 把小程序历史存值（含 L1/beginner 等旧值）归一为现行 8 级代码，未知返回空串 */
export function normalizeStudentLevel(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return index.get(raw)?.code || index.get(raw.toLowerCase())?.code || '';
}

/** 泳级中文展示名，未知或空返回“未分级” */
export function studentLevelText(value) {
  return index.get(String(value ?? '').trim())?.text || index.get(String(value ?? '').trim().toLowerCase())?.text || UNKNOWN_LEVEL.text;
}

/** 泳级徽章配色（供服务端下发，前端无需再维护一份色值） */
export function studentLevelStyle(value) {
  const level = index.get(String(value ?? '').trim()) || index.get(String(value ?? '').trim().toLowerCase()) || UNKNOWN_LEVEL;
  return { code: level.code, text: level.text, bg: level.bg, fg: level.fg };
}

/** 下拉筛选选项 */
export function studentLevelOptions() {
  return [{ value: '', label: '全部泳级' }, ...STUDENT_LEVELS.map((level) => ({ value: level.code, label: level.text }))];
}
