import type { ReactNode } from 'react';
import type { SrmCheck, TeamReport } from '../../api/types';
import { Meter } from './Meter';
import { Details, NeedMore } from './Plain';
import {
  adIsZeroCac, adReadable, aucRange, buyerPicks, fmtInt, fmtP, fmtPct, hasSample, MIN_SAMPLE,
  RANDOM_GROUP, SMART_GROUP, SPLIT_LABELS, splitNeeds, srmGate, srmSummary, TOO_EARLY, trainedModel,
} from './shared';

type Tone = 'good' | 'bad' | 'wait' | 'off';
const MARKS: Record<Tone, string> = { good: '✓', bad: '✕', wait: '○', off: '–' };

/** Question, answer, picture, exact numbers: four rows that line up across the three cards. */
function Check({ question, tone, answer, details, children }: {
  question: string;
  tone: Tone;
  answer: string;
  details: ReactNode;
  children: ReactNode;
}) {
  return (
    <article className="ci-kpi ci-check" data-tone={tone}>
      <h2>{question}</h2>
      <p className="ci-check-answer">
        <span aria-hidden="true">{MARKS[tone]}</span>
        <strong>{answer}</strong>
      </p>
      <div className="ci-check-visual">{children}</div>
      {details}
    </article>
  );
}

const SPLIT_NAMES = [['Random', 'Smart'], ['$3', '$6', '$10']] as const;

const Shares = ({ parts }: { parts: readonly number[] }) => (
  <span className="ci-shares">{parts.map((n, i) => <i key={i} hidden={n === 0} style={{ flex: n }} />)}</span>
);

/** The planned split above the real one, so a fair test is two matching bars. */
function SplitPicture({ check, names, ran, off }: { check: SrmCheck; names: readonly string[]; ran: boolean; off: boolean }) {
  const plan = check.expected_ratios ?? [];
  const parts = ran ? check.observed : plan;
  const total = parts.reduce((a, b) => a + b, 0);
  const describe = (values: readonly number[]) => {
    const sum = values.reduce((a, b) => a + b, 0);
    return sum ? values.map((n, i) => `${names[i]} ${fmtPct(n / sum)}`).join(', ') : TOO_EARLY;
  };
  const reading = [plan.length && `Plan: ${describe(plan)}`, ran && `Actual: ${describe(parts)}`].filter(Boolean).join('. ');
  return (
    <>
      <div className="ci-split" data-off={off || undefined} role="img" aria-label={reading || TOO_EARLY}>
        {plan.length > 0 && <><span>Plan</span><Shares parts={plan} /></>}
        {ran && <><span>Actual</span><Shares parts={parts} /></>}
      </div>
      {total > 0 && (
        <div className="ci-check-ends" aria-hidden="true">
          {parts.map((n, i) => <span key={i}>{names[i]} <strong>{fmtPct(n / total, 0)}</strong></span>)}
        </div>
      )}
    </>
  );
}

function FairTest({ summary }: { summary: ReturnType<typeof srmSummary> }) {
  const { state, splits } = summary;
  const [tone, answer] = state === 'fail' ? ['bad', 'No. Don’t trust results yet'] as const
    : state === 'pass' ? ['good', 'Yes, split as planned'] as const
    : ['wait', TOO_EARLY] as const;
  return (
    <Check
      question="Is the test fair?"
      tone={tone}
      answer={answer}
      details={(
        <Details context="Is the test fair?"
          rows={splits.flatMap(({ check, mature, ran, minN }, i): Array<[string, string]> => [
            [SPLIT_LABELS[i]!, check.observed.map(fmtInt).join(' / ')],
            ['Chi-squared test (SRM)', ran ? `${fmtP(check.p_value)} · χ²=${check.chi_square.toFixed(2)}` : `Runs at n≥${minN}`],
            ['Offers 7+ days old', `${mature.map(fmtInt).join(' / ')} · need ≥${MIN_SAMPLE} each`],
          ])}
          note="Alerts at p < 0.01."
        />
      )}
    >
      {splits.map((split, i) => {
        const off = split.status === 'ALERT';
        return (
          <div key={split.name}>
            <span className="ci-check-name">{SPLIT_LABELS[i]}{off && <b className="ci-bad"> · off plan</b>}</span>
            <SplitPicture check={split.check} names={SPLIT_NAMES[i]!} ran={split.ran} off={off} />
            {split.status === 'Collecting' && <NeedMore {...splitNeeds(split)} short />}
          </div>
        );
      })}
    </Check>
  );
}

/** One dot per try out of 100, filled for each right pick. Half is a coin flip. */
function PickDots({ picks }: { picks: number }) {
  return (
    <div className="ci-dots" role="img" aria-label={`${picks} correct picks in 100. Coin flip: 50 in 100.`}>
      <div>{Array.from({ length: 100 }, (_, i) => <i key={i} data-on={i < picks || undefined} />)}</div>
      <span>Coin flip: 50</span>
    </div>
  );
}

function ScoreTrust({ rep }: { rep: TeamReport }) {
  const cal = rep.model_calibration;
  const question = 'Can we trust buyer scores?';
  const { mature_offers, orders_7d } = rep.bandit_comparison.random_holdout;
  const people = cal?.sample_n ?? mature_offers;
  const buyers = cal?.positives ?? orders_7d;
  if (!trainedModel(cal)) {
    return (
      <Check
        question={question}
        tone="wait"
        answer={TOO_EARLY}
        details={(
          <Details context={question}
            rows={[['Trains at', `${RANDOM_GROUP} group, 7+ days old: n≥30, ≥3 orders, ≥3 non-orders`], ['Now', `n=${fmtInt(people)}, ${fmtInt(buyers)} orders`]]}
          />
        )}
      >
        <div className="ci-progress">
          {([['People', people, 30], ['Buyers', buyers, 3], ['Non-buyers', Math.max(0, people - buyers), 3]] as const).map(([label, n, need]) => (
            <div key={label}>
              <span>{label}</span>
              <Meter value={n} max={need} tone={n < need ? 'muted' : ''} />
              <span>{fmtInt(Math.min(n, need))} of {need}</span>
            </div>
          ))}
        </div>
        <span className="ci-check-name">Until then, scores are early guesses</span>
      </Check>
    );
  }
  const [low, high] = aucRange(cal);
  const picks = buyerPicks(cal);
  const [tone, answer] = cal.brier_skill_score <= 0 || cal.roc_auc <= 0.5 ? ['bad', 'Don’t rely on them yet'] as const
    : low > 0.5 ? ['good', 'Better than guessing'] as const
    : ['wait', 'Could still be luck'] as const;
  return (
    <Check
      question={question}
      tone={tone}
      answer={answer}
      details={(
        <Details context={question}
          rows={[
            ['ROC-AUC', `${cal.roc_auc.toFixed(3)} · approx. 95% CI ${low.toFixed(2)} to ${high.toFixed(2)}`],
            ['Brier', cal.brier_score.toFixed(3)],
            ['Brier skill', cal.brier_skill_score.toFixed(3)],
            ['Calibration error (ECE)', cal.ece.toFixed(3)],
            ['Sample', `n=${fmtInt(cal.sample_n)}, ${fmtInt(cal.positives)} orders`],
            ['Method', 'L2 logistic, cross-validated'],
          ]}
          note="Covers quiz, ad source and discount. Boosts for later clicks and checkout are not tested here."
        />
      )}
    >
      <p className="ci-picks"><strong>{picks}</strong><span>times in 100, it tells a buyer from a non-buyer</span></p>
      <PickDots picks={picks} />
    </Check>
  );
}

function PriceUpdates({ rep, summary }: { rep: TeamReport; summary: ReturnType<typeof srmSummary> }) {
  const status = srmGate(rep, summary);
  const gate = rep.scope === 'real' ? rep.telemetry?.refit_gate : null;
  const total = rep.srm.promotion_gate?.total_n ?? summary.splits[0].total;
  const need = rep.srm.promotion_gate?.min_n ?? 30;
  const [tone, answer, link] = status === 'Frozen' ? ['bad', 'Paused. The split is off', 'Blocked'] as const
    : status === 'ALERT' ? ['bad', 'Split is off. May pause next', 'At risk'] as const
    : status === 'Armed' ? ['good', 'No, all clear', 'Open'] as const
    : status === 'n/a' ? ['off', 'Only checked on live data', null] as const
    : ['wait', gate?.evaluated_at ? 'Not so far' : 'Not checked yet', 'Waiting'] as const;
  return (
    <Check
      question="Is anything blocking price changes?"
      tone={tone}
      answer={answer}
      details={(
        <Details context="Is anything blocking price changes?"
          rows={[
            ['Rule', `Blocks if either split has p < 0.01, once n≥${need}`],
            ['Offers so far', `n=${fmtInt(total)}`],
            ...(gate?.srm_reason ? [['Last check', gate.srm_reason] as [string, string]] : []),
            ['Pricing version', (rep.scope === 'real' ? rep.telemetry?.policy_version : rep.bandit_comparison.policy_history.at(-1)?.policy_version) ?? 'n/a'],
          ]}
        />
      )}
    >
      <div className="ci-gate">
        <span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h6l5-6h6M9 12l5 6h6M17 3l3 3-3 3M17 15l3 3-3 3" /></svg>
          Fair split
        </span>
        <b>{link}</b>
        <span>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3h8v8l-9 9-8-8zM16.2 7.8v.01" /></svg>
          New prices
        </span>
      </div>
      {status === 'Collecting' && total < need && <NeedMore counts={[total]} need={need} short />}
    </Check>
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
    ['Quiz answers', count(answers, (a) => hasSample(a.mature_random_n, groupN.get(key(a))! - a.mature_random_n)), answers.length],
    ['Discounts', count(price_tiers, (t) => hasSample(t.random_mature_offers)), price_tiers.length],
    ['Pricing groups', count([bandit, random_holdout], (arm) => hasSample(arm.mature_offers)), 2],
    ['Quiz steps', count(funnel_dropoff.steps, (s) => hasSample(s.answered + s.dropped)), funnel_dropoff.steps.length],
    ['Paid ads', count(paid, (a) => adReadable(rep, a)), paid.length],
  ];
}

export function MethodTab({ rep }: { rep: TeamReport }) {
  const summary = srmSummary(rep);
  return (
    <>
      <section className="ci-health">
        <FairTest summary={summary} />
        <ScoreTrust rep={rep} />
        <PriceUpdates rep={rep} summary={summary} />
      </section>

      <details className="ci-card ci-more ci-how">
        <summary>How the test works</summary>
        <div>
          <section>
            <h3 className="ci-card-title">Who gets what</h3>
            <ul>
              <li><strong>30% {RANDOM_GROUP}</strong>: $3, $6 or $10 off, equal odds</li>
              <li><strong>70% {SMART_GROUP}</strong>: picks the discount likely to earn most, and still tries others</li>
              <li>Sleep symptoms never change the price</li>
              <li>One code per person, for good</li>
            </ul>
          </section>
          <section>
            <h3 className="ci-card-title">Enough data to read</h3>
            <div className="ci-progress">
              {sampleReadiness(rep).map(([label, ready, total]) => (
                <div key={label}>
                  <span>{label}</span>
                  <Meter value={ready} max={total} tone={ready < total ? 'muted' : ''} />
                  <span>{total > 0 ? `${fmtInt(ready)} of ${fmtInt(total)}` : 'n/a'}</span>
                </div>
              ))}
            </div>
            <span className="ci-kpi-sub">{MIN_SAMPLE}+ people each. Enough to read, not proof.</span>
          </section>
          <section>
            <h3 className="ci-card-title">Not tested this month</h3>
            <ul>
              <li>Whether new quiz wording sells more</li>
              <li>Selling with no discount, or no quiz</li>
              <li>The best price for each ad and sleep type</li>
            </ul>
          </section>
        </div>
      </details>
    </>
  );
}
