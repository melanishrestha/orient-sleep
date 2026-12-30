import type { OnboardingComparison, OnboardingFinding, OnboardingReport, OnboardingShare, TeamReport, VerdictItem } from '../../api/types';
import {
  BRANCH_LABELS, channelName, fmtInt, fmtP, fmtPct, fmtPeople, fmtPoints, hasSample, questionName, stepLabel,
} from '../../pages/team/shared';
import { comparisonEvidence, questionEvidence } from './evidence';
import { KPI_COLORS, type ChartPoint, type ChartSpec, type Metric } from './metrics';

/** One colour per Q1 answer, checked for colour-blind separation. */
export const BRANCH_COLORS: Record<string, string> = {
  heat_trap: KPI_COLORS.orange, wake_3am: KPI_COLORS.blue, sleep_onset: '#a21caf', morning_fog: KPI_COLORS.teal,
};

const CALM = '#8a9ab0';
const HOT = KPI_COLORS.coral;

export const GAPS = {
  quiz_to_claim: { label: 'Quiz to offer', tick: 'Claiming', stop: 'claiming' },
  claim_to_checkout: { label: 'Offer to checkout', tick: 'Checkout', stop: 'checkout' },
  checkout_to_paid: { label: 'Checkout to paid', tick: 'Paying', stop: 'paying' },
} as const;

export const fmtSpan = (ms: number | null) => {
  if (ms == null) return 'n/a';
  if (ms < 120_000) return `${Math.round(ms / 1000)} sec`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 172_800_000) return `${Math.round(ms / 3_600_000)} hr`;
  return `${Math.round(ms / 86_400_000)} days`;
};

export const stepTag = (key: string) => (key === 'landing' ? 'Visit' : key === 'claim' ? 'Claim' : key.toUpperCase());

const pct = (v: number) => fmtPct(v / 100);
const percent = (s: OnboardingShare) => (s.rate ?? 0) * 100;
const range = (s: OnboardingShare) => [(s.ci_low ?? 0) * 100, (s.ci_high ?? 0) * 100] as const;
const likely = (low: number | null, high: number | null, format: (v: number) => string) =>
  low == null || high == null ? [] : [['Likely range', `${format(low)} to ${format(high)}`] as [string, string]];
const points = (v: number) => `${fmtPoints(v)} ${/^[+-]1$/.test(fmtPoints(v)) ? 'point' : 'points'}`;

export interface FindingMetric extends Metric {
  facts: Array<[string, string]>;
  caveat: string;
}

/** The two groups behind the strongest behaviour difference, when one was found. */
function behaviourOf(ob: OnboardingReport, finding: OnboardingFinding) {
  const test = finding.segment_key ?? '';
  const buys = test.endsWith('_buy');
  const outcome = buys ? 'Bought in 7 days' : 'Claimed';
  const pick = (row: { [key: string]: unknown } | undefined, name: string) =>
    row?.[`${buys ? 'buy' : 'claim'}_${name}`] as OnboardingComparison | undefined;
  if (test.startsWith('slow_answer')) {
    const row = ob.hesitation.find((h) => h.question.question_key === finding.subject_key);
    return { outcome, value: 'Slow answers', at: row && questionName(row.question), names: ['Slow', 'Fast'], test: pick(row, 'slow_vs_fast') };
  }
  if (test.startsWith('changed_answer')) {
    const row = ob.second_thoughts.questions.find((q) => q.question.question_key === finding.subject_key);
    return { outcome, value: 'Changed answers', at: row && questionName(row.question), names: ['Changed', 'Kept'], test: pick(row, 'changed_vs_kept') };
  }
  return { outcome, value: 'Slow quiz', at: 'Whole quiz', names: ['Slow', 'Fast'], test: pick(ob.pace as unknown as { [key: string]: unknown }, 'slow_vs_fast') };
}

/** The engine's five findings, each with the chart that shows it. */
export function buildFindings(rep: TeamReport, behaviourItem?: VerdictItem): FindingMetric[] {
  const { onboarding: ob } = rep;
  const find = (kind: OnboardingFinding['kind']) => ob.findings.find((f) => f.kind === kind)!;
  const base = (f: OnboardingFinding, found: () => { value: string; note?: string }, none: string) => {
    if (f.status === 'pending') return { value: 'Too early', note: `${fmtInt(Math.max(1, f.min_n - f.n))}+ more people needed` };
    return f.detected ? found() : { value: none };
  };
  const when = (f: OnboardingFinding, chart: ChartSpec | null) => (f.status === 'ready' ? chart : null);

  const leak = find('quiz_leak');
  const lost = ob.question_value.filter((q) => q.left_here.status === 'ready');
  const worst = lost.find((q) => q.question.question_key === leak.subject_key);

  const stall = find('stall');
  const gaps = ob.gaps.filter((g) => g.moved_on.status === 'ready');
  const stuck = gaps.find((g) => g.key === stall.subject_key);

  const best = find('best_question');
  const top = ob.question_value.find((q) => q.question.question_key === best.subject_key);
  const answers = rep.intent_leaderboard
    .filter((row) => row.question_key === best.subject_key && hasSample(row.mature_random_n))
    .sort((a, b) => a.answer_index - b.answer_index);

  const channel = find('channel_leak');
  const leakStep = channel.segment_key ?? 'claim';
  const leakWhere = leakStep === 'landing' ? 'before the quiz' : leakStep === 'claim' ? 'at claim' : `at ${stepTag(leakStep)}`;
  const byChannel = ob.channels.flatMap((c) => {
    const step = c.steps.find((s) => s.step_key === leakStep);
    return step?.left.status === 'ready' ? [{ channel: c.channel, step }] : [];
  }).sort((a, b) => percent(b.step.left) - percent(a.step.left));

  const habit = find('behaviour_signal');
  const behaviour = habit.detected ? behaviourOf(ob, habit) : null;
  const paces = ob.pace.groups.filter((g) => g.claimed.status === 'ready');
  const paceBuys = paces.length > 0 && paces.every((g) => g.bought.status === 'ready');
  const paceNames = { fast: 'Fast', steady: 'Steady', slow: 'Slow' };

  return [
    {
      id: 'quiz_leak', label: 'Biggest Leak', color: KPI_COLORS.coral,
      icon: <path d="M8 1.8S3.4 6.7 3.4 9.8a4.6 4.6 0 0 0 9.2 0C12.6 6.7 8 1.8 8 1.8Z" />,
      ...base(leak, () => ({
        value: worst?.question.number ?? 'n/a',
        note: worst && `${fmtInt(worst.left_here.count)} left`,
      }), 'None found'),
      chart: when(leak, {
        kind: 'bar', title: 'People Lost by Question', unit: 'count', format: fmtInt, legend: [],
        points: lost.map((q): ChartPoint => ({
          label: questionName(q.question), tick: q.question.number,
          sub: stepLabel(q.question.step_index, q.question.branch_key), n: q.left_here.n,
          color: q === worst ? HOT : CALM,
          details: [['Of people who saw it', fmtPct(q.left_here.rate ?? 0)]],
        })),
        series: [{ id: 'left', label: 'Left here', color: CALM, values: lost.map((q) => q.left_here.count) }],
      }),
      facts: worst ? [
        ['Question', `${worst.question.number}: ${worst.question.title}`],
        ['Left here', `${fmtPct(worst.left_here.rate ?? 0)} of ${fmtPeople(worst.left_here.n)}`],
        ...likely(leak.ci_low, leak.ci_high, (v) => fmtPct(v)),
      ] : [],
      caveat: 'The question that loses the most people, not the highest rate.',
    },
    {
      id: 'stall', label: 'Biggest Stall', color: KPI_COLORS.orange,
      icon: <><path d="M4.2 2h7.6M4.2 14h7.6M5 2c0 3.4 6 8.6 6 12M11 2c0 3.4-6 8.6-6 12" /></>,
      ...base(stall, () => ({ value: fmtPct(stall.value ?? 0, 0), note: stuck && `stop before ${GAPS[stuck.key].stop}` }), 'None found'),
      chart: when(stall, {
        kind: 'bar', title: 'Where People Stop After the Quiz', unit: '%', max: 100, format: pct, legend: [],
        points: gaps.map((g): ChartPoint => ({
          label: GAPS[g.key].label, tick: GAPS[g.key].tick, n: g.moved_on.n, color: g === stuck ? KPI_COLORS.orange : CALM,
          details: [['Stopped', fmtInt(g.stalled)], ...(g.time.median_ms == null ? [] : [['Typical wait', fmtSpan(g.time.median_ms)] as const])],
        })),
        series: [{ id: 'stalled', label: 'Did not go on', color: CALM, values: gaps.map((g) => 100 - percent(g.moved_on)) }],
      }),
      facts: stuck ? [
        ['Stopped', `${fmtInt(stuck.stalled)} of ${fmtPeople(stuck.moved_on.n)}`],
        ...likely(stall.ci_low, stall.ci_high, (v) => fmtPct(v)),
        ['Still deciding, not counted', fmtInt(stuck.still_open)],
      ] : [],
      caveat: 'People get seven days after the offer before they count as stopped.',
    },
    {
      id: 'best_question', label: 'Best Question', color: KPI_COLORS.violet,
      icon: <path d="m8 1.8 1.9 4 4.3.5-3.2 3 .9 4.3L8 11.4l-3.9 2.2.9-4.3-3.2-3 4.3-.5Z" />,
      ...base(best, () => ({ value: top?.question.number ?? 'n/a', note: top && stepLabel(top.question.step_index, top.question.branch_key) }), 'None found'),
      chart: when(best, top && answers.length > 1 ? {
        kind: 'bar', title: `Bought in 7 Days, by ${top.question.number} Answer`, unit: '%', format: pct, legend: [],
        points: answers.map((a): ChartPoint => ({ label: a.short_tag, n: a.mature_random_n })),
        series: [{ id: 'bought', label: 'Bought', color: KPI_COLORS.violet, values: answers.map((a) => a.deconfounded_rate * 100) }],
      } : null),
      facts: top ? [
        ['Question', `${top.question.number}: ${top.question.title}`],
        ['Evidence it predicts buying', questionEvidence(top)],
        ['Buying signal', `${(top.signal_bits ?? 0).toFixed(3)} bits, ${(top.bits_per_minute ?? 0).toFixed(2)} per minute (${fmtP(top.q_value ?? 1, 'q')})`],
        ['People compared', fmtInt(top.n)],
      ] : [],
      caveat: 'Random discounts only, so price cannot explain it. It predicts buying; it does not cause it.',
    },
    {
      id: 'channel_leak', label: 'Leakiest Channel', color: KPI_COLORS.blue,
      icon: <><path d="M2 6.3v3.4h2.5L10 13V3L4.5 6.3Z" /><path d="M12.5 5.8a3.2 3.2 0 0 1 0 4.4" /></>,
      ...base(channel, () => ({ value: channelName(channel.subject_label ?? ''), note: `${fmtPoints(channel.value ?? 0)} points ${leakWhere}` }), 'None found'),
      chart: when(channel, byChannel.length > 1 ? {
        kind: 'bar', title: `Left ${leakStep === 'landing' ? 'Before the Quiz' : `at ${stepTag(leakStep)}`}, by Channel`, unit: '%', format: pct, legend: [],
        points: byChannel.map(({ channel: name, step }): ChartPoint => ({
          label: channelName(name), n: step.left.n, color: name === channel.subject_key ? KPI_COLORS.blue : CALM,
          details: step.vs_others_pp == null ? [] : [['Against the rest', points(step.vs_others_pp)]],
        })),
        series: [{ id: 'left', label: 'Left here', color: '#526a86', values: byChannel.map(({ step }) => percent(step.left)) }],
      } : null),
      facts: channel.detected ? [
        ['Against the other channels', points(channel.value ?? 0)],
        ...likely(channel.ci_low, channel.ci_high, points),
        ['People from this channel', fmtInt(channel.n)],
      ] : [],
      caveat: 'Compared with everyone from the other channels at the same step.',
    },
    {
      id: 'behaviour_signal', label: 'Hesitation Effect', color: KPI_COLORS.teal,
      icon: <><circle cx="8" cy="8.8" r="5.4" /><path d="M8 5.8v3l2 1.2M6.4 1.6h3.2" /></>,
      ...base(habit, () => ({ value: behaviour?.value ?? 'n/a', note: `${points(habit.value ?? 0)}, ${behaviour?.outcome.toLowerCase()}` }), 'None found'),
      chart: when(habit, behaviour?.test ? {
        kind: 'bar', title: `${behaviour.outcome}, ${behaviour.value} (${behaviour.at})`, unit: '%', format: pct, legend: [],
        points: [behaviour.test.group, behaviour.test.reference].map((s, i) => ({ label: behaviour.names[i]!, n: s.n })),
        series: [{
          id: 'rate', label: behaviour.outcome, color: KPI_COLORS.teal,
          values: [behaviour.test.group, behaviour.test.reference].map(percent),
          range: [behaviour.test.group, behaviour.test.reference].map(range),
        }],
      } : paces.length > 1 ? {
        kind: 'bar', title: 'Does Quiz Speed Matter?', unit: '%', max: 100, format: pct,
        points: paces.map((g): ChartPoint => ({
          label: paceNames[g.key], n: g.people, sub: `${fmtSpan(g.from_ms)} to ${fmtSpan(g.to_ms)}`,
        })),
        series: [
          { id: 'claimed', label: 'Claimed', color: KPI_COLORS.teal, values: paces.map((g) => percent(g.claimed)) },
          ...(paceBuys ? [{ id: 'bought', label: 'Bought in 7 days', color: KPI_COLORS.violet, values: paces.map((g) => percent(g.bought)) }] : []),
        ],
      } : null),
      facts: [
        ...(habit.detected ? likely(habit.ci_low, habit.ci_high, points) : []),
        ...([['Slow vs fast, claimed', ob.pace.claim_slow_vs_fast], ['Slow vs fast, bought', ob.pace.buy_slow_vs_fast]] as const)
          .flatMap(([label, c]): Array<[string, string]> => (c.diff_pp == null || c.ci_low_pp == null || c.ci_high_pp == null ? [] : [[label,
            `${points(c.diff_pp)}, likely ${fmtPoints(c.ci_low_pp)} to ${fmtPoints(c.ci_high_pp)}. ${comparisonEvidence(c.verdict, behaviour?.test === c ? behaviourItem : undefined)}`]])),
        ...(ob.second_thoughts.people.rate == null ? [] : [['Changed an answer', `${fmtPct(ob.second_thoughts.people.rate)} of people`] as [string, string]]),
      ],
      caveat: 'Checks slow answers, changed answers and total quiz time against claiming and buying.',
    },
  ];
}

const POINT_NAMES: Record<string, string> = { finished: 'Done', claimed: 'Claimed' };

/** Everyone and each Q1 answer from the same starting line, so the lines can be compared. */
export function survivalChart(ob: OnboardingReport): Extract<ChartSpec, { kind: 'line' }> | null {
  const curves = ob.survival.flatMap((c) => {
    const kept = c.points.filter((p) => p.key !== 'q1');
    const from = kept[0]?.still_in.count ?? 0;
    return hasSample(from) ? [{ key: c.branch_key, kept, from }] : [];
  });
  const everyone = curves.find((c) => c.key === 'all');
  if (!everyone) return null;
  const lowest = Math.min(...curves.flatMap((c) => c.kept.map((p) => (100 * p.still_in.count) / c.from)));
  return {
    kind: 'line', title: 'Who Is Still Here', unit: '%', max: 100, tickGap: 34, format: (v) => fmtPct(v / 100, 0),
    min: curves.length > 1 ? Math.min(75, Math.floor(lowest / 25) * 25) : undefined,
    points: everyone.kept.map((p, i): ChartPoint => {
      const index = Number(p.key.slice(1)) - 1;
      const name = POINT_NAMES[p.key];
      return {
        label: name ?? (index === 1 ? 'Q2' : `Q${index + 1} · ${stepLabel(index, null)}`),
        tick: name ?? p.key.toUpperCase(), n: p.still_in.count,
        details: i > 0 && p.time_to_reach.median_ms != null ? [['Typical time to get here', fmtSpan(p.time_to_reach.median_ms)]] : [],
      };
    }),
    series: curves.map((c) => ({
      id: c.key, label: BRANCH_LABELS[c.key] ?? 'Everyone', color: BRANCH_COLORS[c.key] ?? '#1b1c22',
      values: c.kept.map((p) => (100 * p.still_in.count) / c.from),
    })),
  };
}
