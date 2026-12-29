export interface ConfidenceWhiskerProps {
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
  liftPp,
  lowPp,
  highPp,
  domainMin = -35,
  domainMax = 35,
}: ConfidenceWhiskerProps) {
  const lift = Number.isFinite(liftPp) ? liftPp : 0;
  const rawLow = Number.isFinite(lowPp) ? lowPp : lift;
  const rawHigh = Number.isFinite(highPp) ? highPp : lift;
  const low = Math.min(rawLow, rawHigh);
  const high = Math.max(rawLow, rawHigh);
  const dMin = Number.isFinite(domainMin) ? domainMin : -35;
  const dMax = Number.isFinite(domainMax) && domainMax > dMin ? domainMax : dMin + 70;
  const span = dMax - dMin;
  const w = 148;
  const h = 18;
  const cy = h / 2;
  const pad = 6;
  const toX = (val: number) =>
    pad + ((Math.max(dMin, Math.min(dMax, val)) - dMin) / span) * (w - pad * 2);

  const clippedLow = low < dMin;
  const clippedHigh = high > dMax;
  const tone = low > 0 ? 'good' : high < 0 ? 'bad' : 'neutral';
  const stroke =
    tone === 'good' ? 'var(--delta-good)' : tone === 'bad' ? 'var(--delta-bad)' : 'var(--color-muted)';
  const zeroX = toX(0);
  const x1 = toX(low);
  const x2 = toX(high);
  const xMid = toX(lift);
  const ciText = `[${fmtSigned(low)}, ${fmtSigned(high)}]`;

  return (
    <div
      className="ci-whisker"
      title={`95% CI ${ciText} pp${clippedLow || clippedHigh ? ' · clipped' : ''}`}
    >
      <svg
        width={w}
        height={h}
        viewBox={`0 0 ${w} ${h}`}
        style={{ display: 'block', flexShrink: 0 }}
        aria-hidden="true"
      >
        <line x1={pad} y1={cy} x2={w - pad} y2={cy} stroke="var(--color-hairline-soft)" strokeWidth={1} />
        {dMin <= 0 && dMax >= 0 && (
          <line x1={zeroX} y1={2} x2={zeroX} y2={h - 2} stroke="var(--color-hairline)" strokeWidth={1} strokeDasharray="2 2" />
        )}
        <line x1={x1} y1={cy} x2={x2} y2={cy} stroke={stroke} strokeWidth={2} strokeLinecap="round" />
        {clippedLow ? (
          <polyline
            points={`${x1 + 3.5},${cy - 3.5} ${x1},${cy} ${x1 + 3.5},${cy + 3.5}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          <line x1={x1} y1={cy - 3.5} x2={x1} y2={cy + 3.5} stroke={stroke} strokeWidth={1.25} />
        )}
        {clippedHigh ? (
          <polyline
            points={`${x2 - 3.5},${cy - 3.5} ${x2},${cy} ${x2 - 3.5},${cy + 3.5}`}
            fill="none"
            stroke={stroke}
            strokeWidth={1.25}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : (
          <line x1={x2} y1={cy - 3.5} x2={x2} y2={cy + 3.5} stroke={stroke} strokeWidth={1.25} />
        )}
        <circle cx={xMid} cy={cy} r={3} fill={stroke} />
      </svg>
      <div className="ci-whisker-meta mono">
        <span className={`ci-val-${tone}`}>{fmtSigned(lift)} pp</span>
        <span className="ci-range">{ciText}</span>
      </div>
    </div>
  );
}

export default ConfidenceWhisker;
