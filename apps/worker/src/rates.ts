import type { ArmMetrics, TeamReport, PolicySegmentAllocation } from "../../web/src/api/types";

export const MIN_SAMPLE = 20;

// The engine returns numeric placeholders for empty cells. Keep measured zeroes,
// but never publish a rate or its interval below the denominator floor.
export function readableRate(n: number, rate: unknown): number | null {
  return n >= MIN_SAMPLE && typeof rate === "number" && Number.isFinite(rate) ? rate : null;
}

export type EngineReport = Omit<TeamReport, "policy_summary"> & {
  policy_summary: Array<PolicySegmentAllocation & { expected_conversion_rate: number }>;
};

export function publishReport(report: EngineReport) {
  const { kpis, intent_leaderboard, bandit_comparison: pricing, funnel_dropoff: funnel, model_calibration: model } = report;
  const arm = (row: ArmMetrics) => ({
    ...row,
    conv_rate_7d: readableRate(row.mature_offers, row.conv_rate_7d),
    conv_ci_low: readableRate(row.mature_offers, row.conv_ci_low),
    conv_ci_high: readableRate(row.mature_offers, row.conv_ci_high),
  });
  const checkout = funnel.stages.find((s) => s.stage_key === "checkout_started")?.count ?? 0;
  const summary = funnel.onboarding_summary;
  const hideCheckoutLeak = checkout < MIN_SAMPLE && summary?.biggest_macro_leak_label === "Checkout -> Paid";
  return {
    ...report,
    kpis: {
      ...kpis,
      overall_conv_rate: readableRate(kpis.total_offers, kpis.overall_conv_rate),
      conv_rate_7d: readableRate(kpis.mature_offers, kpis.conv_rate_7d),
    },
    // Both samples are mature. Only the adjusted rate and lift require random allocation.
    intent_leaderboard: intent_leaderboard.map((row) => {
      const others = intent_leaderboard.reduce((n, other) =>
        other !== row && other.question_key === row.question_key && other.branch_key === row.branch_key
          ? n + other.mature_random_n : n, 0);
      const compared = Math.min(row.mature_random_n, others);
      return {
        ...row,
        naive_rate: readableRate(row.sample_n, row.naive_rate),
        deconfounded_rate: readableRate(row.mature_random_n, row.deconfounded_rate),
        lift_pp: readableRate(compared, row.lift_pp),
        ci_low_pp: readableRate(compared, row.ci_low_pp),
        ci_high_pp: readableRate(compared, row.ci_high_pp),
        ...(compared < MIN_SAMPLE ? { fdr_significant: false, naive_misleading: false, misleading_reason: null } : {}),
      };
    }),
    bandit_comparison: {
      ...pricing,
      bandit: arm(pricing.bandit),
      random_holdout: arm(pricing.random_holdout),
      price_tiers: pricing.price_tiers.map((tier) => ({
        ...tier,
        deconfounded_conv_rate: readableRate(tier.random_mature_offers, tier.deconfounded_conv_rate),
        ci_low: readableRate(tier.random_mature_offers, tier.ci_low),
        ci_high: readableRate(tier.random_mature_offers, tier.ci_high),
      })),
      elasticity_segments: pricing.elasticity_segments.map((segment) => ({
        ...segment,
        conv_300: readableRate(segment.random_tier_offers[0], segment.conv_300),
        conv_600: readableRate(segment.random_tier_offers[1], segment.conv_600),
        conv_1000: readableRate(segment.random_tier_offers[2], segment.conv_1000),
      })),
    },
    model_calibration: model && { ...model, base_rate: readableRate(model.sample_n, model.base_rate) },
    policy_summary: report.policy_summary.map((row) => ({
      ...row, expected_conversion_rate: readableRate(row.total_observations, row.expected_conversion_rate),
    })),
    funnel_dropoff: {
      ...funnel,
      // A share of fewer than 20 people is not a rate: the counts stay, the percentage goes.
      stages: funnel.stages.map((stage, i, stages) => ({
        ...stage,
        pct_of_visits: readableRate(stages[0]?.count ?? 0, stage.pct_of_visits),
        step_conversion_pct: i === 0 ? stage.step_conversion_pct : readableRate(stages[i - 1]?.count ?? 0, stage.step_conversion_pct),
      })),
      onboarding_summary: hideCheckoutLeak
        ? { ...summary, biggest_macro_leak_label: "", biggest_macro_leak_drop_pct: null, plain_english_headline: "" }
        : summary,
    },
  };
}

export type PublishedReport = ReturnType<typeof publishReport>;
