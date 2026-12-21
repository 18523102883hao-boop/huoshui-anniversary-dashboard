import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import {
  BarChart3, CheckSquare, ClipboardList, FileText, KeyRound, LayoutDashboard, LogOut, Menu, MoreHorizontal, Pin, PinOff, Share2, Tv, UserCog, Users, Waves, X
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { ChangePasswordModal } from './ChangePasswordModal';
import centreLogo from '../assets/logo-swimming-centre.jpg';
import type { Role } from '../lib/types';

const HUB_TITLE = '28度泳训中心管理中枢';
const CLOSE_DELAY_MS = 260;

interface NavItem {
  to: string;
  label: string;
  shortLabel: string;
  icon: ReactNode;
  roles: Role[];
}

/**
 * 双端自适应导航壳：
 * - 桌面端：左侧菜单默认完全隐藏（主内容区 100% 宽度铺满），左边缘热区与左上角轻量触发图标支持悬停/点击/键盘呼出浮层抽屉，
 *   移出带防抖延时自动收起，顶部图钉按钮支持临时固定。
 * - 手机端：顶部轻量栏 + 底部精简导航栏 + 完整 6 项侧滑抽屉，单手切换顺畅且不挤压正文。
 */
export function AppLayout({ children, fullBleed = false }: { children: ReactNode; fullBleed?: boolean }) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [pinned, setPinned] = useState(false);
  const [desktopOpen, setDesktopOpen] = useState(false);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [passwordOpen, setPasswordOpen] = useState(false);

  const physicalMatch = /^\/assessment\/(performance|tasks|manager-reports|social-media|tv-control|overview|assessment|students|coaches)\/?$/.exec(window.location.pathname);
  const physicalModule = true;
  const activeRoute = physicalMatch && !window.location.hash ? '/' + physicalMatch[1] : location.pathname;

  const menuRef = useRef<HTMLDivElement>(null);
  const closeTimerRef = useRef<number | null>(null);

  const cancelDesktopClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openDesktopDrawer = useCallback(() => {
    cancelDesktopClose();
    setDesktopOpen(true);
  }, [cancelDesktopClose]);

  const scheduleDesktopClose = useCallback(() => {
    if (pinned || menuOpen) return;
    cancelDesktopClose();
    closeTimerRef.current = window.setTimeout(() => {
      setDesktopOpen(false);
      closeTimerRef.current = null;
    }, CLOSE_DELAY_MS);
  }, [pinned, menuOpen, cancelDesktopClose]);

  useEffect(() => () => cancelDesktopClose(), [cancelDesktopClose]);

  useEffect(() => {
    setMobileOpen(false);
    setMenuOpen(false);
    if (!pinned) setDesktopOpen(false);
  }, [location.pathname, pinned]);

  useEffect(() => {
    if (!menuOpen) return;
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
      if (mobileOpen) setMobileOpen(false);
      if (!pinned && desktopOpen) setDesktopOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [menuOpen, mobileOpen, pinned, desktopOpen]);

  // 一级菜单固定顺序：业绩看板 → 任务盯办 → 经理日报（仅总监）→ 社媒管理 → 体测总览 → 体测中心 → 学员名册 → 教练团队 → 电视大屏
  const items: NavItem[] = [
    { to: '/performance', label: '业绩看板', shortLabel: '业绩', icon: <BarChart3 size={17} />, roles: ['admin', 'manager'] },
    { to: '/tasks', label: '任务盯办', shortLabel: '盯办', icon: <CheckSquare size={17} />, roles: ['admin', 'manager'] },
    { to: '/manager-reports', label: '经理日报', shortLabel: '日报', icon: <FileText size={17} />, roles: ['admin'] },
    { to: '/social-media', label: '社媒管理', shortLabel: '社媒', icon: <Share2 size={17} />, roles: ['admin', 'manager'] },
    { to: '/overview', label: '体测总览', shortLabel: '总览', icon: <LayoutDashboard size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/assessment', label: '体测中心', shortLabel: '体测', icon: <ClipboardList size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/students', label: '学员名册', shortLabel: '学员', icon: <Users size={17} />, roles: ['admin', 'manager', 'coach'] },
    { to: '/coaches', label: '教练团队', shortLabel: '团队', icon: <UserCog size={17} />, roles: ['admin', 'manager'] },
    { to: '/tv-control', label: '电视大屏', shortLabel: '大屏', icon: <Tv size={17} />, roles: ['admin', 'manager'] }
  ];
  const isDirector = Boolean(user && user.role === 'admin' && user.isAdmin === true);
  const visibleItems = items.filter((item) => {
    if (!user) return false;
    if (item.to === '/manager-reports') return isDirector;
    return item.roles.includes(user.role);
  });
  const roleLabel = user?.role === 'admin' ? '总监' : user?.role === 'manager' ? '经理' : '教练';
  const currentItem = visibleItems.find((item) => item.to === activeRoute);

  // 移动端底部快捷导航锁死 5 格防 360px 溢出：
  // - 总监（A1）：业绩｜盯办｜日报｜总览｜更多（社媒收入「更多」抽屉）
  // - 经理（零变化）：业绩｜盯办｜社媒｜总览｜更多
  // - 教练：总览｜体测｜学员｜我的
  const directorBottomPaths = ['/performance', '/tasks', '/manager-reports', '/overview'];
  const bottomPrimaryItems = isDirector
    ? directorBottomPaths.map((path) => visibleItems.find((item) => item.to === path)).filter((item): item is NavItem => Boolean(item))
    : (visibleItems.length > 4 ? visibleItems.slice(0, 4) : visibleItems);
  const bottomPrimarySet = new Set(bottomPrimaryItems.map((item) => item.to));
  const moreActive = visibleItems.length > 4 && visibleItems.some((item) => !bottomPrimarySet.has(item.to) && item.to === activeRoute);

  function togglePin() {
    cancelDesktopClose();
    setPinned((value) => {
      const next = !value;
      setDesktopOpen(next);
      return next;
    });
  }

  function renderNavLink(item: NavItem, className: string, content: ReactNode, onAfterClick?: () => void) {
    const isActive = activeRoute === item.to;
    // 社媒管理走物理路径以启用服务端专用 CSP（允许探测 127.0.0.1:8787）
    if (item.to === '/social-media') {
      return (
        <a
          key={item.to}
          href="/assessment/social-media"
          className={`${className}${isActive ? ' active' : ''}`}
          aria-current={isActive ? 'page' : undefined}
          onClick={onAfterClick}
        >
          {content}
        </a>
      );
    }
    if (physicalModule) {
      const href = '/assessment' + item.to;
      return (
        <a
          key={item.to}
          href={href}
          className={`${className}${isActive ? ' active' : ''}`}
          aria-current={isActive ? 'page' : undefined}
          onClick={onAfterClick}
        >
          {content}
        </a>
      );
    }
    return (
      <NavLink
        key={item.to}
        to={item.to}
        className={({ isActive: linkActive }) => `${className}${linkActive || isActive ? ' active' : ''}`}
        onClick={onAfterClick}
      >
        {content}
      </NavLink>
    );
  }

  async function handleLogout() {
    setMenuOpen(false);
    setMobileOpen(false);
    setDesktopOpen(false);
    await logout();
    if (physicalModule) {
      window.location.replace('/assessment/');
    } else {
      navigate('/', { replace: true });
    }
  }

  const sidebarExpandedDesktop = pinned || desktopOpen;

  return (
    <div className={`app-shell${fullBleed ? ' app-shell-full-bleed' : ''}`}>
      {/* 移动端顶部轻量栏（全站统一深蓝风） */}
      <header className="mobile-bar">
        <button type="button" className="icon-btn mobile-menu-btn" onClick={() => setMobileOpen((value) => !value)} aria-label="打开导航" aria-expanded={mobileOpen}>
          {mobileOpen ? <X size={20} /> : <Menu size={20} />}
        </button>
        <img className="brand-mark" src={centreLogo} width={28} height={28} alt="" />
        <strong className="brand-text mobile-brand-title">{HUB_TITLE}</strong>
        {currentItem ? <span className="mobile-current-pill">{currentItem.label}</span> : null}
      </header>

      {/* 桌面端左边缘自动呼出热区（仅未固定且未展开时激活） */}
      {!sidebarExpandedDesktop ? (
        <div
          className="sidebar-edge-zone"
          data-testid="sidebar-edge-zone"
          aria-hidden="true"
          onMouseEnter={openDesktopDrawer}
        />
      ) : null}

      {/* 桌面端左上角轻量触发按钮（悬停 / 点击 / 键盘回车均可展开浮层菜单） */}
      {!sidebarExpandedDesktop ? (
        <button
          type="button"
          className="sidebar-trigger-btn"
          aria-label="展开导航菜单"
          aria-expanded={sidebarExpandedDesktop}
          title="展开导航菜单"
          onMouseEnter={openDesktopDrawer}
          onClick={openDesktopDrawer}
        >
          <Menu size={18} />
        </button>
      ) : null}

      {mobileOpen ? <div className="overlay mobile-nav-overlay" style={{ zIndex: 44 }} onClick={() => setMobileOpen(false)} /> : null}

      <aside
        className={`sidebar${pinned ? ' pinned' : ''}${desktopOpen ? ' desktop-open' : ''}${mobileOpen ? ' open' : ''}`}
        aria-label="主导航"
        onMouseEnter={cancelDesktopClose}
        onMouseLeave={scheduleDesktopClose}
      >
        <div className="sidebar-brand">
          <img className="brand-mark" src={centreLogo} width={42} height={42} alt="" />
          <strong className="brand-text" style={{ flex: 1, minWidth: 0 }}>{HUB_TITLE}</strong>
          <button
            type="button"
            className={`icon-btn sidebar-pin-btn${pinned ? ' active' : ''}`}
            onClick={togglePin}
            aria-label={pinned ? '取消固定菜单' : '固定菜单'}
            aria-pressed={pinned}
            title={pinned ? '取消固定（恢复自动隐藏）' : '固定左侧菜单'}
          >
            {pinned ? <PinOff size={16} /> : <Pin size={16} />}
          </button>
        </div>

        <nav className="sidebar-nav" aria-label="一级导航">
          {visibleItems.map((item) => renderNavLink(
            item,
            'nav-item',
            <>
              {item.icon}
              <span>{item.label}</span>
            </>,
            () => {
              setMobileOpen(false);
              if (!pinned) setDesktopOpen(false);
            }
          ))}
        </nav>

        <div className="sidebar-footer" ref={menuRef} style={{ position: 'relative' }}>
          <button type="button" className="user-chip" onClick={() => setMenuOpen((value) => !value)} aria-haspopup="menu" aria-expanded={menuOpen}>
            <span className="avatar">{user?.name?.slice(0, 1) || '?'}</span>
            <span style={{ minWidth: 0, flex: 1 }}>
              <span className="user-chip-name" style={{ display: 'block' }}>{user?.name}</span>
              <span className="user-chip-role">{roleLabel}</span>
            </span>
          </button>

          {menuOpen ? (
            <div role="menu" className="user-menu">
              <div className="caption" style={{ padding: '8px 10px 6px' }}>{user?.phoneMask}</div>
              <button type="button" role="menuitem" className="nav-item" style={{ height: 36 }} onClick={() => { setMenuOpen(false); setPasswordOpen(true); }}>
                <KeyRound size={16} />
                <span>修改密码</span>
              </button>
              <button type="button" role="menuitem" className="nav-item" style={{ height: 36, color: 'var(--status-danger)' }} onClick={() => void handleLogout()}>
                <LogOut size={16} />
                <span>退出登录</span>
              </button>
            </div>
          ) : null}
        </div>
      </aside>

      <main className={`app-main${fullBleed ? ' full-bleed' : ''}${pinned ? ' pinned' : ''}`}>{children}</main>

      {/* 移动端底部精简导航栏（全站统一深蓝风） */}
      <nav className="mobile-bottom-nav" aria-label="底部快捷导航">
        {bottomPrimaryItems.map((item) => renderNavLink(
          item,
          'mobile-tab',
          <>
            {item.icon}
            <span>{item.shortLabel}</span>
          </>,
          () => setMobileOpen(false)
        ))}
        <button
          type="button"
          className={`mobile-tab${moreActive || mobileOpen ? ' active' : ''}`}
          aria-label="更多菜单"
          aria-expanded={mobileOpen}
          onClick={() => setMobileOpen((value) => !value)}
        >
          <MoreHorizontal size={17} />
          <span>{visibleItems.length > 4 ? '更多' : '我的'}</span>
        </button>
      </nav>

      <ChangePasswordModal open={passwordOpen} onClose={() => setPasswordOpen(false)} />
    </div>
  );
}

/** 页面通用标题区：大标题 + 说明 + 右侧操作 */
export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 18, flexWrap: 'wrap', marginBottom: 22 }}>
      <div style={{ minWidth: 0 }}>
        <h1 className="h1 page-header-title" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>{title}</h1>
        {subtitle ? <div className="muted" style={{ fontSize: 13, marginTop: 6 }}>{subtitle}</div> : null}
      </div>
      {actions ? <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>{actions}</div> : null}
    </header>
  );
}

export function WaveIcon() { return <Waves size={16} />; }
