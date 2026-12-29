import { useState } from 'react';
import type { PolicyPoint } from '../api/types';

export interface PolicyEvolutionChartProps {
  points: PolicyPoint[];
}

function fmtUsd(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

function fmtPct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

export function PolicyEvolutionChart({ points }: PolicyEvolutionChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div className="ci-empty-chart">
        No policy snapshots yet. Snapshots record automatically once 7-day outcomes mature.
      </div>
    );
  }

  const W = 720;
  const H = 252;
  const padL = 42;
  const padR = 48;
  const padT = 16;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const norm = points.map((p) => {
    const s = p.share_300 + p.share_600 + p.share_1000 || 1;
    return {
      raw: p,
      s300: p.share_300 / s,
      s600: p.share_600 / s,
      s1000: p.share_1000 / s,
      bCents: p.bandit_net_contribution_cents,
      rCents: p.random_net_contribution_cents,
    };
  });

  const maxMargin = Math.max(
    100,
    ...norm.map((n) => Math.max(n.bCents, n.rCents))
  ) * 1.12;

  const xAt = (i: number) =>
    norm.length === 1 ? padL + plotW / 2 : padL + (i / (norm.length - 1)) * plotW;
  const yShare = (frac: number) => padT + (1 - Math.max(0, Math.min(1, frac))) * plotH;
  const yMargin = (cents: number) => padT + (1 - Math.max(0, cents) / maxMargin) * plotH;

  const area = (top: number[], bot: number[]) => {
    const fwd = top.map((y, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${y.toFixed(1)}`).join(' ');
    const rev = [...bot].reverse().map((y, ri) => `L ${xAt(bot.length - 1 - ri).toFixed(1)} ${y.toFixed(1)}`).join(' ');
    return `${fwd} ${rev} Z`;
  };
  const line = (ys: number[]) =>
    ys.map((y, i) => `${i === 0 ? 'M' : 'L'} ${xAt(i).toFixed(1)} ${y.toFixed(1)}`).join(' ');

  const yBase = norm.map(() => yShare(0));
  const y300 = norm.map((n) => yShare(n.s300));
  const y600 = norm.map((n) => yShare(n.s300 + n.s600));
  const y1000 = norm.map(() => yShare(1));
  const yBandit = norm.map((n) => yMargin(n.bCents));
  const yRandom = norm.map((n) => yMargin(n.rCents));

  const activeIdx =
    hoverIdx !== null && hoverIdx >= 0 && hoverIdx < norm.length
      ? hoverIdx
      : norm.length - 1;
  const active = norm[activeIdx];

  return (
    <div className="ci-chart-wrap">
      <div className="ci-chart-legend" style={{ rowGap: 6, columnGap: 12 }}>
        <div className="ci-legend-group" style={{ gap: '6px 12px' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <i className="ci-swatch" style={{ background: '#c7ddf5', flexShrink: 0 }} aria-hidden="true" />
            $3 off
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <i className="ci-swatch" style={{ background: '#c9e9e5', flexShrink: 0 }} aria-hidden="true" />
            $6 off
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <i className="ci-swatch" style={{ background: '#f5d6d0', flexShrink: 0 }} aria-hidden="true" />
            $10 off
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <i className="ci-line-swatch solid" style={{ flexShrink: 0 }} aria-hidden="true" />
            Bandit net / offer
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', whiteSpace: 'nowrap' }}>
            <i className="ci-line-swatch dashed" style={{ flexShrink: 0 }} aria-hidden="true" />
            Random holdout
          </span>
        </div>
      </div>

      {active && (
        <div
          className="ci-chart-readout mono"
          style={{
            marginLeft: 0,
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '4px 12px',
            padding: '6px 10px',
            borderRadius: 7,
            background: '#f7f7f9',
            border: '1px solid rgba(15, 23, 42, 0.055)',
            lineHeight: 1.4,
          }}
        >
          <span style={{ whiteSpace: 'nowrap', fontWeight: 600, color: 'var(--color-ink)' }}>
            Day {active.raw.day_index}
          </span>
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 10px' }}>
            <span style={{ whiteSpace: 'nowrap' }}>$3 {fmtPct(active.s300)}</span>
            <span style={{ whiteSpace: 'nowrap' }}>$6 {fmtPct(active.s600)}</span>
            <span style={{ whiteSpace: 'nowrap' }}>$10 {fmtPct(active.s1000)}</span>
          </span>
          <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 10px' }}>
            <span style={{ whiteSpace: 'nowrap', color: 'var(--color-ink)', fontWeight: 600 }}>
              Bandit {fmtUsd(active.bCents)}
            </span>
            <span style={{ whiteSpace: 'nowrap' }}>
              Random {fmtUsd(active.rCents)}
            </span>
          </span>
        </div>
      )}

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="ci-chart-svg"
        role="img"
        aria-label="Policy evolution chart"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0) return;
          const relX = ((e.clientX - rect.left) / rect.width) * W;
          const t = Math.max(0, Math.min(1, (relX - padL) / plotW));
          setHoverIdx(Math.round(t * (norm.length - 1)));
        }}
      >
        {[0, 0.5, 1].map((tick) => {
          const y = yShare(tick);
          return (
            <g key={tick}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--color-hairline-soft)" strokeWidth={1} />
              <text x={padL - 8} y={y + 3} textAnchor="end" className="ci-axis-label">
                {Math.round(tick * 100)}%
              </text>
              <text x={W - padR + 8} y={y + 3} textAnchor="start" className="ci-axis-label">
                {fmtUsd(tick * maxMargin)}
              </text>
            </g>
          );
        })}

        {norm.length > 1 && (
          <>
            <path d={area(y300, yBase)} fill="#c7ddf5" fillOpacity={0.62} />
            <path d={area(y600, y300)} fill="#c9e9e5" fillOpacity={0.62} />
            <path d={area(y1000, y600)} fill="#f5d6d0" fillOpacity={0.62} />
            <path d={line(yRandom)} fill="none" stroke="var(--color-muted)" strokeWidth={1.5} strokeDasharray="4 3" />
            <path d={line(yBandit)} fill="none" stroke="var(--color-ink)" strokeWidth={2} />
          </>
        )}

        {active && (
          <g>
            <line
              x1={xAt(activeIdx)}
              y1={padT}
              x2={xAt(activeIdx)}
              y2={H - padB}
              stroke="var(--color-ink)"
              strokeOpacity={0.22}
              strokeWidth={1}
            />
            <circle cx={xAt(activeIdx)} cy={yMargin(active.bCents)} r={3.5} fill="var(--color-ink)" />
            <circle cx={xAt(activeIdx)} cy={yMargin(active.rCents)} r={3} fill="var(--color-canvas)" stroke="var(--color-muted)" strokeWidth={1.5} />
          </g>
        )}

        {norm.map((n, i) => {
          const step = Math.max(1, Math.ceil(norm.length / 6));
          if (i !== 0 && i !== norm.length - 1 && i % step !== 0) return null;
          return (
            <text
              key={`${n.raw.policy_version}-${n.raw.day_index}-${i}`}
              x={xAt(i)}
              y={H - 8}
              textAnchor="middle"
              className="ci-axis-label"
            >
              Day {n.raw.day_index}
            </text>
          );
        })}
      </svg>
    </div>
  );
}

export default PolicyEvolutionChart;
