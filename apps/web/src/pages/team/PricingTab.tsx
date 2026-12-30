import type { OffPolicyEstimate, Scope, TeamReport } from '../../api/types';
import { ElasticityCurve } from '../../components/ElasticityCurve';
import { DISCOUNTS, PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { Meter } from './Meter';
import { Details, NeedMore } from './Plain';
import { fmtInt, fmtPct, fmtPeople, fmtRate, fmtUsd, hasSample, MIN_SAMPLE, needMore, RANDOM_GROUP, SMART_GROUP, srmGate } from './shared';

interface Props {
  rep: TeamReport;
  scope: Scope;
  busyAction: boolean;
  refreshing: boolean;
  handleSimulateStep: () => Promise<void>;
  handleManualRefit: () => Promise<void>;
}

const PRICES = ['$22', '$19', '$15'] as const;

function DiscountMix({ shares }: { shares: number[] }) {
  return (
    <div className="ci-discount-mix">
      <div className="ci-split-bar" aria-hidden="true">
        {shares.map((share, i) => <i key={i} style={{ flexGrow: share, background: DISCOUNTS[i]!.color }} />)}
      </div>
      <div className="px-mix-key">
        {shares.map((share, i) => (
          <span key={i}><i style={{ background: DISCOUNTS[i]!.color }} />{DISCOUNTS[i]!.label} <strong>{fmtPct(share, 0)}</strong></span>
        ))}
      </div>
    </div>
  );
}

function NetRange({ policy, low, high, smart }: { policy: OffPolicyEstimate; low: number; high: number; smart: boolean }) {
  const x = (cents: number) => (high > low ? (cents - low) / (high - low) * 100 : 50);
  const start = x(policy.dr_ci_low_cents);
  return (
    <div className="ci-net-range" data-smart={smart || undefined} aria-hidden="true">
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
  const simulationFull = rep.simulation && rep.simulation.batches >= rep.simulation.max_batches;
  const bestLabel = simulated ? 'Best so far (simulated)' : 'Best so far';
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

  const tierOffers = PRICES.map((_, i) => price_tiers[i]?.random_mature_offers ?? 0);

  const blocked = busyAction || refreshing;
  // aria-disabled, not disabled: the button keeps focus, so it can be pressed again from the keyboard.
  const updateButton = (
    <button
      type="button"
      className="ci-btn-ink px-update"
      aria-disabled={blocked}
      aria-busy={busyAction}
      onClick={() => { if (!blocked) void (simulated ? handleSimulateStep() : handleManualRefit()); }}
    >
      {simulated
        ? busyAction ? 'Simulating…' : simulationFull ? 'Restart Simulation' : '+ Simulate 500'
        : busyAction ? 'Updating…' : 'Update Live Pricing'}
    </button>
  );
  const frozen = gate && srmGate(rep) === 'Frozen' && (
    <div className="ci-toast" data-tone="error">
      <strong>Price updates paused. The visitor split is off.</strong>
      <Details context="Price updates" rows={[['Last check', gate.srm_reason]]} />
    </div>
  );

  if (!hasSample(bandit.mature_offers) && !hasSample(random_holdout.mature_offers)) {
    const groups: Array<[label: string, n: number]> = [
      [SMART_GROUP, bandit.mature_offers],
      ...tierOffers.map((n, i): [string, number] => [`Random ${DISCOUNTS[i]!.label} off`, n]),
    ];
    return (
      <div className="ix px">
        {frozen}
        <section className="ix-section px-waiting" aria-label="Pricing">
          <div className="ix-head">
            <h2>{needMore(groups.map(([, n]) => n))}</h2>
            <span className="px-action">{updateButton}</span>
          </div>
          <ul>
            {groups.map(([label, n]) => (
              <li key={label}>
                <span>{label}</span>
                <Meter value={n} max={MIN_SAMPLE} />
                <strong>{fmtInt(n)}<small> / {MIN_SAMPLE}</small></strong>
              </li>
            ))}
          </ul>
          <Details context="Pricing groups"
            rows={[['Counts', 'People whose offer is 7+ days old'], ['Split', '70% smart pricing, 30% random discount']]}
            note="Prices never use sleep symptoms."
          />
        </section>
      </div>
    );
  }

  return (
    <div className="ix px">
      <section className="ix-section ci-arms" aria-label="Pricing groups">
        {[
          { title: `${SMART_GROUP} (70%)`, m: bandit, accent: true },
          { title: `${RANDOM_GROUP} (30%)`, m: random_holdout, accent: false },
        ].map(({ title, m, accent }) => (
          <article key={title} className="ci-arm-card">
            <div className="ci-arm-head">
              <h2>{title}</h2>
              <span>{fmtPeople(m.mature_offers)}</span>
            </div>
            {!hasSample(m.mature_offers) ? (
              <NeedMore counts={[m.mature_offers]} />
            ) : (
              <>
                <div className="ci-arm-metrics">
                  <div>
                    <div className="ci-kv-label">Actual profit / offer</div>
                    <div className="ci-kpi-val">{fmtUsd(m.net_contribution_per_claimant_cents)}</div>
                    {maxNet != null && (
                      <Meter value={m.net_contribution_per_claimant_cents} max={maxNet} tone={accent ? '' : 'muted'} />
                    )}
                  </div>
                  <div>
                    <div className="ci-kv-label">Bought in 7 days</div>
                    <div className="ci-arm-sub">{fmtPct(m.conv_rate_7d)}</div>
                  </div>
                  <div>
                    <div className="ci-kv-label">Avg discount</div>
                    <div className="ci-arm-sub">-{fmtUsd(m.avg_discount_cents)}</div>
                  </div>
                </div>
                <DiscountMix shares={[m.discount_share_300, m.discount_share_600, m.discount_share_1000]} />
              </>
            )}
            <Details context={title}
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

      <div className="px-pair">
        <section className="ix-section" aria-label="Which Price Earns Most?">
          <ElasticityCurve tiers={price_tiers} simulated={simulated} />
        </section>
        <section className="ix-section" aria-label="Smart Pricing Over Time">
          <PolicyEvolutionChart rep={rep} action={updateButton} />
        </section>
      </div>

      {frozen}

      <section className="ix-section" aria-label="Who Buys at Each Price?">
        <div className="ix-head">
          <h2>Who Buys at Each Price?</h2>
          <span className="ci-pill ci-pill-green">Ignores sleep symptoms</span>
        </div>
        {!hasSegments ? (
          <div className="ix-empty"><NeedMore counts={[random_holdout.mature_offers]} /></div>
        ) : (
          <table className="ci-table ci-pricing-table px-buyers">
            <caption className="ci-sr-only">Buying rates by buyer type in report order</caption>
            <thead>
              <tr>
                <th scope="col">Buyer type</th>
                {PRICES.map((price) => <th scope="col" key={price}>{price}</th>)}
                <th scope="col">Smart pricing gives</th>
                <th scope="col">{bestLabel}</th>
              </tr>
            </thead>
            <tbody>
              {elasticity_segments.map((seg) => {
                const [n300, n600, n1000] = seg.random_tier_offers;
                const ready = seg.recommended_discount_cents > 0 && hasSample(...seg.random_tier_offers);
                return (
                  <tr key={seg.segment}>
                    <th scope="row" title={seg.archetype}><strong>{seg.segment_label}</strong></th>
                    {([
                      [seg.conv_300, n300, 300],
                      [seg.conv_600, n600, 600],
                      [seg.conv_1000, n1000, 1000],
                    ] as const).map(([rate, n, discount], i) => (
                      <td
                        key={discount}
                        className="px-rate"
                        data-label={PRICES[i]}
                        data-best={(ready && seg.recommended_discount_cents === discount) || undefined}
                      >
                        <strong>{fmtRate(rate, n, 0)}</strong>
                        <Meter value={n > 0 ? rate : 0} max={maxConv} tone={hasSample(n) ? '' : 'muted'} />
                      </td>
                    ))}
                    <td data-label="Smart pricing gives">
                      {hasSample(seg.mature_bandit_offers) ? (
                        <DiscountMix shares={[seg.bandit_share_300, seg.bandit_share_600, seg.bandit_share_1000]} />
                      ) : 'n/a'}
                    </td>
                    <td className="px-best" data-label={bestLabel}>
                      {ready ? (
                        <span className="ci-pill ci-pill-green">${seg.recommended_discount_cents / 100} off</span>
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
        <Details context="Who Buys at Each Price?"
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

      <section className="ix-section" aria-label="What If We Changed Discounts?">
        <div className="ix-head">
          <h2>What If We Changed Discounts?</h2>
          <span className="ci-pill ci-pill-neutral">Estimate · {fmtPeople(mature_observations)}</span>
        </div>
        {canCompare && hasSample(mature_observations) && policies.length > 0 && (
          <p className="ci-overlap">Where bars overlap, the gap may be luck.</p>
        )}
        {!hasSample(mature_observations) || !policies.length ? (
          <div className="ix-empty"><NeedMore counts={[mature_observations]} /></div>
        ) : (
          <table className="ci-table ci-pricing-table px-whatif">
            <caption className="ci-sr-only">Estimated profit by discount policy in report order</caption>
            <thead>
              <tr>
                <th scope="col">If everyone got</th>
                <th scope="col">Estimated profit / offer, likely range</th>
                <th scope="col" className="px-vs">vs best fixed</th>
              </tr>
            </thead>
            <tbody>
              {policies.map((p) => (
                <tr key={p.policy_key}>
                  <th scope="row">{p.policy_key === 'current_bandit' ? <strong>{SMART_GROUP}</strong> : p.label.replace(/^Always /, '')}</th>
                  {!hasSample(p.matched_observations) ? (
                    <td className="px-none" colSpan={2}>
                      <NeedMore counts={[p.matched_observations]} />
                    </td>
                  ) : (
                    <>
                      <td className="px-net">
                        <NetRange policy={p} low={netLow} high={netHigh} smart={p.policy_key === 'current_bandit'} />
                        <strong>{fmtUsd(p.dr_ev_cents)}</strong>
                      </td>
                      <td className="px-vs" data-label="vs best fixed">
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
          <Details context="What If We Changed Discounts?"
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
    </div>
  );
}
