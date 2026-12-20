import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** 精致居中弹窗：圆角 22px + 环境阴影 + ESC / 点击遮罩关闭 */
export function ModalDialog({ open, title, description, onClose, children, footer, width = 520, dismissible = true }: {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  dismissible?: boolean;
}) {
  useEffect(() => {
    if (!open || !dismissible) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, dismissible]);

  if (!open) return null;
  return createPortal(
    <>
      <div className="overlay" onClick={dismissible ? onClose : undefined} />
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} style={{ width: `min(${width}px, calc(100vw - 32px))` }}>
        <div className="modal-header">
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
            <div>
              <h2 className="h2">{title}</h2>
              {description ? <p className="muted" style={{ margin: '6px 0 0', fontSize: 13, lineHeight: 1.6 }}>{description}</p> : null}
            </div>
            {dismissible ? (
              <button type="button" className="pw-toggle" onClick={onClose} aria-label="关闭">
                <X size={17} />
              </button>
            ) : null}
          </div>
        </div>
        {children ? <div className="modal-body">{children}</div> : null}
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </>,
    document.body
  );
}
