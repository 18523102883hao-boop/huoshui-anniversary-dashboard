import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { CheckCircle2, Info, XCircle } from 'lucide-react';
import { resolveAppRoute } from '../lib/routes';
import { isOpsUiV1Route } from '../context/OpsUiContext';

type ToastKind = 'info' | 'success' | 'error';
interface ToastItem { id: number; message: string; kind: ToastKind; leaving: boolean }

const ToastContext = createContext<(message: string, kind?: ToastKind) => void>(() => undefined);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const location = useLocation();
  const opsUiV1 = useMemo(
    () => isOpsUiV1Route(resolveAppRoute(window.location)),
    [location.pathname, location.search, location.hash]
  );

  // N13：弹层打开时自动清理既有浮动 toast，避免旧提示遮挡弹层按钮
  useEffect(() => {
    const clear = () => setItems([]);
    window.addEventListener('crm-sheet-open', clear);
    return () => window.removeEventListener('crm-sheet-open', clear);
  }, []);

  const show = useCallback((message: string, kind: ToastKind = 'info') => {
    const id = nextId.current++;
    // 连续触发时仅保留最近 1 条，避免手机端多条 Toast 叠压遮挡表单
    setItems([{ id, message, kind, leaving: false }]);
    // 2.4 秒后柔和淡出，不打断教练连续录入
    window.setTimeout(() => {
      setItems((list) => list.map((item) => (item.id === id ? { ...item, leaving: true } : item)));
      window.setTimeout(() => setItems((list) => list.filter((item) => item.id !== id)), 260);
    }, 2400);
  }, []);

  const value = useMemo(() => show, [show]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-host" data-ops-ui={opsUiV1 ? 'v1' : undefined} role="status" aria-live="polite">
        {items.map((item) => (
          <div
            key={item.id}
            className={`toast ${item.kind === 'success' ? 'toast-success' : item.kind === 'error' ? 'toast-error' : ''}`}
            style={item.leaving ? { opacity: 0, transform: 'translateY(-6px)', transition: 'opacity 240ms, transform 240ms' } : undefined}
          >
            {item.kind === 'success' ? <CheckCircle2 size={16} /> : item.kind === 'error' ? <XCircle size={16} /> : <Info size={16} />}
            <span>{item.message}</span>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() { return useContext(ToastContext); }
