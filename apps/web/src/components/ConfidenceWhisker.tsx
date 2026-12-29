interface ConfidenceWhiskerProps {
  significant: boolean;
  liftPp: number;
  lowPp: number;
  highPp: number;
  domainMin?: number;
  domainMax?: number;
}

function fmtSigned(v: number): string {
  const safe = Number.isFinite(v) && Math.abs(v) >= 0.05 ? v : 0;
  return `${safe > 0 ? '+' : ''}${safe.toFixed(1)}`;
}

export function ConfidenceWhisker({
  significant,
  liftPp,
  lowPp,
  highPp,
  domainMin = -35,
  domainMax = 35,
}: ConfidenceWhiskerProps) {
  if (![liftPp, lowPp, highPp, domainMin, domainMax].every(Number.isFinite) || domainMin >= domainMax || lowPp === highPp) {
    return <span className="ci-muted">n/a</span>;
  }

  const low = Math.min(lowPp, highPp);
  const high = Math.max(lowPp, highPp);
  const span = domainMax - domainMin;
  const w = 148;
  const h = 18;
  const pad = 6;
  const toX = (val: number) => pad + ((Math.max(domainMin, Math.min(domainMax, val)) - domainMin) / span) * (w - pad * 2);

  const clippedLow = low < domainMin;
  const clippedHigh = high > domainMax;
  const tone = !significant ? 'neutral' : low > 0 ? 'good' : high < 0 ? 'bad' : 'neutral';
  const stroke =
    tone === 'good' ? 'var(--delta-good)' : tone === 'bad' ? 'var(--delta-bad)' : 'var(--color-muted)';
  const zeroX = toX(0);
  const x1 = toX(low);
  const x2 = toX(high);
  const xMid = toX(liftPp);
  const scaleLabel = `[${domainMin > 0 ? `+${domainMin}` : domainMin}, ${domainMax > 0 ? `+${domainMax}` : domainMax}] pp`;

  return (
    <div
      className="ci-whisker"
      role="img"
      aria-label={`Lift ${fmtSigned(liftPp)} percentage points, 95% confidence interval ${fmtSigned(low)} to ${fmtSigned(high)} percentage points`}
      title={`Unadjusted 95% CI: [${fmtSigned(low)}, ${fmtSigned(high)}] pp (scale ${scaleLabel}${clippedLow || clippedHigh ? '; clipped at edge' : ''})`}
    >
      <svg width="100%" viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
        <line x1={pad} y1={h / 2} x2={w - pad} y2={h / 2} stroke="var(--color-hairline-soft)" strokeWidth={1} />
        <line x1={zeroX} y1={2} x2={zeroX} y2={h - 2} stroke="var(--color-hairline)" strokeWidth={1} strokeDasharray="2 2" />
        <line x1={x1} y1={h / 2} x2={x2} y2={h / 2} stroke={stroke} strokeWidth={2} strokeLinecap="round" />
        {clippedLow ? (
          <polyline
            points={`${x1 + 3.5},${h / 2 - 3.5} ${x1},${h / 2} ${x1 + 3.5},${h / 2 + 3.5}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          <line x1={x1} y1={h / 2 - 3.5} x2={x1} y2={h / 2 + 3.5} stroke={stroke} strokeWidth={1.25} />
        )}
        {clippedHigh ? (
          <polyline
            points={`${x2 - 3.5},${h / 2 - 3.5} ${x2},${h / 2} ${x2 - 3.5},${h / 2 + 3.5}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          <line x1={x2} y1={h / 2 - 3.5} x2={x2} y2={h / 2 + 3.5} stroke={stroke} strokeWidth={1.25} />
        )}
        <circle cx={xMid} cy={h / 2} r={3} fill={stroke} />
      </svg>
      <div className="ci-whisker-meta mono">
        <span className={`ci-val-${tone}`}>{fmtSigned(liftPp)} pp</span>
        <span className="ci-range">[{fmtSigned(low)}, {fmtSigned(high)}]</span>
      </div>
    </div>
  );
}
