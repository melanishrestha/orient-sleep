import type { CSSProperties } from 'react';

export interface ConfidenceWhiskerProps {
  liftPp: number;
  lowPp: number;
  highPp: number;
  domainMin?: number;
  domainMax?: number;
  highlight?: boolean;
}

type LiftTone = 'positive' | 'negative' | 'neutral';

function safeFinite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function formatSignedPp(value: number): string {
  const rounded = Math.abs(value) < 0.05 ? 0 : value;
  const prefix = rounded > 0 ? '+' : '';
  return `${prefix}${rounded.toFixed(1)}`;
}

function resolveTone(low: number, high: number): LiftTone {
  if (low > 0) return 'positive';
  if (high < 0) return 'negative';
  return 'neutral';
}

const TONE_STYLES: Record<
  LiftTone,
  { stroke: string; soft: string; text: string; label: string }
> = {
  positive: {
    stroke: 'var(--accent-glacier)',
    soft: 'var(--accent-glacier-soft)',
    text: 'var(--accent-glacier)',
    label: 'statistically significant positive lift',
  },
  negative: {
    stroke: 'var(--accent-ember)',
    soft: 'var(--accent-ember-soft)',
    text: 'var(--accent-ember)',
    label: 'statistically significant negative lift',
  },
  neutral: {
    stroke: 'var(--ink-muted)',
    soft: 'rgba(123, 131, 145, 0.14)',
    text: 'var(--ink-secondary)',
    label: 'confidence interval overlaps zero',
  },
};

export function ConfidenceWhisker({
  liftPp,
  lowPp,
  highPp,
  domainMin,
  domainMax,
  highlight = false,
}: ConfidenceWhiskerProps) {
  const lift = safeFinite(liftPp);
  const rawLow = safeFinite(lowPp, lift);
  const rawHigh = safeFinite(highPp, lift);
  const low = Math.min(rawLow, rawHigh);
  const high = Math.max(rawLow, rawHigh);

  // Symmetric default domain centered cleanly on 0 pp
  const maxAbs = Math.max(Math.abs(low), Math.abs(high), Math.abs(lift), 10);
  const autoBound = Math.max(20, Math.ceil(maxAbs / 5) * 5);

  const dMin =
    domainMin !== undefined && Number.isFinite(domainMin)
      ? domainMin
      : -autoBound;
  const dMax =
    domainMax !== undefined && Number.isFinite(domainMax)
      ? domainMax
      : autoBound;
  const safeMax = dMax > dMin ? dMax : dMin + 1;

  const tone = resolveTone(low, high);
  const palette = TONE_STYLES[tone];

  // SVG coordinate system
  const svgWidth = 172;
  const svgHeight = 24;
  const padX = 8;
  const plotW = svgWidth - padX * 2;
  const centerY = svgHeight / 2;

  const toX = (val: number): number => {
    const clamped = Math.max(dMin, Math.min(safeMax, val));
    return padX + ((clamped - dMin) / (safeMax - dMin)) * plotW;
  };

  const zeroInDomain = dMin <= 0 && safeMax >= 0;
  const zeroX = toX(0);
  const lowX = toX(low);
  const highX = toX(high);
  const liftX = toX(lift);
  const barWidth = Math.max(highX - lowX, 2);

  const clippedLow = low < dMin;
  const clippedHigh = high > safeMax;

  const liftText = `${formatSignedPp(lift)} pp`;
  const rangeText = `[${formatSignedPp(low)}, ${formatSignedPp(high)}]`;

  const containerStyle: CSSProperties = {
    display: 'inline-flex',
    flexDirection: 'column',
    gap: 4,
    minWidth: 172,
    padding: highlight ? '5px 8px' : '2px 0',
    borderRadius: highlight ? 'var(--radius-sm)' : 0,
    background: highlight ? palette.soft : 'transparent',
    border: highlight ? '1px solid var(--border-stone)' : '1px solid transparent',
    transition: 'background 180ms var(--ease-serene), border-color 180ms var(--ease-serene)',
  };

  const labelRowStyle: CSSProperties = {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
    fontFamily: 'var(--font-mono)',
    fontVariantNumeric: 'tabular-nums',
    fontSize: 11,
    lineHeight: 1.25,
    whiteSpace: 'nowrap',
  };

  return (
    <div
      style={containerStyle}
      role="img"
      aria-label={`Lift ${liftText}, 95% confidence interval ${rangeText} percentage points, ${palette.label}`}
    >
      <svg
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        width={svgWidth}
        height={svgHeight}
        style={{ display: 'block', width: '100%', maxWidth: svgWidth, height: svgHeight }}
        aria-hidden="true"
      >
        {/* Full-domain hairline rail */}
        <line
          x1={padX}
          y1={centerY}
          x2={svgWidth - padX}
          y2={centerY}
          stroke="var(--border-stone)"
          strokeWidth={1.25}
          strokeLinecap="round"
        />

        {/* Domain edge micro-ticks */}
        <line
          x1={padX}
          y1={centerY - 2.5}
          x2={padX}
          y2={centerY + 2.5}
          stroke="var(--border-stone)"
          strokeWidth={1}
        />
        <line
          x1={svgWidth - padX}
          y1={centerY - 2.5}
          x2={svgWidth - padX}
          y2={centerY + 2.5}
          stroke="var(--border-stone)"
          strokeWidth={1}
        />

        {/* 0 pp dashed reference line */}
        {zeroInDomain && (
          <line
            x1={zeroX}
            y1={2}
            x2={zeroX}
            y2={svgHeight - 2}
            stroke="var(--ink-muted)"
            strokeOpacity={0.65}
            strokeWidth={1}
            strokeDasharray="2 2"
          />
        )}

        {/* Soft interval band behind the whisker */}
        <rect
          x={lowX}
          y={centerY - 4}
          width={barWidth}
          height={8}
          rx={4}
          fill={palette.soft}
        />

        {/* Crisp horizontal confidence interval whisker */}
        <line
          x1={lowX}
          y1={centerY}
          x2={highX}
          y2={centerY}
          stroke={palette.stroke}
          strokeWidth={2}
          strokeLinecap="round"
        />

        {/* Left & right whisker end-caps */}
        {!clippedLow && (
          <line
            x1={lowX}
            y1={centerY - 4.5}
            x2={lowX}
            y2={centerY + 4.5}
            stroke={palette.stroke}
            strokeWidth={1.5}
            strokeLinecap="round"
          />
        )}
        {!clippedHigh && (
          <line
            x1={highX}
            y1={centerY - 4.5}
            x2={highX}
            y2={centerY + 4.5}
            stroke={palette.stroke}
            strokeWidth={1.5}
            strokeLinecap="round"
          />
        )}

        {/* Highlight halo around point estimate */}
        {highlight && (
          <circle
            cx={liftX}
            cy={centerY}
            r={7}
            fill={palette.soft}
          />
        )}

        {/* Point estimate dot */}
        <circle
          cx={liftX}
          cy={centerY}
          r={highlight ? 4.25 : 3.75}
          fill={palette.stroke}
          stroke="var(--bg-surface)"
          strokeWidth={1.5}
        />
      </svg>

      <div style={labelRowStyle}>
        <span
          style={{
            fontWeight: 600,
            color: palette.text,
            letterSpacing: '-0.02em',
          }}
        >
          {liftText}
        </span>
        <span style={{ color: 'var(--ink-muted)', fontSize: 10.5 }}>
          {rangeText}
        </span>
      </div>
    </div>
  );
}

export default ConfidenceWhisker;
