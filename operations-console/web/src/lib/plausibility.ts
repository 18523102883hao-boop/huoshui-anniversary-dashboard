/**
 * 体测数值常见生理区间防呆提醒（与小程序端保持同一口径，仅做温和警示/二次确认，不死拦合法极端值）。
 */

interface PlausibilityRule {
  label: string;
  unit: string;
  min: number;
  max: number;
  highHint?: string;
  lowHint?: string;
}

const RULES: Record<string, PlausibilityRule> = {
  'fitness.height': {
    label: '身高',
    unit: '厘米',
    min: 70,
    max: 220,
    highHint: '请确认是否把肺活量（毫升）误填到了身高栏？'
  },
  'fitness.arm_span': {
    label: '臂展',
    unit: '厘米',
    min: 70,
    max: 230,
    highHint: '请确认是否把其他项目（如肺活量）误填到了臂展栏？'
  },
  'fitness.weight': {
    label: '体重',
    unit: '公斤',
    min: 10,
    max: 150
  },
  'fitness.vital_capacity': {
    label: '肺活量',
    unit: '毫升',
    min: 300,
    max: 8000,
    lowHint: '肺活量单位为毫升（常见 800–4000），请确认是否填成了身高或体重？'
  },
  'fitness.sit_and_reach': {
    label: '坐位体前屈',
    unit: '厘米',
    min: -20,
    max: 45
  },
  'fitness.standing_long_jump': {
    label: '立定跳远',
    unit: '厘米',
    min: 30,
    max: 320
  },
  'fitness.rope_1min': {
    label: '1分钟跳绳',
    unit: '次',
    min: 1,
    max: 350
  },
  'fitness.situp_1min': {
    label: '1分钟仰卧起坐',
    unit: '次',
    min: 1,
    max: 120
  },
  'fitness.plank': {
    label: '平板支撑',
    unit: '秒',
    min: 5,
    max: 1800
  }
};

function parseNumeric(projectId: string, rawScore: string): number | null {
  const text = String(rawScore ?? '').trim();
  if (!text) return null;
  if (projectId === 'fitness.plank') {
    const mmss = /^(\d{1,2})\s*[:：分]\s*(\d{1,2}(?:\.\d+)?)\s*秒?$/.exec(text);
    if (mmss) return Number(mmss[1]) * 60 + Number(mmss[2]);
  }
  const cleaned = text.replace(/(?:厘米|公分|公斤|千克|毫升|次|秒|cm|kg|ml|s)$/i, '').trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const value = Number(cleaned);
  return Number.isFinite(value) ? value : null;
}

export function checkScorePlausibility(
  projectId: string,
  rawScore: string
): { unusual: boolean; message: string } {
  const rule = RULES[String(projectId || '').trim()];
  if (!rule) return { unusual: false, message: '' };
  const value = parseNumeric(projectId, rawScore);
  if (value === null) return { unusual: false, message: '' };
  if (value > rule.max) {
    const extra = rule.highHint ? `，${rule.highHint}` : '，请确认是否填错格或小数点位置有误？';
    return {
      unusual: true,
      message: `${rule.label}填写了 ${value} ${rule.unit}，超出常见范围（${rule.min}–${rule.max} ${rule.unit}）${extra}`
    };
  }
  if (value < rule.min) {
    const extra = rule.lowHint ? `，${rule.lowHint}` : '，请确认是否填错格或单位有误？';
    return {
      unusual: true,
      message: `${rule.label}填写了 ${value} ${rule.unit}，低于常见范围（${rule.min}–${rule.max} ${rule.unit}）${extra}`
    };
  }
  return { unusual: false, message: '' };
}
