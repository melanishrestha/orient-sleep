import { useState } from 'react';
import type { PolicyPoint } from '../api/types';

export interface PolicyEvolutionChartProps {
  points: PolicyPoint[];
}

function fmtUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(0)}%`;
}

export function PolicyEvolutionChart({ points }: PolicyEvolutionChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (points.length === 0) {
    return (
      <div className="ci-empty-chart">
        No policy snapshots yet. Snapshots record automatically as mature 7-day data accrues.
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

  const active = hoverIdx !== null ? norm[hoverIdx] : norm[norm.length - 1];
  const activeIdx = hoverIdx !== null ? hoverIdx : norm.length - 1;

  return (
    <div className="ci-chart-wrap">
      <div className="ci-chart-legend">
        <span><i className="ci-swatch" style={{ background: '#c7ddf5' }} /> $3 off</span>
        <span><i className="ci-swatch" style={{ background: '#c9e9e5' }} /> $6 off</span>
        <span><i className="ci-swatch" style={{ background: '#f5d6d0' }} /> $10 off</span>
        <span><i className="ci-line-swatch solid" /> Bandit net / claimant</span>
        <span><i className="ci-line-swatch dashed" /> Random holdout</span>
        {active && (
          <span className="ci-chart-readout mono">
            Day {active.raw.day_index} · $3 {fmtPct(active.s300)} / $6 {fmtPct(active.s600)} / $10 {fmtPct(active.s1000)} · Bandit {fmtUsd(active.bCents)} vs Random {fmtUsd(active.rCents)}
          </span>
        )}
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="ci-chart-svg"
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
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
            <circle cx={xAt(activeIdx)} cy={yBandit[activeIdx]} r={3.5} fill="var(--color-ink)" />
            <circle cx={xAt(activeIdx)} cy={yRandom[activeIdx]} r={3} fill="var(--color-canvas)" stroke="var(--color-muted)" strokeWidth={1.5} />
          </g>
        )}

        {norm.map((n, i) => {
          const step = Math.max(1, Math.ceil(norm.length / 6));
          if (i !== 0 && i !== norm.length - 1 && i % step !== 0) return null;
          return (
            <text key={n.raw.day_index} x={xAt(i)} y={H - 8} textAnchor="middle" className="ci-axis-label">
              Day {n.raw.day_index}
            </text>
          );
        })}
      </svg>
    </div>
  );
}

export default PolicyEvolutionChart;
