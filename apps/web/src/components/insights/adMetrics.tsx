import type { AdAttributionRow, TeamReport } from '../../api/types';
import {
  adIsZeroCac,
  adReadable,
  adVerdict,
  displayTag,
  fmtInt,
  fmtLatency,
  fmtPct,
  fmtRate,
  fmtSeconds,
  fmtUsd,
  hasSample,
  missingPeople,
  needMore,
  onboardingFindings,
  stepLabel,
  TOO_EARLY,
} from '../../pages/team/shared';
import type { AxisUnit } from './chartMath';
import { KPI_COLORS, type ChartPoint, type ChartSpec, type Metric } from './metrics';
import type { RankedRow } from './RankedBars';

/** Tile ids double as the ad column each one reads, so the page keeps a single selection state. */
type AdMetricId = Extract<keyof AdAttributionRow, 'visits' | 'orders' | 'is_zero_cac' | 'max_cac_cents' | 'channel_action' | 'quiz_completed'>;
export interface AdMetric extends Metric {
  id: AdMetricId;
  /** Channels in chart order, only when the chart has one mark per channel. */
  channels?: AdAttributionRow[];
}

const ACTIONS = {
  scale: { label: 'Scale', color: KPI_COLORS.green },
  hold: { label: 'Hold', color: KPI_COLORS.blue },
  pause: { label: 'Pause', color: KPI_COLORS.coral },
  unpaid: { label: 'Unpaid', color: KPI_COLORS.violet },
  collecting: { label: TOO_EARLY, color: '#a6a8b2' },
} as const;

/** Visits `adVerdict` wants before it calls a pause. */
const PAUSE_VISITS = 40;

const actionOf = (rep: TeamReport, ad: AdAttributionRow) =>
  ACTIONS[adIsZeroCac(ad) ? 'unpaid' : adVerdict(rep, ad) ?? 'collecting'];

/** Channel action for display. Unreadable channels show how many more people they need instead of a verdict. */
export function channelAction(rep: TeamReport, ad: AdAttributionRow) {
  const action = actionOf(rep, ad);
  return action === ACTIONS.collecting
    ? { ...action, label: adReadable(rep, ad) ? needMore([ad.visits], PAUSE_VISITS) : needMore([ad.mature_offers]) }
    : action;
}

export const channelKey = (ad: AdAttributionRow) => JSON.stringify([ad.source, ad.campaign, ad.ad_id]);

const maxCost = (rep: TeamReport, ad: AdAttributionRow) => (adReadable(rep, ad) ? ad.max_cac_cents ?? null : null);
const intent = (rep: TeamReport, ad: AdAttributionRow) => (adReadable(rep, ad) ? ad.intent_index : null);

export function channelStats(rep: TeamReport, ad: AdAttributionRow): Array<readonly [string, string]> {
  const cost = maxCost(rep, ad);
  const index = intent(rep, ad);
  return [
    ['Visits', fmtInt(ad.visits)],
    ['Quiz done', fmtRate(ad.quiz_completed / ad.visits, ad.visits, 0)],
    ['Orders', fmtInt(ad.orders)],
    ['Revenue', fmtUsd(ad.net_revenue_cents)],
    ...(cost == null ? [] : [['Max cost / visit', fmtUsd(cost)] as const]),
    ...(index == null ? [] : [['Buying intent', index.toFixed(0)] as const]),
    ['Action', channelAction(rep, ad).label],
  ];
}

const clip = (text: string, max = 30) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function channelChart(rep: TeamReport, channels: AdAttributionRow[], spec: {
  title: string;
  stat: string;
  unit: AxisUnit;
  format: (value: number) => string;
  value: (ad: AdAttributionRow) => number | null;
}): ChartSpec | null {
  if (!channels.length) return null;
  const points = channels.map((ad): ChartPoint => ({
    label: clip(`${displayTag(ad.source)} · ${displayTag(ad.campaign)}`),
    tick: displayTag(ad.source),
    sub: displayTag(ad.campaign),
    n: ad.visits,
    color: actionOf(rep, ad).color,
    text: spec.value(ad) == null ? 'Too early' : undefined,
    details: channelStats(rep, ad).filter(([label]) => label !== spec.stat),
  }));
  const used = new Set(points.map((p) => p.color));
  return {
    kind: 'bar',
    title: spec.title,
    unit: spec.unit,
    format: spec.format,
    points,
    legend: Object.values(ACTIONS).filter((action) => used.has(action.color)),
    series: [{ id: 'channel', label: spec.stat, color: KPI_COLORS.slate, values: channels.map((ad) => spec.value(ad) ?? 0) }],
  };
}

/** The same per-channel chart as rows, for phones and for lists too long for columns. */
export function asRows(chart: ChartSpec, channels: AdAttributionRow[]): ChartSpec {
  if (chart.kind !== 'bar') return chart;
  const { title, legend, format, points, series } = chart;
  return {
    kind: 'rank', title, legend,
    rows: channels.map((ad, i) => {
      const value = series[0]!.values[i]!;
      const { text, color } = points[i]!;
      return {
        id: channelKey(ad), value, color,
        label: `${displayTag(ad.source)} · ${displayTag(ad.campaign)}`,
        text: text ?? format(value),
      };
    }),
  };
}

const questionName = (step: { step_index: number; branch_key: string; title: string }) =>
  `Q${step.step_index + 1} · ${stepLabel(step.step_index, step.branch_key) || step.title}`;

function quizTimeChart(rep: TeamReport): ChartSpec | null {
  const timed = rep.funnel_dropoff.steps.filter((s) => s.median_latency_ms > 0);
  const { slow } = onboardingFindings(rep);
  return timed.length ? {
    kind: 'rank', title: 'Time by Question',
    rows: timed.map((s) => ({
      id: `${s.step_index}-${s.branch_key}`,
      label: questionName(s),
      value: s.median_latency_ms,
      text: fmtLatency(s.median_latency_ms),
      hot: s === slow,
    })),
  } : null;
}

/** The question that lost the most people, counting every branch. The curve and the list both mark this one. */
function worstQuestion(rep: TeamReport) {
  const lost = new Map<number, number>();
  for (const s of rep.funnel_dropoff.steps) lost.set(s.step_index, (lost.get(s.step_index) ?? 0) + s.dropped);
  const [index, dropped] = [...lost].reduce((best, row) => (row[1] > best[1] ? row : best), [-1, 0]);
  const reached = rep.funnel_dropoff.steps.reduce((n, s) => (s.step_index === index ? n + s.answered + s.dropped : n), 0);
  return hasSample(reached) ? { index, dropped } : null;
}

/** People lost per question and branch, in quiz order. */
export function dropoffRows(rep: TeamReport): RankedRow[] {
  const worst = worstQuestion(rep);
  return rep.funnel_dropoff.steps.map((s) => {
    const resolved = s.answered + s.dropped;
    const ready = hasSample(resolved);
    return {
      id: `${s.step_index}-${s.branch_key}`,
      label: questionName(s),
      value: ready ? s.dropped : 0,
      text: ready ? undefined : '',
      note: ready ? fmtPct(s.dropoff_rate) : `${missingPeople([resolved])}+ more needed`,
      hot: ready && s.step_index === worst?.index,
    };
  });
}

/** Share of quiz starters who answered each question, laid out like Cosene `AdRetentionChart`. */
export function quizCurve(rep: TeamReport): ChartSpec | null {
  const { stages, steps } = rep.funnel_dropoff;
  const starters = stages.find((s) => s.stage_key === 'quiz_started')?.count ?? 0;
  if (!hasSample(starters) || !steps.length) return null;

  const questions = [...new Set(steps.map((s) => s.step_index))].sort((a, b) => a - b).map((index) => {
    const rows = steps.filter((s) => s.step_index === index);
    const sum = (key: 'answered' | 'dropped' | 'pending') => rows.reduce((total, s) => total + s[key], 0);
    const [answered, dropped, pending] = [sum('answered'), sum('dropped'), sum('pending')];
    const only = rows.length === 1 ? rows[0]! : null;
    const details: Array<readonly [string, string]> = [['Lost', fmtInt(dropped)]];
    if (pending > 0) details.push(['Pending', fmtInt(pending)]);
    if (only) details.push(['Time', fmtLatency(only.median_latency_ms)]);
    else for (const s of rows.filter((row) => row.answered + row.dropped > 0)) {
      details.push([`${stepLabel(s.step_index, s.branch_key)} lost`, fmtRate(s.dropoff_rate, s.answered + s.dropped)]);
    }
    return {
      index, answered,
      point: { label: only ? questionName(only) : `Q${index + 1}`, tick: `Q${index + 1}`, n: answered, details } satisfies ChartPoint,
    };
  });
  const worst = worstQuestion(rep);

  return {
    kind: 'line', title: 'Quiz Retention', unit: '%', max: 100, tickGap: 32,
    format: (value) => fmtPct(value / 100),
    points: [{ label: 'Start', n: starters }, ...questions.map((q) => q.point)],
    mark: worst ? { index: questions.findIndex((q) => q.index === worst.index) + 1, text: `Biggest drop: ${fmtInt(worst.dropped)} lost` } : undefined,
    series: [{
      id: 'kept', label: 'Still in', color: '#3b82f6',
      values: [100, ...questions.map((q) => Math.min(100, (100 * q.answered) / starters))],
    }],
  };
}

export function buildAdMetrics(rep: TeamReport): AdMetric[] {
  const { kpis, ad_attribution: ads } = rep;
  const seen = ads.filter((a) => a.visits > 0);
  const by = (value: (ad: AdAttributionRow) => number) => [...seen].sort((a, b) => value(b) - value(a));
  const total = (rows: AdAttributionRow[], key: 'visits' | 'orders') => rows.reduce((sum, a) => sum + a[key], 0);

  const unpaid = seen.filter(adIsZeroCac);
  const paid = seen.filter((a) => !adIsZeroCac(a));
  const visits = total(seen, 'visits');
  const orders = total(seen, 'orders');
  const byCost = by((a) => maxCost(rep, a) ?? -1).filter((a) => !adIsZeroCac(a));
  const top = byCost.find((a) => maxCost(rep, a) != null);
  const paused = paid.filter((a) => adVerdict(rep, a) === 'pause');
  const judged = paid.length > 0 && paid.every((a) => adVerdict(rep, a) && a.visits >= PAUSE_VISITS);
  // The paid channel closest to a verdict sets how many more people it takes.
  const missing = Math.min(...paid.map((a) => missingPeople([a.mature_offers]) || missingPeople([a.visits], PAUSE_VISITS)));
  const paidNeeds = missing > 0 && Number.isFinite(missing) ? `${missing}+ more people needed` : undefined;

  const byVisits = by((a) => a.visits);
  const byOrders = by((a) => a.orders);
  const byIntent = by((a) => (adVerdict(rep, a) === 'pause' ? 1e9 : 0) - (intent(rep, a) ?? 1e6));
  const quizTime = rep.funnel_dropoff.onboarding_summary?.median_quiz_seconds;
  const groups = [{ label: 'Paid', rows: paid }, { label: 'Unpaid', rows: unpaid }];
  const shares = (key: 'visits' | 'orders', all: number) => groups.map((g) => (100 * total(g.rows, key)) / all);

  return [
    {
      id: 'visits', label: 'Visits', color: KPI_COLORS.blue,
      icon: <><path d="M1.5 8S4 3.7 8 3.7 14.5 8 14.5 8 12 12.3 8 12.3 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="1.9" /></>,
      value: fmtInt(kpis.total_visits),
      channels: byVisits,
      chart: channelChart(rep, byVisits, { title: 'Visits by Channel', stat: 'Visits', unit: 'count', format: fmtInt, value: (a) => a.visits }),
    },
    {
      id: 'orders', label: rep.scope === 'real' ? 'Live Orders' : 'Simulated Orders', color: KPI_COLORS.orange,
      icon: <><path d="M3 5.2h10l.8 8.6H2.2Z" /><path d="M5.4 7V4.4a2.6 2.6 0 0 1 5.2 0V7" /></>,
      value: fmtInt(kpis.total_orders),
      note: kpis.total_orders > 0 ? fmtUsd(kpis.total_net_revenue_cents) : undefined,
      channels: byOrders,
      chart: orders > 0
        ? channelChart(rep, byOrders, { title: 'Orders by Channel', stat: 'Orders', unit: 'count', format: fmtInt, value: (a) => a.orders })
        : null,
    },
    {
      id: 'is_zero_cac', label: 'Unpaid Visits', color: KPI_COLORS.violet,
      icon: <><circle cx="4" cy="8" r="2" /><circle cx="12" cy="3.6" r="2" /><circle cx="12" cy="12.4" r="2" /><path d="m5.8 7 4.4-2.4M5.8 9l4.4 2.4" /></>,
      value: fmtRate(total(unpaid, 'visits') / visits, visits),
      note: visits > 0 ? fmtInt(total(unpaid, 'visits')) : undefined,
      chart: visits > 0 ? {
        kind: 'bar', title: 'Paid vs Unpaid', unit: '%', max: 100, format: (v) => fmtPct(v / 100),
        points: groups.map((g) => ({
          label: g.label, n: total(g.rows, 'visits'),
          details: [['Visits', fmtInt(total(g.rows, 'visits'))], ['Orders', fmtInt(total(g.rows, 'orders'))]],
        })),
        series: [
          { id: 'visits', label: 'Share of visits', color: KPI_COLORS.violet, values: shares('visits', visits) },
          ...(orders > 0 ? [{ id: 'orders', label: 'Share of orders', color: KPI_COLORS.orange, values: shares('orders', orders) }] : []),
        ],
      } : null,
    },
    {
      id: 'max_cac_cents', label: 'Max Cost / Visit', color: KPI_COLORS.teal,
      icon: <><circle cx="8" cy="8" r="6.2" /><path d="M10 5.9C9.6 5.2 8.9 4.9 8 4.9c-1.1 0-2 .5-2 1.5 0 2.1 4.1 1 4.1 3.2 0 1-1 1.5-2.1 1.5-1 0-1.8-.4-2.2-1.1M8 3.8v8.4" /></>,
      value: top ? fmtUsd(top.max_cac_cents!) : paid.length ? 'Too early' : 'n/a',
      note: top ? clip(displayTag(top.source), 14) : paid.length ? paidNeeds : undefined,
      channels: byCost,
      chart: top
        ? channelChart(rep, byCost, {
            title: 'Max Cost / Visit by Channel', stat: 'Max cost / visit', unit: '$',
            format: (v) => fmtUsd(v * 100), value: (a) => { const cost = maxCost(rep, a); return cost == null ? null : cost / 100; },
          })
        : null,
    },
    {
      id: 'channel_action', label: 'Channels to Pause', color: KPI_COLORS.coral,
      icon: <><circle cx="8" cy="8" r="6.2" /><path d="M6.3 5.7v4.6M9.7 5.7v4.6" /></>,
      value: paused.length || judged ? fmtInt(paused.length) : paid.length ? 'Too early' : 'n/a',
      tone: paused.length ? 'bad' : judged ? 'good' : undefined,
      note: paused.length ? `${fmtInt(total(paused, 'visits'))} visits` : paid.length && !judged ? paidNeeds : undefined,
      channels: byIntent,
      chart: seen.some((a) => adReadable(rep, a))
        ? channelChart(rep, byIntent, {
            title: 'Buying Intent, 100 = Average', stat: 'Buying intent', unit: 'count',
            format: (v) => v.toFixed(0), value: (a) => intent(rep, a),
          })
        : null,
    },
    {
      id: 'quiz_completed', label: 'Median Quiz Time', color: KPI_COLORS.slate,
      icon: <><circle cx="8" cy="8.8" r="5.4" /><path d="M8 5.8v3l2 1.2M6.4 1.6h3.2" /></>,
      value: fmtSeconds(quizTime),
      chart: quizTimeChart(rep),
    },
  ];
}
