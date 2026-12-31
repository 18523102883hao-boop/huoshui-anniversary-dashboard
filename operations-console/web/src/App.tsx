import { lazy, Suspense, useEffect } from 'react';
import { resolveAppRoute } from './lib/routes';
import { documentTitleForRoute } from './lib/crm-workbench';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useAuth } from './context/AuthContext';
import { useToast } from './components/Toast';
import { AppLayout } from './components/AppLayout';
import { SkeletonRows } from './components/Skeleton';
import { LoginPage } from './pages/LoginPage';
import { PerformancePage } from './pages/PerformancePage';
import { SocialMediaPage } from './pages/SocialMediaPage';
import { TasksPage } from './pages/TasksPage';
import { TvControlPage } from './pages/TvControlPage';
import { ChangePasswordModal } from './components/ChangePasswordModal';

// 总监专属页面与经营首页（含图表库）拆分为独立异步 chunk：经理/教练浏览器绝不下载经理日报代码包
const ManagerReportsPage = lazy(() => import('./pages/ManagerReportsPage'));
const HomePage = lazy(() => import('./pages/HomePage'));
const MarketingPage = lazy(() => import('./pages/MarketingPage'));
const CrmPoolPage = lazy(() => import('./pages/CrmPoolPage'));

function CrossSurface({ path }: { path: string }) {
  useEffect(() => {
    const target = '/assessment' + path;
    try {
      const key = 's4_cross_surface_hop';
      const last = JSON.parse(window.sessionStorage.getItem(key) || 'null');
      // 防循环兜底：若刚发生过同一目标的跨面跳转仍未到达 CoachMate，停止再次整页跳转并由上层降级展示
      if (last && last.target === target && Date.now() - Number(last.at || 0) < 5000) return;
      window.sessionStorage.setItem(key, JSON.stringify({ target, at: Date.now() }));
    } catch { /* 无痕存储不可用时仍执行一次跳转 */ }
    window.location.replace(target);
  }, [path]);
  return <BootSplash />;
}

const COACHMATE_ROUTE_LABELS: Record<string, string> = {
  '/overview': '体测总览',
  '/assessment': '体测中心',
  '/students': '学员名册',
  '/coaches': '教练团队'
};

/**
 * 隔离预览降级页：CoachMate 体测路径（/overview、/assessment、/students、/coaches）在生产由统一入口
 * 按 routeOwner 分流到 CoachMate 服务（4178）；当经营中枢独立预览直接承载这些路径时，不再整页重定向打转，
 * 而是明确告知“体测服务未挂载”，并提供返回经营首页/业绩看板的可用入口。
 */
function CoachmateUnavailable({ path }: { path: string }) {
  const label = COACHMATE_ROUTE_LABELS[path] || '体测';
  return (
    <AppLayout opsUiV1>
      <section className="s4-cross-fallback" data-testid="coachmate-unavailable" role="status">
        <span className="s4-badge s4-badge-warn">隔离预览 · CoachMate 体测服务未挂载</span>
        <h1>「{label}」由 CoachMate 体测端承接</h1>
        <p>
          当前为经营中枢独立隔离预览，未挂载 CoachMate 体测服务（4178），因此「{label}」暂不可打开；这不是菜单或路径故障。
          生产环境由统一入口 <code>/assessment/</code> 按路径分流至 CoachMate（<code>/overview</code>、<code>/assessment</code>、<code>/students</code>、<code>/coaches</code>），分流路径保持不变。
        </p>
        <div className="s4-cross-actions">
          <a className="s4-btn s4-btn-primary" href="/assessment/">返回经营首页</a>
          <a className="s4-btn s4-btn-secondary" href="/assessment/performance">查看业绩看板</a>
        </div>
      </section>
    </AppLayout>
  );
}

function BootSplash() {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 24 }}>
      <div className="card" style={{ width: 360 }}>
        <SkeletonRows rows={3} />
      </div>
    </div>
  );
}

/**
 * 路由与认证守卫：
 * - 未登录 → 登录页；
 * - 总监（admin）与经理默认首页为「经营首页」（/），完整保留旧版业绩看板独立入口 /performance；
 * - 教练（coach）默认由 CoachMate 承接「体测总览」，不可见也不可直达经营首页、业绩看板、任务盯办、社媒、电视大屏；
 * - 「经理日报」仅总监可见且独立 chunk，经理/教练直访由服务端 403 拦截；
 * 注意：前端守卫只是体验优化，真正的权限拦截永远在服务端（403）。
 */
export function App() {
  const { user, loading } = useAuth();
  const location = useLocation();
  const toast = useToast();
  // 统一规范化路由：物理路径 /assessment/crm-pool 与 hash 深链 /assessment/#/crm-pool 解析一致（M11）
  const route = resolveAppRoute(window.location);

  // 客户 CRM 系统（P0）：企微内展示标题「28度客户CRM」（含登录页与旧深链），离开 CRM 路由恢复原标题
  useEffect(() => {
    document.title = documentTitleForRoute(route);
  }, [route]);

  useEffect(() => {
    if (!user) return;
    const isDirectorUser = user.role === 'admin' && user.isAdmin === true;
    const crmCapable = user.capabilities?.crmPool ?? ['admin', 'manager', 'coach'].includes(user.role);
    const assessmentCapable = user.capabilities?.assessment ?? (['admin', 'manager'].includes(user.role) || user.role === 'coach');
    if (!isDirectorUser && route.startsWith('/manager-reports')) {
      toast('「经理日报」仅总监可访问', 'error');
      const fallback = user.role === 'manager' ? '/assessment/' : (crmCapable && !assessmentCapable ? '/assessment/crm-pool' : '/assessment/overview');
      if (window.location.pathname !== fallback) window.location.replace(fallback);
      return;
    }
    if (user.role === 'marketing') {
      // 市场部同事首次登录须先强制改密：停留在当前未受保护外壳渲染改密弹窗，改密成功后再进入营销页
      if (user.isDefaultPassword) return;
      // 仅命中 WEB_TASKS_VIEWER_PHONES 的市场部负责人额外获得「任务盯办」入口（绝不放开全部 marketing）
      const marketingTasksViewer = user.tasksViewer === true;
      const allowedMarketingPath = route === '/marketing' || route.startsWith('/marketing/') ||
        route === '/social-media' || route.startsWith('/social-media/') ||
        (marketingTasksViewer && (route === '/tasks' || route.startsWith('/tasks/') || route === '/'));
      if (!allowedMarketingPath) {
        const isLanding = route === '/' || route === '';
        if (!isLanding && !route.startsWith('/manager-reports')) toast('当前账号无权访问该模块', 'error');
        const fallback = marketingTasksViewer ? '/assessment/tasks' : '/assessment/marketing';
        if (window.location.pathname !== fallback) window.location.replace(fallback);
      }
      return;
    }
    if (user.role !== 'coach') return;
    const fallback = crmCapable && !assessmentCapable ? '/assessment/crm-pool' : '/assessment/overview';
    if (route.startsWith('/coaches')) {
      toast('「教练团队」仅总监与经理可访问', 'error');
      if (window.location.pathname !== fallback) window.location.replace(fallback);
    } else if (
      route === '/' ||
      route.startsWith('/performance') ||
      route.startsWith('/tasks') ||
      route.startsWith('/marketing') ||
      route.startsWith('/social-media') ||
      route.startsWith('/tv-control') ||
      (route.startsWith('/crm-pool') && !crmCapable) ||
      (['/overview', '/assessment', '/students'].includes(route) && !assessmentCapable)
    ) {
      toast('当前账号无权访问该模块', 'error');
      if (window.location.pathname !== fallback) window.location.replace(fallback);
    }
  }, [user, route, location.pathname, location.search, location.hash, toast]);

  if (loading) return <BootSplash />;
  if (!user) return <LoginPage />;

  const role = user.role;
  const isDirector = role === 'admin' && user.isAdmin === true;
  const isMarketing = role === 'marketing';
  const hasVenueAccess = isDirector || role === 'manager';
  const hasMarketingAccess = hasVenueAccess || isMarketing;
  const tasksViewerCapable = hasVenueAccess || Boolean(isMarketing && user.tasksViewer === true);
  const crmCapable = user.capabilities?.crmPool ?? ['admin', 'manager', 'coach'].includes(role);
  const assessmentCapable = user.capabilities?.assessment ?? (['admin', 'manager'].includes(role) || role === 'coach');
  const home = hasVenueAccess
    ? '/'
    : (isMarketing
      ? (tasksViewerCapable ? '/tasks' : '/marketing')
      : (crmCapable && !assessmentCapable ? '/crm-pool' : '/overview'));
  const ownRoutes = ['/', '/performance', '/tasks', '/manager-reports', '/social-media', '/marketing', '/crm-pool', '/tv-control'];
  const allRoutes = ['/', '/performance', '/tasks', '/manager-reports', '/social-media', '/marketing', '/crm-pool', '/tv-control', '/overview', '/assessment', '/students', '/coaches'];
  const destination = allRoutes.includes(route) ? route : home;
  const allowed = destination === '/manager-reports'
    ? isDirector
    : destination === '/marketing'
      ? hasMarketingAccess
      : destination === '/crm-pool'
        ? crmCapable
        : destination === '/social-media'
          ? hasMarketingAccess
          : ['/overview', '/assessment', '/students'].includes(destination)
            ? assessmentCapable
            : destination === '/coaches'
              ? hasVenueAccess
              : destination === '/tasks'
                ? tasksViewerCapable
                : hasVenueAccess;
  const nextRoute = allowed ? destination : home;

  if ((role === 'manager' || role === 'marketing') && user.isDefaultPassword) {
    return (
      <AppLayout opsUiV1>
        <ChangePasswordModal open forced onClose={() => {}} />
      </AppLayout>
    );
  }

  if (!ownRoutes.includes(nextRoute)) {
    const targetPath = ('/assessment' + nextRoute).replace(/\/+$/, '') || '/';
    const currentPath = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
    if (currentPath === targetPath) return <CoachmateUnavailable path={nextRoute} />;
    return <CrossSurface path={nextRoute} />;
  }

  return (
    <Routes location={route}>
      <Route
        path="/"
        element={hasVenueAccess ? <AppLayout home opsUiV1><Suspense fallback={<BootSplash />}><HomePage /></Suspense></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/performance"
        element={hasVenueAccess ? <AppLayout fullBleed opsUiV1><PerformancePage role={role} /></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/tasks"
        element={tasksViewerCapable ? <AppLayout opsUiV1><TasksPage /></AppLayout> : <Navigate to={home} replace />}
      />
      {isDirector ? (
        <Route
          path="/manager-reports"
          element={
            <AppLayout opsUiV1>
              <Suspense fallback={<div className="card"><SkeletonRows rows={4} /></div>}>
                <ManagerReportsPage />
              </Suspense>
            </AppLayout>
          }
        />
      ) : null}
      <Route
        path="/marketing"
        element={hasMarketingAccess ? <AppLayout opsUiV1><Suspense fallback={<BootSplash />}><MarketingPage /></Suspense></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/social-media"
        element={hasMarketingAccess ? <AppLayout fullBleed opsUiV1><SocialMediaPage key={user.id} accountId={user.id} /></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/crm-pool"
        element={crmCapable ? <AppLayout opsUiV1><Suspense fallback={<BootSplash />}><CrmPoolPage /></Suspense></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/tv-control"
        element={hasVenueAccess ? <AppLayout opsUiV1><TvControlPage /></AppLayout> : <Navigate to={home} replace />}
      />
      <Route path="*" element={<Navigate to={home} replace />} />
    </Routes>
  );
}
