import { useSyncExternalStore, type ReactNode } from 'react';
import type { SrmCheck, TeamReport } from '../../api/types';
import { fmtP, srmIsAlert, srmTotalN } from './shared';

const SRM_MIN_N = 20;
const GATE_MIN_N = 30;
const MIN_MATURE_PER_GROUP = 20;

type Status = 'Collecting' | 'Pending' | 'Healthy' | 'ALERT' | 'Frozen';

function StatusCard({ label, value, status, children }: {
  label: string;
  value: string;
  status: Status;
  children: ReactNode;
}) {
  const tone = status === 'Healthy' ? 'green' : status === 'ALERT' || status === 'Frozen' ? 'red' : 'neutral';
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

function splitStatus(check: SrmCheck, mature: number[]): Status {
  if (srmTotalN(check) < SRM_MIN_N) return 'Collecting';
  if (srmIsAlert(check)) return 'ALERT';
  return mature.length === check.observed.length && mature.every(n => n >= MIN_MATURE_PER_GROUP)
    ? 'Healthy'
    : 'Collecting';
}

function SplitCard({ label, check, status, mature }: {
  label: string;
  check: SrmCheck;
  status: Status;
  mature: number[];
}) {
  const n = srmTotalN(check);
  const ran = n >= SRM_MIN_N;
  const p = ran ? fmtP(check.p_value) : '';
  const value = ran ? `p${p.startsWith('<') ? '' : '='}${p}` : `n=${n}`;
  return (
    <StatusCard label={label} value={value} status={status}>
      <span className="ci-kpi-sub">SRM ≥{SRM_MIN_N} offers{ran && ` · n=${n}`}</span>
      <span className="ci-kpi-sub mono">
        {ran && `χ²=${check.chi_square.toFixed(2)} · `}
        {check.observed.length === 3 && '$3/$6/$10 '}obs [{check.observed.join(' / ')}]
      </span>
      {ran && status === 'Collecting' && (
        <span className="ci-kpi-sub">Mature [{mature.join(' / ')}] · ≥{MIN_MATURE_PER_GROUP} each</span>
      )}
    </StatusCard>
  );
}

const phoneQuery = window.matchMedia('(max-width: 640px)');
function subscribePhone(onChange: () => void) {
  phoneQuery.addEventListener('change', onChange);
  return () => phoneQuery.removeEventListener('change', onChange);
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
  const phone = useSyncExternalStore(subscribePhone, () => phoneQuery.matches);
  const { arm_split: arm, random_price_split: tiers } = rep.srm;
  const { random_holdout, bandit, price_tiers, policy_history } = rep.bandit_comparison;
  const armMature = [random_holdout.mature_offers, bandit.mature_offers];
  const tierMature = price_tiers.map(tier => tier.random_mature_offers);
  const armStatus = splitStatus(arm, armMature);
  const tierStatus = splitStatus(tiers, tierMature);
  const cal = rep.model_calibration;
  const trained = cal?.method === 'l2_logistic_cv5';
  const telemetry = rep.scope === 'real' ? rep.telemetry : undefined;
  const gate = telemetry?.refit_gate;
  const policy = telemetry?.policy_version ?? policy_history.at(-1)?.policy_version;
  const total = srmTotalN(arm);
  const holdout = srmTotalN(tiers);
  const gateReady = gate?.srm_reason.startsWith('SRM healthy')
    && total >= GATE_MIN_N
    && armStatus === 'Healthy'
    && tierStatus === 'Healthy';

  return (
    <>
      <section className="ci-kpi-grid ci-method-status">
        <SplitCard label="30/70 Arm SRM" check={arm} status={armStatus} mature={armMature} />
        <SplitCard label="Holdout Tier SRM" check={tiers} status={tierStatus} mature={tierMature} />
        <StatusCard
          label="L2 Logistic 5-Fold CV"
          value={trained ? cal.roc_auc.toFixed(3) : `n=${cal?.sample_n ?? random_holdout.mature_offers}`}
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
          value={`n=${total}`}
          status={gate?.srm_blocked ? 'Frozen' : gateReady ? 'Healthy' : 'Pending'}
        >
          <span className="ci-kpi-sub">≥{GATE_MIN_N} offers · blocks at p &lt; 0.01</span>
          {holdout < SRM_MIN_N && <span className="ci-kpi-sub">Holdout pending · n={holdout}/{SRM_MIN_N}</span>}
          {gate?.srm_blocked && <span className="ci-kpi-sub">{gate.srm_reason}</span>}
          {policy && <span className="ci-kpi-sub mono">{policy}</span>}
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
