import { createContext, useContext } from 'react';

export interface OpsUiContextValue {
  active: boolean;
  portalRoot: HTMLElement | null;
}

const DEFAULT_VALUE: OpsUiContextValue = {
  active: false,
  portalRoot: null
};

export const OpsUiContext = createContext<OpsUiContextValue>(DEFAULT_VALUE);

export function useOpsUi(): OpsUiContextValue {
  return useContext(OpsUiContext);
}

/**
 * 已纳入定稿方案 B+（data-ops-ui="v1"）作用域的路由集合（每行一个便于独立撤销）。
 * 注意：/performance 等严格冻结路由绝不可加入本集合！
 */
const OPS_UI_V1_ROUTES = new Set<string>([
  '/',
  '/crm-pool',
  '/tasks',
  '/manager-reports',
  '/marketing',
  '/social-media',
  '/tv-control',
  '/overview',
  '/assessment',
  '/students',
  '/coaches'
]);

export function isOpsUiV1Route(route: string): boolean {
  const normalized = String(route || '/').replace(/\/+$/, '') || '/';
  return OPS_UI_V1_ROUTES.has(normalized);
}
