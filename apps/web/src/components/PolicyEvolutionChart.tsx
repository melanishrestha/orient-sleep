import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import type { PolicyPoint, TeamReport } from '../api/types';
import { Meter } from '../pages/team/Meter';
import { NeedMore } from '../pages/team/Plain';
import { fmtPct, fmtPeople, fmtUsd, hasSample, liftReadable, RANDOM_GROUP, SMART_GROUP, subsetReadable } from '../pages/team/shared';
import { clamp, monotoneSpline } from './insights/chartMath';
import { useTooltip } from './insights/HoverTips';
import { KPI_COLORS } from './insights/metrics';

/** One color per discount, the same ones Insights uses. */
export const DISCOUNTS = [
  { label: '$3', color: KPI_COLORS.blue },
  { label: '$6', color: KPI_COLORS.violet },
  { label: '$10', color: KPI_COLORS.coral },
] as const;

const TITLE = 'Smart Pricing Over Time';
const sharesOf = (p: PolicyPoint) => [p.share_300, p.share_600, p.share_1000];

const readShares = (p: PolicyPoint) =>
  sharesOf(p).map((value, i) => `${DISCOUNTS[i]!.label} off ${fmtPct(value)}`).join(', ');

export function PolicyEvolutionChart({ rep, action }: { rep: TeamReport; action: ReactNode }) {
  const { bandit, random_holdout, policy_history: history } = rep.bandit_comparison;
  const [pinned, setPinned] = useState<{ index: number; latest: string } | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const points = history.filter((p) => hasSample(p.mature_observations));
  const canCompare = (p: PolicyPoint) =>
    subsetReadable(p.mature_observations, bandit.mature_offers, random_holdout.mature_offers);
  const last = points.length - 1;
  const latest = points[last];
  const simulated = rep.scope === 'synthetic';
  const head = (
    <div className="ix-head">
      <h2>{TITLE}</h2>
      {simulated && latest && <span className="ix-fake">FAKE</span>}
      <span className="px-action">{action}</span>
    </div>
  );

  if (!liftReadable(rep) || !latest || !canCompare(latest)) {
    return (
      <>
        {head}
        <div className="ix-empty"><NeedMore counts={[bandit.mature_offers, random_holdout.mature_offers]} /></div>
      </>
    );
  }

  // A picked day holds until new data arrives, then the chart returns to the latest day.
  const chosen = pinned?.latest === latest.policy_version ? Math.min(pinned.index, last) : last;
  const pin = (index: number) => setPinned({ index: clamp(index, 0, last), latest: latest.policy_version });
  const activeIdx = Math.min(hovered ?? chosen, last);
  const active = points[chosen]!;
  const compared = canCompare(active);
  const maxProfit = Math.max(1, ...points.filter(canCompare).flatMap((p) => [p.bandit_net_contribution_cents, p.random_net_contribution_cents]));

  return (
    <>
      {head}
      <Shares points={points} active={activeIdx} hovering={hovered !== null} onHover={setHovered} onPin={pin} />
      <div className="px-day">
        <div>
          <div className="px-stepper">
            {last > 0 && (
              <button type="button" aria-label="Earlier day" aria-disabled={chosen === 0} onClick={() => pin(chosen - 1)}>
                <i data-dir="back" />
              </button>
            )}
            <span className="px-current">
              <strong>Day {active.day_index}</strong>
              <span>{fmtPeople(active.mature_observations)}</span>
            </span>
            {last > 0 && (
              <button type="button" aria-label="Later day" aria-disabled={chosen === last} onClick={() => pin(chosen + 1)}>
                <i />
              </button>
            )}
          </div>
          <div className="px-shares" role="status" aria-atomic="true">
            <span className="ci-sr-only">Day {active.day_index}, {fmtPeople(active.mature_observations)}. </span>
            {readShares(active)}
          </div>
        </div>
        <div>
          <p className="px-caption">Net profit / offer</p>
          <dl className="px-profit">
            {([
              [SMART_GROUP, active.bandit_net_contribution_cents, ''],
              [RANDOM_GROUP, active.random_net_contribution_cents, 'muted'],
            ] as const).map(([label, cents, tone]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>
                  <Meter value={compared ? cents : 0} max={maxProfit} tone={tone} />
                  {compared ? <strong>{fmtUsd(cents)}</strong> : <span>Too early</span>}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </>
  );
}

/** Share of each discount per pricing update, stacked to 100%. Dots and stops are measured days. */
function Shares({ points, active, hovering, onHover, onPin }: {
  points: PolicyPoint[];
  active: number;
  hovering: boolean;
  onHover: (index: number | null) => void;
  onPin: (index: number) => void;
}) {
  const tooltip = useTooltip(hovering, onHover);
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

  const last = points.length - 1;
  const height = width < 520 ? 210 : 250;
  const [top, bottom, left] = [12, height - 26, 42];
  const right = Math.max(left + 1, width - 62);
  const from = points[0]!.day_index;
  const span = points[last]!.day_index - from;
  const x = (i: number) => left + (span > 0 ? (points[i]!.day_index - from) / span : 0.5) * (right - left);
  const y = (share: number) => top + (1 - share) * (bottom - top);

  // Edge b is the top of discount b; edge -1 is the floor.
  const edge = (p: PolicyPoint, b: number) => b === 2 ? 1 : sharesOf(p).slice(0, b + 1).reduce((sum, v) => sum + v, 0);
  const edgePoints = (b: number) => points.map((p, i) => [x(i), y(edge(p, b))] as const);
  const band = (b: number) => {
    if (last === 0) return `M${x(0) - 32},${y(edge(points[0]!, b))}h64V${y(edge(points[0]!, b - 1))}h-64Z`;
    return `${monotoneSpline(edgePoints(b))} ${monotoneSpline(edgePoints(b - 1).reverse()).replace('M', 'L')} Z`;
  };

  const day = points[active]!;
  const shares = sharesOf(day);
  const labels = DISCOUNTS.map((d, b) => ({ ...d, share: shares[b]!, y: y((edge(day, b) + edge(day, b - 1)) / 2) })).reverse();
  labels.forEach((label, i) => {
    label.y = Math.max(label.y, i ? labels[i - 1]!.y + 31 : top + 12);
  });
  const overflow = labels[2]!.y - (bottom - 14);
  if (overflow > 0) labels.forEach((label) => { label.y -= overflow; });

  const ticks: number[] = [];
  for (let i = last, limit = Infinity; i >= 0; i--) {
    if (x(i) <= limit) {
      ticks.push(i);
      limit = x(i) - 56;
    }
  }

  const indexAt = (e: PointerEvent<HTMLDivElement>) => {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left;
    return points.reduce((best, _, i) => (Math.abs(x(i) - px) < Math.abs(x(best) - px) ? i : best), 0);
  };
  const tip: CSSProperties = { left: clamp(x(active) + (x(active) > width / 2 ? -194 : 14), 0, Math.max(0, width - 180)), width: 180, maxWidth: '100%' };

  return (
    <div
      ref={frame}
      className="ix-plot"
      style={{ height }}
      role="img"
      aria-label={`${TITLE}. ${points.map((p) => `Day ${p.day_index}: ${readShares(p)}`).join('. ')}`}
      onPointerDown={(e) => tooltip.move(e, indexAt(e))}
      onPointerMove={(e) => tooltip.move(e, indexAt(e))}
      onPointerUp={(e) => { if (!(e.target as Element).closest('.ix-tip')) onPin(indexAt(e)); }}
      onPointerLeave={tooltip.close}
      onPointerCancel={tooltip.close}
    >
      {width > 0 && (
        <svg width={width} height={height} aria-hidden="true">
          <defs>
            {DISCOUNTS.map((d, b) => (
              <linearGradient key={d.label} id={`${gradient}-${b}`} gradientUnits="userSpaceOnUse" x1="0" x2="0" y1={top} y2={bottom}>
                <stop offset="0%" stopColor={d.color} stopOpacity={0.5} />
                <stop offset="100%" stopColor={d.color} stopOpacity={0.26} />
              </linearGradient>
            ))}
          </defs>
          {DISCOUNTS.map((d, b) => <path key={d.label} d={band(b)} stroke="#334155" strokeWidth={1.5} fill={`url(#${gradient}-${b})`} />)}
          {[0, 0.5, 1].map((f) => (
            <g key={f}>
              <line x1={left} x2={right} y1={y(f)} y2={y(f)} stroke="rgba(0,0,0,.08)" />
              <text x={left - 8} y={y(f)} textAnchor="end" dominantBaseline="central">{fmtPct(f, 0)}</text>
            </g>
          ))}
          {[0, 1].map((b) => (
            <g key={b}>
              {last > 0 && edgePoints(b).map(([cx, cy], i) => (
                <circle key={i} cx={cx} cy={cy} r={i === active ? 4 : 2.6} fill={DISCOUNTS[b]!.color} stroke="#fff" strokeWidth={i === active ? 1.4 : 1} />
              ))}
            </g>
          ))}
          {last > 0 && <line x1={x(active)} x2={x(active)} y1={top} y2={bottom} stroke="rgba(10,10,10,.3)" />}
          {ticks.map((i) => (
            <text key={i} x={x(i)} y={bottom + 20} textAnchor="middle">Day {points[i]!.day_index}</text>
          ))}
          {labels.map((label) => (
            <g key={label.label}>
              <text className="ix-end-value" x={right + 12} y={label.y - 1}>{fmtPct(label.share, 0)}</text>
              <text x={right + 12} y={label.y + 12}>{label.label} off</text>
            </g>
          ))}
        </svg>
      )}
      {hovering && (
        <div className="ix-tip" style={tip} aria-hidden="true">
          <span className="ix-tip-head">Day {day.day_index}<em>{fmtPeople(day.mature_observations)}</em></span>
          {labels.map((label) => (
            <span key={label.label} className="ix-tip-row">
              <i style={{ background: label.color }} />{label.label} off<strong>{fmtPct(label.share)}</strong>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
