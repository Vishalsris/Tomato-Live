import React from 'react';

interface EtaRingProps {
  etaMinutes: number | null;
  status: string;
  maxMinutes?: number;
}

export const EtaRing: React.FC<EtaRingProps> = ({ etaMinutes, status, maxMinutes = 40 }) => {
  const radius = 38;
  const circumference = 2 * Math.PI * radius;
  const isDone = status === 'DELIVERED';
  const isCancelled = status === 'CANCELLED';
  const value = etaMinutes ?? 0;
  const ratio = isDone ? 1 : isCancelled ? 0 : Math.max(0.08, Math.min(1, 1 - value / maxMinutes));
  const strokeDashoffset = circumference * (1 - ratio);
  const strokeColor = isDone ? 'var(--green)' : isCancelled ? 'var(--ink-muted)' : 'var(--accent)';

  return (
    <div className="eta-ring-wrap" aria-label={`ETA ${etaMinutes ?? 'pending'} minutes`}>
      <svg width="96" height="96" viewBox="0 0 96 96">
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          stroke="var(--line)"
          strokeWidth="8"
        />
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          stroke={strokeColor}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={strokeDashoffset}
          transform="rotate(-90 48 48)"
          style={{ transition: 'stroke-dashoffset 0.5s ease' }}
        />
      </svg>
      <div className="eta-ring-text">
        <span className="display" style={{ fontSize: '1.35rem', fontWeight: 700, lineHeight: 1 }}>
          {isDone ? '✓' : isCancelled ? '—' : etaMinutes !== null ? Math.round(etaMinutes) : '…'}
        </span>
        <span style={{ fontSize: '0.68rem', color: 'var(--ink-muted)', marginTop: 2 }}>
          {isDone ? 'arrived' : isCancelled ? 'void' : 'min'}
        </span>
      </div>
    </div>
  );
};
