const prefix = /^\/(?:assessment|console)(?=\/|$)/;
const operations = /^\/(?:ops-assets|performance|tasks|manager-reports|social-media|marketing|crm-pool|report|tv-control|tv)(?:\/|$)/;
const assessment = /^\/(?:assessment-assets|overview|assessment|students|coaches)(?:\/|$)/;
// 账号登录/退出/当前账号/改密由经营端统一承接：需要营销角色白名单（市场部同事）与经营端权限口径。
const operationsApi = /^\/api\/(?:(?:performance|tasks|manager-reports|advisor|marketing|crm-pool|report|tv)(?:\/|$)|auth\/(?:wecom(?:\/|$)|(?:login|logout|me|change-password)$))/;
const assessmentApi = /^\/api\/(?:health$|hub(?:\/|$)|assessment(?:\/|$))/;

export function routeOwner(pathname) {
  const path = pathname.replace(prefix, '') || '/';
  // 统一入口根路径 /assessment/ 由经营端 S4 经营首页承接；体测/教练子路径仍归 CoachMate。
  if (path === '/' || operations.test(path) || operationsApi.test(path)) return 'operations';
  if (assessment.test(path) || assessmentApi.test(path)) return 'assessment';
  return null;
}

export function ownedHandler(owner, handler) {
  return (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname;
    if (routeOwner(path) === owner || path === '/api/health') return handler(request, response);
    response.writeHead(404, { 'Cache-Control': 'no-store' });
    response.end('Not found');
  };
}
