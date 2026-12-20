import fitnessCodes from './current-fitness.json' with { type: 'json' };
import projects from './projects.json' with { type: 'json' };

/** 目录只描述“怎么记录”，不携带评分阈值；服务端只信这里的稳定项目码。 */
export const PROJECTS = Object.freeze(projects);
const byCode = new Map(PROJECTS.map((project) => [project.code, Object.freeze(project)]));

export function getProject(code) {
  return byCode.get(String(code || '').trim()) || null;
}

export function requireProject(code) {
  const project = getProject(code);
  if (!project) throw new Error(`未知体测项目：${code || '空'}`);
  return project;
}

/** 当前暂停开展的体测项目：新建批次与录入界面隐藏，历史有成绩的记录仍可读 */
export const HIDDEN_PROJECT_CODES = Object.freeze(new Set([
  'fitness.run_50m',
  'fitness.vertical_jump_reach',
  'fitness.shoulder_rotation_gap',
  'fitness.bmi'
]));

export function isProjectHidden(code) {
  return HIDDEN_PROJECT_CODES.has(String(code || '').trim());
}

export function projectGroups() {
  return [
    { key: 'fitness', label: '基础体能', projects: fitnessCodes.map(requireProject).filter((project) => !isProjectHidden(project.code)) },
    { key: 'swim', label: '游泳专项', projects: PROJECTS.filter((project) => project.category === 'swim' && !isProjectHidden(project.code)) }
  ];
}

export function unitLabel(project) {
  if (!project || project.unit == null) return '';
  return ({ s: '秒', cm: '厘米', kg: '公斤', count: '次', ml: '毫升', bmi: 'BMI' })[project.unit] || project.unit;
}
