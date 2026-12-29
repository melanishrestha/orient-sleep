import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { fmtInt } from '../../pages/team/shared';
import { buildAxis, clamp, formatAxisTick, monotoneSpline, roundedBarPath } from './chartMath';
import type { ChartSpec, Metric } from './metrics';
import { RankedBars } from './RankedBars';

type PlotChart = Exclude<ChartSpec, { kind: 'rank' }>;

/** Chart shell modeled on Cosene `RosterTrend`: title left, hovered reading right, hand-drawn SVG below. */
export function MetricChart({ metric, chart, simulated }: { metric: Metric; chart: ChartSpec; simulated: boolean }) {
  const [hovered, setHovered] = useState<number | null>(null);
  const plot = chart.kind === 'rank' ? null : chart;
  const last = plot ? plot.points.length - 1 : 0;
  const active = hovered === null ? null : Math.min(hovered, last);
  const shown = plot && (active ?? (plot.kind === 'line' ? last : null));

  return (
    <figure id="ix-chart" className="ix-chart" style={{ '--metric-color': metric.color } as CSSProperties}>
      <figcaption className="ix-head">
        <h2>{chart.title}</h2>
        {simulated && <span className="ix-fake">FAKE</span>}
        {plot && plot.kind === 'bar' && (
          <span className="ix-legend">
            {plot.series.map((s) => <span key={s.id}><i style={{ background: s.color }} />{s.label}</span>)}
          </span>
        )}
        <output className="ix-reading" aria-live="polite">
          {plot && shown !== null && (
            <>
              {plot.points[shown]!.label}
              {plot.series.length === 1
                ? <strong>{plot.format(plot.series[0]!.values[shown]!)}</strong>
                : <span>n={fmtInt(plot.points[shown]!.n)}</span>}
            </>
          )}
        </output>
      </figcaption>
      {chart.kind === 'rank'
        ? <RankedBars rows={chart.rows} label={chart.title} />
        : <Plot chart={chart} active={active} onActive={setHovered} />}
    </figure>
  );
}

function Plot({ chart, active, onActive }: {
  chart: PlotChart;
  active: number | null;
  onActive: (index: number | null) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const gradient = useId().replace(/:/g, '');
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!frame.current) return;
    setWidth(frame.current.clientWidth);
    const observer = new ResizeObserver(([entry]) => entry && setWidth(entry.contentRect.width));
    observer.observe(frame.current);
    return () => observer.disconnect();
  }, []);

  const { points, series, unit, format } = chart;
  const bars = chart.kind === 'bar';
  const count = points.length;
  const height = width < 520 ? 210 : 250;
  const axis = buildAxis(series.flatMap((s) => [...s.values, ...(s.range?.flat() ?? [])]), unit);
  const tickLabels = axis.ticks.map((t) => formatAxisTick(t, unit, axis.step));
  const top = 12;
  const bottom = height - 26;
  const left = Math.max(...tickLabels.map((t) => t.length)) * 6.6 + 10;
  const right = Math.max(left + 1, width - (!bars && series.length > 1 ? 88 : 14));
  const plotW = right - left;
  const plotH = bottom - top;
  const y = (v: number) => axis.yAt(v, top, plotH);
  const baseline = y(0);

  // Real day spacing on lines, equal slots on bars.
  const from = points[0]?.pos ?? 0;
  const span = (points[count - 1]?.pos ?? 0) - from;
  const x = (i: number) => {
    if (bars) return left + ((i + 0.5) / count) * plotW;
    return left + (span > 0 ? ((points[i]!.pos ?? from) - from) / span : count > 1 ? i / (count - 1) : 0.5) * plotW;
  };

  // Keep the last tick, then any earlier one that clears its neighbor.
  const xTicks: number[] = [];
  for (let i = count - 1, limit = Infinity; i >= 0; i--) {
    if (bars || x(i) <= limit) {
      xTicks.push(i);
      limit = x(i) - 56;
    }
  }

  const slot = plotW / count;
  const groupW = Math.min(series.length === 1 ? 92 : series.length * 58, slot * (series.length === 1 ? 0.56 : 0.72));
  const gap = series.length > 1 ? 3 : 0;
  const barW = (groupW - gap * (series.length - 1)) / series.length;

  const endLabels = bars || series.length < 2 ? [] : series
    .map((s) => ({ s, value: s.values[count - 1]!, y: y(s.values[count - 1]!) }))
    .sort((a, b) => a.y - b.y);
  endLabels.forEach((label, i) => {
    const prev = endLabels[i - 1];
    if (prev) label.y = Math.max(label.y, prev.y + 31);
  });
  const overflow = (endLabels.at(-1)?.y ?? 0) - (bottom - 12);
  if (overflow > 0) endLabels.forEach((label) => { label.y -= overflow; });

  const indexAt = (e: PointerEvent<HTMLDivElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    return points.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const i = active ?? count - 1;
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: count - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onActive(clamp(next, 0, count - 1));
  };
  const summary = points
    .map((p, i) => `${p.label}: ${series.map((s) => `${s.label} ${format(s.values[i]!)}`).join(', ')}`)
    .join('. ');
  const tipGap = bars ? groupW / 2 + 10 : 14;
  const flip = active !== null && x(active) > left + plotW / 2;

  return (
    <div
      ref={frame}
      className="ix-plot"
      style={{ height }}
      role="group"
      aria-label={`${chart.title}. ${summary}`}
      tabIndex={0}
      onPointerDown={(e) => onActive(indexAt(e))}
      onPointerMove={(e) => onActive(indexAt(e))}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') onActive(null); }}
      onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) onActive(count - 1); }}
      onBlur={() => onActive(null)}
      onKeyDown={onKeyDown}
    >
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            {series.map((s) => (bars ? (
              <linearGradient key={s.id} id={`${gradient}-${s.id}`} x1="0" y1="0" x2="0" y2="1">
                {([[0, 0.82], [32, 0.69], [76, 0.42], [100, 0.29]] as const).map(([o, a]) => (
                  <stop key={o} offset={`${o}%`} stopColor={s.color} stopOpacity={a} />
                ))}
              </linearGradient>
            ) : (
              <linearGradient key={s.id} id={`${gradient}-${s.id}`} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={top} y2={bottom}>
                {([[0, 1], [16, 0.87], [40, 0.62], [68, 0.3], [84, 0.13], [94, 0.034], [100, 0]] as const).map(([o, a]) => (
                  <stop key={o} offset={`${o}%`} stopColor={s.color} stopOpacity={0.28 * a} />
                ))}
              </linearGradient>
            )))}
          </defs>

          {axis.ticks.map((t, i) => (
            <g key={t}>
              <line x1={left} x2={right} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'rgba(0,0,0,.08)' : 'rgba(0,0,0,.045)'} />
              <text x={left - 8} y={y(t)} textAnchor="end" dominantBaseline="central">{tickLabels[i]}</text>
            </g>
          ))}
          {xTicks.map((i) => (
            <text key={i} x={x(i)} y={height - 6} textAnchor={bars ? 'middle' : i === 0 ? 'start' : i === count - 1 && series.length === 1 ? 'end' : 'middle'}>
              {points[i]!.label}
            </text>
          ))}

          {active !== null && (bars
            ? <rect x={x(active) - slot * 0.46} y={top} width={slot * 0.92} height={plotH} rx={3} fill="rgba(0,0,0,.035)" />
            : <line x1={x(active)} x2={x(active)} y1={top} y2={bottom} stroke="#d4d4d8" />)}

          {bars && series.map((s, b) => s.values.map((v, i) => {
            const bx = x(i) - groupW / 2 + b * (barW + gap);
            const range = s.range?.[i];
            const mid = bx + barW / 2;
            return (
              <g key={`${s.id}-${i}`} className="ix-fade" opacity={active === null || active === i ? 1 : 0.72}>
                <path d={roundedBarPath(bx, baseline, barW, baseline - y(v))} fill={`url(#${gradient}-${s.id})`} />
                {range && (
                  <path
                    d={`M${mid},${y(range[0])}V${y(range[1])}M${mid - 5},${y(range[0])}h10M${mid - 5},${y(range[1])}h10`}
                    stroke={s.color} strokeWidth={1.6} strokeLinecap="round" fill="none"
                  />
                )}
                <text className="ix-bar-value" x={mid} y={(range ? y(range[1]) : y(v)) - 8} textAnchor="middle">{format(v)}</text>
              </g>
            );
          }))}

          {!bars && series.map((s) => {
            const pts = s.values.map((v, i) => [x(i), y(v)] as const);
            const line = monotoneSpline(pts);
            return (
              <g key={s.id}>
                {series.length === 1 && <path d={`${line} L${x(count - 1)},${baseline} L${x(0)},${baseline} Z`} fill={`url(#${gradient}-${s.id})`} />}
                <path d={line} fill="none" stroke={s.color} strokeWidth={series.length === 1 ? 1.95 : 1.6} strokeLinecap="round" />
                {pts.map(([px, py], i) => (
                  <circle key={i} cx={px} cy={py} r={active === i ? 4 : 2.6} fill={s.color} stroke="#fff" strokeWidth={active === i ? 1.4 : 1} />
                ))}
              </g>
            );
          })}
          {endLabels.map(({ s, value, y: ly }) => (
            <g key={s.id}>
              <text className="ix-end-value" x={right + 12} y={ly - 1}>{format(value)}</text>
              <text x={right + 12} y={ly + 12} style={{ fill: s.color }}>{s.label}</text>
            </g>
          ))}
        </svg>
      )}
      {active !== null && (
        <div className="ix-tip" style={flip ? { right: width - x(active) + tipGap } : { left: x(active) + tipGap }}>
          <span className="ix-tip-head">{points[active]!.label}<em>n={fmtInt(points[active]!.n)}</em></span>
          {series.map((s) => (
            <span key={s.id} className="ix-tip-row">
              <i style={{ background: s.color }} />{s.label}<strong>{format(s.values[active]!)}</strong>
            </span>
          ))}
          {series[0]?.range && (
            <span className="ix-tip-row"><i />95% CI<strong>{series[0].range[active]!.map(format).join(' to ')}</strong></span>
          )}
        </div>
      )}
    </div>
  );
}
