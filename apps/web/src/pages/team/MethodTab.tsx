import type { ReactNode } from 'react';
import type { TeamReport } from '../../api/types';
import { fmtP, mediaQuery, MIN_SAMPLE, srmGate, srmSummary, trainedModel } from './shared';

const usePhone = mediaQuery('(max-width: 640px)');

type Status = 'Collecting' | 'Healthy' | 'ALERT' | 'Frozen' | 'Armed' | 'n/a';

function StatusCard({ label, value, status, children }: {
  label: string;
  value: string;
  status: Status;
  children: ReactNode;
}) {
  const tone = status === 'Healthy' || status === 'Armed' ? 'green' : status === 'ALERT' || status === 'Frozen' ? 'red' : 'neutral';
  return (
    <article className="ci-kpi">
      <span className="ci-kpi-label">{label}</span>
      <div className="ci-kpi-row">
        <span className="ci-kpi-val">{value}</span>
        <span className={`ci-pill ci-pill-${tone}`}>{status}</span>
      </div>
      {children}
    </article>
  );
}

function SplitCard({ name, check, status, mature, total, minN, ran }: ReturnType<typeof srmSummary>['splits'][number]) {
  return (
    <StatusCard label={name} value={ran ? fmtP(check.p_value) : `n=${total}`} status={status}>
      <span className="ci-kpi-sub">SRM ≥{minN} offers{ran && ` · n=${total}`}</span>
      <span className="ci-kpi-sub mono">
        {ran && `χ²=${check.chi_square.toFixed(2)} · `}
        {check.observed.length === 3 && '$3/$6/$10 '}obs [{check.observed.join(' / ')}]
      </span>
      {ran && status === 'Collecting' && (
        <span className="ci-kpi-sub">Mature [{mature.join(' / ')}] · ≥{MIN_SAMPLE} each</span>
      )}
    </StatusCard>
  );
}

function PlanSection({ title, phone, first, children }: {
  title: string;
  phone: boolean;
  first?: boolean;
  children: ReactNode;
}) {
  return phone ? (
    <details className="ci-card ci-plan-card" open={first}>
      <summary className="ci-card-title">{title}</summary>
      {children}
    </details>
  ) : (
    <article className="ci-card ci-plan-card">
      <h3 className="ci-card-title">{title}</h3>
      {children}
    </article>
  );
}

export function MethodTab({ rep }: { rep: TeamReport }) {
  const phone = usePhone();
  const summary = srmSummary(rep);
  const [arm, tiers] = summary.splits;
  const { random_holdout, policy_history } = rep.bandit_comparison;
  const cal = rep.model_calibration;
  const trained = trainedModel(cal);
  const gate = rep.telemetry?.refit_gate;

  return (
    <>
      <section className="ci-kpi-grid">
        <SplitCard {...arm} />
        <SplitCard {...tiers} />
        <StatusCard
          label="L2 Logistic 5-Fold CV"
          value={trained ? cal.roc_auc.toFixed(3) : `n=${rep.model_calibration?.sample_n ?? random_holdout.mature_offers}`}
          status={!trained ? 'Collecting' : cal.brier_skill_score > 0 ? 'Healthy' : 'ALERT'}
        >
          {trained ? (
            <>
              <span className="ci-kpi-sub">ROC-AUC · n={cal.sample_n}</span>
              <span className="ci-kpi-sub mono">
                Brier {cal.brier_score.toFixed(3)} · ECE {cal.ece.toFixed(3)} · Brier skill {cal.brier_skill_score.toFixed(3)}
              </span>
            </>
          ) : (
            <span className="ci-kpi-sub">Needs ≥30 mature holdout, ≥3 orders, ≥3 non-orders</span>
          )}
        </StatusCard>
        <StatusCard
          label="SRM Promotion Gate"
          value={`n=${rep.srm.promotion_gate?.total_n ?? arm.total}`}
          status={srmGate(rep, summary)}
        >
          <span className="ci-kpi-sub">≥{rep.srm.promotion_gate?.min_n ?? 30} offers · blocks at p &lt; 0.01</span>
          {tiers.status === 'Collecting' && <span className="ci-kpi-sub">Holdout · n={tiers.n}/{MIN_SAMPLE}</span>}
          {gate?.srm_blocked && <span className="ci-kpi-sub">{gate.srm_reason}</span>}
          {rep.scope === 'synthetic' && <span className="ci-kpi-sub mono">{policy_history.at(-1)?.policy_version}</span>}
        </StatusCard>
      </section>

      <section className="ci-plan-grid">
        <PlanSection phone={phone} first title="1. How Discounts Are Assigned">
          <ul>
            <li><strong>30% Uniform Random Holdout:</strong> Equal probability ($3, $6, or $10 off $25; exact propensity 1/3). Keeps buying-intent rankings price-deconfounded.</li>
            <li><strong>70% Contextual Thompson Sampling:</strong> Optimizes conversion × ($25 − $11 COGS − credit) with a $4 margin floor and 10% exploration floor.</li>
            <li><strong>Direct Feature Exclusion:</strong> Clinical answers (Q1, Q2, Q4) never enter pricing logic — only commercial context (Q3, Q5, Q6, Q7) enters the bandit, verified across all 16,384 answer paths.</li>
            <li><strong>Immutable First-Claim Lock:</strong> One code per normalized email; retakes always return the original offer.</li>
          </ul>
        </PlanSection>

        <PlanSection phone={phone} title="2. What We Record">
          <ul>
            <li>First-touch UTM attribution (<code className="mono">utm_source</code>, <code className="mono">utm_campaign</code>, <code className="mono">ad_id</code>) carried through Stripe Test checkout.</li>
            <li>Branch-aware question exposures &amp; tap latencies across all 7 steps + 4 isolated Q2 branches.</li>
            <li>Zero-PII Sleep Briefs, offer arm, policy version, propensity score, email delivery/unsubscribes, and single-use order records.</li>
            <li>Hard <code className="mono">is_synthetic</code> isolation between seeded simulation and real traffic.</li>
          </ul>
        </PlanSection>

        <PlanSection phone={phone} title="3. What We CAN Conclude After 30 Days">
          <ul>
            <li>Which quiz answers genuinely predict buying (price-stratified holdout + BH-FDR control across all 40 options).</li>
            <li>Price elasticity across $22, $19, and $15, plus counterfactual policy value via 2-fold cross-fitted Doubly Robust AIPW &amp; SNIPS.</li>
            <li>Whether adaptive discounts outperform uniform random on net contribution per claimant, audited by chi-square SRM.</li>
            <li>Exact question/branch drop-off bottlenecks and net revenue per visitor by ad link.</li>
          </ul>
        </PlanSection>

        <PlanSection phone={phone} title="4. What We CANNOT Conclude Yet">
          <ul>
            <li><strong>Predictive ≠ Causal Copy Lift:</strong> Seeing an answer predict purchase doesn&rsquo;t prove changing copy creates demand (requires randomized quiz A/B).</li>
            <li><strong>No $0-Credit / No-Quiz Cell:</strong> Active offers carry $3/$6/$10 credits, measuring relative discount lift rather than absolute quiz incrementality.</li>
            <li><strong>Sparse High-Order Slices:</strong> 3- and 4-way ad × branch × price slices remain exploratory until Month 2 volume.</li>
          </ul>
        </PlanSection>
      </section>
    </>
  );
}
