import type { ReactNode } from 'react';
import type { PolicyPoint, Scope, TeamReport } from '../../api/types';
import { channelName, fmtInt, fmtPct, fmtRate, fmtUsd, hasSample, liftReadable, missingPeople, RANDOM_GROUP, SMART_GROUP, subsetReadable } from '../../pages/team/shared';
import type { AxisUnit } from './chartMath';
import type { RankedRow } from './RankedBars';

/** Cosene series palette (`insights/metrics.ts`). */
export const KPI_COLORS = {
  blue: '#1d53bf',
  violet: '#8541c6',
  teal: '#006c67',
  coral: '#bb374b',
  green: '#08753b',
  orange: '#ad480b',
  slate: '#526a86',
} as const;

export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  values: number[];
  /** 95% interval per value, drawn as a whisker. */
  range?: Array<readonly [number, number]>;
}

export interface ChartPoint {
  label: string;
  n: number;
  pos?: number;
  /** Axis text when it differs from `label`, with an optional second line on bars. */
  tick?: string;
  sub?: string;
  /** Overrides the series color and the formatted value for this point. */
  color?: string;
  text?: string;
  details?: Array<readonly [string, string]>;
}

type Legend = Array<{ label: string; color: string }>;

interface PlotSpec {
  title: string;
  unit: AxisUnit;
  format: (value: number) => string;
  points: ChartPoint[];
  legend?: Legend;
  /** Fixed axis top, such as 100 for a share of everyone. */
  max?: number;
  /** Axis bottom for lines that all sit far above zero. Needs `max`. */
  min?: number;
  mark?: { index: number; text: string };
  tickGap?: number;
  series: ChartSeries[];
}

export type ChartSpec =
  | ({ kind: 'line' } & PlotSpec)
  | ({ kind: 'bar' } & PlotSpec)
  | { kind: 'rank'; title: string; rows: RankedRow[]; legend?: Legend };

export interface Metric {
  id: string;
  label: string;
  color: string;
  icon: ReactNode;
  value: string;
  note?: string;
  delta?: { sign: 'up' | 'down'; text: string; title: string };
  tone?: 'good' | 'bad';
  chart: ChartSpec | null;
}

const usd = (dollars: number) => fmtUsd(dollars * 100);
const pct = (points: number) => fmtPct(points / 100);
const share = (points: number) => fmtPct(points / 100, 0);
const signedUsd = (dollars: number) => fmtUsd(dollars * 100, true);

const TIER_COLORS = [KPI_COLORS.blue, KPI_COLORS.violet, KPI_COLORS.coral];

/** Every headline number with the real series or breakdown behind it. A metric without one has `chart: null`. */
export function buildMetrics(rep: TeamReport, scope: Scope): Metric[] {
  const { kpis, bandit_comparison: comparison } = rep;
  const { bandit, random_holdout: holdout, price_tiers: tiers } = comparison;
  // Every rate and average needs this many 7-day results; plain counts do not.
  const enough = hasSample(kpis.mature_offers);
  const gated = (value: () => string) => enough
    ? { value: value() }
    : { value: 'Too early', note: `${missingPeople([kpis.mature_offers])}+ more people needed` };
  const compared = liftReadable(rep);
  const lift = kpis.bandit_lift_cents;
  const hasLift = compared && Number.isFinite(lift);

  const observed = comparison.policy_history.filter((p) => hasSample(p.mature_observations));
  // Both arms must be readable at that day: the engine reports a prior, not an outcome, before then.
  const profitable = compared
    ? observed.filter((p) => subsetReadable(p.mature_observations, bandit.mature_offers, holdout.mature_offers))
    : [];
  const days = (points: PolicyPoint[]) =>
    points.map((p) => ({ label: `Day ${p.day_index}`, n: p.mature_observations, pos: p.day_index }));
  const tierPoints = tiers.map((t) => ({ label: `$${t.discount_cents / 100} off`, n: t.random_mature_offers }));
  const tiersReadable = tiers.length > 0 && hasSample(...tiers.map((t) => t.random_mature_offers));

  const visitsBySource = new Map<string, number>();
  for (const ad of rep.ad_attribution) {
    const source = channelName(ad.source);
    visitsBySource.set(source, (visitsBySource.get(source) ?? 0) + ad.visits);
  }
  const channels = Array.from(visitsBySource, ([label, value]) => ({ label, value }))
    .filter((row) => row.value > 0)
    .sort((a, b) => b.value - a.value);

  const profitChart = (): ChartSpec | null => {
    if (profitable.length > 1) {
      return {
        kind: 'line', title: 'Net Profit / Offer', unit: '$', format: usd, points: days(profitable),
        series: [
          { id: 'bandit', label: SMART_GROUP, color: KPI_COLORS.teal, values: profitable.map((p) => p.bandit_net_contribution_cents / 100) },
          { id: 'holdout', label: 'Random', color: KPI_COLORS.slate, values: profitable.map((p) => p.random_net_contribution_cents / 100) },
        ],
      };
    }
    return tiersReadable ? {
      kind: 'bar', title: 'Net Profit / Offer by Discount', unit: '$', format: usd, points: tierPoints,
      series: [{ id: 'profit', label: RANDOM_GROUP, color: KPI_COLORS.teal, values: tiers.map((t) => t.expected_net_contribution_cents / 100) }],
    } : null;
  };

  const liftChart = (): ChartSpec | null => {
    if (profitable.length > 1) {
      return {
        kind: 'line', title: 'Smart vs Random, Extra Profit / Offer', unit: '$', format: signedUsd, points: days(profitable),
        series: [{
          id: 'lift', label: 'Extra profit / offer', color: KPI_COLORS.green,
          values: profitable.map((p) => (p.bandit_net_contribution_cents - p.random_net_contribution_cents) / 100),
        }],
      };
    }
    return compared ? {
      kind: 'bar', title: 'Smart vs Random, Net Profit / Offer', unit: '$', format: usd, legend: [],
      points: [{ label: SMART_GROUP, n: bandit.mature_offers }, { label: RANDOM_GROUP, n: holdout.mature_offers }],
      series: [{
        id: 'arms', label: 'Net profit / offer', color: KPI_COLORS.green,
        values: [bandit, holdout].map((arm) => arm.net_contribution_per_claimant_cents / 100),
      }],
    } : null;
  };

  const discountChart = (): ChartSpec | null => observed.length > 1 ? {
    kind: 'line', title: 'Discounts Smart Pricing Gives', unit: '%', format: share, points: days(observed),
    series: ([['share_300', '$3 off'], ['share_600', '$6 off'], ['share_1000', '$10 off']] as const).map(([key, label], i) => ({
      id: key, label, color: TIER_COLORS[i]!, values: observed.map((p) => p[key] * 100),
    })),
  } : compared ? {
    kind: 'bar', title: 'Discounts Given', unit: '%', format: share,
    points: tierPoints.map((p) => ({ ...p, n: kpis.mature_offers })),
    series: [
      { id: 'bandit', label: SMART_GROUP, color: KPI_COLORS.coral, values: [bandit.discount_share_300, bandit.discount_share_600, bandit.discount_share_1000].map((v) => v * 100) },
      { id: 'holdout', label: RANDOM_GROUP, color: KPI_COLORS.slate, values: [holdout.discount_share_300, holdout.discount_share_600, holdout.discount_share_1000].map((v) => v * 100) },
    ],
  } : null;

  const holdoutNet = holdout.net_contribution_per_claimant_cents;

  return [
    {
      id: 'visits', label: 'Visits', color: KPI_COLORS.blue,
      icon: <><path d="M1.5 8S4 3.7 8 3.7 14.5 8 14.5 8 12 12.3 8 12.3 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="1.9" /></>,
      value: fmtInt(kpis.total_visits),
      chart: channels.length ? { kind: 'rank', title: 'Visits by Channel', rows: channels } : null,
    },
    {
      id: 'orders', label: scope === 'real' ? 'Test Orders' : 'Simulated Orders', color: KPI_COLORS.orange,
      icon: <><path d="M3 5.2h10l.8 8.6H2.2Z" /><path d="M5.4 7V4.4a2.6 2.6 0 0 1 5.2 0V7" /></>,
      value: fmtInt(kpis.total_orders),
      note: kpis.total_orders > 0 ? fmtUsd(kpis.total_net_revenue_cents) : undefined,
      chart: kpis.orders_7d > 0 ? {
        kind: 'bar', title: '7-Day Orders by Discount', unit: 'count', format: fmtInt,
        points: tiers.map((t, i) => ({ label: tierPoints[i]!.label, n: t.bandit_mature_offers + t.random_mature_offers })),
        series: [
          { id: 'bandit', label: SMART_GROUP, color: KPI_COLORS.orange, values: tiers.map((t) => t.bandit_orders_7d) },
          { id: 'holdout', label: RANDOM_GROUP, color: KPI_COLORS.slate, values: tiers.map((t) => t.random_orders_7d) },
        ],
      } : null,
    },
    {
      id: 'conversion', label: 'Bought in 7 Days', color: KPI_COLORS.violet,
      icon: <><circle cx="8" cy="8" r="6.2" /><circle cx="8" cy="8" r="2.6" /></>,
      note: `of ${fmtInt(kpis.mature_offers)}`,
      ...gated(() => fmtRate(kpis.conv_rate_7d, kpis.mature_offers)),
      chart: tiersReadable ? {
        kind: 'bar', title: 'Bought in 7 Days, by Discount', unit: '%', format: pct, points: tierPoints,
        series: [{
          id: 'conversion', label: RANDOM_GROUP, color: KPI_COLORS.violet,
          values: tiers.map((t) => t.deconfounded_conv_rate * 100),
          range: tiers.map((t) => [t.ci_low * 100, t.ci_high * 100] as const),
        }],
      } : null,
    },
    {
      id: 'profit', label: 'Net Profit / Offer', color: KPI_COLORS.teal,
      icon: <><circle cx="8" cy="8" r="6.2" /><path d="M10 5.9C9.6 5.2 8.9 4.9 8 4.9c-1.1 0-2 .5-2 1.5 0 2.1 4.1 1 4.1 3.2 0 1-1 1.5-2.1 1.5-1 0-1.8-.4-2.2-1.1M8 3.8v8.4" /></>,
      ...gated(() => fmtUsd(kpis.net_contribution_per_claimant_cents)),
      chart: profitChart(),
    },
    {
      id: 'lift', label: 'Smart vs Random', color: KPI_COLORS.green,
      icon: <path d="M1.8 11.8 6 7.6l2.6 2.6 5.4-5.8M10.2 4.4H14v3.8" />,
      value: hasLift ? fmtUsd(lift, true) : 'Too early',
      tone: !hasLift || Math.abs(lift) <= 1 ? undefined : lift > 0 ? 'good' : 'bad',
      note: hasLift ? undefined : `${missingPeople([bandit.mature_offers, holdout.mature_offers])}+ more people needed`,
      delta: hasLift && holdoutNet > 0 && Math.abs(lift) > 1
        ? { sign: lift > 0 ? 'up' : 'down', text: fmtPct(Math.abs(lift) / holdoutNet, 0), title: 'Net profit per offer: smart pricing vs random discount' }
        : undefined,
      chart: liftChart(),
    },
    {
      id: 'discount', label: 'Avg Discount', color: KPI_COLORS.coral,
      icon: <><path d="M2 2.3h5.6l6.2 6.2-5.3 5.3L2.3 7.6Z" /><circle cx="5.2" cy="5.3" r=".9" /></>,
      ...gated(() => fmtUsd(kpis.avg_discount_cents)),
      chart: discountChart(),
    },
  ];
}
