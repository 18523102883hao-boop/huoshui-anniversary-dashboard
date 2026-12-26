/**
 * 经营中枢统一路由规范化（M11）：
 * 物理路径（/assessment/crm-pool）与 HashRouter 深链（/assessment/#/crm-pool）必须解析为同一个逻辑路由，
 * 供菜单高亮、登录守卫、权限判定与页面渲染共用，避免两套解析规则导致深链被误跳转。
 */
export function normalizeAppRoute(raw: string): string {
  let path = String(raw || '').trim();
  if (!path) return '/';
  if (/^https?:\/\//i.test(path)) {
    try { path = new URL(path).pathname; } catch { path = '/'; }
  }
  const noQuery = path.split(/[?#]/)[0] || '/';
  // 去掉部署前缀 /assessment（保留其余路径），并规范化重复/尾部斜杠
  let route = noQuery.replace(/^\/assessment(?=\/|$)/, '');
  if (!route) route = '/';
  if (!route.startsWith('/')) route = `/${route}`;
  route = route.replace(/\/{2,}/g, '/');
  if (route.length > 1) route = route.replace(/\/+$/, '');
  return route || '/';
}

/** 解析浏览器当前位置对应的逻辑路由：Hash 深链优先（#/xxx），否则按物理路径去掉部署前缀 */
export function resolveAppRoute(location: { pathname?: string; hash?: string; href?: string } = window.location): string {
  const hash = String(location.hash ?? '');
  if (hash.startsWith('#/')) {
    const hashPath = hash.slice(1).split('?')[0];
    return normalizeAppRoute(hashPath || '/');
  }
  if (location.href && !location.pathname) {
    try { return normalizeAppRoute(new URL(location.href).pathname); } catch { return '/'; }
  }
  return normalizeAppRoute(String(location.pathname ?? '/'));
}

export function withAssessmentPrefix(route: string): string {
  const normalized = normalizeAppRoute(route);
  return normalized === '/' ? '/assessment/' : `/assessment${normalized}`;
}
