import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  BarChart3, CheckSquare, ChevronsUpDown, ClipboardList, FileText, Home, KeyRound, LayoutDashboard, LogOut, Megaphone, Menu, MoreHorizontal,
  Share2, Tv, UserCog, Users, Waves, X
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { OpsUiContext } from '../context/OpsUiContext';
import { ChangePasswordModal } from './ChangePasswordModal';
import centreLogo from '../assets/logo-swimming-centre.jpg';
import type { Role } from '../lib/types';
import { resolveAppRoute } from '../lib/routes';
import { CRM_MENU_LABEL, CRM_WECOM_TITLE } from '../lib/crm-workbench';

const HUB_TITLE = '28度泳训中心';

interface NavItem {
  to: string;
  label: string;
  shortLabel: string;
  icon: ReactNode;
  roles: Role[];
}

interface NavGroupDef {
  label: string;
  paths: readonly string[];
}

const OPS_NAV_GROUPS: readonly NavGroupDef[] = [
  { label: '经营', paths: ['/', '/performance'] },
  { label: '客户', paths: ['/crm-pool'] },
  { label: '执行', paths: ['/tasks', '/manager-reports'] },
  { label: '内容', paths: ['/marketing', '/social-media'] },
  { label: '工具', paths: ['/tv-control', '/overview', '/assessment', '/students', '/coaches'] }
];

/**
 * S4 全站统一浅色导航壳（A1 桌面固定侧栏 / 平板顶部胶囊 / 手机底栏 + 侧滑抽屉）：
 * - 当 opsUiV1=true（阶段 2 改造路由：/、/crm-pool、/tasks）挂载 data-ops-ui="v1" 作用域，
 *   启用定稿方案 B+（轻分组侧栏 + 方案 C 左下角合并单卡账号区 + 角色自适应底栏）；
 * - 当 opsUiV1=false 时保留 100% 原样旧壳 DOM 与样式（P1-2 起 /performance 外层同样使用 opsUiV1，仅 iframe 内层冻结）。
 */
export function AppLayout({
  children, fullBleed = false, home = false, opsUiV1 = false
}: {
  children: ReactNode; fullBleed?: boolean; home?: boolean; opsUiV1?: boolean;
}) {
  const { user, logout } = useAuth();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const activeRoute = resolveAppRoute(window.location);

  useEffect(() => {
    setDrawerOpen(false);
    setMenuOpen(false);
  }, [activeRoute]);

  useEffect(() => {
    if (!opsUiV1) return undefined;
    return () => {
      document.body.style.overflow = '';
    };
  }, [opsUiV1, activeRoute]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onClick = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [menuOpen]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (menuOpen) setMenuOpen(false);
      if (drawerOpen) setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen, drawerOpen]);

  const items: NavItem[] = [
    { to: '/', label: '经营首页', shortLabel: '首页', icon: <Home size={17} />, roles: ['admin', 'manager'] },
    { to: '/performance', label: '业绩看板', shortLabel: '业绩', icon: <BarChart3 size={17} />, roles: ['admin', 'manager'] },
    { to: '/tasks', label: '任务盯办', shortLabel: '盯办', icon: <CheckSquare size={17} />, roles: ['admin', 'manager', 'marketing'] },
    { to: '/marketing', label: '营销增长', shortLabel: '营销', icon: <Megaphone size={17} />, roles: ['admin', 'manager', 'marketing'] },
    { to: '/crm-pool', label: CRM_MENU_LABEL, shortLabel: '客户', icon: <Users size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/manager-reports', label: '经理日报', shortLabel: '日报', icon: <FileText size={17} />, roles: ['admin'] },
    { to: '/social-media', label: '社媒管理', shortLabel: '社媒', icon: <Share2 size={17} />, roles: ['admin', 'manager', 'marketing'] },
    { to: '/tv-control', label: '电视大屏', shortLabel: '大屏', icon: <Tv size={17} />, roles: ['admin', 'manager'] },
    { to: '/overview', label: '体测总览', shortLabel: '总览', icon: <LayoutDashboard size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/assessment', label: '体测中心', shortLabel: '体测', icon: <ClipboardList size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/students', label: '学员名册', shortLabel: '学员', icon: <Users size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/coaches', label: '教练团队', shortLabel: '团队', icon: <UserCog size={17} />, roles: ['admin', 'manager'] }
  ];
  const isDirector = Boolean(user && user.role === 'admin' && user.isAdmin === true);
  const isMarketingRole = Boolean(user && user.role === 'marketing');
  // 任务盯办访问能力：总监 / 经理沿用既有权限；市场部仅命中 WEB_TASKS_VIEWER_PHONES 的白名单负责人可见入口
  const tasksViewerCapable = Boolean(user && (user.tasksViewer === true || isDirector || user.role === 'manager'));
  // 能力判定（M10）：CRM 公海与体测能力独立；非教练一线账号（会籍顾问/销售）仅见被授权入口，不出现无关体测底栏
  const crmCapable = user?.capabilities?.crmPool ?? Boolean(user && ['admin', 'manager', 'coach'].includes(user.role));
  const assessmentCapable = user?.capabilities?.assessment ?? Boolean(user && (['admin', 'manager'].includes(user.role) || user.role === 'coach'));
  const assessmentPaths = new Set(['/overview', '/assessment', '/students', '/coaches']);
  const visibleItems = items.filter((item) => {
    if (!user) return false;
    if (item.to === '/manager-reports') return isDirector;
    if (item.to === '/tasks') return tasksViewerCapable;
    if (item.to === '/crm-pool') return crmCapable && item.roles.includes(user.role);
    if (assessmentPaths.has(item.to)) return assessmentCapable && item.roles.includes(user.role);
    return item.roles.includes(user.role);
  });
  const visibleItemByPath = new Map(visibleItems.map((item) => [item.to, item]));
  const groupedVisibleItems = OPS_NAV_GROUPS
    .map((group) => ({
      label: group.label,
      items: group.paths.map((path) => visibleItemByPath.get(path)).filter((item): item is NavItem => Boolean(item))
    }))
    .filter((group) => group.items.length > 0);

  const roleLabel = user?.role === 'admin' ? '总监' : user?.role === 'manager' ? '经理' : user?.role === 'marketing' ? '市场部' : '教练';
  const scopeText = isDirector
    ? '总监口径（全馆可见）'
    : isMarketingRole
      ? (tasksViewerCapable ? '市场部协同口径（会议纪要 + 我的任务）' : '市场部口径（营销库可编辑）')
      : user?.role === 'manager'
        ? `经理口径（${user?.departmentLabel || '通用'} · 本部门隔离）`
        : crmCapable && assessmentCapable
          ? '员工口径（公海 + 体测）'
          : crmCapable
            ? '员工口径（仅本人客户）'
            : '教练口径（体测）';
  const accountSubtitle = isDirector
    ? '总监 · 全馆可见'
    : isMarketingRole
      ? (tasksViewerCapable ? '市场部 · 会议与营销' : '市场部 · 营销库')
      : user?.role === 'manager'
        ? `${(user?.departmentLabel || '通用').replace(/部$/, '')}经理 · 本部口径`
        : crmCapable && assessmentCapable
          ? '一线员工 · CRM/体测'
          : crmCapable
            ? '一线顾问 · 客户CRM'
            : '教练 · 体测端';

  const currentItem = visibleItems.find((item) => item.to === activeRoute) || (home ? visibleItems[0] : undefined);
  const isStandaloneCrmMobile = Boolean(
    opsUiV1 && user?.role === 'coach' && crmCapable && !assessmentCapable && activeRoute === '/crm-pool'
  );

  const coachMobilePaths = [
    ...(crmCapable ? ['/crm-pool'] : []),
    ...(assessmentCapable ? ['/overview', '/assessment'] : [])
  ];
  const mobilePrimary: NavItem[] = isMarketingRole
    ? ((tasksViewerCapable ? ['/tasks', '/marketing', '/social-media'] : ['/marketing', '/social-media']) as readonly string[])
      .map((path) => visibleItems.find((item) => item.to === path)).filter((item): item is NavItem => Boolean(item))
    : user?.role === 'coach'
      ? coachMobilePaths.map((path) => visibleItems.find((item) => item.to === path)).filter((item): item is NavItem => Boolean(item))
      : isDirector
        ? ((opsUiV1 ? ['/', '/performance', '/tasks', '/manager-reports'] : ['/', '/tasks', '/manager-reports']) as readonly string[])
          .map((path) => visibleItems.find((item) => item.to === path)).filter((item): item is NavItem => Boolean(item))
        : (['/', '/tasks', '/performance'] as const).map((path) => visibleItems.find((item) => item.to === path)).filter((item): item is NavItem => Boolean(item));

  function hrefFor(item: NavItem): string {
    return item.to === '/' ? '/assessment/' : `/assessment${item.to}`;
  }

  async function handleLogout() {
    setMenuOpen(false);
    setDrawerOpen(false);
    await logout();
    window.location.replace('/assessment/');
  }

  function renderNavLink(item: NavItem, className: string, content: ReactNode, onAfterClick?: () => void) {
    const isActive = activeRoute === item.to || (home && item.to === '/' && (activeRoute === '/' || activeRoute === ''));
    return (
      <a
        key={item.to}
        href={hrefFor(item)}
        className={`${className}${isActive ? ' active' : ''}`}
        aria-current={isActive ? 'page' : undefined}
        onClick={onAfterClick}
      >
        {content}
      </a>
    );
  }

  const closeDrawer = useCallback(() => setDrawerOpen(false), []);
  const opsContextValue = useMemo(
    () => ({ active: opsUiV1, portalRoot: opsUiV1 ? portalEl : null }),
    [opsUiV1, portalEl]
  );

  const shellContent = (
    <div
      className={`s4-app${home ? ' s4-app-home' : ''}${isStandaloneCrmMobile ? ' ops-standalone-crm' : ''}`}
      data-ops-ui={opsUiV1 ? 'v1' : undefined}
      data-ops-route={opsUiV1 ? activeRoute : undefined}
    >
      {/* ============ 桌面 A1：固定浅色侧栏 ============ */}
      <aside className={`sidebar s4-sidebar pinned desktop-open${drawerOpen ? ' open' : ''}`} aria-label="主导航">
        <div className="s4-brand">
          <img className="s4-brand-logo" src={centreLogo} width={34} height={34} alt="" />
          <div className="s4-brand-text">
            <strong>{HUB_TITLE}</strong>
            <span>{opsUiV1 ? '经营中枢' : '管理中枢 · S4'}</span>
          </div>
        </div>
        <div className="s4-nav-group">
          {opsUiV1 ? null : <div className="s4-nav-label">一级菜单</div>}
          <nav className="sidebar-nav s4-nav-list" aria-label="一级导航">
            {opsUiV1 ? groupedVisibleItems.map((group) => (
              <div key={group.label} className="ops-nav-group">
                <div className="ops-nav-group-label">{group.label}</div>
                {group.items.map((item) => renderNavLink(
                  item,
                  'nav-item s4-nav-item',
                  <>{item.icon}<span>{item.label}</span></>,
                  closeDrawer
                ))}
              </div>
            )) : visibleItems.map((item) => renderNavLink(
              item,
              'nav-item s4-nav-item',
              <>{item.icon}<span>{item.label}</span></>,
              closeDrawer
            ))}
          </nav>
        </div>
        <div className="s4-side-footer">
          {opsUiV1 ? (
            <div className="s4-user-area" ref={menuRef}>
              <button
                type="button"
                className="s4-user-chip ops-account-card"
                data-testid="ops-account-card"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((v) => !v)}
              >
                <span className="s4-avatar">{user?.name?.slice(0, 1) || '?'}</span>
                <span className="ops-account-meta">
                  <strong>{user?.name}</strong>
                  <em title={scopeText}>{accountSubtitle}</em>
                </span>
                <ChevronsUpDown size={14} className="ops-account-chevron" aria-hidden="true" />
              </button>
              {menuOpen ? (
                <div role="menu" className="s4-user-menu">
                  <div className="ops-account-menu-scope">{scopeText}</div>
                  <button type="button" role="menuitem" className="s4-menu-item" onClick={() => { setMenuOpen(false); setPasswordOpen(true); }}>
                    <KeyRound size={15} /><span>修改密码</span>
                  </button>
                  <button type="button" role="menuitem" className="s4-menu-item is-danger" onClick={() => void handleLogout()}>
                    <LogOut size={15} /><span>退出登录</span>
                  </button>
                </div>
              ) : null}
            </div>
          ) : (
            <>
              <div className="s4-mini-card">
                <span>当前会话口径</span>
                <strong>{scopeText}</strong>
              </div>
              <div className="s4-mini-card">
                <span>登录账号</span>
                <strong>{user?.name} · {roleLabel}</strong>
              </div>
              <div className="s4-user-area" ref={menuRef}>
                <button type="button" className="s4-user-chip" aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setMenuOpen((v) => !v)}>
                  <span className="s4-avatar">{user?.name?.slice(0, 1) || '?'}</span>
                  <span style={{ minWidth: 0, flex: 1, textAlign: 'left' }}>
                    <strong>{user?.name}</strong>
                    <em>{roleLabel} · {user?.phoneMask}</em>
                  </span>
                </button>
                {menuOpen ? (
                  <div role="menu" className="s4-user-menu">
                    <button type="button" role="menuitem" className="s4-menu-item" onClick={() => { setMenuOpen(false); setPasswordOpen(true); }}>
                      <KeyRound size={15} /><span>修改密码</span>
                    </button>
                    <button type="button" role="menuitem" className="s4-menu-item is-danger" onClick={() => void handleLogout()}>
                      <LogOut size={15} /><span>退出登录</span>
                    </button>
                  </div>
                ) : null}
              </div>
            </>
          )}
        </div>
      </aside>

      {/* ============ 平板顶部胶囊导航（768–1079px） ============ */}
      <header className="s4-tablet-topbar">
        <div className="s4-tablet-brand">
          <img className="s4-brand-logo" src={centreLogo} width={28} height={28} alt="" />
          <strong>{currentItem?.label || '经营中枢'}</strong>
        </div>
        <nav className="s4-tablet-nav" aria-label="平板导航">
          {visibleItems.slice(0, 6).map((item) => renderNavLink(item, 's4-tablet-pill', <>{item.icon}<span>{item.label}</span></>))}
        </nav>
        <button type="button" className="s4-icon-btn" aria-label="更多菜单" onClick={() => setDrawerOpen((v) => !v)}>
          <MoreHorizontal size={18} />
        </button>
      </header>

      {/* ============ 手机顶部栏（<=767px，含安全区） ============ */}
      <header className="mobile-bar s4-mobile-bar">
        {isStandaloneCrmMobile ? (
          <>
            <img className="s4-brand-logo" src={centreLogo} width={28} height={28} alt="" />
            <strong className="s4-mobile-bar-title">{CRM_WECOM_TITLE}</strong>
            <button type="button" className="s4-avatar s4-avatar-btn" aria-label="账号与设置" onClick={() => setDrawerOpen(true)}>
              {user?.name?.slice(0, 1) || '?'}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="s4-icon-btn" onClick={() => setDrawerOpen((v) => !v)} aria-label={drawerOpen ? '关闭导航' : '打开导航'} aria-expanded={drawerOpen}>
              {drawerOpen ? <X size={20} /> : <Menu size={20} />}
            </button>
            <img className="s4-brand-logo" src={centreLogo} width={28} height={28} alt="" />
            <strong className="s4-mobile-bar-title">{currentItem?.label || '经营中枢'}</strong>
            <button type="button" className="s4-avatar s4-avatar-btn" aria-label="账号与设置" onClick={() => setDrawerOpen(true)}>
              {user?.name?.slice(0, 1) || '?'}
            </button>
          </>
        )}
      </header>

      {drawerOpen ? <div className="overlay s4-drawer-overlay" onClick={closeDrawer} aria-hidden="true" /> : null}

      {/* 手机/平板抽屉：完整菜单 + 账号动作 */}
      <div className={`s4-drawer${drawerOpen ? ' open' : ''}`} role="dialog" aria-modal="true" aria-label="全部导航与账号" aria-hidden={!drawerOpen}>
        <div className="s4-drawer-head">
          <div className="s4-brand">
            <img className="s4-brand-logo" src={centreLogo} width={34} height={34} alt="" />
            <div className="s4-brand-text"><strong>{HUB_TITLE}</strong><span>{opsUiV1 ? accountSubtitle : `管理中枢 · ${roleLabel}口径`}</span></div>
          </div>
          <button type="button" className="s4-icon-btn" aria-label="关闭抽屉" onClick={closeDrawer}><X size={18} /></button>
        </div>
        <nav className="s4-drawer-nav" aria-label="全部导航">
          {opsUiV1 ? groupedVisibleItems.map((group) => (
            <div key={group.label} className="ops-nav-group">
              <div className="ops-nav-group-label">{group.label}</div>
              {group.items.map((item) => renderNavLink(
                item,
                's4-drawer-item',
                <><span className="s4-drawer-icon">{item.icon}</span><span>{item.label}</span>{item.to === '/' ? <span className="s4-badge s4-badge-info">默认</span> : null}</>,
                closeDrawer
              ))}
            </div>
          )) : visibleItems.map((item) => renderNavLink(
            item,
            's4-drawer-item',
            <><span className="s4-drawer-icon">{item.icon}</span><span>{item.label}</span>{item.to === '/' ? <span className="s4-badge s4-badge-info">默认</span> : null}</>,
            closeDrawer
          ))}
        </nav>
        <div className="s4-drawer-foot">
          {opsUiV1 ? (
            <div className="ops-account-card ops-drawer-account">
              <span className="s4-avatar">{user?.name?.slice(0, 1) || '?'}</span>
              <span className="ops-account-meta">
                <strong>{user?.name}</strong>
                <em title={scopeText}>{accountSubtitle}</em>
              </span>
            </div>
          ) : (
            <div className="s4-mini-card"><span>当前登录</span><strong>{user?.name} · {roleLabel} · {user?.phoneMask}</strong></div>
          )}
          <div className="s4-drawer-actions">
            <button type="button" className="s4-btn s4-btn-secondary" onClick={() => { setDrawerOpen(false); setPasswordOpen(true); }}><KeyRound size={15} />修改密码</button>
            <button type="button" className="s4-btn s4-btn-danger-ghost" onClick={() => void handleLogout()}><LogOut size={15} />退出登录</button>
          </div>
        </div>
      </div>

      <main className={`app-main${fullBleed ? ' full-bleed' : ''}${home ? ' s4-main-home' : ''}${isStandaloneCrmMobile ? ' ops-main-standalone' : ''}`}>{children}</main>

      {/* ============ 手机底部单手导航（<=767px，含安全区；一线 CRM 独立入口不硬套管理端底栏） ============ */}
      {isStandaloneCrmMobile ? null : (
        <nav className={`mobile-bottom-nav s4-mobile-bottom${opsUiV1 && mobilePrimary.length >= 4 ? ' is-five-tab' : ''}`} aria-label="底部快捷导航">
          {mobilePrimary.map((item) => renderNavLink(
            item,
            'mobile-tab',
            <>{item.icon}<span>{item.shortLabel}</span></>,
            closeDrawer
          ))}
          <button
            type="button"
            className={`mobile-tab${drawerOpen ? ' active' : ''}`}
            aria-label="更多菜单"
            aria-expanded={drawerOpen}
            onClick={() => setDrawerOpen((v) => !v)}
          >
            <MoreHorizontal size={17} />
            <span>更多</span>
          </button>
        </nav>
      )}

      {opsUiV1 ? <div ref={setPortalEl} className="ops-portal-root" data-testid="ops-portal-root" /> : null}
      <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} />
    </div>
  );

  return opsUiV1 ? (
    <OpsUiContext.Provider value={opsContextValue}>{shellContent}</OpsUiContext.Provider>
  ) : shellContent;
}

/** 页面通用标题区：大标题 + 说明 + 右侧操作 */
export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="s4-page-header" style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 18, flexWrap: 'wrap', marginBottom: 22 }}>
      <div style={{ minWidth: 0 }}>
        <h1 className="h1 page-header-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>{title}</h1>
        {subtitle ? <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>{subtitle}</div> : null}
      </div>
      {actions ? <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>{actions}</div> : null}
    </header>
  );
}

export function WaveIcon() { return <Waves size={16} />; }
