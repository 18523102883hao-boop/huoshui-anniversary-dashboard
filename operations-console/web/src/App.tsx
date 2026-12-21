import { lazy, Suspense, useEffect } from 'react';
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

function CrossSurface({ path }: { path: string }) {
  useEffect(() => window.location.replace('/assessment' + path), [path]);
  return <BootSplash />;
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

  useEffect(() => {
    if (!user) return;
    const isDirectorUser = user.role === 'admin' && user.isAdmin === true;
    if (!isDirectorUser && location.pathname.startsWith('/manager-reports')) {
      toast('「经理日报」仅总监可访问', 'error');
      const fallback = user.role === 'manager' ? '/assessment/' : '/assessment/overview';
      if (window.location.pathname !== fallback) window.location.replace(fallback);
      return;
    }
    if (user.role !== 'coach') return;
    if (location.pathname.startsWith('/coaches')) {
      toast('「教练团队」仅总监与经理可访问', 'error');
      if (window.location.pathname !== '/assessment/overview') window.location.replace('/assessment/overview');
    } else if (
      location.pathname === '/' ||
      location.pathname.startsWith('/performance') ||
      location.pathname.startsWith('/tasks') ||
      location.pathname.startsWith('/social-media') ||
      location.pathname.startsWith('/tv-control')
    ) {
      toast('当前账号无权访问该模块', 'error');
      if (window.location.pathname !== '/assessment/overview') window.location.replace('/assessment/overview');
    }
  }, [user, location.pathname, toast]);

  if (loading) return <BootSplash />;
  if (!user) return <LoginPage />;

  const role = user.role;
  const isDirector = role === 'admin' && user.isAdmin === true;
  const hasVenueAccess = isDirector || role === 'manager';
  const publicRoute = /^\/assessment\/(performance|tasks|manager-reports|social-media|tv-control|overview|assessment|students|coaches)\/?$/.exec(window.location.pathname);
  const route = publicRoute && !window.location.hash ? '/' + publicRoute[1] : location.pathname;
  const home = hasVenueAccess ? '/' : '/overview';
  const ownRoutes = ['/', '/performance', '/tasks', '/manager-reports', '/social-media', '/tv-control'];
  const allRoutes = ['/', '/performance', '/tasks', '/manager-reports', '/social-media', '/tv-control', '/overview', '/assessment', '/students', '/coaches'];
  const destination = allRoutes.includes(route) ? route : home;
  const allowed = destination === '/manager-reports'
    ? isDirector
    : (hasVenueAccess || ['/overview', '/assessment', '/students'].includes(destination));
  const nextRoute = allowed ? destination : home;

  if (role === 'manager' && user.isDefaultPassword) {
    return (
      <AppLayout>
        <ChangePasswordModal open forced onClose={() => {}} />
      </AppLayout>
    );
  }

  if (!ownRoutes.includes(nextRoute)) return <CrossSurface path={nextRoute} />;

  return (
    <Routes location={route}>
      <Route
        path="/"
        element={hasVenueAccess ? <AppLayout home><Suspense fallback={<BootSplash />}><HomePage /></Suspense></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/performance"
        element={hasVenueAccess ? <AppLayout fullBleed><PerformancePage role={role} /></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/tasks"
        element={hasVenueAccess ? <AppLayout><TasksPage /></AppLayout> : <Navigate to={home} replace />}
      />
      {isDirector ? (
        <Route
          path="/manager-reports"
          element={
            <AppLayout>
              <Suspense fallback={<div className="card"><SkeletonRows rows={4} /></div>}>
                <ManagerReportsPage />
              </Suspense>
            </AppLayout>
          }
        />
      ) : null}
      <Route
        path="/social-media"
        element={hasVenueAccess ? <AppLayout fullBleed><SocialMediaPage key={user.id} accountId={user.id} /></AppLayout> : <Navigate to={home} replace />}
      />
      <Route
        path="/tv-control"
        element={hasVenueAccess ? <AppLayout><TvControlPage /></AppLayout> : <Navigate to={home} replace />}
      />
      <Route path="*" element={<Navigate to={home} replace />} />
    </Routes>
  );
}
