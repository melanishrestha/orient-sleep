import { useState } from 'react';
import type { PriceTierMetrics } from '../api/types';

interface Props {
  tiers: PriceTierMetrics[];
}

const fmtUsd = (cents: number) => `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`;
const fmtPct = (v: number) => `${(v * 100).toFixed(1)}%`;
const fmtOff = (cents: number) =>
  cents % 100 === 0 ? `-$${cents / 100}` : `-$${(cents / 100).toFixed(2)}`;

export function ElasticityCurve({ tiers }: Props) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (tiers.length === 0) {
    return <div className="ci-empty-chart">No holdout price data.</div>;
  }

  const ordered = [...tiers].sort((a, b) => b.final_price_cents - a.final_price_cents);
  const bestProfitIdx = ordered.reduce(
    (best, cur, idx) =>
      cur.expected_net_contribution_cents > (ordered[best]?.expected_net_contribution_cents ?? -1)
        ? idx
        : best,
    0
  );

  const W = 520;
  const H = 224;
  const pad = { t: 24, r: 44, b: 44, l: 44 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;

  const maxConv = Math.max(0.35, ...ordered.map((t) => Math.max(t.ci_high, t.deconfounded_conv_rate) * 1.18));
  const maxEv = Math.max(250, ...ordered.map((t) => t.expected_net_contribution_cents * 1.25));

  const xAt = (i: number) => pad.l + ((i + 0.5) / ordered.length) * pw;
  const yConv = (v: number) => pad.t + (1 - Math.max(0, v) / maxConv) * ph;
  const yEv = (v: number) => pad.t + (1 - Math.max(0, v) / maxEv) * ph;
  const barW = Math.min(72, (pw / ordered.length) * 0.44);

  const linePath = ordered
    .map((t, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(1)},${yConv(t.deconfounded_conv_rate).toFixed(1)}`)
    .join(' ');

  const active = hoverIdx !== null ? ordered[hoverIdx] : ordered[bestProfitIdx];

  return (
    <div className="ci-chart-wrap">
      <div className="ci-chart-legend">
        <div className="ci-legend-group">
          <span><i className="ci-swatch" style={{ background: '#e4e7ec' }} aria-hidden="true" />Net / offer</span>
          <span><i className="ci-line-swatch solid" aria-hidden="true" />7d conv · 95% CI</span>
        </div>
        {active && (
          <span className="mono ci-muted" style={{ fontSize: 11.5 }}>
            {fmtUsd(active.final_price_cents)} · {fmtPct(active.deconfounded_conv_rate)} [{(active.ci_low * 100).toFixed(1)}–{(active.ci_high * 100).toFixed(1)}%] · Net {fmtUsd(active.expected_net_contribution_cents)}
          </span>
        )}
      </div>

      <svg viewBox={`0 0 ${W} ${H}`} className="ci-chart-svg" role="img" aria-label="Price elasticity curve">
        {[0, 0.5, 1].map((f) => {
          const y = pad.t + (1 - f) * ph;
          return (
            <g key={f}>
              <line x1={pad.l} x2={W - pad.r} y1={y} y2={y} stroke="rgba(15,23,42,0.06)" />
              <text x={pad.l - 8} y={y + 3} textAnchor="end" className="ci-axis-label">
                {Math.round(f * maxConv * 100)}%
              </text>
              <text x={W - pad.r + 8} y={y + 3} textAnchor="start" className="ci-axis-label">
                {fmtUsd(f * maxEv)}
              </text>
            </g>
          );
        })}

        {ordered.map((t, i) => {
          const cx = xAt(i);
          const evTop = yEv(t.expected_net_contribution_cents);
          const evH = Math.max(2, pad.t + ph - evTop);
          const isBest = i === bestProfitIdx && t.random_mature_offers > 0;
          const isHover = hoverIdx === i;
          return (
            <g
              key={t.discount_cents}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
              style={{ cursor: 'pointer' }}
            >
              <rect
                x={cx - barW / 2}
                y={evTop}
                width={barW}
                height={evH}
                rx={6}
                fill={isBest ? 'rgba(0, 128, 59, 0.14)' : isHover ? '#e2e6ed' : '#eef0f4'}
                stroke={isBest ? 'rgba(0, 128, 59, 0.35)' : 'rgba(15, 23, 42, 0.08)'}
              />
              <text
                x={cx}
                y={pad.t + ph - 9}
                textAnchor="middle"
                fontSize="10.5"
                fontWeight={isBest ? '700' : '600'}
                fill={isBest ? '#006b31' : '#3f4450'}
              >
                {fmtUsd(t.expected_net_contribution_cents)}
              </text>

              {/* 95% Wilson CI whisker */}
              <line
                x1={cx}
                x2={cx}
                y1={yConv(t.ci_high)}
                y2={yConv(t.ci_low)}
                stroke="rgba(10,10,10,0.38)"
                strokeWidth="1.5"
              />
              <line x1={cx - 4} x2={cx + 4} y1={yConv(t.ci_high)} y2={yConv(t.ci_high)} stroke="rgba(10,10,10,0.38)" strokeWidth="1.5" />
              <line x1={cx - 4} x2={cx + 4} y1={yConv(t.ci_low)} y2={yConv(t.ci_low)} stroke="rgba(10,10,10,0.38)" strokeWidth="1.5" />

              <text x={cx} y={H - 22} textAnchor="middle" fontSize="11.5" fontWeight="600" fill="#0a0a0a">
                {fmtUsd(t.final_price_cents)}
              </text>
              <text x={cx} y={H - 8} textAnchor="middle" className="ci-axis-label">
                {fmtOff(t.discount_cents)} · n={t.random_mature_offers}
              </text>
            </g>
          );
        })}

        <path d={linePath} fill="none" stroke="#0a0a0a" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />

        {ordered.map((t, i) => (
          <circle
            key={`dot-${t.discount_cents}`}
            cx={xAt(i)}
            cy={yConv(t.deconfounded_conv_rate)}
            r={hoverIdx === i ? 5.5 : 4.2}
            fill="#ffffff"
            stroke="#0a0a0a"
            strokeWidth="2.2"
          />
        ))}
      </svg>
    </div>
  );
}
