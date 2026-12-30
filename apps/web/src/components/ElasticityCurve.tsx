import type { PriceTierMetrics } from '../api/types';
import { Details, NeedMore } from '../pages/team/Plain';
import { fmtInt, fmtPct, fmtUsd, hasSample, RANDOM_GROUP } from '../pages/team/shared';
import { MetricChart } from './insights/MetricChart';
import { KPI_COLORS } from './insights/metrics';

const TITLE = 'Which Price Earns Most?';

export function ElasticityCurve({ tiers, simulated }: { tiers: PriceTierMetrics[]; simulated: boolean }) {
  const ordered = tiers
    .filter((t) => hasSample(t.random_mature_offers))
    .sort((a, b) => b.final_price_cents - a.final_price_cents);
  const missing = ordered.length < tiers.length || !tiers.length;
  const needMore = <NeedMore counts={tiers.length ? tiers.map((t) => t.random_mature_offers) : [0]} />;

  if (!ordered.length) {
    return (
      <>
        <div className="ix-head"><h2>{TITLE}</h2></div>
        <div className="ix-empty">{needMore}</div>
      </>
    );
  }

  const peak = Math.max(...ordered.map((t) => t.expected_net_contribution_cents));
  const winners = ordered.filter((t) => t.expected_net_contribution_cents === peak);
  const best = !missing && winners.length === 1 ? winners[0] : undefined;

  return (
    <>
      <MetricChart
        id="px-price"
        metric={{ color: KPI_COLORS.slate }}
        simulated={simulated}
        chart={{
          kind: 'bar',
          title: TITLE,
          unit: '$',
          format: (dollars) => fmtUsd(dollars * 100),
          legend: [
            { label: 'Net profit / offer', color: KPI_COLORS.slate },
            ...(best ? [{ label: 'Best so far', color: KPI_COLORS.green }] : []),
          ],
          points: ordered.map((t) => ({
            label: `$${t.final_price_cents / 100}${t === best ? ' · Best so far' : ''}`,
            sub: `${fmtPct(t.deconfounded_conv_rate, 0)} bought`,
            n: t.random_mature_offers,
            color: t === best ? KPI_COLORS.green : undefined,
            details: [['Bought in 7 days', fmtPct(t.deconfounded_conv_rate)]],
          })),
          series: [{
            id: 'profit',
            label: 'Net profit / offer',
            color: KPI_COLORS.slate,
            values: ordered.map((t) => t.expected_net_contribution_cents / 100),
            // Profit per offer is the buying rate times a fixed margin, so its interval scales the same way.
            range: ordered.map((t) => [
              t.ci_low * t.margin_per_order_cents / 100,
              t.ci_high * t.margin_per_order_cents / 100,
            ] as const),
          }],
        }}
      />
      {missing && <div className="px-missing">{needMore}</div>}
      <Details context={TITLE}
        rows={ordered.map((t) => [
          fmtUsd(t.final_price_cents),
          `${fmtPct(t.deconfounded_conv_rate)} bought, 95% CI ${fmtPct(t.ci_low)} to ${fmtPct(t.ci_high)} · n=${fmtInt(t.random_mature_offers)}`,
        ])}
        note={`${RANDOM_GROUP} group only, so prices are compared fairly. Thin lines show the likely range. Best so far is not proof.`}
      />
    </>
  );
}
