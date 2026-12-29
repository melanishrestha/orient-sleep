import type { ProofGate, ProofReport, ProofStability, TeamReport } from '../../api/types';
import { BRANCH_LABELS, fmtInt, fmtP, fmtPct, fmtPeople, fmtPoints, fmtUsd, questionName } from '../../pages/team/shared';
import { KPI_COLORS, type Metric } from './metrics';

type Gate = Pick<ProofGate<unknown>, 'n' | 'status' | 'more_needed'>;
type Fact = [string, string];
interface ProofMetric extends Metric {
  facts: Fact[];
  noteBelow: string;
  options?: Array<[string, string]>;
}

export const more = (n: number) => n > 0 ? `${fmtInt(n)} more ${n === 1 ? 'person' : 'people'} needed` : 'More people needed';
export const shortage = (gate: Gate, min: number) => Math.max(gate.more_needed, min - gate.n, 0);
export const ready = (gate: Gate, min: number) => gate.status === 'ready' && shortage(gate, min) === 0;
export const waiting = (gate: Gate, min: number) => `Too early · ${more(shortage(gate, min))}`;

export function questionLabel(rep: TeamReport, key: string) {
  const row = rep.onboarding.question_value.find((q) => q.question.question_key === key);
  return row ? questionName(row.question) : key === 'q2' ? 'Q2 · Follow-up' : key.split('_')[0]!.toUpperCase();
}

const pacific = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});
export const projected = (iso: string | null) => iso ? `${pacific.format(new Date(iso))}\u00a0PST` : 'No estimate yet';
const points = (n: number) => `${n > 0 ? '+' : ''}${n.toFixed(1)}`;
export const difference = (v: { lift_pp: number; ci_low_pp: number; ci_high_pp: number }) =>
  `${points(v.lift_pp)} points (likely ${points(v.ci_low_pp)} to ${points(v.ci_high_pp)})`;
export const stability = (s: ProofStability) => s.status === 'pending' ? `Repeat check · Too early · ${more(s.more_needed)}`
  : s.label === 'holds_up' ? 'Holds up' : s.label === 'not_stable_yet' ? 'Not stable yet' : '';

const evidence = {
  proven: 'Proven', likely: 'Likely', could_be_luck: 'Could be luck',
  no_large_difference: 'No large difference', no_difference_yet: 'No clear difference yet',
};
const response = {
  needs_discount: 'More buy with $10 off', lift_not_worth_it: 'More buy, but $3 off looks more profitable',
  buys_anyway: 'Buys with $3 off', rarely_buys: 'Rarely buys', not_clear_yet: 'No clear answer yet',
};
const advice = {
  keep: 'Keep', shorten: 'Shorten', kept_for_pricing: 'Keep for pricing',
  candidate_to_cut: 'Consider cutting', not_clear_yet: 'Unclear',
};
const short = (key: string) => key.split('_')[0]!.toUpperCase();
const pct = (v: number) => fmtPct(v / 100, 0);
const dollars = (v: number) => v.toLocaleString('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const { blue, violet, teal, coral, slate } = KPI_COLORS;

export function proofMetrics(rep: TeamReport, filter: string): ProofMetric[] {
  const { proof: p } = rep;
  const min = p.min_sample;
  const label = (key: string) => questionLabel(rep, key);
  const readable = <T extends ProofGate<unknown>>(row: T): row is T & { result: NonNullable<T['result']> } =>
    ready(row, min) && row.result != null;
  const pending = (rows: Gate[]) => ({
    value: 'Too early', note: more(rows.length ? Math.min(...rows.map((r) => shortage(r, min))) : 0),
  });
  const late = <T extends Gate>(rows: T[], name: (row: T) => string): Fact[] =>
    rows.filter((r) => !ready(r, min)).map((r) => [name(r), waiting(r, min)]);
  const options = (rows: Array<{ question_key: string }>): Array<[string, string]> =>
    [...new Set(rows.map((r) => r.question_key))].map((key) => [key, label(key)]);
  const shown = <T extends { question_key: string; answer_index: number }>(rows: T[], best: T[]) => {
    const group = rows.filter((r) => r.question_key === filter);
    return group.length ? group.sort((a, b) => a.answer_index - b.answer_index)
      : (best.length ? best : rows).slice(0, 4);
  };

  // Preserve the engine's finding order, then rank the remaining answers by adjusted evidence.
  const order = (kind: ProofReport['findings'][number]['kind']) => {
    const ranks = new Map(p.findings.filter((f) => f.kind === kind && f.n >= min).map((f, i) => [f.subject, i]));
    return (subject: string) => ranks.get(subject) ?? ranks.size;
  };
  const answerRank = order('answer_predicts_buying');
  const discountRank = order('needs_discount');
  const answers = p.answers.filter(readable).sort((a, b) =>
    answerRank(a.subject) - answerRank(b.subject) || a.result.q_value - b.result.q_value);
  const discounts = p.discount_response.filter(readable).sort((a, b) =>
    discountRank(a.subject) - discountRank(b.subject) || a.result.q_value - b.result.q_value);
  const groups = p.group_pricing.filter(readable).sort((a, b) =>
    b.result.gain_cents_per_100_offers - a.result.gain_cents_per_100_offers);
  const questions = p.questions.filter(readable);
  const measured = questions.filter((q) => q.result.unique_share_pct != null);
  const top = measured.filter((q) => ['keep', 'shorten'].includes(q.result.verdict))
    .sort((a, b) => b.result.unique_share_pct! - a.result.unique_share_pct!)[0];
  const gain = groups.find((g) => g.result.gain_is_clear);
  const predicted = answers.filter((a) => ['proven', 'likely'].includes(a.result.verdict));
  const responsive = discounts.filter((d) => d.result.need === 'needs_discount');
  const selected = shown(answers, predicted);
  const offers = shown(discounts, responsive);
  const proven = predicted.filter((a) => a.result.verdict === 'proven');
  const lead = selected.find((a) => predicted.includes(a));
  const direction = lead && (lead.result.lift_pp > 0 ? 'more' : 'less');
  const tick = (subject: string) => subject.replace(/^Q\d+ /, '').split(' (')[0]!;
  const color = (verdict: string) => verdict === 'proven' ? teal : verdict === 'likely' ? blue : slate;

  return [
    {
      id: 'answers', label: 'Predicts Buying', color: blue,
      icon: <path d="M2 13V3m0 10h12M4.5 9l3-3 2.5 2 4-5m-3 0h3v3" />,
      ...(answers.length ? {
        value: proven.length ? `${proven.length} proven` : predicted.length ? `${predicted.length} likely` : 'None clear',
        note: predicted[0]?.subject,
      } : pending(p.answers)),
      options: options(answers),
      chart: selected.length ? {
        kind: 'bar', title: '7-Day Buying Difference in Points', unit: 'count', format: fmtPoints,
        legend: [{ label: 'Proven', color: teal }, { label: 'Likely', color: blue }, { label: 'Unclear', color: slate }],
        points: selected.map(({ subject, n, question_key, branch_key, result: r }) => ({
          label: subject, tick: tick(subject), sub: BRANCH_LABELS[branch_key] ?? short(question_key), n, color: color(r.verdict),
          details: [['Evidence', evidence[r.verdict]]],
        })),
        series: [{ id: 'lift', label: 'Points', color: slate, values: selected.map((a) => a.result.lift_pp),
          range: selected.map((a) => [a.result.ci_low_pp, a.result.ci_high_pp]) }],
      } : null,
      noteBelow: (lead ? `${lead.subject} goes with ${direction} buying than other answers to the same question. `
        : 'No clear prediction among these answers. ') + 'Lines show likely ranges in percentage points, accounting for discounts.',
      facts: [
        ['Evidence', '“Likely” passes the false discovery check across answers. “Proven” also holds up to daily checks.'],
        ...answers.map(({ subject, n, result: r }): Fact => [subject, [
          evidence[r.verdict], difference(r), fmtPeople(n), fmtP(r.q_value, 'q'), `daily ${fmtP(r.daily_q_value, 'q')}`,
          stability(r.stability), r.faded && 'Early signal faded',
          !r.settled && `${more(r.more_people)} for the planned sample · ${projected(r.expected_at)}`,
        ].filter(Boolean).join(' · ')]),
        ...late(p.answers, (a) => a.subject),
      ],
    },
    {
      id: 'discount', label: 'Discount Response', color: violet,
      icon: <><path d="m3 13 10-10" /><circle cx="4.5" cy="4.5" r="2" /><circle cx="11.5" cy="11.5" r="2" /></>,
      ...(discounts.length ? { value: responsive.length ? `${responsive.length} ${responsive.length === 1 ? 'group' : 'groups'}` : 'None clear',
        note: responsive.length ? 'respond to $10 off' : undefined } : pending(p.discount_response)),
      options: options(discounts),
      chart: offers.length ? {
        kind: 'bar', title: 'Bought in 7 Days by Random Discount', unit: '%', format: pct,
        points: offers.map(({ subject, n, question_key }) => ({ label: subject, tick: tick(subject), sub: short(question_key), n })),
        series: ([300, 600, 1000] as const).map((cents, i) => ({
          id: String(cents), label: `$${cents / 100} off`, color: [blue, violet, coral][i]!,
          values: offers.map((o) => o.result[`buy_rate_${cents}`] * 100),
        })),
      } : null,
      noteBelow: 'The random holdout compares $10 off with $3 off for people who gave the same answer.',
      facts: [
        ...discounts.map(({ subject, n, result: r }): Fact => [subject, [
          response[r.need], fmtPeople(n), `$3 / $6 / $10 off: ${[r.buy_rate_300, r.buy_rate_600, r.buy_rate_1000].map((v) => fmtPct(v)).join(' / ')}`,
          difference({ ...r, lift_pp: r.uplift_pp }), fmtP(r.q_value, 'q'),
          r.best_is_clear ? `Most profitable: $${r.best_discount_cents / 100} off` : 'No clear profit winner',
        ].join(' · ')]),
        ...late(p.discount_response, (d) => d.subject),
      ],
    },
    {
      id: 'pricing', label: 'Group Pricing Gain', color: teal,
      icon: <path d="M3 13V9m5 4V3m5 10V6" />,
      ...(groups.length ? { value: gain ? short(gain.question_key) : 'No clear gain', note: gain && `Estimated ${dollars(gain.result.gain_cents_per_100_offers / 100)} per 100 offers` } : pending(p.group_pricing)),
      chart: groups.length ? {
        kind: 'bar', title: 'Estimated Profit Gain per 100 Offers', unit: '$', format: dollars,
        legend: [{ label: 'Possible gain', color: teal }, { label: 'Unclear', color: slate }],
        points: groups.map((g) => ({ label: label(g.question_key), tick: short(g.question_key), n: g.n,
          color: g.result.gain_is_clear ? teal : slate, details: [['Gain', g.result.gain_is_clear ? 'Suggestive' : 'Unclear']] })),
        series: [{ id: 'gain', label: 'Profit gain', color: slate,
          values: groups.map((g) => g.result.gain_cents_per_100_offers / 100),
          range: groups.map((g) => [g.result.ci_low_cents / 100, g.result.ci_high_cents / 100]) }],
      } : null,
      noteBelow: 'A discount for each answer compared with one discount for everyone. Estimates use a separate group to check each choice.',
      facts: [
        ...groups.map(({ question_key, n, result: r }): Fact => [label(question_key), [
          r.gain_is_clear ? 'Suggestive' : 'No clear gain', fmtPeople(n), `One price ${fmtUsd(r.one_price_cents_per_100_offers)}`,
          `By group ${fmtUsd(r.by_group_cents_per_100_offers)}`, `Gain ${fmtUsd(r.gain_cents_per_100_offers, true)} (likely ${fmtUsd(r.ci_low_cents)} to ${fmtUsd(r.ci_high_cents)})`,
        ].join(' · ')]),
        ...late(p.group_pricing, (g) => label(g.question_key)),
      ],
    },
    {
      id: 'questions', label: 'Question Value', color: KPI_COLORS.orange,
      icon: <path d="m8 1.8 1.9 4 4.3.5-3.2 3 .9 4.3L8 11.4l-3.9 2.2.9-4.3-3.2-3 4.3-.5Z" />,
      ...(questions.length ? { value: top ? short(top.question_key) : 'Unclear', note: top && advice[top.result.verdict] }
        : pending(p.questions)),
      chart: measured.length ? {
        kind: 'bar', title: 'What Each Question Adds to the Prediction', unit: '%', format: pct,
        legend: [{ label: 'Keep or shorten', color: KPI_COLORS.orange }, { label: 'No clear added value', color: slate }],
        points: measured.map((q) => ({ label: label(q.question_key), tick: short(q.question_key), n: q.n,
          color: ['keep', 'shorten'].includes(q.result.verdict) ? KPI_COLORS.orange : slate, details: [['Decision', advice[q.result.verdict]]] })),
        series: [{ id: 'share', label: 'Unique share', color: slate, values: measured.map((q) => q.result.unique_share_pct!) }],
      } : null,
      noteBelow: 'A negative bar means predictions looked better without that question. Removing Q1 also removes its Q2 follow-up.',
      facts: [
        ...questions.map(({ question_key, n, result: r }): Fact => [label(question_key), [
          advice[r.verdict], fmtPeople(n), r.unique_share_pct != null && `${r.unique_share_pct.toFixed(1)}% unique`,
          r.unique_low_pct != null && r.unique_high_pct != null && `Likely ${r.unique_low_pct.toFixed(1)}% to ${r.unique_high_pct.toFixed(1)}%`,
          fmtP(r.q_value, 'q'), r.lost_pct != null && `${r.lost_pct.toFixed(1)}% left here`,
        ].filter(Boolean).join(' · ')]),
        ...late(p.questions, (q) => label(q.question_key)),
      ],
    },
  ];
}
