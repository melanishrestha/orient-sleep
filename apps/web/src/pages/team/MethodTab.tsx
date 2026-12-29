import type { TeamReport } from '../../api/types';
import { fmtP, srmIsAlert, srmTotalN } from './shared';

export function MethodTab({ rep }: { rep: TeamReport }) {
  const cal = rep.model_calibration;
  const gate = rep.telemetry?.refit_gate;
  const armSrm = rep.srm.arm_split;
  const armTotalN = srmTotalN(armSrm);
  const armAlert = srmIsAlert(armSrm);
  const priceSrm = rep.srm.random_price_split;
  const priceTotalN = srmTotalN(priceSrm);
  const priceAlert = srmIsAlert(priceSrm);
  return (
    <>
      <section className="ci-kpi-grid">
        <article className="ci-kpi">
          <span className="ci-kpi-label">30/70 Arm SRM</span>
          <div className="ci-kpi-row">
            <span className={`ci-kpi-val ${armTotalN < 20 ? '' : armAlert ? 'bad' : 'good'}`}>
              {armTotalN < 20 ? `n=${armTotalN}` : `p=${fmtP(armSrm.p_value)}`}
            </span>
            <span className={`ci-pill ${armTotalN < 20 ? 'ci-pill-neutral' : armAlert ? 'ci-pill-red' : 'ci-pill-green'}`}>
              {armTotalN < 20 ? 'Warming' : armAlert ? 'ALERT' : 'Healthy'}
            </span>
          </div>
          <span className="ci-kpi-sub mono">
            χ²={armSrm.chi_square.toFixed(2)} · obs [{armSrm.observed.join(' / ')}]
          </span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Holdout Tier SRM</span>
          <div className="ci-kpi-row">
            <span className={`ci-kpi-val ${priceTotalN < 20 ? '' : priceAlert ? 'bad' : 'good'}`}>
              {priceTotalN < 20 ? `n=${priceTotalN}` : `p=${fmtP(priceSrm.p_value)}`}
            </span>
            <span className={`ci-pill ${priceTotalN < 20 ? 'ci-pill-neutral' : priceAlert ? 'ci-pill-red' : 'ci-pill-green'}`}>
              {priceTotalN < 20 ? 'Warming' : priceAlert ? 'ALERT' : 'Healthy'}
            </span>
          </div>
          <span className="ci-kpi-sub mono">
            $3/$6/$10 obs [{priceSrm.observed.join(' / ')}]
          </span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">L2 Logistic 5-Fold CV</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">
              {cal?.method === 'l2_logistic_cv5' ? cal.roc_auc.toFixed(3) : 'Prior'}
            </span>
            <span className="ci-pill ci-pill-blue mono">
              {cal?.method === 'l2_logistic_cv5' ? 'ROC-AUC' : `n=${cal?.sample_n ?? 0}`}
            </span>
          </div>
          <span className="ci-kpi-sub mono">
            {cal?.method === 'l2_logistic_cv5'
              ? `Brier ${cal.brier_score.toFixed(3)} · ECE ${cal.ece.toFixed(3)}`
              : 'Trains automatically at ≥30 mature holdout'}
          </span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">SRM Promotion Gate</span>
          <div className="ci-kpi-row">
            <span className={`ci-kpi-val ${gate?.srm_blocked ? 'bad' : 'good'}`}>
              {gate?.srm_blocked ? 'Frozen' : 'Armed'}
            </span>
            <span className="ci-pill ci-pill-neutral mono">{rep.telemetry?.policy_version ?? 'v1-prior'}</span>
          </div>
          <span className="ci-kpi-sub">
            {gate?.srm_reason ?? 'Auto-blocks bandit promotion if SRM p < 0.01'}
          </span>
        </article>
      </section>

      <section className="ci-plan-grid">
        <article className="ci-card ci-plan-card">
          <h3 className="ci-card-title">1. How Discounts Are Assigned</h3>
          <ul>
            <li><strong>30% Uniform Random Holdout:</strong> Equal probability ($3, $6, or $10 off $25; exact propensity 1/3). Keeps buying-intent rankings price-deconfounded.</li>
            <li><strong>70% Contextual Thompson Sampling:</strong> Optimizes net profit per claimant ($25 − $11 COGS − credit) with a 10% exploration floor and SRM promotion gate.</li>
            <li><strong>Direct Feature Exclusion:</strong> Clinical answers (Q1, Q2, Q4) never enter pricing logic — only commercial context (Q3, Q5, Q6, Q7) enters the bandit, verified across all 16,384 answer paths.</li>
            <li><strong>Immutable First-Claim Lock:</strong> One code per normalized email; retakes always return the original offer.</li>
          </ul>
        </article>

        <article className="ci-card ci-plan-card">
          <h3 className="ci-card-title">2. What We Record</h3>
          <ul>
            <li>First-touch UTM attribution (<code className="mono">utm_source</code>, <code className="mono">utm_campaign</code>, <code className="mono">ad_id</code>) carried through Stripe Test checkout.</li>
            <li>Branch-aware question exposures &amp; tap latencies across all 7 steps + 4 isolated Q2 branches.</li>
            <li>Zero-PII Sleep Briefs, offer arm, policy version, propensity score, email delivery/unsubscribes, and single-use order records.</li>
            <li>Hard <code className="mono">is_synthetic</code> isolation between seeded simulation and real traffic.</li>
          </ul>
        </article>

        <article className="ci-card ci-plan-card">
          <h3 className="ci-card-title">3. What We CAN Conclude After 30 Days</h3>
          <ul>
            <li>Which quiz answers genuinely predict buying (price-stratified holdout + BH-FDR control across all 40 options).</li>
            <li>Price elasticity across $22, $19, and $15, plus counterfactual policy value via 2-fold cross-fitted Doubly Robust AIPW &amp; SNIPS.</li>
            <li>Whether adaptive discounts outperform uniform random on net contribution per claimant, audited by chi-square SRM.</li>
            <li>Exact question/branch drop-off bottlenecks and net revenue per visitor by ad link.</li>
          </ul>
        </article>

        <article className="ci-card ci-plan-card">
          <h3 className="ci-card-title">4. What We CANNOT Conclude Yet</h3>
          <ul>
            <li><strong>Predictive ≠ Causal Copy Lift:</strong> Seeing an answer predict purchase doesn&rsquo;t prove changing copy creates demand (requires randomized quiz A/B).</li>
            <li><strong>No $0 Full-Price / No-Quiz Cell:</strong> Active offers carry $3/$6/$10 credits, measuring relative discount lift rather than absolute quiz incrementality.</li>
            <li><strong>Sparse High-Order Slices:</strong> 3- and 4-way ad × branch × price slices remain exploratory until Month 2 volume.</li>
          </ul>
        </article>
      </section>
    </>
  );
}
