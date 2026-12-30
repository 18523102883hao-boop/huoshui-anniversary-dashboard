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

/** 阶段 2 已纳入定稿方案 B+（data-ops-ui="v1"）作用域的路由；/performance 等冻结与阶段 3 路由严格返回 false */
export function isOpsUiV1Route(route: string): boolean {
  const normalized = String(route || '/').replace(/\/+$/, '') || '/';
  return normalized === '/' || normalized === '/crm-pool' || normalized === '/tasks';
}
