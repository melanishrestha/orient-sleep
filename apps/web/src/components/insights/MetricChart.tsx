import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { fmtPeople } from '../../pages/team/shared';
import { buildAxis, buildWindow, clamp, formatAxisTick, monotoneSpline, roundedBarPath } from './chartMath';
import type { ChartSpec, Metric } from './metrics';
import { useTooltip } from './HoverTips';
import { RankedBars } from './RankedBars';

type PlotChart = Exclude<ChartSpec, { kind: 'rank' }>;

const DASHES = [undefined, '8 4', '2 4', '9 4 2 4', '4 3'];

/** Tip labels wrap when space is short. Numbers stay whole. */
const TIP: CSSProperties = { width: 'max-content', gridTemplateColumns: 'minmax(0, 1fr)', whiteSpace: 'normal', overflowWrap: 'anywhere' };
const WHOLE: CSSProperties = { flex: 'none', whiteSpace: 'nowrap' };

/** Every value at one point, in words. */
function readPoint({ points, series, format, mark }: PlotChart, i: number) {
  const point = points[i]!;
  return [
    point.label, point.sub, fmtPeople(point.n),
    ...series.map((s) => {
      const range = s.range?.[i];
      return `${s.label} ${point.text ?? format(s.values[i]!)}`
        + (range ? `, Likely range ${range.map(format).join(' to ')}` : '');
    }),
    ...(point.details ?? []).map(([label, value]) => `${label} ${value}`),
    mark?.index === i && mark.text,
  ].filter(Boolean).join('. ');
}

/** Short charts read out in full. Long ones read as start, end, low and high per series. */
function summarize(chart: PlotChart): string {
  const { points, series, format } = chart;
  if (points.length * series.length <= 12) return points.map((_, i) => readPoint(chart, i)).join('. ');
  const at = (i: number) => points[i]!.label;
  return [`${points.length} points, ${at(0)} to ${at(points.length - 1)}`, ...series.map(({ label, values }) => {
    const [low, high] = [Math.min(...values), Math.max(...values)];
    return `${label}: starts ${format(values[0]!)}, ends ${format(values.at(-1)!)}, `
      + `low ${format(low)} at ${at(values.indexOf(low))}, high ${format(high)} at ${at(values.indexOf(high))}`;
  })].join('. ');
}

let ruler: CanvasRenderingContext2D | null = null;
/** Digits measure as zeros because the page sets them in tabular figures. */
function textWidth(text: string, size: number, family: string, weight = 400): number {
  ruler ??= document.createElement('canvas').getContext('2d');
  if (!ruler) return text.length * size * 0.6;
  ruler.font = `${weight} ${size}px ${family}`;
  return ruler.measureText(text.replace(/\d/g, '0')).width;
}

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
  const plot = chart.kind === 'rank' || chart.points.length === 0 ? null : chart;
  const last = plot ? plot.points.length - 1 : 0;
  const active = hovered === null ? null : Math.min(hovered, last);
  const legend = chart.legend ?? (plot?.kind === 'bar' ? plot.series : []);
  const shown = active ?? last;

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
        {/* A fixed basis keeps the header from rewrapping as the reading changes. */}
        {plot?.kind === 'line' && (
          <span className="ix-reading" aria-hidden="true" style={{ flex: '1 1 132px', minWidth: 0, justifyContent: 'flex-end' }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{plot.points[shown]!.label}</span>
            {plot.series.length === 1
              ? <strong>{plot.points[shown]!.text ?? plot.format(plot.series[0]!.values[shown]!)}</strong>
              : <span style={{ whiteSpace: 'nowrap' }}>{fmtPeople(plot.points[shown]!.n)}</span>}
          </span>
        )}
        {plot && <output aria-live="polite" className="ci-sr-only">{active !== null && readPoint(plot, active)}</output>}
      </figcaption>
      {chart.kind === 'rank'
        ? <RankedBars rows={chart.rows} label={chart.title} picked={picked} onPick={onPick} />
        : plot && <Plot chart={plot} active={active} onActive={setHovered} picked={picked} onPick={onPick} />}
      {plot && (
        <details className="ci-more">
          <summary>Data points<span className="ci-sr-only"> for {chart.title}</span></summary>
          <ol>{plot.points.map((_, i) => <li key={i}>{readPoint(plot, i)}</li>)}</ol>
        </details>
      )}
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
  const marks = useRef<SVGGElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const gradient = useId().replace(/:/g, '');
  const [{ width, family }, setFrame] = useState({ width: 0, family: 'sans-serif' });
  useLayoutEffect(() => {
    const el = frame.current;
    if (!el) return;
    const measure = () => setFrame({
      width: Math.floor(el.clientWidth),
      family: getComputedStyle(el).getPropertyValue('--font-ui').trim() || 'sans-serif',
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    let live = true;
    // Text is measured, so measure again once the web font replaces the fallback.
    void document.fonts?.ready.then(() => live && measure());
    return () => { live = false; observer.disconnect(); };
  }, []);

  const { points, series, unit, format } = chart;
  const bars = chart.kind === 'bar';
  const count = points.length;
  const wide = (text: string, size = 11, weight = 400) => textWidth(text, size, family, weight);
  const clip = (text: string, room: number) => {
    if (wide(text) <= room) return text;
    let end = text.length - 1;
    while (end > 1 && wide(`${text.slice(0, end).trimEnd()}…`) > room) end--;
    return `${text.slice(0, end).trimEnd()}…`;
  };

  const height = width < 520 ? 210 : 250;
  const axis = !bars && chart.min !== undefined && chart.max !== undefined
    ? buildWindow(chart.min, chart.max)
    : buildAxis(series.flatMap((s) => [...s.values, ...(s.range?.flat() ?? [])]), unit, chart.max);
  const tickLabels = axis.ticks.map((t) => formatAxisTick(t, unit, axis.step));
  const below = axis.ticks[0]! < 0;
  const top = bars ? 24 : 14;
  // Values of bars that hang down sit under them, above the axis text.
  const bottom = height - (points.some((p) => p.sub) ? 42 : 26) - (bars && below ? 18 : 0);
  const left = Math.ceil(Math.max(...tickLabels.map((t) => wide(t)))) + 12;
  const ends = !bars && series.length > 1;
  // Long names shorten to protect the plot. Values never do.
  const endRoom = ends ? Math.ceil(Math.max(
    ...series.map((s) => wide(format(s.values[count - 1]!), 13, 600)),
    Math.min(width * 0.3, Math.max(...series.map((s) => wide(s.label)))),
  )) + 2 : 0;
  const right = Math.max(left + 1, Math.floor(width - (ends ? endRoom + 14 : 14)));
  const plotW = right - left;
  const plotH = bottom - top;
  const y = (v: number) => axis.yAt(v, top, plotH);
  const crisp = (v: number) => Math.round(v - 0.5) + 0.5;
  const baseline = Math.min(bottom, y(0));

  // Real day spacing on lines, equal slots on bars.
  const from = points[0]!.pos ?? 0;
  const span = (points[count - 1]!.pos ?? 0) - from;
  const slot = plotW / count;
  const x = (i: number) => {
    if (bars) return left + (i + 0.5) * slot;
    return crisp(left + (span > 0 ? ((points[i]!.pos ?? from) - from) / span : count > 1 ? i / (count - 1) : 0.5) * plotW);
  };

  const names = points.map((p) => [p.tick ?? p.label, p.sub ?? ''] as const);
  const xTicks: Array<{ i: number; at: number; name: string; sub: string }> = [];
  if (bars) {
    // Name every bar while a readable stub fits, otherwise every nth one.
    const need = Math.min(48, Math.max(...names.flat().map((t) => wide(t)))) + 6;
    const every = Math.ceil(need / slot);
    const room = slot * every - 6;
    for (let i = 0; i < count; i += every) {
      const [name, sub] = names[i]!.map((t) => clip(t, room)) as [string, string];
      const half = Math.max(wide(name), wide(sub)) / 2;
      xTicks.push({ i, at: clamp(x(i), half, Math.max(half, width - half)), name, sub });
    }
  } else {
    // Keep the last tick, then any earlier one that clears its neighbor.
    for (let i = count - 1, edge = Infinity, limit = Infinity; i >= 0; i--) {
      const name = clip(names[i]![0], Math.min(160, width * 0.4));
      const half = wide(name) / 2;
      const at = clamp(x(i), half, Math.max(half, width - half));
      if (x(i) > limit || at + half > edge) continue;
      xTicks.push({ i, at, name, sub: '' });
      edge = at - half - 10;
      limit = x(i) - (chart.tickGap ?? 56);
    }
  }

  const groupW = Math.min(series.length === 1 ? 92 : series.length * 58, slot * (series.length === 1 ? 0.56 : 0.72));
  const gap = series.length > 1 ? Math.min(3, groupW / series.length / 4) : 0;
  const barW = (groupW - gap * (series.length - 1)) / series.length;
  // Values print over the bars only when every one of them fits. The tip always has them.
  const valueText = (s: number, i: number) => points[i]!.text ?? format(series[s]!.values[i]!);
  const valueRoom = series.length === 1 ? slot - 6 : barW + gap - 2;
  const valueSize = bars && [13, 12, 11].find((size) =>
    series.every((s, b) => s.values.every((_, i) => wide(valueText(b, i), size, 600) <= valueRoom)));
  // Where the value of a bar sits: past its end, clear of any whisker.
  const valueY = (s: (typeof series)[number], i: number) => {
    const v = s.values[i]!;
    const [low, high] = s.range?.[i] ?? [v, v];
    return v < 0 ? y(Math.min(v, low)) + 17 : y(Math.max(v, high)) - 8;
  };

  const endLabels = !ends ? [] : series
    .map((s) => ({ s, value: s.values[count - 1]!, from: y(s.values[count - 1]!), y: y(s.values[count - 1]!) }))
    .sort((a, b) => a.y - b.y);
  const pitch = Math.min(31, (plotH - 14) / Math.max(1, series.length - 1));
  endLabels.forEach((label, i) => { label.y = Math.max(label.y, i ? endLabels[i - 1]!.y + pitch : top + 2); });
  for (let i = endLabels.length - 1, limit = bottom - 12; i >= 0; i--, limit -= pitch) {
    endLabels[i]!.y = Math.min(endLabels[i]!.y, limit);
  }

  // Marks rise into place once, when the chart first has a size.
  const ready = width > 0;
  useLayoutEffect(() => {
    if (!ready || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    marks.current?.animate(
      [{ opacity: 0, transform: 'scaleY(.9)' }, { opacity: 1, transform: 'none' }],
      { duration: 320, easing: 'cubic-bezier(.2, .7, .2, 1)' },
    );
  }, [ready]);

  // Place the tip before paint: beside the point, else over or under it, always inside the frame.
  useLayoutEffect(() => {
    const el = tip.current;
    if (!el || active === null) return;
    Object.assign(el.style, { maxWidth: `${width}px`, minWidth: '' });
    const px = x(active);
    const reach = bars ? groupW / 2 + 10 : 14;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const rooms = [width - px - reach, px - reach] as const;
    const tops = series.flatMap((s) => (bars ? [valueY(s, active) - 12, y(s.values[active]!)] : [y(s.values[active]!)]));
    const over = Math.min(...tops) - 8;
    const under = Math.max(...tops) + 8;
    const put = (l: number, t: number) => {
      el.style.left = `${clamp(l, 0, Math.max(0, width - el.offsetWidth))}px`;
      el.style.top = `${clamp(t, 0, Math.max(0, height - el.offsetHeight))}px`;
    };
    const rightSide = px <= width / 2;
    const fits = [rooms[0] >= w, rooms[1] >= w] as const;
    if (fits[0] && (rightSide || !fits[1])) put(px + reach, 8);
    else if (fits[1]) put(px - reach - w, 8);
    else if (height - under >= h) put(px - w / 2, Math.min(height - h, Math.max(under, bottom - h - 6)));
    else if (over >= h) put(px - w / 2, over - h);
    else {
      const room = Math.max(...rooms);
      Object.assign(el.style, { maxWidth: `${room}px`, minWidth: '0' });
      if (room >= 96 && el.offsetHeight <= height) put(room === rooms[0] ? px + reach : px - reach - el.offsetWidth, 8);
      else {
        Object.assign(el.style, { maxWidth: `${width}px`, minWidth: '' });
        put(px - w / 2, height - h);
      }
    }
  });

  // A tap elsewhere puts the tip away on touch screens, where nothing ever "leaves".
  const isActive = active !== null;
  const tooltip = useTooltip(isActive, onActive);
  useEffect(() => {
    if (!isActive) return;
    const away = (e: PointerEvent) => { if (!frame.current?.contains(e.target as Node)) onActive(null); };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [isActive, onActive]);

  const indexAt = (e: MouseEvent<HTMLDivElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    return points.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0);
  };
  const rest = picked ?? count - 1;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape') return onActive(null);
    if (e.key === 'Enter') return onPick?.(active ?? rest);
    const next = {
      ArrowLeft: active === null ? rest : active - 1,
      ArrowRight: active === null ? rest : active + 1,
      Home: 0,
      End: count - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onActive(clamp(next, 0, count - 1));
  };
  const shadeW = Math.min(slot * 0.92, groupW + 56);
  const shaded = active ?? picked ?? null;
  // On a crowded line only the hovered point keeps its dot.
  const dots = count < 2 || plotW / (count - 1) >= 10;
  const zero = `${(100 * (baseline - top)) / plotH}%`;

  return (
    <div
      ref={frame}
      className="ix-plot"
      style={{ height }}
      role="group"
      aria-label={`${chart.title}. Use left and right arrows to explore, Home and End to jump, Escape to dismiss.${onPick ? ' Press Enter to select.' : ''} ${summarize(chart)}`}
      tabIndex={0}
      onPointerDown={(e) => tooltip.move(e, indexAt(e))}
      onPointerMove={(e) => tooltip.move(e, indexAt(e))}
      onPointerLeave={(e) => { if (e.pointerType === 'mouse') tooltip.close(); }}
      onPointerCancel={tooltip.close}
      onFocus={(e) => { if (e.currentTarget.matches(':focus-visible')) onActive(rest); }}
      onBlur={() => onActive(null)}
      onClick={onPick && ((e) => { if (!tip.current?.contains(e.target as Node)) onPick(indexAt(e)); })}
      onKeyDown={onKeyDown}
    >
      {ready && (
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            {bars && [
              ...series.map((s, b) => ({ id: `s${b}`, color: s.color })),
              ...points.flatMap((p, i) => (p.color ? [{ id: `p${i}`, color: p.color }] : [])),
            ].flatMap((s) => (below ? ['', '-down'] : ['']).map((down) => (
              <linearGradient key={s.id + down} id={`${gradient}-${s.id}${down}`} x1="0" y1={down ? 1 : 0} x2="0" y2={down ? 0 : 1}>
                {([[0, 0.68], [32, 0.59], [76, 0.42], [100, 0.29]] as const).map(([o, a]) => (
                  <stop key={o} offset={`${o}%`} stopColor={s.color} stopOpacity={a} />
                ))}
              </linearGradient>
            )))}
            {!bars && series.length === 1 && (
              <linearGradient id={`${gradient}-area`} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={top} y2={bottom}>
                {below ? (
                  <>
                    <stop offset="0%" stopColor={series[0]!.color} stopOpacity={0.24} />
                    <stop offset={zero} stopColor={series[0]!.color} stopOpacity={0} />
                    <stop offset="100%" stopColor={series[0]!.color} stopOpacity={0.24} />
                  </>
                ) : ([[0, 1], [16, 0.87], [40, 0.62], [68, 0.3], [84, 0.13], [94, 0.034], [100, 0]] as const).map(([o, a]) => (
                  <stop key={o} offset={`${o}%`} stopColor={series[0]!.color} stopOpacity={0.28 * a} />
                ))}
              </linearGradient>
            )}
          </defs>

          {axis.ticks.map((t, i) => (
            <g key={t}>
              <line x1={left} x2={right} y1={crisp(y(t))} y2={crisp(y(t))} stroke={t === 0 ? 'rgba(0,0,0,.08)' : 'rgba(0,0,0,.045)'} />
              <text x={left - 8} y={y(t)} textAnchor="end" dominantBaseline="central">{tickLabels[i]}</text>
            </g>
          ))}
          {xTicks.map(({ i, at, name, sub }) => (
            <text key={i} x={at} y={height - (points.some((p) => p.sub) ? 22 : 6)} textAnchor="middle">
              {name}
              {sub && <tspan x={at} dy={15} className="ix-sub">{sub}</tspan>}
            </text>
          ))}

          {shaded !== null && (bars
            ? <rect x={x(shaded) - shadeW / 2} y={top} width={shadeW} height={plotH} rx={3} fill="rgba(0,0,0,.035)" />
            : active !== null && <line x1={x(active)} x2={x(active)} y1={top} y2={bottom} stroke="#d4d4d8" />)}

          <g ref={marks} style={{ transformOrigin: `0 ${baseline}px` }}>
            {bars && series.map((s, b) => s.values.map((v, i) => {
              const bx = x(i) - groupW / 2 + b * (barW + gap);
              const range = s.range?.[i];
              const mid = bx + barW / 2;
              const cap = Math.min(5, barW / 2);
              return (
                <g key={`${s.id}-${i}`} className="ix-fade" opacity={active === null || active === i ? 1 : 0.88}>
                  <path stroke="#334155" strokeWidth={1.25} d={roundedBarPath(bx, baseline, barW, baseline - y(v))} fill={`url(#${gradient}-${points[i]!.color ? `p${i}` : `s${b}`}${v < 0 ? '-down' : ''})`} />
                  {range && (
                    <path
                      d={`M${mid},${y(range[0])}V${y(range[1])}M${mid - cap},${y(range[0])}h${2 * cap}M${mid - cap},${y(range[1])}h${2 * cap}`}
                      stroke="#101828" strokeWidth={1.8} strokeLinecap="round" fill="none"
                    />
                  )}
                  {valueSize && (
                    <text className="ix-bar-value" style={{ fontSize: valueSize }} x={mid} y={valueY(s, i)} textAnchor="middle">{valueText(b, i)}</text>
                  )}
                </g>
              );
            }))}

            {!bars && series.map((s, index) => {
              const pts = s.values.map((v, i) => [x(i), y(v)] as const);
              const line = monotoneSpline(pts);
              return (
                <g key={s.id}>
                  {series.length === 1 && <path d={`${line} L${x(count - 1)},${baseline} L${x(0)},${baseline} Z`} fill={`url(#${gradient}-area)`} />}
                  <path d={line} fill="none" stroke={s.color} strokeDasharray={DASHES[index]} strokeWidth={2} strokeLinecap="round" />
                  {pts.map(([px, py], i) => (dots || active === i) && (
                    <circle key={i} cx={px} cy={py} r={active === i ? 4 : 2.6} fill={s.color} stroke="#fff" strokeWidth={active === i ? 1.4 : 1} />
                  ))}
                </g>
              );
            })}
            {chart.mark && points[chart.mark.index] && (() => {
              const { index, text } = chart.mark;
              const [mx, my] = [x(index), y(series[0]!.values[index]!)];
              const w = wide(text, 12, 600);
              const end = mx + 8 + w > width || my - 24 < 0;
              const at = clamp(end ? mx : mx + 8 + w, w, width);
              return (
                <g className="ix-mark">
                  <circle cx={mx} cy={my} r={4.5} />
                  <text className="ix-fade" opacity={active === null ? 1 : 0} x={at} y={end && my + 26 < bottom ? my + 22 : my - 12} textAnchor="end">{text}</text>
                </g>
              );
            })()}
            {endLabels.map(({ s, value, from: ly, y: ty }) => (
              <g key={s.id}>
                <path d={`M${right + 5},${ly}L${right + 10},${ty}`} stroke={s.color} strokeLinecap="round" />
                <text className="ix-end-value" x={right + 14} y={ty - 1}>{format(value)}</text>
                <text x={right + 14} y={ty + 12}>{clip(s.label, endRoom)}</text>
              </g>
            ))}
          </g>
        </svg>
      )}
      {active !== null && (
        <div ref={tip} className="ix-tip" aria-hidden="true" style={TIP}>
          <span className="ix-tip-head" style={{ flexWrap: 'wrap', gap: '0 14px' }}>{points[active]!.label}<em style={WHOLE}>{fmtPeople(points[active]!.n)}</em></span>
          {series.map((s) => (
            <span key={s.id} className="ix-tip-row">
              <i style={{ background: points[active]!.color ?? s.color }} />{s.label}<strong style={WHOLE}>{points[active]!.text ?? format(s.values[active]!)}</strong>
            </span>
          ))}
          {points[active]!.details?.map(([label, value]) => (
            <span key={label} className="ix-tip-row"><i />{label}<strong style={WHOLE}>{value}</strong></span>
          ))}
          {series[0]?.range && (
            <span className="ix-tip-row"><i />Likely range<strong style={WHOLE}>{series[0].range[active]!.map(format).join(' to ')}</strong></span>
          )}
        </div>
      )}
    </div>
  );
}
