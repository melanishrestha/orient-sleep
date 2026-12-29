import type { ReactNode } from 'react';
import type { SrmCheck, TeamReport } from '../../api/types';
import { Meter } from './Meter';
import { adIsZeroCac, adReadable, fmtInt, fmtP, hasSample, MIN_SAMPLE, srmGate, srmSummary, trainedModel } from './shared';

type Status = 'Collecting' | 'Healthy' | 'ALERT' | 'Frozen' | 'Armed' | 'n/a';

function StatusCard({ label, value, status, title, children }: {
  label: string;
  value: string;
  status: Status;
  title?: string;
  children: ReactNode;
}) {
  const [tone, glyph] = status === 'Healthy' || status === 'Armed' ? ['green', '✓']
    : status === 'ALERT' || status === 'Frozen' ? ['red', '✕'] : ['neutral', '○'];
  return (
    <article className="ci-kpi" title={title}>
      <span className="ci-kpi-label">{label}</span>
      <div className="ci-kpi-row">
        <span className="ci-kpi-val">{value}</span>
        <span className={`ci-pill ci-pill-${tone}`}><span aria-hidden="true">{glyph}</span>{status}</span>
      </div>
      {children}
    </article>
  );
}

/** Observed counts as segments, with a tick where each expected boundary falls. */
function ObservedSplit({ observed, expected_ratios: ratios = [] }: SrmCheck) {
  const sum = ratios.reduce((a, b) => a + b, 0);
  let edge = 0;
  const ticks = sum > 0 ? ratios.slice(0, -1).map((r) => (edge += r / sum * 100)) : [];
  return (
    <div className="ci-observed" aria-hidden="true">
      <div>{observed.map((n, i) => <i key={i} style={{ flex: n }} />)}</div>
      {ticks.map((left) => <b key={left} style={{ left: `${left}%` }} />)}
    </div>
  );
}

function SplitCard({ name, check, status, mature, total, minN, ran }: ReturnType<typeof srmSummary>['splits'][number]) {
  return (
    <StatusCard
      label={name}
      value={ran ? fmtP(check.p_value) : `n=${total}`}
      status={status}
      title={`SRM · ≥${minN} offers`}
    >
      {ran ? <ObservedSplit {...check} /> : <Meter value={total} max={minN} tone="muted" />}
      <span className="ci-kpi-sub mono">
        {check.observed.join(' / ')} · {ran ? `χ²=${check.chi_square.toFixed(2)}` : `≥${minN} offers`}
      </span>
      {ran && status === 'Collecting' && (
        <span className="ci-kpi-sub">Mature [{mature.join(' / ')}] · ≥{MIN_SAMPLE} each</span>
      )}
    </StatusCard>
  );
}

function PlanStep({ n, title, items, out, children }: {
  n: number;
  title: string;
  items?: Array<[label: string, detail: string]>;
  out?: boolean;
  children?: ReactNode;
}) {
  return (
    <li>
      <span className="ci-plan-num mono" aria-hidden="true">{n}</span>
      <h3 className="ci-card-title">{title}</h3>
      {children}
      {items && (
        <ul className={out ? 'out' : undefined}>
          {items.map(([label, detail]) => <li key={label} title={detail}>{label}</li>)}
        </ul>
      )}
    </li>
  );
}

function sampleReadiness(rep: TeamReport): Array<[label: string, ready: number, total: number]> {
  const { intent_leaderboard: answers, funnel_dropoff, ad_attribution, bandit_comparison } = rep;
  const { bandit, random_holdout, price_tiers } = bandit_comparison;
  const groupN = new Map<string, number>();
  const key = (a: (typeof answers)[number]) => `${a.question_key}|${a.branch_key}`;
  for (const a of answers) groupN.set(key(a), (groupN.get(key(a)) ?? 0) + a.mature_random_n);
  const paid = ad_attribution.filter((a) => !adIsZeroCac(a));
  const count = <T,>(rows: T[], ready: (row: T) => boolean) => rows.filter(ready).length;
  return [
    ['Buying signals', count(answers, (a) => hasSample(a.mature_random_n, groupN.get(key(a))! - a.mature_random_n)), answers.length],
    ['Elasticity', count(price_tiers, (t) => hasSample(t.random_mature_offers)), price_tiers.length],
    ['Net profit lift', count([bandit, random_holdout], (arm) => hasSample(arm.mature_offers)), 2],
    ['Drop-off', count(funnel_dropoff.steps, (s) => hasSample(s.answered + s.dropped)), funnel_dropoff.steps.length],
    ['Ad channels', count(paid, (a) => adReadable(rep, a)), paid.length],
  ];
}

export function MethodTab({ rep }: { rep: TeamReport }) {
  const summary = srmSummary(rep);
  const [arm, tiers] = summary.splits;
  const { random_holdout, policy_history } = rep.bandit_comparison;
  const cal = rep.model_calibration;
  const trained = trainedModel(cal);
  const modelN = cal?.sample_n ?? random_holdout.mature_offers;
  const gate = rep.telemetry?.refit_gate;
  const gateN = rep.srm.promotion_gate?.total_n ?? arm.total;
  const gateMin = rep.srm.promotion_gate?.min_n ?? 30;

  return (
    <>
      <section className="ci-kpi-grid ci-health">
        <SplitCard {...arm} />
        <SplitCard {...tiers} />
        <StatusCard
          label="Buyer Score Accuracy"
          value={trained ? cal.roc_auc.toFixed(3) : `n=${modelN}`}
          status={!trained ? 'Collecting' : cal.brier_skill_score > 0 ? 'Healthy' : 'ALERT'}
          title={trained ? 'ROC-AUC · 5-fold · tick at 0.5' : undefined}
        >
          {trained ? (
            <>
              <div className="ci-observed" aria-hidden="true">
                <Meter value={cal.roc_auc} />
                <b style={{ left: '50%' }} />
              </div>
              <span className="ci-kpi-sub">ROC-AUC · n={cal.sample_n}</span>
              <span className="ci-kpi-sub mono">
                Brier {cal.brier_score.toFixed(3)} · ECE {cal.ece.toFixed(3)} · Skill {cal.brier_skill_score.toFixed(3)}
              </span>
            </>
          ) : (
            <>
              <Meter value={modelN} max={30} tone="muted" />
              <span className="ci-kpi-sub">≥30 mature holdout, ≥3 orders, ≥3 non-orders</span>
            </>
          )}
        </StatusCard>
        <StatusCard
          label="Auto-Safety Gate"
          value={`n=${gateN}`}
          status={srmGate(rep, summary)}
          title="Blocks pricing updates if SRM p < 0.01"
        >
          <Meter value={gateN} max={gateMin} tone={gateN < gateMin ? 'muted' : ''} />
          <span className="ci-kpi-sub">≥{gateMin} offers · Blocks at p &lt; 0.01</span>
          {tiers.status === 'Collecting' && <span className="ci-kpi-sub">Holdout · n={tiers.n}/{MIN_SAMPLE}</span>}
          {gate?.srm_blocked && <span className="ci-kpi-sub">{gate.srm_reason}</span>}
          {rep.scope === 'synthetic' && <span className="ci-kpi-sub mono">{policy_history.at(-1)?.policy_version}</span>}
        </StatusCard>
      </section>

      <section className="ci-card">
        <ol className="ci-plan">
          <PlanStep
            n={1}
            title="Discount Assignment"
            items={[
              ['30% Random Holdout', 'Uniform $3/$6/$10 off $25 (propensity 1/3)'],
              ['70% Smart Pricing', 'Profit-optimal ($25 − $11 − credit), 10% exploration, SRM-gated'],
              ['Q3·Q5·Q6·Q7 only', 'Clinical Q1/Q2/Q4 excluded across 16,384 paths'],
              ['First-Claim Lock', 'One immutable code per normalized email across retakes'],
            ]}
          >
            <div className="ci-observed" aria-hidden="true"><div><i style={{ flex: 30 }} /><i style={{ flex: 70 }} /></div></div>
          </PlanStep>
          <PlanStep
            n={2}
            title="Data Logged"
            items={[
              ['First-touch UTM', 'utm_source, utm_campaign, ad_id through Stripe Test checkout'],
              ['Exposures & latency', '7 steps, 4 Q2 branches'],
              ['Zero-PII briefs', 'Plus arm, policy version, propensity, email status, single-use orders'],
              ['Simulated / Live split', 'Hard is_synthetic separation'],
            ]}
          />
          <PlanStep n={3} title="Valid After 30 Days">
            <div className="ci-ready" title="Sample size reached, not significance">
              {sampleReadiness(rep).map(([label, ready, total]) => (
                <div key={label}>
                  <span>{label}</span>
                  <Meter value={ready} max={total} tone={ready < total ? 'muted' : ''} />
                  <span className="mono">{total > 0 ? `${fmtInt(ready)}/${fmtInt(total)}` : 'n/a'}</span>
                </div>
              ))}
              <span className="ci-kpi-sub">Sample n≥{MIN_SAMPLE}</span>
            </div>
          </PlanStep>
          <PlanStep
            n={4}
            title="Out of Scope (Month 1)"
            out
            items={[
              ['Causal quiz copy', 'Predictive ≠ causal: quiz copy lift requires randomized A/B tests'],
              ['$0 / No-Quiz cell', 'Measures relative $3/$6/$10 discount lift only'],
              ['Ad × branch × price', 'Sparse slices need Month 2 volume'],
            ]}
          />
        </ol>
      </section>
    </>
  );
}
