/**
 * 客户 CRM 系统（P0）统一命名与统一工作台导航纯函数：
 * - 经营中枢一级菜单 / 页面标题统一「客户 CRM 系统」；
 * - 企业微信内展示标题「28度客户CRM」（文档标题随路由切换，离开 CRM 自动恢复）；
 * - 统一工作台默认「今日待跟进」，分区「今日待跟进 / 逾期 / 我的客户」，「客户公海」收为内部入口；
 * - 兼容旧深链：?crmTab=today|pool|mine（含 hash 查询串 #/crm-pool?crmTab=pool）继续生效，未知值回落默认「今日待跟进」。
 */
export const CRM_MENU_LABEL = '客户 CRM 系统';
export const CRM_WECOM_TITLE = '28度客户CRM';
export const CRM_POOL_ENTRY_LABEL = '客户公海';
export const CRM_BASE_TITLE = '28° 活水泳训 · 管理中枢';

export type CrmTabKey = 'today' | 'overdue' | 'mine' | 'pool';
export type CrmWorkbenchTabKey = Exclude<CrmTabKey, 'pool'>;

/** 统一工作台三个主分区（按展示顺序）；客户公海不占主分区，仅作内部入口进入 */
export const CRM_WORKBENCH_TABS: ReadonlyArray<{ key: CrmWorkbenchTabKey; label: string }> = [
  { key: 'today', label: '今日待跟进' },
  { key: 'overdue', label: '逾期' },
  { key: 'mine', label: '我的客户' }
];

const CRM_TAB_KEYS: readonly CrmTabKey[] = ['today', 'overdue', 'mine', 'pool'];

/**
 * 解析 CRM 初始分区：
 * - 物理路径查询串优先（/assessment/crm-pool?crmTab=pool）；
 * - 其次兼容 HashRouter 旧深链中的查询串（/assessment/#/crm-pool?crmTab=pool）；
 * - 缺省或未知值一律回落「今日待跟进」，保证默认落地页稳定。
 */
export function resolveCrmTab(search: string = '', hash: string = ''): CrmTabKey {
  let raw = new URLSearchParams(String(search || '')).get('crmTab');
  if (raw === null || raw === '') {
    const hashText = String(hash || '');
    const queryAt = hashText.indexOf('?');
    if (queryAt >= 0) raw = new URLSearchParams(hashText.slice(queryAt + 1)).get('crmTab');
  }
  const normalized = String(raw || '').trim().toLowerCase();
  return CRM_TAB_KEYS.includes(normalized as CrmTabKey) ? (normalized as CrmTabKey) : 'today';
}

/** 逾期原因文案（与服务端 CRM_RECYCLE_REASONS 枚举一致） */
export function overdueReasonLabel(kind?: string | null): string {
  if (kind === 'system_no_first_followup_24h') return '24 小时内未首跟';
  if (kind === 'system_no_followup_7d') return '连续 7 天未跟进';
  return '逾期未跟进';
}

/** 文档标题：CRM 路由展示「28度客户CRM」（企微内标题同步），其他路由保持经营中枢原标题 */
export function documentTitleForRoute(route: string): string {
  const normalized = String(route || '').replace(/\/+$/, '') || '/';
  return normalized === '/crm-pool' ? CRM_WECOM_TITLE : CRM_BASE_TITLE;
}
