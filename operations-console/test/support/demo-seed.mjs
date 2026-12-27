/**
 * 完全合成的演示数据（仅本地开发与 E2E 使用）。
 * 所有手机号均为 138000000xx 形式的虚构号码，不对应任何真实账号；
 * 初始密码即各号码后 6 位，登录后系统会立即写入随机盐哈希。
 */
const LEVELS = ['manatee', 'sea_lion', 'seal', 'dolphin', 'flying_fish', 'marlin', 'shark', 'swim_team'];

const NAMES = [
  '林小满', '陈一诺', '周子涵', '吴思远', '郑可心', '王一帆', '孙嘉禾', '李沐阳',
  '黄豆豆', '张若曦', '刘星宇', '杨安安', '徐嘉言', '何雨泽', '高晨曦', '罗一鸣',
  '谢诗琪', '唐小舟', '邓清越', '曹知远', '彭诗涵', '许安然', '蒋亦辰', '韩乐瑶'
];

const CURRENT_PROJECTS = [
  'fitness.situps_1min', 'fitness.arm_span', 'fitness.shoulder_flexibility', 'fitness.height', 'fitness.weight',
  'fitness.sit_and_reach', 'fitness.standing_long_jump', 'fitness.rope_1min', 'fitness.vital_capacity'
];

function isoDaysAgo(days, hour = 9) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  date.setHours(hour, 0, 0, 0);
  return date.toISOString();
}
function dateDaysAgo(days) {
  return isoDaysAgo(days).slice(0, 10);
}

export function demoSeed() {
  const users = [
    { _id: 'demo_admin', name: '杨馆长', phone: '13800000000', role: 'admin', isAdmin: true },
    { _id: 'demo_coach_a', name: '陈教练', phone: '13800000001', role: 'coach' },
    { _id: 'demo_coach_b', name: '林教练', phone: '13800000002', role: 'coach' },
    { _id: 'demo_coach_c', name: '赵教练', phone: '13800000003', role: 'coach' },
    { _id: 'demo_manager', name: '周经理', phone: '13800000004', role: 'manager' },
    { _id: 'demo_manager_m', name: '钱经理', phone: '13800000005', role: 'manager' },
    { _id: 'demo_marketing', name: '市场部示例', phone: '13800000006', role: 'marketing' },
    { _id: 'demo_marketing_b', name: '市场部同事B', phone: '13800000007', role: 'marketing' },
    { _id: 'demo_parent', name: '家长示例', phone: '13900000000', role: 'parent' }
  ];

  const students = [];
  const coachOf = ['demo_coach_a', 'demo_coach_b', 'demo_coach_c'];
  NAMES.forEach((name, index) => {
    const coachId = coachOf[index % 3];
    const student = {
      _id: `demo_s${String(index + 1).padStart(2, '0')}`,
      name,
      gender: index % 2 === 0 ? '男' : '女',
      age: 6 + (index % 7),
      birthDate: '2018-05-1' + (index % 9),
      level: LEVELS[index % LEVELS.length],
      coachId,
      ...(index === 3 ? { coachIds: [coachOf[0], coachOf[1]] } : {}),
      enrollDate: dateDaysAgo(200 - index * 3),
      phone: `1370000${String(index).padStart(4, '0')}`
    };
    students.push(student);
  });
  // 归档与测试数据：任何列表接口都不应出现它们
  students.push({ _id: 'demo_s_archived', name: '已归档示例', coachId: 'demo_coach_a', level: 'seal', archived: true, age: 9, gender: '男' });
  students.push({ _id: 'demo_s_test', name: '测试学员示例', coachId: 'demo_coach_a', level: 'dolphin', isTestData: true, age: 8, gender: '女' });

  const activeStudentIds = students.filter((student) => !student.archived && !student.isTestData).map((student) => student._id);
  const coachAIds = students.filter((student) => !student.archived && !student.isTestData && (student.coachId === 'demo_coach_a' || (student.coachIds || []).includes('demo_coach_a'))).map((student) => student._id);

  const batches = [
    {
      _id: 'demo_batch_current', id: 'demo_batch_current', name: '十一月全馆体测（现行 9 项）',
      businessDate: dateDaysAgo(2), projectIds: CURRENT_PROJECTS,
      studentIds: activeStudentIds, scope: { type: 'all', coachIds: [] },
      ownerCoachId: 'demo_admin', ownerCoachName: '杨馆长', status: 'active', createdAt: isoDaysAgo(3)
    },
    {
      _id: 'demo_batch_coach', id: 'demo_batch_coach', name: '陈教练班专项补测',
      businessDate: dateDaysAgo(6), projectIds: ['fitness.height', 'fitness.weight', 'fitness.shoulder_flexibility'],
      studentIds: coachAIds, scope: { type: 'coaches', coachIds: ['demo_coach_a'] },
      ownerCoachId: 'demo_coach_a', ownerCoachName: '陈教练', status: 'active', createdAt: isoDaysAgo(7)
    },
    {
      _id: 'demo_batch_legacy', id: 'demo_batch_legacy', name: '早期旧批次（含 50 米跑）',
      businessDate: dateDaysAgo(120), projectIds: ['fitness.run_50m', 'fitness.height', 'fitness.bmi'],
      studentIds: [], scope: { type: 'all', coachIds: [] },
      ownerCoachId: 'demo_admin', ownerCoachName: '杨馆长', status: 'draft', createdAt: isoDaysAgo(121)
    }
  ];

  const entries = [];
  const values = {
    'fitness.situps_1min': () => String(12 + Math.floor(Math.random() * 12)),
    'fitness.arm_span': () => (120 + Math.random() * 20).toFixed(1),
    'fitness.height': () => (118 + Math.random() * 22).toFixed(1),
    'fitness.weight': () => (22 + Math.random() * 12).toFixed(1),
    'fitness.sit_and_reach': () => (2 + Math.random() * 12).toFixed(1),
    'fitness.standing_long_jump': () => (95 + Math.random() * 45).toFixed(1),
    'fitness.rope_1min': () => String(40 + Math.floor(Math.random() * 60)),
    'fitness.vital_capacity': () => String(1200 + Math.floor(Math.random() * 1400))
  };
  const display = { 'fitness.shoulder_flexibility': () => ['优', '中', '差'][Math.floor(Math.random() * 3)] };

  activeStudentIds.forEach((studentId, studentIndex) => {
    // 让前 60% 学员有部分成绩，形成真实的“部分完成”状态
    const ratio = studentIndex < activeStudentIds.length * 0.6 ? 1 : studentIndex % 2 === 0 ? 0.5 : 0;
    const projectCount = Math.round(CURRENT_PROJECTS.length * ratio);
    for (let index = 0; index < projectCount; index += 1) {
      const projectId = CURRENT_PROJECTS[index];
      const id = `demo_e_${studentId}_${projectId}`;
      const measured = projectId === 'fitness.shoulder_flexibility' ? display[projectId]() : values[projectId]();
      entries.push({
        _id: id, id, batchId: 'demo_batch_current', studentId, projectId, attemptNo: 1,
        status: 'measured', rawInput: measured, value: measured, displayValue: measured,
        unit: projectId === 'fitness.shoulder_flexibility' ? null : 'cm',
        measuredBy: 'demo_admin', measuredAt: isoDaysAgo(1, 10 + index), updatedAt: isoDaysAgo(1, 10 + index),
        schemaVersion: 1, isTestData: false, createdBy: 'demo_admin', revision: 1
      });
    }
    if (studentIndex === 1) {
      entries.push({
        _id: `demo_e_${studentId}_fitness.rope_1min`, id: `demo_e_${studentId}_fitness.rope_1min`,
        batchId: 'demo_batch_current', studentId, projectId: 'fitness.rope_1min', attemptNo: 1,
        status: 'unable', rawInput: '', value: null, displayValue: '', unit: null,
        note: '绳具损坏，随后补测', measuredBy: 'demo_coach_a', measuredAt: null,
        updatedAt: isoDaysAgo(1, 11), schemaVersion: 1, isTestData: false, createdBy: 'demo_coach_a', revision: 1
      });
    }
  });

  return { users, students, batches, entries, auth: {} };
}

export const DEMO_ACCOUNTS = Object.freeze({
  admin: { phone: '13800000000', password: '000000', name: '杨馆长' },
  coachA: { phone: '13800000001', password: '000001', name: '陈教练' },
  coachB: { phone: '13800000002', password: '000002', name: '林教练' },
  manager: { phone: '13800000004', password: '000004', name: '周经理' },
  managerMobile: { phone: '13800000005', password: '000005', name: '钱经理' },
  marketing: { phone: '13800000006', password: '000006', name: '市场部示例' },
  marketingB: { phone: '13800000007', password: '000007', name: '市场部同事B' }
});

export const DEMO_PROJECTS = CURRENT_PROJECTS;
