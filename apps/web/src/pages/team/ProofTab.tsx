import { useState } from 'react';
import type { TeamReport } from '../../api/types';
import type { AnswerEvidence } from '../../components/insights/evidence';
import { MetricChart } from '../../components/insights/MetricChart';
import { MetricTiles } from '../../components/insights/MetricTiles';
import {
  difference, more, projected, proofMetrics, questionLabel, ready, shortage, stability, waiting,
} from '../../components/insights/proofMetrics';
import { Meter } from './Meter';
import { Details } from './Plain';
import { fmtInt, fmtP, fmtPeople, fmtPoints } from './shared';

function Heading({ title, rep }: { title: string; rep: TeamReport }) {
  return (
    <div className="ix-head">
      <h2>{title}</h2>
      {rep.scope === 'synthetic' && <span className="ix-fake">FAKE</span>}
    </div>
  );
}

interface ProofProps { rep: TeamReport; strength: AnswerEvidence }

function ProofClock({ rep, strength }: ProofProps) {
  const { proof, srm } = rep;
  const { clock, randomization, min_sample: min } = proof;
  const gate = srm.promotion_gate;
  const split = srm.random_price_split;
  const needed = Math.max(0, gate ? gate.min_n - gate.total_n : 0,
    (split.min_n ?? min) - (split.total_n ?? split.observed.reduce((sum, n) => sum + n, 0)));
  const result = ready(clock, min) ? clock.result : null;
  // The same people answer all core questions. Adding their shortfalls would count them repeatedly.
  const core = proof.answers.filter((a) => a.branch_key === 'core');
  const remaining = Math.max(0, ...core.map((a) =>
    ready(a, min) && a.result ? a.result.more_people : shortage(a, min)));
  const done = core.length > 0 && core.every((a) => ready(a, min) && a.result?.settled);

  return (
    <section className="ix-section proof-clock" aria-label="Proof clock">
      <Heading title="Proof Clock" rep={rep} />
      {randomization === 'failed' ? (
        <p role="alert" data-tone="bad">
          Random split failed. Results are hidden until the split passes.
          {rep.proof.randomization_reason && ` ${rep.proof.randomization_reason}`}
        </p>
      ) : (
        <>
          <div className="proof-progress">
            <strong className="ix-tile-value">{result ? `${done ? 100 : Math.min(99, Math.round(result.percent))}%` : 'Too early'}</strong>
            <Meter value={result ? result.percent : clock.n} max={result ? 100 : clock.n + shortage(clock, min)} />
            <span>{!result ? more(shortage(clock, min)) : done ? 'Core answers settled'
              : remaining ? `About ${more(remaining)}` : 'Collecting more answers'}</span>
          </div>
          <div className="proof-line">
            <span>{!result ? 'Waiting for 7 days of results from random discounts' : done ? 'All six core questions'
              : `Core quiz · ${result.expected_at ? 'Projected ' : ''}${projected(result.expected_at)}`}</span>
            {randomization === 'passed' ? <span className="ci-pill ci-pill-green">Random split passed</span>
              : <span>Random split · Too early · {more(needed)}</span>}
          </div>
          {result && (
            <>
              {randomization === 'passed' && (
                <p className="proof-counts">
                  <b>{fmtInt(proof.answers.filter((a) => strength(a) === 'proven').length)} proven</b>
                  <span>{fmtInt(proof.answers.filter((a) => strength(a) === 'likely').length)} likely</span>
                  <span>{fmtInt(result.answers_settled)} of {fmtInt(result.answers_total)} answers settled</span>
                </p>
              )}
              <Details context="Proof Clock" rows={[
                ['Random offers after 7 days', fmtPeople(clock.n)],
                ['Still in their first 7 days', fmtPeople(result.waiting_to_mature)],
                ['Random discounts per day', result.holdout_people_per_day.toFixed(1)],
                ['Including Q2 follow-ups', `${result.with_q2_percent.toFixed(1)}% · ${result.answers_settled === result.answers_total ? 'Settled' : projected(result.with_q2_expected_at)}`],
                ['Planned difference', `${result.planned_effect_pp} percentage points`],
              ]} note="Progress averages the answers to the six questions everyone sees. The largest remaining sample sets the people needed. The date estimates when the last one reaches its target at the recent pace. Q2 splits people across four paths." />
            </>
          )}
        </>
      )}
    </section>
  );
}

function QuizAndPairs({ rep }: { rep: TeamReport }) {
  const { shortest_quiz: quiz, combinations: pairs, min_sample: min } = rep.proof;
  const shortest = ready(quiz, min) && quiz.result;
  const kept = pairs.top.filter((pair) => pair.survives && pair.n >= min);
  return (
    <section className="ix-section proof-extras">
      <div>
        <Heading title="Shortest Quiz" rep={rep} />
        {shortest ? (
          <>
            <strong>{shortest.question_keys.map((key) => questionLabel(rep, key).split(' · ')[0]).join(' + ')}</strong>
            <p>Keeps about {Math.round(shortest.signal_kept_pct)}% of the quiz’s predictive value.</p>
            <Details context="Shortest Quiz" rows={[
              ['Questions', shortest.question_keys.map((key) => questionLabel(rep, key)).join(', ')],
              ['Predictive value kept', `${shortest.signal_kept_pct.toFixed(1)}% (target ${quiz.target_pct}%)`],
              ['Compared', fmtPeople(quiz.n)],
            ]} note="This checks prediction only. Some questions are also used for pricing." />
          </>
        ) : <p>{ready(quiz, min) ? 'No clear buying signal yet' : waiting(quiz, min)}</p>}
      </div>
      <div>
        <Heading title="Answer Combinations" rep={rep} />
        {!ready(pairs, min) ? <p>{waiting(pairs, min)}</p> : (
          <>
            {kept.length ? kept.map((pair) => (
              <p key={pair.subject}><strong>{pair.subject}</strong> likely predicts {pair.lift_pp > 0 ? 'more' : 'less'} buying.</p>
            )) : <p>No pair clearly predicts buying beyond either answer alone.</p>}
            <Details context="Answer Combinations" rows={[
              ['Passed the check', `${fmtInt(pairs.survived)} of ${fmtInt(pairs.tested)} pairs`],
              ...pairs.top.map((pair): [string, string] => [pair.subject, pair.n < min ? `Too early · ${more(min - pair.n)}` : [
                pair.survives ? 'Likely' : 'Could be luck', difference(pair),
                `Strongest single answer ${fmtPoints(pair.best_single_pp)} points`, fmtPeople(pair.n),
                fmtP(pair.q_value, 'q'), stability(pair.stability),
              ].filter(Boolean).join(' · ')]),
            ]} note="Each pair is checked against everyone else and against people who gave just one of the two answers." />
          </>
        )}
      </div>
    </section>
  );
}

export function ProofTab({ rep, strength }: ProofProps) {
  const [id, setId] = useState('answers');
  const [filter, setFilter] = useState('');
  if (rep.proof.randomization !== 'passed') {
    return <div className="ix proof"><ProofClock rep={rep} strength={strength} /></div>;
  }

  const metrics = proofMetrics(rep, filter, strength);
  const selected = metrics.find((m) => m.id === id && m.chart) ?? metrics.find((m) => m.chart);
  return (
    <div className="ix proof">
      <ProofClock rep={rep} strength={strength} />
      <MetricTiles metrics={metrics} selected={selected?.id ?? null} onSelect={(next) => { setId(next); setFilter(''); }} />
      {selected?.chart && (
        <section key={selected.id} className="ix-section" aria-label={selected.chart.title}>
          {selected.options && (
            <select className="ci-select" aria-label="Compare answers" value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">Top answers</option>
              {selected.options.map(([key, name]) => <option key={key} value={key}>{name}</option>)}
            </select>
          )}
          <MetricChart key={filter} metric={selected} chart={selected.chart} simulated={rep.scope === 'synthetic'} />
          <p>{selected.noteBelow}</p>
          <Details context={selected.chart.title} rows={selected.facts} />
        </section>
      )}
      <QuizAndPairs rep={rep} />
    </div>
  );
}
