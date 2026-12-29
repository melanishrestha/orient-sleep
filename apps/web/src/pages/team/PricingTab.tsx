import type { Scope, TeamReport } from '../../api/types';
import { ElasticityCurve } from '../../components/ElasticityCurve';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { collecting, fmtInt, fmtPct, fmtUsd, hasSample, srmGate, subsetReadable } from './shared';

interface Props {
  rep: TeamReport;
  scope: Scope;
  busyAction: boolean;
  refreshing: boolean;
  handleSimulateStep: () => Promise<void>;
  handleManualRefit: () => Promise<void>;
}

function DiscountMix({ shares }: { shares: number[] }) {
  const labels = shares.map((share, i) => `$${[3, 6, 10][i]}: ${fmtPct(share, 0)}`);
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

export function PricingTab({ rep, scope, busyAction, refreshing, handleSimulateStep, handleManualRefit }: Props) {
  const { bandit, random_holdout, price_tiers, elasticity_segments, off_policy_eval } =
    rep.bandit_comparison;
  const gate = rep.telemetry?.refit_gate;
  const simulated = scope === 'synthetic';
  const hasSegments = elasticity_segments.some((s) => s.mature_random_offers || s.mature_bandit_offers);
  const { policies, mature_observations } = off_policy_eval;
  const canCompare = policies.every((p) => hasSample(p.matched_observations));

  return (
    <>
      <section className="ci-grid-2">
        {[
          { title: '70% Thompson Sampling Bandit', m: bandit, accent: true },
          { title: '30% Uniform Random Holdout', m: random_holdout, accent: false },
        ].map(({ title, m, accent }) => (
          <article key={title} className="ci-card ci-arm-card">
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
            <div>
              <h3 className="ci-card-title">Price Elasticity Curve (Random Holdout)</h3>
              <p className="ci-card-sub">7d conversion vs net contribution across $22, $19, and $15.</p>
            </div>
          </div>
          <ElasticityCurve tiers={price_tiers} />
        </article>

        <article className="ci-card">
          <div className="ci-card-head">
            <div>
              <h3 className="ci-card-title">Policy Evolution</h3>
              <p className="ci-card-sub">Learned share and net profit vs random baseline.</p>
            </div>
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
          <span><strong>SRM Promotion Gate Active:</strong> {gate.srm_reason}</span>
        </div>
      )}

      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">Commercial Segment Allocation</h3>
            <p className="ci-card-sub">
              Derived from Q3, Q5, Q6, Q7 — clinical answers (Q1, Q2, Q4) never enter pricing logic.
            </p>
          </div>
        </div>
        {!hasSegments ? (
          <div className="ci-empty-state">{collecting(random_holdout.mature_offers)}</div>
        ) : (
          <table className="ci-table ci-pricing-table">
            <thead>
              <tr>
                <th>Commercial Segment</th>
                <th className="ci-num">$22 (-$3)</th>
                <th className="ci-num">$19 (-$6)</th>
                <th className="ci-num">$15 (-$10)</th>
                <th>Bandit Mix</th>
                <th className="ci-num">Optimal Tier</th>
              </tr>
            </thead>
            <tbody>
              {elasticity_segments.map((seg) => {
                const observed = seg.recommended_discount_cents > 0;
                const ready = observed && price_tiers.length === 3 && subsetReadable(
                  seg.mature_random_offers, ...price_tiers.map(tier => tier.random_mature_offers)
                );
                return (
                  <tr key={seg.segment}>
                    <td>
                      <strong>{seg.segment_label}</strong>
                      <div className="ci-muted">{seg.archetype}</div>
                    </td>
                    <td className="ci-num" data-label="$22 (-$3)">{observed ? fmtPct(seg.conv_300) : 'n/a'}</td>
                    <td className="ci-num" data-label="$19 (-$6)">{observed ? fmtPct(seg.conv_600) : 'n/a'}</td>
                    <td className="ci-num" data-label="$15 (-$10)">{observed ? fmtPct(seg.conv_1000) : 'n/a'}</td>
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
          <div>
            <h3 className="ci-card-title">Counterfactual Policy Value (Doubly Robust AIPW)</h3>
            <p className="ci-card-sub">
              {off_policy_eval.estimator_note ||
                'Off-policy estimate of net contribution per claimant across static vs learned policies.'}
            </p>
          </div>
          <span className="ci-pill ci-pill-neutral mono">n={fmtInt(mature_observations)}</span>
        </div>
        {!hasSample(mature_observations) || !policies.length ? (
          <div className="ci-empty-state">Collecting</div>
        ) : (
          <table className="ci-table ci-pricing-table">
            <thead>
              <tr>
                <th>Policy</th>
                <th className="ci-num">DR AIPW Est. (95% CI)</th>
                <th className="ci-num">SNIPS</th>
                <th className="ci-num">Kish ESS</th>
                <th className="ci-num">vs Best Static</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => (
                <tr key={p.policy_key}>
                  <td>{p.policy_key === 'current_bandit' ? <strong>{p.label}</strong> : p.label}</td>
                  {!hasSample(p.matched_observations) ? (
                    <td className="ci-num" colSpan={4}>
                      <span className="ci-pill ci-pill-neutral">{collecting(p.matched_observations)}</span>
                    </td>
                  ) : (
                    <>
                      <td className="ci-num" data-label="DR AIPW Est. (95% CI)">
                        <div>
                          <strong>{fmtUsd(p.dr_ev_cents)}</strong>{' '}
                          <span className="ci-muted">[{fmtUsd(p.dr_ci_low_cents)}, {fmtUsd(p.dr_ci_high_cents)}]</span>
                        </div>
                      </td>
                      <td className="ci-num" data-label="SNIPS">{fmtUsd(p.snips_ev_cents)}</td>
                      <td className="ci-num" data-label="Kish ESS">{fmtInt(p.effective_sample_size)}</td>
                      <td className="ci-num" data-label="vs Best Static">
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
