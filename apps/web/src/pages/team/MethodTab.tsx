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
      <span className="ci-kpi-sub">≥{minN} offers{ran && ` · n=${total}`}</span>
      <span className="ci-kpi-sub mono">
        SRM · {ran && `χ²=${check.chi_square.toFixed(2)} · `}obs [{check.observed.join(' / ')}]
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
          label="Buyer Score Accuracy"
          value={trained ? cal.roc_auc.toFixed(3) : `n=${rep.model_calibration?.sample_n ?? random_holdout.mature_offers}`}
          status={!trained ? 'Collecting' : cal.brier_skill_score > 0 ? 'Healthy' : 'ALERT'}
        >
          {trained ? (
            <>
              <span className="ci-kpi-sub">ROC-AUC · 5-fold · n={cal.sample_n}</span>
              <span className="ci-kpi-sub mono">
                Brier {cal.brier_score.toFixed(3)} · ECE {cal.ece.toFixed(3)} · Brier skill {cal.brier_skill_score.toFixed(3)}
              </span>
            </>
          ) : (
            <span className="ci-kpi-sub">Needs ≥30 mature holdout, ≥3 orders, ≥3 non-orders</span>
          )}
        </StatusCard>
        <StatusCard
          label="Auto-Safety Gate"
          value={`n=${rep.srm.promotion_gate?.total_n ?? arm.total}`}
          status={srmGate(rep, summary)}
        >
          <span className="ci-kpi-sub">≥{rep.srm.promotion_gate?.min_n ?? 30} offers · Blocks pricing updates if SRM p &lt; 0.01</span>
          {tiers.status === 'Collecting' && <span className="ci-kpi-sub">Holdout · n={tiers.n}/{MIN_SAMPLE}</span>}
          {gate?.srm_blocked && <span className="ci-kpi-sub">{gate.srm_reason}</span>}
          {rep.scope === 'synthetic' && <span className="ci-kpi-sub mono">{policy_history.at(-1)?.policy_version}</span>}
        </StatusCard>
      </section>

      <section className="ci-plan-grid">
        <PlanSection phone={phone} first title="1. Discount Assignment">
          <ul>
            <li><strong>30% Random Holdout:</strong> Uniform $3/$6/$10 off $25 (propensity 1/3); price-adjusted intent.</li>
            <li><strong>70% Smart Pricing:</strong> Profit-optimal ($25 − $11 − credit), 10% exploration, SRM-gated.</li>
            <li><strong>Direct Exclusion:</strong> Q3/Q5/Q6/Q7 only; clinical Q1/Q2/Q4 excluded across 16,384 paths.</li>
            <li><strong>First-Claim Lock:</strong> One immutable code per normalized email across retakes.</li>
          </ul>
        </PlanSection>

        <PlanSection phone={phone} title="2. Data Logged">
          <ul>
            <li>First-touch UTM (<code className="mono">utm_source</code>, <code className="mono">utm_campaign</code>, <code className="mono">ad_id</code>) through Stripe Test checkout.</li>
            <li>Branch-isolated exposures &amp; tap latencies across 7 steps, 4 Q2 branches.</li>
            <li>Zero-PII briefs, arm, policy version, propensity, email status, single-use orders.</li>
            <li>Hard <code className="mono">is_synthetic</code> separation between seeded simulation and live traffic.</li>
          </ul>
        </PlanSection>

        <PlanSection phone={phone} title="3. Valid After 30 Days">
          <ul>
            <li>Price-adjusted buying signals across 40 answers (holdout + BH-FDR).</li>
            <li>Elasticity across $22/$19/$15 and what-if policy value (IPW / DR, SNIPS).</li>
            <li>Smart pricing vs random net profit lift, verified by Fair Split Check (SRM).</li>
            <li>Question drop-off bottlenecks, break-even Max CPA, and ad-channel verdicts.</li>
          </ul>
        </PlanSection>

        <PlanSection phone={phone} title="4. Out of Scope (Month 1)">
          <ul>
            <li><strong>Predictive ≠ Causal Copy:</strong> Quiz copy lift requires randomized A/B tests.</li>
            <li><strong>No $0 / No-Quiz Cell:</strong> Measures relative $3/$6/$10 discount lift only.</li>
            <li><strong>Sparse Slices:</strong> Multi-way ad × branch × price needs Month 2 volume.</li>
          </ul>
        </PlanSection>
      </section>
    </>
  );
}
