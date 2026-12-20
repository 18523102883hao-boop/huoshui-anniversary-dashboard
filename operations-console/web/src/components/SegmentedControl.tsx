import { useLayoutEffect, useRef, useState } from 'react';

export interface SegmentedItem<T extends string> { value: T; label: string; count?: number }

/** Apple 分段滑块：纯白滑块在浅灰轨道内平滑滑动，替代原生下拉与粗重 Tab */
export function SegmentedControl<T extends string>({ items, value, onChange, block = false, ariaLabel }: {
  items: SegmentedItem<T>[];
  value: T;
  onChange: (value: T) => void;
  block?: boolean;
  ariaLabel?: string;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [thumb, setThumb] = useState({ left: 0, width: 0, ready: false });

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure = () => {
      const active = container.querySelector<HTMLButtonElement>('[data-active="true"]');
      if (!active) return;
      setThumb({ left: active.offsetLeft, width: active.offsetWidth, ready: true });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, [value, items]);

  return (
    <div ref={containerRef} className={`segmented${block ? ' segmented-block' : ''}`} role="tablist" aria-label={ariaLabel}>
      <span
        className="segmented-thumb"
        style={{ left: thumb.left, width: thumb.width, opacity: thumb.ready ? 1 : 0, transition: 'left 220ms var(--ease-apple), width 220ms var(--ease-apple)' }}
      />
      {items.map((item) => (
        <button
          key={item.value}
          type="button"
          role="tab"
          aria-selected={item.value === value}
          data-active={item.value === value}
          className={`segmented-item${item.value === value ? ' active' : ''}`}
          onClick={() => onChange(item.value)}
        >
          {item.label}
          {typeof item.count === 'number' ? <span className="tabular" style={{ marginLeft: 6, color: 'var(--text-tertiary)', fontSize: 12 }}>{item.count}</span> : null}
        </button>
      ))}
    </div>
  );
}
