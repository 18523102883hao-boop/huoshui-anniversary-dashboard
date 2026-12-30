import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';

interface S4SheetProps {
  open: boolean;
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  children?: ReactNode;
  testId?: string;
}

/**
 * S4 统一钻取抽屉：桌面右侧 Inspector，平板与手机底部圆角 Bottom Sheet。
 * - Esc / 点击遮罩 / 关闭按钮均可关闭；
 * - 打开期间锁定背景滚动，关闭后恢复原滚动位置；关闭即取消不产生任何写入。
 */
export function S4Sheet({ open, title, subtitle, onClose, footer, children, testId }: S4SheetProps) {
  const savedScrollRef = useRef(0);
  const savedOverflowRef = useRef('');
  const previousActiveRef = useRef<HTMLElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    previousActiveRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    savedScrollRef.current = window.scrollY;
    savedOverflowRef.current = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    panelRef.current?.focus();
    return () => {
      document.removeEventListener('keydown', onKeyDown);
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
  return (
    <div className="s4-sheet-host is-open" data-testid={testId || 's4-sheet'}>
      <div className="s4-sheet-backdrop" onClick={onClose} aria-hidden="true" />
      <aside className="s4-sheet-panel" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={panelRef}>
        <div className="s4-sheet-grabber" aria-hidden="true" />
        <header className="s4-sheet-head">
          <div style={{ minWidth: 0 }}>
            <h3>{title}</h3>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
          <button type="button" className="s4-btn s4-btn-secondary s4-btn-sm" onClick={onClose} aria-label="关闭">关闭</button>
        </header>
        <div className="s4-sheet-body">{children}</div>
        {footer ? <footer className="s4-sheet-foot">{footer}</footer> : null}
      </aside>
    </div>
  );
}
