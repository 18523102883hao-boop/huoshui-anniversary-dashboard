import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useOpsUi } from '../context/OpsUiContext';

/** 精致居中弹窗：圆角 22px + 环境阴影 + ESC / 点击遮罩关闭；在 data-ops-ui="v1" 路由内挂载到受限容器并完整恢复滚动与焦点 */
export function ModalDialog({ open, title, description, onClose, children, footer, width = 520, dismissible = true, testId }: {
  open: boolean;
  title: string;
  description?: string;
  onClose: () => void;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  dismissible?: boolean;
  testId?: string;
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

    const onKey = (event: KeyboardEvent) => {
      if (dismissible && event.key === 'Escape') onClose();
    };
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
  }, [open, onClose, dismissible]);

  if (!open) return null;
  return createPortal(
    <>
      <div className="overlay" onClick={dismissible ? onClose : undefined} />
      <div className="modal" role="dialog" aria-modal="true" aria-label={title} data-testid={testId} style={{ width: `min(${width}px, calc(100vw - 32px))` }}>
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
    portalRoot || document.body
  );
}
