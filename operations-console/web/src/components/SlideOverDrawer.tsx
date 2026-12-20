import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** 右侧滑出详情抽屉：毛砂暗色遮罩 + 纯白圆角滑出，ESC / 点击遮罩关闭 */
export function SlideOverDrawer({ open, title, subtitle, onClose, children, footer, headerExtra }: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  headerExtra?: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = previous; };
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
        <div style={{ flex: 1, overflowY: 'auto', padding: '18px 24px 24px' }}>{children}</div>
        {footer ? <footer style={{ padding: '14px 24px 20px', borderTop: '1px solid var(--border-hairline)', display: 'flex', gap: 10 }}>{footer}</footer> : null}
      </aside>
    </>,
    document.body
  );
}
