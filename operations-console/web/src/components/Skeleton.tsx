import type { ReactNode } from 'react';

export function Skeleton({ width = '100%', height = 14, radius = 8 }: { width?: number | string; height?: number; radius?: number }) {
  return <div className="skeleton" style={{ width, height, borderRadius: radius }} aria-hidden="true" />;
}

export function SkeletonRows({ rows = 5 }: { rows?: number }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <Skeleton width={36} height={36} radius={18} />
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
            <Skeleton width={`${45 + (index % 3) * 12}%`} height={12} />
            <Skeleton width={`${28 + (index % 4) * 9}%`} height={10} />
          </div>
        </div>
      ))}
    </div>
  );
}

export function SkeletonCards({ count = 4 }: { count?: number }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 20 }}>
      {Array.from({ length: count }, (_, index) => (
        <div className="card" key={index} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <Skeleton width="50%" height={11} />
          <Skeleton width="38%" height={30} radius={10} />
          <Skeleton width="64%" height={10} />
        </div>
      ))}
    </div>
  );
}

/** 统一空态：轻量图标 + 清晰引导 + 一键主操作 */
export function EmptyState({ icon, title, description, action }: { icon?: ReactNode; title: string; description?: string; action?: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10, padding: '48px 24px', textAlign: 'center' }}>
      <div className="empty-icon" style={{ width: 52, height: 52, borderRadius: 16, display: 'grid', placeItems: 'center', background: 'rgba(13, 33, 62, 0.85)', border: '1px solid var(--border-subtle)', color: 'var(--accent-blue)' }}>
        {icon}
      </div>
      <div className="h2" style={{ fontSize: 16 }}>{title}</div>
      {description ? <div className="muted" style={{ fontSize: 13, maxWidth: 380, lineHeight: 1.6 }}>{description}</div> : null}
      {action ? <div style={{ marginTop: 6 }}>{action}</div> : null}
    </div>
  );
}
