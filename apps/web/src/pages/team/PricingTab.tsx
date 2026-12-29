import type { OffPolicyEstimate, Scope, TeamReport } from '../../api/types';
import { ElasticityCurve } from '../../components/ElasticityCurve';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { Meter } from './Meter';
import { Details, NeedMore } from './Plain';
import { fmtInt, fmtPct, fmtPeople, fmtRate, fmtUsd, hasSample, RANDOM_GROUP, SMART_GROUP, srmGate } from './shared';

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
          { title: `${SMART_GROUP} (70%)`, m: bandit, accent: true },
          { title: `${RANDOM_GROUP} (30%)`, m: random_holdout, accent: false },
        ].map(({ title, m, accent }) => (
          <article key={title} className="ci-arm-card">
            <div className="ci-arm-head">
              <h3 className="ci-card-title">{title}</h3>
              <span className={`ci-pill ${accent && hasSample(m.mature_offers) ? 'ci-pill-blue' : 'ci-pill-neutral'}`}>
                {fmtPeople(m.mature_offers)}
              </span>
            </div>
            {!hasSample(m.mature_offers) ? (
              <NeedMore counts={[m.mature_offers]} />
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
                    <div className="ci-kv-label">Bought in 7 days</div>
                    <div className="ci-arm-sub mono">{fmtPct(m.conv_rate_7d)}</div>
                  </div>
                  <div>
                    <div className="ci-kv-label">Avg discount</div>
                    <div className="ci-arm-sub mono">-{fmtUsd(m.avg_discount_cents)}</div>
                  </div>
                </div>
                <DiscountMix shares={[m.discount_share_300, m.discount_share_600, m.discount_share_1000]} />
              </>
            )}
            <Details
              rows={[
                ['Offers 7+ days old', `n=${fmtInt(m.mature_offers)}, ${fmtInt(m.orders_7d)} orders`],
                ...(hasSample(m.mature_offers) ? [['Bought in 7 days, 95% CI', `${fmtPct(m.conv_ci_low)} to ${fmtPct(m.conv_ci_high)}`] as [string, string]] : []),
                ['Method', accent ? 'Thompson sampling bandit, 10% exploration' : 'Uniform holdout, propensity 1/3 per discount'],
              ]}
              note="Net profit is price paid minus $11 kit cost, before ad spend."
            />
          </article>
        ))}
      </section>

      <section className="ci-grid-2">
        <article className="ci-card">
          <div className="ci-card-head">
            <h3 className="ci-card-title">Which Price Earns Most?</h3>
          </div>
          <ElasticityCurve tiers={price_tiers} />
        </article>

        <article className="ci-card">
          <div className="ci-card-head">
            <h3 className="ci-card-title">Smart Pricing Over Time</h3>
            <button
              type="button"
              className="ci-btn-ink"
              disabled={busyAction || refreshing}
              onClick={simulated ? handleSimulateStep : handleManualRefit}
            >
              {simulated
                ? busyAction ? 'Simulating…' : '+ Simulate 500'
                : busyAction ? 'Updating…' : 'Update Live Pricing'}
            </button>
          </div>
          <PolicyEvolutionChart rep={rep} />
        </article>
      </section>

      {gate && srmGate(rep) === 'Frozen' && (
        <div className="ci-toast" data-tone="error">
          <strong>Price updates paused. The visitor split is off.</strong>
          <Details rows={[['Last check', gate.srm_reason]]} />
        </div>
      )}

      <section className="ci-card">
        <div className="ci-card-head">
          <h3 className="ci-card-title">Who Buys at Each Price?</h3>
          <span className="ci-pill ci-pill-green">Ignores sleep symptoms</span>
        </div>
        {!hasSegments ? (
          <div className="ci-empty-state"><NeedMore counts={[random_holdout.mature_offers]} /></div>
        ) : (
          <table className="ci-table ci-pricing-table">
            <thead>
              <tr>
                <th>Buyer type</th>
                <th className="ci-num">$22 (-$3)</th>
                <th className="ci-num">$19 (-$6)</th>
                <th className="ci-num">$15 (-$10)</th>
                <th>Smart pricing gives</th>
                <th className="ci-num">Best so far</th>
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
                      <td key={label} className="ci-num" data-label={label}>
                        <div className="ci-rate">
                          {fmtRate(rate, n)}
                          <Meter value={n > 0 ? rate : 0} max={maxConv} tone={hasSample(n) ? '' : 'muted'} />
                        </div>
                      </td>
                    ))}
                    <td data-label="Smart pricing gives">
                      {hasSample(seg.mature_bandit_offers) ? (
                        <DiscountMix shares={[seg.bandit_share_300, seg.bandit_share_600, seg.bandit_share_1000]} />
                      ) : 'n/a'}
                    </td>
                    <td className="ci-num" data-label="Best so far">
                      {ready ? (
                        <span className="ci-pill ci-pill-blue">{fmtUsd(-seg.recommended_discount_cents)}</span>
                      ) : (
                        hasSample(...seg.random_tier_offers) ? 'No winner yet' : <NeedMore counts={seg.random_tier_offers} />
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <Details
          rows={[
            ['Pricing uses', 'Q3, Q5, Q6, Q7. Q1, Q2 and Q4 never do (checked on 16,384 answer paths)'],
            ...elasticity_segments.map((s): [string, string] => [
              s.segment_label,
              `$22 / $19 / $15: n=${s.random_tier_offers.map(fmtInt).join(' / ')} · smart n=${fmtInt(s.mature_bandit_offers)}`,
            ]),
          ]}
          note={`Buying rates come from the ${RANDOM_GROUP.toLowerCase()} group only. Best so far is the highest average profit, not proof.`}
        />
      </section>

      <section className="ci-card">
        <div className="ci-card-head">
          <h3 className="ci-card-title">What If We Changed Discounts?</h3>
          <span className="ci-pill ci-pill-neutral">Estimate · {fmtPeople(mature_observations)}</span>
        </div>
        {canCompare && hasSample(mature_observations) && policies.length > 0 && (
          <p className="ci-overlap">Where the blue bars overlap, the gap may be luck.</p>
        )}
        {!hasSample(mature_observations) || !policies.length ? (
          <div className="ci-empty-state"><NeedMore counts={[mature_observations]} /></div>
        ) : (
          <table className="ci-table ci-pricing-table">
            <thead>
              <tr>
                <th>If everyone got</th>
                <th className="ci-num">Net profit / offer, likely range</th>
                <th className="ci-num">vs best fixed discount</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => (
                <tr key={p.policy_key}>
                  <td>{p.policy_key === 'current_bandit' ? <strong>{SMART_GROUP}</strong> : p.label.replace(/^Always /, '')}</td>
                  {!hasSample(p.matched_observations) ? (
                    <td className="ci-num" colSpan={2}>
                      <NeedMore counts={[p.matched_observations]} />
                    </td>
                  ) : (
                    <>
                      <td className="ci-num" data-label="Net profit / offer">
                        <div className="ci-net">
                          <strong>{fmtUsd(p.dr_ev_cents)}</strong>
                          <NetRange policy={p} low={netLow} high={netHigh} />
                        </div>
                      </td>
                      <td className="ci-num" data-label="vs best fixed discount">
                        {canCompare ? fmtUsd(p.lift_vs_best_static_cents, true) : 'Too early'}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {readable.length > 0 && hasSample(mature_observations) && (
          <Details
            rows={[
              ['Method', 'Doubly robust (AIPW) off-policy estimate, 95% CI'],
              ...readable.map((p): [string, string] => [
                p.policy_key === 'current_bandit' ? SMART_GROUP : p.label,
                `${fmtUsd(p.dr_ev_cents)} [${fmtUsd(p.dr_ci_low_cents)}, ${fmtUsd(p.dr_ci_high_cents)}] · SNIPS ${fmtUsd(p.snips_ev_cents)} · ESS ${fmtInt(p.effective_sample_size)} · matched n=${fmtInt(p.matched_observations)}`,
              ]),
            ]}
          />
        )}
      </section>
    </>
  );
}
