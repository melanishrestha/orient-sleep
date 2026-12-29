import type { PriceTierMetrics } from '../api/types';
import { collecting, fmtInt, fmtPct, fmtUsd, hasSample } from '../pages/team/shared';

interface Props {
  tiers: PriceTierMetrics[];
}

export function ElasticityCurve({ tiers }: Props) {
  const ordered = tiers
    .filter((t) => hasSample(t.random_mature_offers))
    .sort((a, b) => b.final_price_cents - a.final_price_cents);

  if (!ordered.length) {
    return <div className="ci-empty-chart">{collecting(tiers.reduce((sum, t) => sum + t.random_mature_offers, 0))}</div>;
  }

  const peak = Math.max(...ordered.map((t) => t.expected_net_contribution_cents));
  const winners = ordered.filter((t) => t.expected_net_contribution_cents === peak);
  const best = ordered.length === 3 && winners.length === 1
    ? winners[0]
    : undefined;
  const maxConv = Math.min(1, Math.ceil(Math.max(0.3, ...ordered.map((t) => t.ci_high)) * 10) / 10);
  const maxEv = Math.max(200, Math.ceil(peak / 100) * 100);
  const x = (i: number) => `${((i + 0.5) / ordered.length) * 100}%`;
  const y = (v: number) => `${(1 - v / maxConv) * 100}%`;
  const summary = ordered.map((t) =>
    `${fmtUsd(t.final_price_cents)}, n=${fmtInt(t.random_mature_offers)}, 7d conversion ${fmtPct(t.deconfounded_conv_rate)}, 95% CI ${fmtPct(t.ci_low)} to ${fmtPct(t.ci_high)}, net ${fmtUsd(t.expected_net_contribution_cents)}/offer`
  ).join('. ');

  return (
    <div className="ci-chart-wrap">
      <div className="ci-chart-legend">
        <span><i className="ci-swatch" style={{ background: 'var(--color-hairline-soft)' }} />Net / offer</span>
        <span><i className="ci-line-swatch solid" />7d conv · 95% CI</span>
      </div>
      <div className="ci-chart-plot">
        <svg className="ci-chart-svg" role="img" aria-label={`Random holdout. ${summary}`}>
          {[0, 0.5, 1].map((f) => (
            <g key={f} className="ci-axis-label">
              <line x2="100%" y1={y(f * maxConv)} y2={y(f * maxConv)} stroke="var(--color-hairline-soft)" />
              <text dx="-8" y={y(f * maxConv)} dy="4" textAnchor="end">{fmtPct(f * maxConv, 0)}</text>
              <text x="100%" dx="8" y={y(f * maxConv)} dy="4">{fmtUsd(f * maxEv)}</text>
            </g>
          ))}
          {ordered.map((t, i) => {
            const width = 48 / ordered.length;
            const height = t.expected_net_contribution_cents / maxEv * 100;
            return (
              <rect
                key={t.discount_cents}
                x={x(i - 0.24)} y={`${100 - height}%`} width={`${width}%`} height={`${height}%`} rx="4"
                fill={t === best ? 'var(--status-green-bg)' : 'var(--color-hairline-soft)'}
                stroke={t === best ? 'var(--delta-good)' : 'var(--color-hairline)'}
              />
            );
          })}
          {ordered.map((t, i) => (
            <g key={t.discount_cents} stroke="var(--color-ink)">
              <g strokeOpacity="0.45" strokeWidth="1.5">
                <line x1={x(i)} x2={x(i)} y1={y(t.ci_high)} y2={y(t.ci_low)} />
                {[t.ci_high, t.ci_low].map((bound, j) => (
                  <line key={j} x1={x(i - 0.05)} x2={x(i + 0.05)} y1={y(bound)} y2={y(bound)} />
                ))}
              </g>
              {i > 0 && (
                <line
                  x1={x(i - 1)} x2={x(i)}
                  y1={y(ordered[i - 1]!.deconfounded_conv_rate)} y2={y(t.deconfounded_conv_rate)}
                  strokeWidth="2"
                />
              )}
            </g>
          ))}
          {ordered.map((t, i) => (
            <circle key={t.discount_cents} cx={x(i)} cy={y(t.deconfounded_conv_rate)} r="4"
              fill="var(--color-canvas)" stroke="var(--color-ink)" strokeWidth="2" />
          ))}
        </svg>
        <div className="ci-tier-readout mono">
          <div className="ci-muted"><span>Price</span><span>n</span><span>Conv</span><span>CI</span><span>Net</span></div>
          {ordered.map((t) => (
            <div key={t.discount_cents}>
              <strong>{fmtUsd(t.final_price_cents)}</strong>
              <span className="ci-muted">{fmtInt(t.random_mature_offers)}</span>
              <span>{fmtPct(t.deconfounded_conv_rate)}</span>
              <span className="ci-muted">{(t.ci_low * 100).toFixed(1)}–{(t.ci_high * 100).toFixed(1)}%</span>
              <span className={t === best ? 'ci-val-good' : undefined}>{fmtUsd(t.expected_net_contribution_cents)}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
