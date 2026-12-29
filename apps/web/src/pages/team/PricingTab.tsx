import type { Scope, TeamReport } from '../../api/types';
import { ElasticityCurve } from '../../components/ElasticityCurve';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { fmtInt, fmtPct, fmtUsd } from './shared';

interface Props {
  rep: TeamReport;
  scope: Scope;
  busyAction: boolean;
  handleSimulateStep: () => Promise<void>;
  handleManualRefit: () => Promise<void>;
}

export function PricingTab({ rep, scope, busyAction, handleSimulateStep, handleManualRefit }: Props) {
  const { bandit, random_holdout, price_tiers, elasticity_segments, policy_history, off_policy_eval } =
    rep.bandit_comparison;
  const gate = rep.telemetry?.refit_gate;
  return (
    <>
      <section className="ci-grid-2">
        {[
          { title: '70% Thompson Sampling Bandit', m: bandit, accent: true },
          { title: '30% Uniform Random Holdout', m: random_holdout, accent: false },
        ].map(({ title, m, accent }) => (
          <article key={title} className="ci-card ci-arm-card">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <span className="ci-card-title">{title}</span>
              <span className={`ci-pill mono ${accent ? 'ci-pill-blue' : 'ci-pill-neutral'}`}>
                {fmtInt(m.mature_offers)} mature
              </span>
            </div>
            <div className="ci-arm-metrics">
              <div>
                <div className="ci-kv-label">Net Profit / Offer</div>
                <div className="ci-kpi-val" style={{ fontSize: 26 }}>
                  {fmtUsd(m.net_contribution_per_claimant_cents)}
                </div>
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
            <div>
              <div className="ci-split-bar" title="Discount mix: $3 / $6 / $10">
                <div style={{ width: `${m.discount_share_300 * 100}%`, background: '#1874ce' }} />
                <div style={{ width: `${m.discount_share_600 * 100}%`, background: '#078eac' }} />
                <div style={{ width: `${m.discount_share_1000 * 100}%`, background: '#cc457f' }} />
              </div>
              <div className="ci-muted mono" style={{ fontSize: 11, marginTop: 6, display: 'flex', gap: 12 }}>
                <span>$3: {fmtPct(m.discount_share_300, 0)}</span>
                <span>$6: {fmtPct(m.discount_share_600, 0)}</span>
                <span>$10: {fmtPct(m.discount_share_1000, 0)}</span>
              </div>
            </div>
          </article>
        ))}
      </section>

      <section className="ci-grid-2">
        <article className="ci-card">
          <div className="ci-card-head">
            <div>
              <h3 className="ci-card-title">Price Elasticity Curve (Random Holdout)</h3>
              <p className="ci-card-sub">Unbiased 7d conversion vs net contribution across $22, $19, and $15.</p>
            </div>
          </div>
          <ElasticityCurve tiers={price_tiers} />
        </article>

        <article className="ci-card">
          <div className="ci-card-head">
            <div>
              <h3 className="ci-card-title">Policy Evolution</h3>
              <p className="ci-card-sub">Daily learned share and net profit vs random baseline.</p>
            </div>
            {scope === 'synthetic' ? (
              <button type="button" className="ci-btn-ink" disabled={busyAction} onClick={() => void handleSimulateStep()}>
                {busyAction ? 'Simulating…' : '+ Simulate 500'}
              </button>
            ) : (
              <button type="button" className="ci-btn-ink" disabled={busyAction} onClick={() => void handleManualRefit()}>
                {busyAction ? 'Refitting…' : 'Refit Live Policy'}
              </button>
            )}
          </div>
          <PolicyEvolutionChart points={policy_history} />
        </article>
      </section>

      {scope === 'real' && gate?.srm_blocked && (
        <div className="ci-toast" data-tone="error">
          <span><strong>SRM Promotion Gate Active:</strong> {gate.srm_reason}</span>
        </div>
      )}

      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">Commercial Segment Allocation</h3>
            <p className="ci-card-sub">
              Derived from Q3, Q5, Q6, Q7 — clinical answers (Q1, Q2, Q4) never enter pricing logic (direct feature exclusion).
            </p>
          </div>
          <span className="ci-pill ci-pill-green mono">16,384-path direct feature exclusion</span>
        </div>
        <div className="ci-table-wrap">
          <table className="ci-table">
            <thead>
              <tr>
                <th>Commercial Segment</th>
                <th className="ci-num">$22 (-$3)</th>
                <th className="ci-num">$19 (-$6)</th>
                <th className="ci-num">$15 (-$10)</th>
                <th>Learned Mix</th>
                <th className="ci-num">Optimal Tier</th>
              </tr>
            </thead>
            <tbody>
              {elasticity_segments.map((seg) => (
                <tr key={seg.segment}>
                  <td>
                    <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{seg.segment_label}</div>
                    <div className="ci-muted" style={{ fontSize: 11.5 }}>{seg.archetype}</div>
                  </td>
                  <td className="ci-num">{fmtPct(seg.conv_300)}</td>
                  <td className="ci-num">{fmtPct(seg.conv_600)}</td>
                  <td className="ci-num">{fmtPct(seg.conv_1000)}</td>
                  <td style={{ width: 160 }}>
                    <div className="ci-split-bar" title={`$3 ${fmtPct(seg.bandit_share_300, 0)} · $6 ${fmtPct(seg.bandit_share_600, 0)} · $10 ${fmtPct(seg.bandit_share_1000, 0)}`}>
                      <div style={{ width: `${seg.bandit_share_300 * 100}%`, background: '#1874ce' }} />
                      <div style={{ width: `${seg.bandit_share_600 * 100}%`, background: '#078eac' }} />
                      <div style={{ width: `${seg.bandit_share_1000 * 100}%`, background: '#cc457f' }} />
                    </div>
                  </td>
                  <td className="ci-num">
                    {seg.recommended_discount_cents > 0 ? (
                      <span className="ci-pill ci-pill-blue mono">-${seg.recommended_discount_cents / 100}</span>
                    ) : (
                      <span className="ci-pill ci-pill-neutral">Collecting</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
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
          <span className="ci-pill ci-pill-neutral mono">n={fmtInt(off_policy_eval.mature_observations)}</span>
        </div>
        <div className="ci-table-wrap">
          <table className="ci-table">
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
              {off_policy_eval.policies.map((p) => (
                <tr key={p.policy_key}>
                  <td style={{ fontWeight: p.policy_key === 'current_bandit' ? 600 : 400 }}>{p.label}</td>
                  <td className="ci-num">
                    <strong>{fmtUsd(p.dr_ev_cents)}</strong>{' '}
                    <span className="ci-muted">[{fmtUsd(p.dr_ci_low_cents)}, {fmtUsd(p.dr_ci_high_cents)}]</span>
                  </td>
                  <td className="ci-num ci-muted">{fmtUsd(p.snips_ev_cents)}</td>
                  <td className="ci-num ci-muted">{Math.round(p.effective_sample_size)}</td>
                  <td className={`ci-num ${p.lift_vs_best_static_cents > 0.5 ? 'ci-good' : ''}`}>
                    {fmtUsd(p.lift_vs_best_static_cents, true)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
