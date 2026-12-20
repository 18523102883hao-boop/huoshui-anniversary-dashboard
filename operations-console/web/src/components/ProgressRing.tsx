/** 深蓝科技大屏风环形进度：纯本地 SVG，深蓝轨道 + 电光青圆头描边 */
export function ProgressRing({ value, size = 84, stroke = 9, label, sublabel }: { value: number; size?: number; stroke?: number; label?: string; sublabel?: string }) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference * (1 - clamped / 100);
  return (
    <div style={{ position: 'relative', width: size, height: size, flex: 'none' }} role="img" aria-label={`完成度 ${clamped}%`}>
      <svg width={size} height={size} style={{ transform: 'rotate(-90deg)' }}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="#2b4b68" strokeWidth={stroke} />
        <circle
          cx={size / 2} cy={size / 2} r={radius} fill="none"
          stroke="var(--accent-blue)" strokeWidth={stroke} strokeLinecap="round"
          strokeDasharray={circumference} strokeDashoffset={offset}
          style={{ transition: 'stroke-dashoffset 620ms var(--ease-apple)', filter: 'drop-shadow(0 0 6px rgba(34, 211, 238, 0.35))' }}
        />
      </svg>
      <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1 }}>
        <span className="tabular" style={{ fontSize: size >= 76 ? 18 : 14, fontWeight: 700, letterSpacing: '-0.02em', color: 'var(--text-primary)' }}>{label ?? `${Math.round(clamped)}%`}</span>
        {sublabel ? <span className="faint" style={{ fontSize: 10 }}>{sublabel}</span> : null}
      </div>
    </div>
  );
}
