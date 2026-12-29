import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { fmtPeople } from '../../pages/team/shared';
import { buildAxis, clamp, formatAxisTick, monotoneSpline, roundedBarPath } from './chartMath';
import type { ChartSpec, Metric } from './metrics';
import { RankedBars } from './RankedBars';

type PlotChart = Exclude<ChartSpec, { kind: 'rank' }>;

/** Chart shell modeled on Cosene `RosterTrend`: title left, hovered reading right, hand-drawn SVG below. */
export function MetricChart({ metric, chart, simulated, id = 'ix-chart', picked, onPick }: {
  metric: Pick<Metric, 'color'>;
  chart: ChartSpec;
  simulated: boolean;
  id?: string;
  picked?: number;
  onPick?: (index: number) => void;
}) {
  const [hovered, setHovered] = useState<number | null>(null);
  const plot = chart.kind === 'rank' ? null : chart;
  const last = plot ? plot.points.length - 1 : 0;
  const active = hovered === null ? null : Math.min(hovered, last);
  const legend = chart.legend ?? (plot?.kind === 'bar' ? plot.series : []);
  const shown = plot && (active ?? (plot.kind === 'line' ? last : null));

  return (
    <figure id={id} className="ix-chart" style={{ '--metric-color': metric.color } as CSSProperties}>
      <figcaption className="ix-head">
        <h2>{chart.title}</h2>
        {simulated && <span className="ix-fake">FAKE</span>}
        {legend.length > 0 && (
          <span className="ix-legend">
            {legend.map((s) => <span key={s.label}><i style={{ background: s.color }} />{s.label}</span>)}
          </span>
        )}
        <output className="ix-reading" aria-live="polite">
          {plot && shown !== null && (
            <>
              {plot.points[shown]!.label}
              {plot.series.length === 1
                ? <strong>{plot.points[shown]!.text ?? plot.format(plot.series[0]!.values[shown]!)}</strong>
                : <span>{fmtPeople(plot.points[shown]!.n)}</span>}
            </>
          )}
        </output>
      </figcaption>
      {chart.kind === 'rank'
        ? <RankedBars rows={chart.rows} label={chart.title} picked={picked} onPick={onPick} />
        : <Plot chart={chart} active={active} onActive={setHovered} picked={picked} onPick={onPick} />}
    </figure>
  );
}

function Plot({ chart, active, onActive, picked, onPick }: {
  chart: PlotChart;
  active: number | null;
  onActive: (index: number | null) => void;
  picked?: number;
  onPick?: (index: number) => void;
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
  const axis = buildAxis(series.flatMap((s) => [...s.values, ...(s.range?.flat() ?? [])]), unit, chart.max);
  const tickLabels = axis.ticks.map((t) => formatAxisTick(t, unit, axis.step));
  const top = 12;
  const bottom = height - (points.some((p) => p.sub) ? 42 : 26);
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
      limit = x(i) - (chart.tickGap ?? 56);
    }
  }

  const slot = plotW / count;
  const fit = (text: string) => {
    const room = Math.max(4, Math.floor(slot / 6.6));
    return bars && text.length > room ? `${text.slice(0, room - 1)}…` : text;
  };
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

  const indexAt = (e: MouseEvent<HTMLDivElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    return points.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const i = active ?? picked ?? count - 1;
    if (e.key === 'Enter' && onPick) onPick(i);
    const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: count - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onActive(clamp(next, 0, count - 1));
  };
  const summary = points
    .map((p, i) => `${p.label}: ${series.map((s) => `${s.label} ${p.text ?? format(s.values[i]!)}`).join(', ')}`)
    .join('. ');
  const tipGap = bars ? groupW / 2 + 10 : 14;
  const tipAt = (i: number): CSSProperties => {
    // A tip is too wide to sit beside the point on a phone, so it slides along the plot instead.
    if (width < 520) {
      return { left: x(i), translate: `${(-100 * x(i)) / width}%`, ...(!bars && { top: 'auto', bottom: 34 }) };
    }
    return x(i) > width / 2 ? { right: width - x(i) + tipGap } : { left: x(i) + tipGap };
  };
  const shaded = active ?? picked ?? null;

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
      onClick={onPick && ((e) => onPick(indexAt(e)))}
      onKeyDown={onKeyDown}
    >
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            {bars && [
              ...series,
              ...points.flatMap((p, i) => (p.color ? [{ id: `p${i}`, color: p.color }] : [])),
            ].map((s) => (
              <linearGradient key={s.id} id={`${gradient}-${s.id}`} x1="0" y1="0" x2="0" y2="1">
                {([[0, 0.82], [32, 0.69], [76, 0.42], [100, 0.29]] as const).map(([o, a]) => (
                  <stop key={o} offset={`${o}%`} stopColor={s.color} stopOpacity={a} />
                ))}
              </linearGradient>
            ))}
            {!bars && series.map((s) => (
              <linearGradient key={s.id} id={`${gradient}-${s.id}`} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={top} y2={bottom}>
                {([[0, 1], [16, 0.87], [40, 0.62], [68, 0.3], [84, 0.13], [94, 0.034], [100, 0]] as const).map(([o, a]) => (
                  <stop key={o} offset={`${o}%`} stopColor={s.color} stopOpacity={0.28 * a} />
                ))}
              </linearGradient>
            ))}
          </defs>

          {axis.ticks.map((t, i) => (
            <g key={t}>
              <line x1={left} x2={right} y1={y(t)} y2={y(t)} stroke={t === 0 ? 'rgba(0,0,0,.08)' : 'rgba(0,0,0,.045)'} />
              <text x={left - 8} y={y(t)} textAnchor="end" dominantBaseline="central">{tickLabels[i]}</text>
            </g>
          ))}
          {xTicks.map((i) => (
            <text key={i} x={x(i)} y={bottom + 20} textAnchor={bars ? 'middle' : i === 0 ? 'start' : i === count - 1 && series.length === 1 ? 'end' : 'middle'}>
              {fit(points[i]!.tick ?? points[i]!.label)}
              {points[i]!.sub && <tspan x={x(i)} dy={15} className="ix-sub">{fit(points[i]!.sub!)}</tspan>}
            </text>
          ))}

          {shaded !== null && (bars
            ? <rect x={x(shaded) - slot * 0.46} y={top} width={slot * 0.92} height={plotH} rx={3} fill="rgba(0,0,0,.035)" />
            : active !== null && <line x1={x(active)} x2={x(active)} y1={top} y2={bottom} stroke="#d4d4d8" />)}

          {bars && series.map((s, b) => s.values.map((v, i) => {
            const bx = x(i) - groupW / 2 + b * (barW + gap);
            const range = s.range?.[i];
            const mid = bx + barW / 2;
            return (
              <g key={`${s.id}-${i}`} className="ix-fade" opacity={active === null || active === i ? 1 : 0.72}>
                <path d={roundedBarPath(bx, baseline, barW, baseline - y(v))} fill={points[i]!.color ? `url(#${gradient}-p${i})` : `url(#${gradient}-${s.id})`} />
                {range && (
                  <path
                    d={`M${mid},${y(range[0])}V${y(range[1])}M${mid - 5},${y(range[0])}h10M${mid - 5},${y(range[1])}h10`}
                    stroke={s.color} strokeWidth={1.6} strokeLinecap="round" fill="none"
                  />
                )}
                <text className="ix-bar-value" x={mid} y={(range ? y(range[1]) : y(v)) - 8} textAnchor="middle">{points[i]!.text ?? format(v)}</text>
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
          {chart.mark && (() => {
            const { index, text } = chart.mark;
            const [mx, my] = [x(index), y(series[0]!.values[index]!)];
            const end = mx > width - 130;
            return (
              <g className="ix-mark">
                <circle cx={mx} cy={my} r={4.5} />
                <text x={mx + (end ? 0 : 8)} y={end ? my + 22 : my - 12} textAnchor={end ? 'end' : 'start'}>{text}</text>
              </g>
            );
          })()}
          {endLabels.map(({ s, value, y: ly }) => (
            <g key={s.id}>
              <text className="ix-end-value" x={right + 12} y={ly - 1}>{format(value)}</text>
              <text x={right + 12} y={ly + 12} style={{ fill: s.color }}>{s.label}</text>
            </g>
          ))}
        </svg>
      )}
      {active !== null && (
        <div className="ix-tip" style={tipAt(active)}>
          <span className="ix-tip-head">{points[active]!.label}<em>{fmtPeople(points[active]!.n)}</em></span>
          {series.map((s) => (
            <span key={s.id} className="ix-tip-row">
              <i style={{ background: points[active]!.color ?? s.color }} />{s.label}<strong>{points[active]!.text ?? format(s.values[active]!)}</strong>
            </span>
          ))}
          {points[active]!.details?.map(([label, value]) => (
            <span key={label} className="ix-tip-row"><i />{label}<strong>{value}</strong></span>
          ))}
          {series[0]?.range && (
            <span className="ix-tip-row"><i />Likely range<strong>{series[0].range[active]!.map(format).join(' to ')}</strong></span>
          )}
        </div>
      )}
    </div>
  );
}
