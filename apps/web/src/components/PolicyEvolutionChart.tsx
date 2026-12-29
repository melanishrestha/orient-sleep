import { useState } from 'react';
import type { PolicyPoint, TeamReport } from '../api/types';
import { NeedMore } from '../pages/team/Plain';
import { fmtPct, fmtPeople, fmtUsd, hasSample, liftReadable, RANDOM_GROUP, SMART_GROUP, subsetReadable } from '../pages/team/shared';

const discounts = [3, 6, 10];
const colors = ['var(--status-blue-bg)', 'var(--status-green-bg)', 'var(--status-red-bg)'];

export function PolicyEvolutionChart({ rep }: { rep: TeamReport }) {
  const { bandit, random_holdout, policy_history: history } = rep.bandit_comparison;
  const [selected, setSelected] = useState<number | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const points = history.filter((p) => hasSample(p.mature_observations));
  const canCompare = (p: PolicyPoint) =>
    subsetReadable(p.mature_observations, bandit.mature_offers, random_holdout.mature_offers);
  const last = points.length - 1;
  const latest = points[last];

  if (!liftReadable(rep) || !latest || !canCompare(latest)) {
    return (
      <div className="ci-empty-chart">
        <NeedMore counts={[bandit.mature_offers, random_holdout.mature_offers]} />
      </div>
    );
  }

  const activeIdx = Math.min(hovered ?? selected ?? last, last);
  const active = points[activeIdx]!;
  const maxMargin = Math.max(1, ...points.filter(canCompare).map((p) =>
    Math.ceil(Math.max(p.bandit_net_contribution_cents, p.random_net_contribution_cents) / 100)
  )) * 100;
  const x = (i: number) => last ? i / last * 100 : 50;
  const margin = (v: number) => (1 - v / maxMargin) * 100;
  const line = (values: number[], profit = false) =>
    values.map((v, i) => profit && !canCompare(points[i]!) ? '' : `${x(i)},${v}`).join(' ');
  const banditLine = points.map((p) => margin(p.bandit_net_contribution_cents));
  const random = points.map((p) => margin(p.random_net_contribution_cents));
  const ticks = [...new Set([0, Math.round(last / 2), last])];
  const summary = `Day ${active.day_index}, ${fmtPeople(active.mature_observations)}, $3 ${fmtPct(active.share_300, 0)}, $6 ${fmtPct(active.share_600, 0)}, $10 ${fmtPct(active.share_1000, 0)}`;

  return (
    <div className="ci-chart-wrap">
      <div className="ci-chart-legend">
        <div className="ci-legend-group">
          {discounts.map((discount, i) => (
            <span key={discount}><i className="ci-swatch" style={{ background: colors[i] }} />${discount}</span>
          ))}
        </div>
        <div className="ci-legend-group">
          <span><i className="ci-line-swatch solid" />{SMART_GROUP} profit</span>
          <span><i className="ci-line-swatch dashed" />{RANDOM_GROUP} profit</span>
        </div>
      </div>
      <div className="ci-chart-readout mono">
        {last > 0 ? (
          <select
            className="ci-select"
            aria-label="Day"
            value={activeIdx}
            onChange={(e) => setSelected(Number(e.target.value))}
          >
            {points.map((p, i) => <option key={p.policy_version} value={i}>Day {p.day_index}</option>)}
          </select>
        ) : <strong>Day {active.day_index}</strong>}
        <div aria-live="polite">
          <span>{fmtPeople(active.mature_observations)}</span>
          <span>$3 {fmtPct(active.share_300, 0)}</span>
          <span>$6 {fmtPct(active.share_600, 0)}</span>
          <span>$10 {fmtPct(active.share_1000, 0)}</span>
          <div className="ci-legend-group">
            {canCompare(active) ? (
              <>
                <strong>{SMART_GROUP} {fmtUsd(active.bandit_net_contribution_cents)}</strong>
                <span>{RANDOM_GROUP} {fmtUsd(active.random_net_contribution_cents)}</span>
              </>
            ) : 'Too early to compare'}
          </div>
        </div>
      </div>
      <div className="ci-chart-plot ci-policy-plot">
        <svg
          className="ci-chart-svg"
          role="img"
          aria-label={`Smart pricing over time. ${summary}`}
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
              <polyline points={line(random, true)} fill="none" vectorEffect="non-scaling-stroke" stroke="var(--color-muted)" strokeWidth="1.5" strokeDasharray="4 3" />
              <polyline points={line(banditLine, true)} fill="none" vectorEffect="non-scaling-stroke" stroke="var(--color-ink)" strokeWidth="2" />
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
          {canCompare(active) && (
            <>
              <circle cx={`${x(activeIdx)}%`} cy={`${banditLine[activeIdx]}%`} r="3.5" fill="var(--color-ink)" />
              <circle cx={`${x(activeIdx)}%`} cy={`${random[activeIdx]}%`} r="3" fill="var(--color-canvas)" stroke="var(--color-muted)" strokeWidth="1.5" />
            </>
          )}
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
