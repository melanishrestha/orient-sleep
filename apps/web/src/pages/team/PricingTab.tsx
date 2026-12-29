import type { OffPolicyEstimate, Scope, TeamReport } from '../../api/types';
import { ElasticityCurve } from '../../components/ElasticityCurve';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { Meter } from './Meter';
import { collecting, fmtInt, fmtPct, fmtRate, fmtUsd, hasSample, srmGate } from './shared';

interface Props {
  rep: TeamReport;
  scope: Scope;
  busyAction: boolean;
  refreshing: boolean;
  handleSimulateStep: () => Promise<void>;
  handleManualRefit: () => Promise<void>;
}

function DiscountMix({ shares }: { shares: number[] }) {
  const labels = shares.map((share, i) => `$${[3, 6, 10][i]} ${fmtPct(share, 0)}`);
  return (
    <div className="ci-discount-mix">
      <div className="ci-split-bar" aria-hidden="true">
        {shares.map((share, i) => <div key={i} style={{ flex: share }} />)}
      </div>
      <div className="ci-muted mono">
        {labels.map((label) => <span key={label}>{label}</span>)}
      </div>
    </div>
  );
}

function NetRange({ policy, low, high }: { policy: OffPolicyEstimate; low: number; high: number }) {
  const x = (cents: number) => (high > low ? (cents - low) / (high - low) * 100 : 50);
  const start = x(policy.dr_ci_low_cents);
  return (
    <div className="ci-net-range" aria-hidden="true">
      <i style={{ left: `${start}%`, width: `${x(policy.dr_ci_high_cents) - start}%` }} />
      <b style={{ left: `${x(policy.dr_ev_cents)}%` }} />
    </div>
  );
}

export function PricingTab({ rep, scope, busyAction, refreshing, handleSimulateStep, handleManualRefit }: Props) {
  const { bandit, random_holdout, price_tiers, elasticity_segments, off_policy_eval } =
    rep.bandit_comparison;
  const gate = rep.telemetry?.refit_gate;
  const simulated = scope === 'synthetic';
  const hasSegments = elasticity_segments.some((s) => s.mature_random_offers || s.mature_bandit_offers);
  const { policies, mature_observations } = off_policy_eval;
  const readable = policies.filter((p) => hasSample(p.matched_observations));
  const canCompare = readable.length === policies.length;
  const netLow = Math.min(...readable.map((p) => p.dr_ci_low_cents));
  const netHigh = Math.max(...readable.map((p) => p.dr_ci_high_cents));
  const maxNet = hasSample(bandit.mature_offers, random_holdout.mature_offers)
    ? Math.max(bandit.net_contribution_per_claimant_cents, random_holdout.net_contribution_per_claimant_cents)
    : null;
  const maxConv = Math.max(...elasticity_segments.flatMap((s) => [s.conv_300, s.conv_600, s.conv_1000]));

  return (
    <>
      <section className="ci-card ci-grid-2 ci-arms">
        {[
          { title: '70% Smart Pricing', m: bandit, accent: true },
          { title: '30% Random Holdout', m: random_holdout, accent: false },
        ].map(({ title, m, accent }) => (
          <article key={title} className="ci-arm-card">
            <div className="ci-arm-head">
              <h3 className="ci-card-title">{title}</h3>
              <span className={`ci-pill mono ${accent && hasSample(m.mature_offers) ? 'ci-pill-blue' : 'ci-pill-neutral'}`}>
                {fmtInt(m.mature_offers)} mature
              </span>
            </div>
            {!hasSample(m.mature_offers) ? (
              <span className="ci-pill ci-pill-neutral">Collecting</span>
            ) : (
              <>
                <div className="ci-arm-metrics">
                  <div>
                    <div className="ci-kv-label">Net Profit / Offer</div>
                    <div className="ci-kpi-val">{fmtUsd(m.net_contribution_per_claimant_cents)}</div>
                    {maxNet != null && (
                      <Meter value={m.net_contribution_per_claimant_cents} max={maxNet} tone={accent ? '' : 'muted'} />
                    )}
                  </div>
                  <div>
                    <div className="ci-kv-label">7d Conversion</div>
                    <div className="ci-arm-sub mono">{fmtPct(m.conv_rate_7d)}</div>
                  </div>
                  <div>
                    <div className="ci-kv-label">Avg Credit</div>
                    <div className="ci-arm-sub mono">-{fmtUsd(m.avg_discount_cents)}</div>
                  </div>
                </div>
                <DiscountMix shares={[m.discount_share_300, m.discount_share_600, m.discount_share_1000]} />
              </>
            )}
          </article>
        ))}
      </section>

      <section className="ci-grid-2">
        <article className="ci-card">
          <div className="ci-card-head">
            <h3 className="ci-card-title">Price Elasticity (Random Holdout)</h3>
          </div>
          <ElasticityCurve tiers={price_tiers} />
        </article>

        <article className="ci-card">
          <div className="ci-card-head">
            <h3 className="ci-card-title">Policy Evolution</h3>
            <button
              type="button"
              className="ci-btn-ink"
              disabled={busyAction || refreshing}
              onClick={simulated ? handleSimulateStep : handleManualRefit}
            >
              {simulated
                ? busyAction ? 'Simulating…' : '+ Simulate 500'
                : busyAction ? 'Refitting…' : 'Refit Live Policy'}
            </button>
          </div>
          <PolicyEvolutionChart rep={rep} />
        </article>
      </section>

      {gate && srmGate(rep) === 'Frozen' && (
        <div className="ci-toast" data-tone="error">
          <span><strong>SRM Frozen:</strong> {gate.srm_reason}</span>
        </div>
      )}

      <section className="ci-card">
        <div className="ci-card-head">
          <h3 className="ci-card-title">Commercial Segments</h3>
          <span className="ci-pill ci-pill-green mono" title="Clinical Q1/Q2/Q4 excluded across 16,384 paths">Q3·Q5·Q6·Q7 only</span>
        </div>
        {!hasSegments ? (
          <div className="ci-empty-state">{collecting(random_holdout.mature_offers)}</div>
        ) : (
          <table className="ci-table ci-pricing-table">
            <thead>
              <tr>
                <th>Segment</th>
                <th className="ci-num">$22 (-$3)</th>
                <th className="ci-num">$19 (-$6)</th>
                <th className="ci-num">$15 (-$10)</th>
                <th>Bandit Mix</th>
                <th className="ci-num">Optimal Tier</th>
              </tr>
            </thead>
            <tbody>
              {elasticity_segments.map((seg) => {
                const [n300, n600, n1000] = seg.random_tier_offers;
                const ready = seg.recommended_discount_cents > 0 && hasSample(...seg.random_tier_offers);
                return (
                  <tr key={seg.segment}>
                    <td title={seg.archetype}><strong>{seg.segment_label}</strong></td>
                    {([
                      ['$22 (-$3)', seg.conv_300, n300],
                      ['$19 (-$6)', seg.conv_600, n600],
                      ['$15 (-$10)', seg.conv_1000, n1000],
                    ] as const).map(([label, rate, n]) => (
                      <td key={label} className="ci-num" data-label={label} title={`n=${fmtInt(n)}`}>
                        <div className="ci-rate">
                          {fmtRate(rate, n)}
                          <Meter value={n > 0 ? rate : 0} max={maxConv} tone={hasSample(n) ? '' : 'muted'} />
                        </div>
                      </td>
                    ))}
                    <td data-label="Bandit Mix">
                      {hasSample(seg.mature_bandit_offers) ? (
                        <DiscountMix shares={[seg.bandit_share_300, seg.bandit_share_600, seg.bandit_share_1000]} />
                      ) : 'n/a'}
                    </td>
                    <td className="ci-num" data-label="Optimal Tier">
                      {ready ? (
                        <span className="ci-pill ci-pill-blue">{fmtUsd(-seg.recommended_discount_cents)}</span>
                      ) : (
                        <span className="ci-pill ci-pill-neutral">{collecting(seg.mature_random_offers)}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="ci-card">
        <div className="ci-card-head">
          <h3 className="ci-card-title">What If We Changed Discounts?</h3>
          <span
            className="ci-pill ci-pill-neutral mono"
            title="Doubly Robust (DR / AIPW) & Inverse Propensity Weighting (IPW) off-policy evaluation"
          >
            Est. · n={fmtInt(mature_observations)}
          </span>
        </div>
        {!hasSample(mature_observations) || !policies.length ? (
          <div className="ci-empty-state">Collecting</div>
        ) : (
          <table className="ci-table ci-pricing-table">
            <thead>
              <tr>
                <th>Policy</th>
                <th className="ci-num" title="Doubly Robust (DR / AIPW) expected net contribution with 95% confidence interval">Expected Net (95% CI)</th>
                <th className="ci-num" title="Kish Effective Sample Size (ESS)">Effective n</th>
                <th className="ci-num" title="Lift vs best static fixed-discount policy">vs Fixed</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => (
                <tr key={p.policy_key}>
                  <td>{p.policy_key === 'current_bandit' ? <strong>{p.label}</strong> : p.label}</td>
                  {!hasSample(p.matched_observations) ? (
                    <td className="ci-num" colSpan={3}>
                      <span className="ci-pill ci-pill-neutral">{collecting(p.matched_observations)}</span>
                    </td>
                  ) : (
                    <>
                      <td className="ci-num" data-label="Expected Net (95% CI)" title={`Weighted est. (SNIPS) ${fmtUsd(p.snips_ev_cents)}`}>
                        <div className="ci-net">
                          <strong>{fmtUsd(p.dr_ev_cents)}</strong>{' '}
                          <span className="ci-muted">[{fmtUsd(p.dr_ci_low_cents)}, {fmtUsd(p.dr_ci_high_cents)}]</span>
                          <NetRange policy={p} low={netLow} high={netHigh} />
                        </div>
                      </td>
                      <td className="ci-num" data-label="Effective n">{fmtInt(p.effective_sample_size)}</td>
                      <td className="ci-num" data-label="vs Fixed">
                        {canCompare ? fmtUsd(p.lift_vs_best_static_cents, true) : 'Collecting'}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
