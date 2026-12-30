import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useOpsUi } from '../context/OpsUiContext';

/** 右侧滑出详情抽屉：在 data-ops-ui="v1" 路由内挂载到受限门户容器，开关锁滚动并完整恢复焦点与滚动位置 */
export function SlideOverDrawer({ open, title, subtitle, onClose, children, footer, headerExtra }: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  headerExtra?: ReactNode;
}) {
  const { portalRoot } = useOpsUi();
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const savedScrollRef = useRef(0);
  const savedOverflowRef = useRef('');

  useEffect(() => {
    if (!open) return undefined;
    previousActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    savedScrollRef.current = window.scrollY;
    savedOverflowRef.current = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = savedOverflowRef.current;
      const prev = previousActiveRef.current;
      const scrollTop = savedScrollRef.current;
      requestAnimationFrame(() => {
        if (prev && document.contains(prev)) prev.focus({ preventScroll: true });
        window.scrollTo({ top: scrollTop, behavior: 'instant' as ScrollBehavior });
      });
    };
  }, [open, onClose]);

  if (!open) return null;
  return createPortal(
    <>
      <div className="overlay" onClick={onClose} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={title}>
        <header className="drawer-header">
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <h2 className="h1" style={{ fontSize: 22 }}>{title}</h2>
              {subtitle ? <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>{subtitle}</p> : null}
            </div>
            <button type="button" className="pw-toggle" onClick={onClose} aria-label="关闭">
              <X size={18} />
            </button>
          </div>
          {headerExtra ? <div style={{ marginTop: 12 }}>{headerExtra}</div> : null}
        </header>
        <div className="drawer-body" style={{ flex: 1, overflowY: 'auto', padding: '18px 24px 24px' }}>{children}</div>
        {footer ? <footer className="drawer-footer" style={{ padding: '14px 24px 20px', borderTop: '1px solid var(--border-hairline)', display: 'flex', gap: 10 }}>{footer}</footer> : null}
      </aside>
    </>,
    portalRoot || document.body
  );
}
