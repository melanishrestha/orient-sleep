import { useState } from 'react';
import type { PolicyPoint } from '../api/types';
import { fmtInt, fmtPct, fmtUsd } from '../pages/team/shared';

export interface PolicyEvolutionChartProps {
  points: PolicyPoint[];
}

const discounts = [3, 6, 10];
const colors = ['var(--status-blue-bg)', 'var(--status-green-bg)', 'var(--status-red-bg)'];

function describe(p: PolicyPoint) {
  return `Day ${p.day_index}, n=${fmtInt(p.mature_observations)}, $3 ${fmtPct(p.share_300, 0)}, $6 ${fmtPct(p.share_600, 0)}, $10 ${fmtPct(p.share_1000, 0)}, bandit ${fmtUsd(p.bandit_net_contribution_cents)}, random ${fmtUsd(p.random_net_contribution_cents)}`;
}

export function PolicyEvolutionChart({ points: history }: PolicyEvolutionChartProps) {
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const points = history.filter((p) => p.mature_observations >= 20);
  const last = points.length - 1;
  const latest = points[last];

  if (!latest) {
    return (
      <div className="ci-empty-chart">
        {history.length
          ? `Collecting · n=${fmtInt(history[history.length - 1]!.mature_observations)}`
          : 'No policy snapshots yet. Snapshots record automatically once 7-day outcomes mature.'}
      </div>
    );
  }

  const activeIdx = Math.min(hovered ?? selected ?? last, last);
  const active = points[activeIdx]!;
  const maxMargin = Math.max(1, ...points.map((p) =>
    Math.ceil(Math.max(p.bandit_net_contribution_cents, p.random_net_contribution_cents) / 100)
  )) * 100;
  const x = (i: number) => last ? i / last * 100 : 50;
  const margin = (v: number) => (1 - v / maxMargin) * 100;
  const line = (values: number[]) => values.map((v, i) => `${x(i)},${v}`).join(' ');
  const bandit = points.map((p) => margin(p.bandit_net_contribution_cents));
  const random = points.map((p) => margin(p.random_net_contribution_cents));
  const ticks = [...new Set([0, Math.round(last / 2), last])];
  const summary = last ? `${describe(points[0]!)}. ${describe(latest)}` : describe(latest);

  return (
    <div className="ci-chart-wrap">
      <div className="ci-chart-legend">
        <div className="ci-legend-group">
          {discounts.map((discount, i) => (
            <span key={discount}><i className="ci-swatch" style={{ background: colors[i] }} />${discount} off</span>
          ))}
        </div>
        <div className="ci-legend-group">
          <span><i className="ci-line-swatch solid" />Bandit net / offer</span>
          <span><i className="ci-line-swatch dashed" />Random holdout</span>
        </div>
      </div>
      <div className="ci-chart-readout mono">
        {last > 0 ? (
          <select
            className="ci-select"
            aria-label="Policy day"
            value={activeIdx}
            onChange={(e) => setSelected(Number(e.target.value))}
          >
            {points.map((p, i) => <option key={p.policy_version} value={i}>Day {p.day_index}</option>)}
          </select>
        ) : <strong>Day {active.day_index}</strong>}
        <div aria-live="polite">
          <span>n={fmtInt(active.mature_observations)}</span>
          <span>$3 {fmtPct(active.share_300, 0)}</span>
          <span>$6 {fmtPct(active.share_600, 0)}</span>
          <span>$10 {fmtPct(active.share_1000, 0)}</span>
          <div className="ci-legend-group">
            <strong>Bandit {fmtUsd(active.bandit_net_contribution_cents)}</strong>
            <span>Random {fmtUsd(active.random_net_contribution_cents)}</span>
          </div>
        </div>
      </div>
      <div className="ci-chart-plot ci-policy-plot">
        <svg
          className="ci-chart-svg"
          role="img"
          aria-label={`Policy evolution. ${summary}`}
          onPointerLeave={() => setHovered(null)}
          onPointerMove={(e) => {
            if (e.pointerType !== 'mouse') return;
            const rect = e.currentTarget.getBoundingClientRect();
            const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            setHovered(Math.round(fraction * last));
          }}
        >
          {last > 0 && (
            <svg viewBox="0 0 100 100" preserveAspectRatio="none">
              <rect width="100" height="100" fill={colors[2]} />
              <polygon points={`0,100 ${line(points.map((p) => 100 * p.share_1000))} 100,100`} fill={colors[1]} />
              <polygon points={`0,100 ${line(points.map((p) => 100 * (1 - p.share_300)))} 100,100`} fill={colors[0]} />
              <polyline points={line(random)} fill="none" vectorEffect="non-scaling-stroke" stroke="var(--color-muted)" strokeWidth="1.5" strokeDasharray="4 3" />
              <polyline points={line(bandit)} fill="none" vectorEffect="non-scaling-stroke" stroke="var(--color-ink)" strokeWidth="2" />
            </svg>
          )}
          {[0, 0.5, 1].map((f) => {
            const y = `${100 * (1 - f)}%`;
            return (
              <g key={f} className="ci-axis-label">
                <line x2="100%" y1={y} y2={y} stroke="var(--color-hairline)" strokeOpacity="0.5" />
                <text dx="-8" y={y} dy="4" textAnchor="end">{fmtPct(f, 0)}</text>
                <text x="100%" dx="8" y={y} dy="4">{fmtUsd(f * maxMargin)}</text>
              </g>
            );
          })}
          <line x1={`${x(activeIdx)}%`} x2={`${x(activeIdx)}%`} y2="100%" stroke="var(--color-ink)" strokeOpacity="0.25" />
          <circle cx={`${x(activeIdx)}%`} cy={`${bandit[activeIdx]}%`} r="3.5" fill="var(--color-ink)" />
          <circle cx={`${x(activeIdx)}%`} cy={`${random[activeIdx]}%`} r="3" fill="var(--color-canvas)" stroke="var(--color-muted)" strokeWidth="1.5" />
          {ticks.map((i) => (
            <text key={i} x={`${x(i)}%`} y="100%" dy="22" textAnchor="middle" className="ci-axis-label">
              Day {points[i]!.day_index}
            </text>
          ))}
        </svg>
      </div>
    </div>
  );
}

export default PolicyEvolutionChart;
