import { useId, useState, type CSSProperties, type MouseEvent } from 'react';

export interface PolicyEvolutionPoint {
  label: string;
  day: number;
  share_300: number;
  share_600: number;
  share_1000: number;
  expected_margin_cents: number;
}

export interface PolicyEvolutionChartProps {
  points: PolicyEvolutionPoint[];
}

interface NormalizedPoint {
  raw: PolicyEvolutionPoint;
  s300: number;
  s600: number;
  s1000: number;
  marginCents: number;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v) || v < 0) return 0;
  return v > 1 ? 1 : v;
}

function normalizePoints(points: PolicyEvolutionPoint[]): NormalizedPoint[] {
  return points.map((p) => {
    const a = Number.isFinite(p.share_300) && p.share_300 > 0 ? p.share_300 : 0;
    const b = Number.isFinite(p.share_600) && p.share_600 > 0 ? p.share_600 : 0;
    const c = Number.isFinite(p.share_1000) && p.share_1000 > 0 ? p.share_1000 : 0;
    const sum = a + b + c;

    if (sum <= 0) {
      return {
        raw: p,
        s300: 1 / 3,
        s600: 1 / 3,
        s1000: 1 / 3,
        marginCents: Number.isFinite(p.expected_margin_cents)
          ? p.expected_margin_cents
          : 0,
      };
    }

    const s300 = clamp01(a / sum);
    const s600 = clamp01(b / sum);
    const s1000 = clamp01(Math.max(0, 1 - s300 - s600));

    return {
      raw: p,
      s300,
      s600,
      s1000,
      marginCents: Number.isFinite(p.expected_margin_cents)
        ? p.expected_margin_cents
        : 0,
    };
  });
}

function formatDollars(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

function formatSignedDollars(cents: number): string {
  const abs = Math.abs(cents);
  if (abs < 0.5) return '$0.00';
  const sign = cents > 0 ? '+' : '-';
  return `${sign}$${(abs / 100).toFixed(2)}`;
}

function formatPct(fraction: number): string {
  return `${(fraction * 100).toFixed(1)}%`;
}

function buildAreaPath(
  topCoords: Array<{ x: number; y: number }>,
  bottomCoords: Array<{ x: number; y: number }>,
): string {
  if (topCoords.length === 0) return '';
  const forward = topCoords
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
    .join(' ');
  const backward = [...bottomCoords]
    .reverse()
    .map((pt) => `L ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
    .join(' ');
  return `${forward} ${backward} Z`;
}

function buildLinePath(coords: Array<{ x: number; y: number }>): string {
  if (coords.length === 0) return '';
  return coords
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
    .join(' ');
}

function computeXTickIndices(count: number): number[] {
  if (count <= 0) return [];
  if (count <= 7) return Array.from({ length: count }, (_, i) => i);
  const target = 6;
  const step = (count - 1) / (target - 1);
  const set = new Set<number>([0, count - 1]);
  for (let i = 1; i < target - 1; i += 1) {
    set.add(Math.round(i * step));
  }
  return Array.from(set).sort((a, b) => a - b);
}

const SHARE_TICKS = [0, 0.25, 0.5, 0.75, 1];

export function PolicyEvolutionChart({ points }: PolicyEvolutionChartProps) {
  const uid = useId().replace(/:/g, '');
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  const normalized = normalizePoints(points);
  const count = normalized.length;

  const wrapperStyle: CSSProperties = {
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
    width: '100%',
    fontFamily: 'var(--font-sans)',
    color: 'var(--ink-primary)',
  };

  if (count === 0) {
    return (
      <div
        style={{
          ...wrapperStyle,
          padding: '28px 20px',
          borderRadius: 'var(--radius-md)',
          border: '1px dashed var(--border-stone)',
          background: 'var(--bg-linen)',
          alignItems: 'center',
          textAlign: 'center',
        }}
        role="region"
        aria-label="Thompson-Sampling policy evolution chart"
      >
        <span
          style={{
            fontFamily: 'var(--font-mono)',
            fontSize: 11,
            letterSpacing: '0.06em',
            textTransform: 'uppercase',
            color: 'var(--ink-muted)',
          }}
        >
          No policy trajectory yet
        </span>
        <span style={{ fontSize: 13, color: 'var(--ink-secondary)' }}>
          Collect bandit snapshots to visualize Day 1 → Day 30 discount share drift and expected net contribution.
        </span>
      </div>
    );
  }

  // Geometry
  const width = 760;
  const height = 284;
  const margin = { top: 18, right: 64, bottom: 42, left: 48 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  // Margin scale (right axis)
  const rawMargins = normalized.map((n) => n.marginCents);
  const minRaw = Math.min(...rawMargins);
  const maxRaw = Math.max(...rawMargins);
  const spanRaw = maxRaw - minRaw;
  const padMargin = spanRaw > 0 ? Math.max(spanRaw * 0.18, 40) : Math.max(Math.abs(maxRaw) * 0.15, 100);
  const marginMin = Math.floor((minRaw - padMargin) / 50) * 50;
  const marginMax = Math.ceil((maxRaw + padMargin) / 50) * 50;
  const marginRange = Math.max(marginMax - marginMin, 100);

  const marginTicks = [0, 0.25, 0.5, 0.75, 1].map(
    (t) => marginMin + t * marginRange,
  );

  const xForIndex = (idx: number): number => {
    if (count === 1) return margin.left + plotW / 2;
    return margin.left + (idx / (count - 1)) * plotW;
  };

  const yForShare = (share: number): number => {
    return margin.top + (1 - clamp01(share)) * plotH;
  };

  const yForMargin = (cents: number): number => {
    const ratio = (cents - marginMin) / marginRange;
    return margin.top + (1 - ratio) * plotH;
  };

  // Stacked vertical coordinates:
  // Bottom band: $3 off [0 -> s300]
  // Middle band: $6 off [s300 -> s300 + s600]
  // Top band:    $10 off [s300 + s600 -> 1]
  const baseLine = normalized.map((_, idx) => ({
    x: xForIndex(idx),
    y: yForShare(0),
  }));
  const tier300Top = normalized.map((pt, idx) => ({
    x: xForIndex(idx),
    y: yForShare(pt.s300),
  }));
  const tier600Top = normalized.map((pt, idx) => ({
    x: xForIndex(idx),
    y: yForShare(pt.s300 + pt.s600),
  }));
  const tier1000Top = normalized.map((_, idx) => ({
    x: xForIndex(idx),
    y: yForShare(1),
  }));
  const marginCoords = normalized.map((pt, idx) => ({
    x: xForIndex(idx),
    y: yForMargin(pt.marginCents),
  }));

  const xTickIndices = computeXTickIndices(count);

  const first = normalized[0];
  const last = normalized[count - 1];
  const marginDelta = last.marginCents - first.marginCents;

  const hovered = activeIndex !== null ? normalized[activeIndex] : null;
  const hoveredX = activeIndex !== null ? xForIndex(activeIndex) : 0;
  const hoveredMarginY = activeIndex !== null ? marginCoords[activeIndex].y : 0;
  const tooltipLeftPct = (hoveredX / width) * 100;
  const alignRight = tooltipLeftPct > 64;

  const grad300Id = `os-pol-300-${uid}`;
  const grad600Id = `os-pol-600-${uid}`;
  const grad1000Id = `os-pol-1000-${uid}`;

  function handleSvgMouseMove(e: MouseEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * width;
    if (svgX < margin.left - 16 || svgX > width - margin.right + 16) {
      setActiveIndex(null);
      return;
    }
    if (count === 1) {
      setActiveIndex(0);
      return;
    }
    const clamped = Math.max(margin.left, Math.min(margin.left + plotW, svgX));
    const ratio = (clamped - margin.left) / plotW;
    const nearest = Math.round(ratio * (count - 1));
    setActiveIndex(Math.max(0, Math.min(count - 1, nearest)));
  }

  return (
    <div style={wrapperStyle} role="region" aria-label="Thompson-Sampling policy evolution chart">
      {/* Header Legend + Trajectory Delta Pill */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            flexWrap: 'wrap',
            fontSize: 12,
            color: 'var(--ink-secondary)',
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                width: 10,
                height: 10,
                borderRadius: 3,
                background: 'var(--accent-emerald)',
                opacity: 0.85,
              }}
            />
            <span>
              <strong style={{ fontFamily: 'var(--font-mono)', color: 'var(--ink-primary)' }}>
                $3
              </strong>{' '}
              off
            </span>
          </span>

          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                width: 10,
                height: 10,
                borderRadius: 3,
                background: 'var(--accent-glacier)',
                opacity: 0.85,
              }}
            />
            <span>
              <strong style={{ fontFamily: 'var(--font-mono)', color: 'var(--ink-primary)' }}>
                $6
              </strong>{' '}
              off
            </span>
          </span>

          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                width: 10,
                height: 10,
                borderRadius: 3,
                background: 'var(--accent-ember)',
                opacity: 0.85,
              }}
            />
            <span>
              <strong style={{ fontFamily: 'var(--font-mono)', color: 'var(--ink-primary)' }}>
                $10
              </strong>{' '}
              off
            </span>
          </span>

          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span
              aria-hidden="true"
              style={{
                width: 16,
                height: 2.5,
                borderRadius: 2,
                background: 'var(--ink-primary)',
              }}
            />
            <span>Expected net contribution / claimant</span>
          </span>
        </div>

        {count >= 2 && (
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '3px 10px',
              borderRadius: 'var(--radius-pill)',
              border: '1px solid var(--border-stone)',
              background:
                marginDelta >= 0
                  ? 'var(--accent-emerald-soft)'
                  : 'var(--accent-ember-soft)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontSize: 11,
              fontWeight: 600,
              color:
                marginDelta >= 0
                  ? 'var(--accent-emerald)'
                  : 'var(--accent-ember)',
            }}
          >
            <span>
              Day {first.raw.day} → {last.raw.day}
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatSignedDollars(marginDelta)} / claimant</span>
          </div>
        )}
      </div>

      {/* Responsive SVG Canvas + Floating Tooltip */}
      <div style={{ position: 'relative', width: '100%' }}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          style={{
            display: 'block',
            width: '100%',
            height: 'auto',
            overflow: 'visible',
            userSelect: 'none',
          }}
          role="img"
          aria-label={`Stacked allocation chart across ${count} snapshots from ${first.raw.label} to ${last.raw.label}. Latest allocation: $3 off ${formatPct(last.s300)}, $6 off ${formatPct(last.s600)}, $10 off ${formatPct(last.s1000)}. Latest expected net contribution: ${formatDollars(last.marginCents)} per claimant.`}
          onMouseMove={handleSvgMouseMove}
          onMouseLeave={() => setActiveIndex(null)}
        >
          <defs>
            <linearGradient id={grad300Id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-emerald)" stopOpacity="0.34" />
              <stop offset="100%" stopColor="var(--accent-emerald)" stopOpacity="0.16" />
            </linearGradient>
            <linearGradient id={grad600Id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-glacier)" stopOpacity="0.34" />
              <stop offset="100%" stopColor="var(--accent-glacier)" stopOpacity="0.18" />
            </linearGradient>
            <linearGradient id={grad1000Id} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-ember)" stopOpacity="0.30" />
              <stop offset="100%" stopColor="var(--accent-ember)" stopOpacity="0.15" />
            </linearGradient>
          </defs>

          {/* Subtle plot backdrop */}
          <rect
            x={margin.left}
            y={margin.top}
            width={plotW}
            height={plotH}
            rx={6}
            fill="var(--bg-linen)"
            fillOpacity={0.55}
            stroke="var(--border-stone)"
            strokeWidth={1}
          />

          {/* Stacked allocation areas (when 2+ points) or single vertical stacked bar */}
          {count >= 2 ? (
            <g>
              <path
                d={buildAreaPath(tier1000Top, tier600Top)}
                fill={`url(#${grad1000Id})`}
              />
              <path
                d={buildAreaPath(tier600Top, tier300Top)}
                fill={`url(#${grad600Id})`}
              />
              <path
                d={buildAreaPath(tier300Top, baseLine)}
                fill={`url(#${grad300Id})`}
              />

              {/* Crisp contour lines separating tiers */}
              <path
                d={buildLinePath(tier300Top)}
                fill="none"
                stroke="var(--accent-emerald)"
                strokeWidth={1.5}
                strokeOpacity={0.9}
              />
              <path
                d={buildLinePath(tier600Top)}
                fill="none"
                stroke="var(--accent-glacier)"
                strokeWidth={1.5}
                strokeOpacity={0.9}
              />
            </g>
          ) : (
            <g>
              <rect
                x={xForIndex(0) - 24}
                y={tier1000Top[0].y}
                width={48}
                height={Math.max(0, tier600Top[0].y - tier1000Top[0].y)}
                fill={`url(#${grad1000Id})`}
              />
              <rect
                x={xForIndex(0) - 24}
                y={tier600Top[0].y}
                width={48}
                height={Math.max(0, tier300Top[0].y - tier600Top[0].y)}
                fill={`url(#${grad600Id})`}
              />
              <rect
                x={xForIndex(0) - 24}
                y={tier300Top[0].y}
                width={48}
                height={Math.max(0, baseLine[0].y - tier300Top[0].y)}
                fill={`url(#${grad300Id})`}
              />
            </g>
          )}

          {/* Horizontal hairline gridlines + Left (%) & Right ($) Y-axis ticks */}
          {SHARE_TICKS.map((shareVal, i) => {
            const y = yForShare(shareVal);
            const rightTickCents = marginTicks[i];
            return (
              <g key={shareVal}>
                <line
                  x1={margin.left}
                  y1={y}
                  x2={margin.left + plotW}
                  y2={y}
                  stroke="var(--border-stone)"
                  strokeOpacity={shareVal === 0 || shareVal === 1 ? 0.9 : 0.65}
                  strokeDasharray={shareVal === 0 || shareVal === 1 ? undefined : '3 3'}
                  strokeWidth={1}
                />
                <text
                  x={margin.left - 8}
                  y={y + 3.5}
                  textAnchor="end"
                  fill="var(--ink-muted)"
                  fontFamily="var(--font-mono)"
                  fontSize={10}
                >
                  {Math.round(shareVal * 100)}%
                </text>
                <text
                  x={margin.left + plotW + 8}
                  y={y + 3.5}
                  textAnchor="start"
                  fill="var(--ink-secondary)"
                  fontFamily="var(--font-mono)"
                  fontSize={10}
                >
                  {formatDollars(rightTickCents)}
                </text>
              </g>
            );
          })}

          {/* Axis mini-headers */}
          <text
            x={margin.left}
            y={10}
            textAnchor="start"
            fill="var(--ink-muted)"
            fontFamily="var(--font-mono)"
            fontSize={9.5}
            letterSpacing="0.05em"
          >
            ALLOCATION SHARE
          </text>
          <text
            x={margin.left + plotW}
            y={10}
            textAnchor="end"
            fill="var(--ink-primary)"
            fontFamily="var(--font-mono)"
            fontSize={9.5}
            fontWeight={600}
            letterSpacing="0.05em"
          >
            NET MARGIN / CLAIMANT
          </text>

          {/* Expected net contribution curve with crisp white casing */}
          {count >= 2 && (
            <>
              <path
                d={buildLinePath(marginCoords)}
                fill="none"
                stroke="var(--bg-surface)"
                strokeWidth={4.5}
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeOpacity={0.9}
              />
              <path
                d={buildLinePath(marginCoords)}
                fill="none"
                stroke="var(--ink-primary)"
                strokeWidth={2.25}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </>
          )}

          {/* Active hover vertical crosshair */}
          {activeIndex !== null && (
            <g>
              <line
                x1={hoveredX}
                y1={margin.top}
                x2={hoveredX}
                y2={margin.top + plotH}
                stroke="var(--ink-primary)"
                strokeOpacity={0.4}
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              {/* Boundary marker dots on active column */}
              <circle
                cx={hoveredX}
                cy={tier300Top[activeIndex].y}
                r={3.5}
                fill="var(--accent-emerald)"
                stroke="var(--bg-surface)"
                strokeWidth={1.5}
              />
              <circle
                cx={hoveredX}
                cy={tier600Top[activeIndex].y}
                r={3.5}
                fill="var(--accent-glacier)"
                stroke="var(--bg-surface)"
                strokeWidth={1.5}
              />
            </g>
          )}

          {/* Margin curve nodes + accessible keyboard focus points */}
          {marginCoords.map((pt, idx) => {
            const isActive = activeIndex === idx;
            const item = normalized[idx];
            const showIdleDot = count <= 14 || idx === 0 || idx === count - 1;
            return (
              <g
                key={`${item.raw.day}-${item.raw.label}-${idx}`}
                tabIndex={0}
                role="button"
                aria-label={`${item.raw.label}, Day ${item.raw.day}: $3 off ${formatPct(item.s300)}, $6 off ${formatPct(item.s600)}, $10 off ${formatPct(item.s1000)}, expected net margin ${formatDollars(item.marginCents)}`}
                onFocus={() => setActiveIndex(idx)}
                onBlur={() => setActiveIndex((prev) => (prev === idx ? null : prev))}
                style={{ cursor: 'crosshair', outline: 'none' }}
              >
                {isActive && (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={8}
                    fill="var(--ink-primary)"
                    fillOpacity={0.12}
                  />
                )}
                {(isActive || showIdleDot) && (
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={isActive ? 4.5 : 2.75}
                    fill="var(--ink-primary)"
                    stroke="var(--bg-surface)"
                    strokeWidth={1.75}
                  />
                )}
              </g>
            );
          })}

          {/* X-axis ticks & labels */}
          {xTickIndices.map((idx) => {
            const x = xForIndex(idx);
            const pt = normalized[idx].raw;
            const anchor =
              idx === 0 && count > 1
                ? 'start'
                : idx === count - 1 && count > 1
                  ? 'end'
                  : 'middle';
            return (
              <g key={`x-${idx}`}>
                <line
                  x1={x}
                  y1={margin.top + plotH}
                  x2={x}
                  y2={margin.top + plotH + 5}
                  stroke="var(--border-stone)"
                  strokeWidth={1}
                />
                <text
                  x={x}
                  y={margin.top + plotH + 19}
                  textAnchor={anchor}
                  fill="var(--ink-secondary)"
                  fontFamily="var(--font-mono)"
                  fontSize={10}
                >
                  {pt.label}
                </text>
                <text
                  x={x}
                  y={margin.top + plotH + 32}
                  textAnchor={anchor}
                  fill="var(--ink-muted)"
                  fontFamily="var(--font-mono)"
                  fontSize={9}
                >
                  D{pt.day}
                </text>
              </g>
            );
          })}
        </svg>

        {/* Precision Obsidian Hover Tooltip */}
        {hovered && activeIndex !== null && (
          <div
            role="status"
            aria-live="polite"
            style={{
              position: 'absolute',
              top: `${Math.max(4, Math.min(52, (hoveredMarginY / height) * 100 - 12))}%`,
              left: alignRight ? undefined : `calc(${tooltipLeftPct}% + 12px)`,
              right: alignRight ? `calc(${100 - tooltipLeftPct}% + 12px)` : undefined,
              pointerEvents: 'none',
              zIndex: 10,
              minWidth: 196,
              padding: '10px 12px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--bg-obsidian)',
              color: 'var(--ink-on-dark)',
              border: '1px solid var(--border-dark)',
              boxShadow: '0 12px 28px -6px rgba(13, 17, 23, 0.32)',
              fontFamily: 'var(--font-mono)',
              fontVariantNumeric: 'tabular-nums',
              fontSize: 11,
              lineHeight: 1.45,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                paddingBottom: 6,
                marginBottom: 6,
                borderBottom: '1px solid var(--border-dark)',
                fontWeight: 600,
              }}
            >
              <span>{hovered.raw.label}</span>
              <span style={{ color: 'var(--ink-on-dark-muted)' }}>
                Day {hovered.raw.day}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ color: 'var(--ink-on-dark-muted)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 7, height: 7, borderRadius: 2, background: 'var(--accent-emerald)' }} />
                  $3 off share
                </span>
                <strong>{formatPct(hovered.s300)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ color: 'var(--ink-on-dark-muted)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 7, height: 7, borderRadius: 2, background: 'var(--accent-glacier)' }} />
                  $6 off share
                </span>
                <strong>{formatPct(hovered.s600)}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                <span style={{ color: 'var(--ink-on-dark-muted)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 7, height: 7, borderRadius: 2, background: 'var(--accent-ember)' }} />
                  $10 off share
                </span>
                <strong>{formatPct(hovered.s1000)}</strong>
              </div>
            </div>

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 12,
                marginTop: 7,
                paddingTop: 6,
                borderTop: '1px solid var(--border-dark)',
              }}
            >
              <span style={{ color: 'var(--ink-on-dark-muted)' }}>Exp. margin</span>
              <strong style={{ color: '#ffffff' }}>
                {formatDollars(hovered.marginCents)}
              </strong>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export default PolicyEvolutionChart;
