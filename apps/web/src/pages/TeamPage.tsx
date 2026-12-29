import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import type { QuizQuestion, QuizSchemaResponse } from '../api/types';
import { ConfidenceWhisker } from '../components/ConfidenceWhisker';
import { LiveAdLinkCard } from '../components/LiveAdLinkCard';
import {
  PolicyEvolutionChart,
  type PolicyEvolutionPoint,
} from '../components/PolicyEvolutionChart';
import '../styles/team.css';

// ============================================================================
// Types & Normalized Domain Contracts
// ============================================================================

type Scope = 'synthetic' | 'real';
type TabId =
  | 'overview'
  | 'bandit'
  | 'funnel'
  | 'ads'
  | 'leads'
  | 'xray'
  | 'plan';

interface SrmSplit {
  label: string;
  chi_square: number;
  p_value: number;
  passed: boolean;
  observed: number[];
  expected_ratios: number[];
  bucket_labels: string[];
}

interface OverviewKpis {
  total_visits: number;
  total_offers: number;
  mature_offers: number;
  immature_offers: number;
  orders_7d: number;
  conversion_rate_7d: number;
  ci_low: number;
  ci_high: number;
  net_contribution_per_claimant_cents: number;
  bandit_lift_cents: number;
  bandit_lift_pct: number | null;
  policy_version: string;
  window_label: string;
}

interface IntentRow {
  id: string;
  step_index: number;
  question_key: string;
  question_label: string;
  branch_key: string;
  answer_index: number;
  short_tag: string;
  answer_label: string;
  naive_rate: number;
  deconfounded_rate: number;
  lift_pp: number;
  ci_low_pp: number;
  ci_high_pp: number;
  p_value: number | null;
  fdr_q_value: number | null;
  fdr_significant: boolean;
  sample_n: number;
  total_n: number;
  naive_misleading: boolean;
  bias_note: string;
}

interface ArmComparisonRow {
  arm: string;
  label: string;
  offers: number;
  orders_7d: number;
  rate_7d: number;
  avg_discount_cents: number;
  net_contribution_per_claimant_cents: number;
  lift_cents: number | null;
}

interface PriceElasticityRow {
  discount_cents: number;
  final_price_cents: number;
  unit_margin_cents: number;
  offers: number;
  orders_7d: number;
  rate_7d: number;
  ci_low: number;
  ci_high: number;
  net_contribution_per_claimant_cents: number;
}

interface SegmentUpliftRow {
  segment_key: string;
  label: string;
  archetype: string;
  description: string;
  sample_n: number;
  rate_300: number;
  rate_600: number;
  rate_1000: number;
  uplift_pp: number;
  recommended_discount_cents: number;
  net_contribution_cents: number;
}

interface OffPolicyPolicyRow {
  policy_key: string;
  label: string;
  discount_cents: number | null;
  ips_ev_cents: number;
  ips_ci_low_cents: number;
  ips_ci_high_cents: number;
  snips_ev_cents: number;
  snips_ci_low_cents: number;
  snips_ci_high_cents: number;
  dr_ev_cents: number | null;
  dr_ci_low_cents: number | null;
  dr_ci_high_cents: number | null;
  effective_sample_size: number;
  matched_observations: number;
  lift_vs_best_static_cents: number;
}

interface OffPolicyEvalData {
  mature_observations: number;
  estimator_note: string;
  best_static_policy_key: string;
  best_static_snips_cents: number;
  policies: OffPolicyPolicyRow[];
}

interface EvolutionPoint {
  day: number;
  label: string;
  policy_version: string;
  mature_observations: number;
  share_300: number;
  share_600: number;
  share_1000: number;
  net_contribution_cents: number | null;
}

interface FunnelStage {
  key: string;
  label: string;
  count: number;
  pct_of_visits: number;
  step_rate: number;
}

interface DropoffRow {
  step_index: number;
  question_key: string;
  question_label: string;
  branch_key: string;
  shown: number;
  answered: number;
  bypassed_by_branch: number;
  pending_recent: number;
  dropped: number;
  dropoff_rate: number;
  median_time_ms: number | null;
}

interface AdLinkRow {
  key: string;
  utm_source: string;
  utm_medium: string;
  utm_campaign: string;
  utm_content: string;
  ad_id: string;
  visits: number;
  quiz_rate: number;
  email_rate: number;
  orders: number;
  avg_discount_cents: number;
  net_rev_per_visitor_cents: number;
  intent_index: number;
  simulated_advisor_bookings: number | null;
  simulated_system_orders: number | null;
}

interface LeadReason {
  label: string;
  delta_pct: number;
}

interface HotLeadRow {
  email: string;
  is_synthetic: boolean;
  buy_probability: number;
  expected_ltv_cents: number | null;
  reasons: LeadReason[];
  offer_code: string;
  discount_cents: number;
  arm: string;
  source_label: string;
  reminder_opt_in: boolean;
  reminder_status: string;
  unsubscribed: boolean;
  issued_at: number | null;
}

interface NormalizedReport {
  scope: Scope;
  overview: OverviewKpis;
  srm_arm: SrmSplit;
  srm_price: SrmSplit;
  intent_rows: IntentRow[];
  arm_comparison: ArmComparisonRow[];
  price_elasticity: PriceElasticityRow[];
  segment_uplift: SegmentUpliftRow[];
  off_policy_eval: OffPolicyEvalData | null;
  policy_evolution: EvolutionPoint[];
  funnel_stages: FunnelStage[];
  question_dropoff: DropoffRow[];
  ad_links: AdLinkRow[];
  hot_leads: HotLeadRow[];
}

interface VisitorListItem {
  email: string;
  visitor_id: string;
  is_synthetic: boolean;
  utm_source: string;
  utm_campaign: string;
  branch_key: string;
  offer_code: string;
  discount_cents: number | null;
  purchased: boolean;
  last_active_at: number | null;
}

interface VisitorAnswer {
  step_index: number;
  question_key: string;
  question_label: string;
  answer_index: number | null;
  answer_label: string;
  latency_ms: number | null;
}

interface VisitorBrief {
  headline: string;
  pattern_summary: string;
  physiology_insight: string;
  patch_value: string;
  tonight_experiment: string;
  advisor_question: string;
  curve_profile: string;
  result_source: string;
  model_id: string;
}

interface VisitorEmailJob {
  job_type: string;
  status: string;
  provider_message_id: string;
  sent_at: number | null;
  delivered_at: number | null;
  opened_at: number | null;
  clicked_at: number | null;
  last_error: string;
}

interface VisitorEvent {
  id: number | string;
  event_type: string;
  occurred_at: number | null;
  detail: string;
}

interface VisitorDetail {
  email: string;
  visitor_id: string;
  person_id: string;
  is_synthetic: boolean;
  first_seen_at: number | null;
  reminder_opt_in: boolean;
  unsubscribed_at: number | null;
  attribution: {
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    utm_content: string;
    ad_id: string;
    referrer: string;
  };
  branch_key: string;
  answers: VisitorAnswer[];
  brief: VisitorBrief | null;
  offer: {
    code: string;
    discount_cents: number;
    list_price_cents: number;
    final_price_cents: number;
    arm: string;
    policy_version: string;
    propensity_score: number;
    is_exploration: boolean;
    retake_count: number;
    issued_at: number | null;
  } | null;
  order: {
    order_id: string;
    gross_cents: number;
    discount_cents: number;
    net_cents: number;
    payment_mode: string;
    payment_ref: string;
    purchased_at: number | null;
  } | null;
  email_jobs: VisitorEmailJob[];
  events: VisitorEvent[];
}

// ============================================================================
// Safe Extraction & Normalization Helpers (Zero `any`)
// ============================================================================

type UnknownRec = Record<string, unknown>;

function asRec(v: unknown): UnknownRec {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as UnknownRec)
    : {};
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function pick(obj: UnknownRec, keys: string[]): unknown {
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function num(v: unknown, fallback = 0): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function optNum(v: unknown): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown, fallback = ''): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return fallback;
}

function bool(v: unknown, fallback = false): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return v === 'true' || v === '1';
  return fallback;
}

function rateVal(v: unknown, fallback = 0): number {
  const n = num(v, fallback);
  return n > 1.0001 && n <= 100 ? n / 100 : n;
}

function normalizeTimestamp(v: unknown): number | null {
  const n = optNum(v);
  if (n === null || n <= 0) return null;
  // Convert Unix seconds to milliseconds when needed
  return n < 1e12 ? n * 1000 : n;
}

function normalizeSrm(raw: unknown, label: string, defaultBuckets: string[], defaultRatios: number[]): SrmSplit {
  const r = asRec(raw);
  const obsRaw = asArr(pick(r, ['observed', 'counts', 'observed_counts']));
  const expRaw = asArr(pick(r, ['expected_ratios', 'expected', 'ratios']));
  const bucketsRaw = asArr(pick(r, ['bucket_labels', 'labels', 'arms', 'tiers']));

  const observed = obsRaw.length ? obsRaw.map((x) => num(x, 0)) : defaultRatios.map(() => 0);
  const expected_ratios = expRaw.length ? expRaw.map((x) => num(x, 0)) : defaultRatios;
  const bucket_labels = bucketsRaw.length ? bucketsRaw.map((x) => str(x)) : defaultBuckets;

  return {
    label,
    chi_square: num(pick(r, ['chi_square', 'chi2']), 0),
    p_value: num(pick(r, ['p_value', 'p']), 1),
    passed: bool(pick(r, ['passed', 'ok', 'pass']), true),
    observed,
    expected_ratios,
    bucket_labels,
  };
}

const QUESTION_META: Record<string, { step: number; label: string; branch: string }> = {
  q1_disruption: { step: 0, label: 'Q1 · 3 AM Disruption', branch: 'core' },
  q2_heat_trap: { step: 1, label: 'Q2a · Heat Trap Branch', branch: 'heat_trap' },
  q2_wake_3am: { step: 1, label: 'Q2b · 3 AM Wake Branch', branch: 'wake_3am' },
  q2_sleep_onset: { step: 1, label: 'Q2c · Sleep Onset Branch', branch: 'sleep_onset' },
  q2_morning_fog: { step: 1, label: 'Q2d · Morning Fog Branch', branch: 'morning_fog' },
  q3_partner: { step: 2, label: 'Q3 · Partner Dynamic', branch: 'core' },
  q4_frequency: { step: 3, label: 'Q4 · Weekly Frequency', branch: 'core' },
  q5_tried: { step: 4, label: 'Q5 · Already Tried', branch: 'core' },
  q6_barrier: { step: 5, label: 'Q6 · Purchase Barrier', branch: 'core' },
  q7_readiness: { step: 6, label: 'Q7 · Kit Readiness', branch: 'core' },
};

function questionDisplay(key: string, stepIndex?: number, branchKey?: string): string {
  if (QUESTION_META[key]) return QUESTION_META[key].label;
  if (stepIndex === 1 && branchKey && branchKey !== 'core') {
    return `Q2 · ${branchKey.replace(/_/g, ' ')}`;
  }
  if (stepIndex !== undefined) {
    return `Q${stepIndex + 1} · ${key.replace(/_/g, ' ')}`;
  }
  return key.replace(/_/g, ' ');
}

function branchFromQ1Answer(q1Index: number | null): string {
  if (q1Index === 0) return 'heat_trap';
  if (q1Index === 1) return 'wake_3am';
  if (q1Index === 2) return 'sleep_onset';
  if (q1Index === 3) return 'morning_fog';
  return 'heat_trap';
}

function lookupSchemaQuestion(
  schema: QuizSchemaResponse | null,
  stepIndex: number,
  branchKey: string
): QuizQuestion | null {
  if (!schema) return null;
  if (stepIndex === 0) return schema.q1 ?? null;
  if (stepIndex === 1) {
    return (
      schema.q2_branches?.[branchKey] ??
      Object.values(schema.q2_branches ?? {})[0] ??
      null
    );
  }
  return (
    schema.shared_questions?.find((q) => q.step_index === stepIndex) ??
    schema.shared_questions?.[stepIndex - 2] ??
    null
  );
}

function wilson95Bounds(k: number, n: number): [number, number] {
  if (n <= 0) return [0, 0];
  const z = 1.95996398454;
  const z2 = z * z;
  const p = k / n;
  const denom = n + z2;
  const mid = (k + z2 / 2) / denom;
  const half = (z * Math.sqrt(n * p * (1 - p) + z2 / 4)) / denom;
  return [Math.max(0, mid - half), Math.min(1, mid + half)];
}

function normalizeReport(raw: unknown, scope: Scope): NormalizedReport {
  const root = asRec(raw);
  const ov = asRec(pick(root, ['kpis', 'overview', 'summary']) ?? root);
  const srmRoot = asRec(pick(root, ['srm', 'srm_checks', 'integrity']));
  const banditRoot = asRec(pick(root, ['bandit_comparison', 'bandit', 'discounts', 'pricing']));
  const funnelRoot = asRec(pick(root, ['funnel_dropoff', 'funnel', 'funnel_analysis']));

  const srmArmRaw = pick(srmRoot, ['arm_split', 'arm', 'arm_srm']) ?? pick(root, ['srm_arm', 'arm_srm']);
  const srmPriceRaw =
    pick(srmRoot, ['random_price_split', 'price_split', 'price', 'price_srm', 'tier_split']) ??
    pick(root, ['srm_price', 'price_srm']);

  const srm_arm = normalizeSrm(
    srmArmRaw,
    'Arm Split (30% Random / 70% Bandit)',
    ['Random Holdout (30%)', 'Contextual Bandit (70%)'],
    [0.3, 0.7]
  );
  const srm_price = normalizeSrm(
    srmPriceRaw,
    'Random Holdout Price Split (1/3 each)',
    ['$3 off ($22)', '$6 off ($19)', '$10 off ($15)'],
    [1 / 3, 1 / 3, 1 / 3]
  );

  // Bandit vs Random Holdout Comparison (supports both object pair { bandit, random_holdout } and array)
  const banditArmObj = banditRoot.bandit ? asRec(banditRoot.bandit) : null;
  const holdoutArmObj = banditRoot.random_holdout ? asRec(banditRoot.random_holdout) : null;
  let arm_comparison: ArmComparisonRow[] = [];

  if (banditArmObj && holdoutArmObj && (banditArmObj.arm || holdoutArmObj.arm || banditArmObj.mature_offers !== undefined)) {
    const bNet = num(banditArmObj.net_contribution_per_claimant_cents, 0);
    const rNet = num(holdoutArmObj.net_contribution_per_claimant_cents, 0);
    arm_comparison = [
      {
        arm: str(banditArmObj.arm, 'bandit'),
        label: 'Contextual Bandit (70%)',
        offers: num(pick(banditArmObj, ['mature_offers', 'total_offers', 'offers']), 0),
        orders_7d: num(pick(banditArmObj, ['orders_7d', 'orders']), 0),
        rate_7d: rateVal(pick(banditArmObj, ['conv_rate_7d', 'rate_7d']), 0),
        avg_discount_cents: num(banditArmObj.avg_discount_cents, 0),
        net_contribution_per_claimant_cents: bNet,
        lift_cents: bNet - rNet,
      },
      {
        arm: str(holdoutArmObj.arm, 'random_holdout'),
        label: 'Random Holdout (30%)',
        offers: num(pick(holdoutArmObj, ['mature_offers', 'total_offers', 'offers']), 0),
        orders_7d: num(pick(holdoutArmObj, ['orders_7d', 'orders']), 0),
        rate_7d: rateVal(pick(holdoutArmObj, ['conv_rate_7d', 'rate_7d']), 0),
        avg_discount_cents: num(holdoutArmObj.avg_discount_cents, 0),
        net_contribution_per_claimant_cents: rNet,
        lift_cents: null,
      },
    ];
  } else {
    const rawArms = asArr(
      pick(banditRoot, ['arm_comparison', 'arms', 'policy_comparison']) ??
        pick(root, ['arm_comparison', 'policy_comparison', 'arms'])
    );
    arm_comparison = rawArms.map((item) => {
      const r = asRec(item);
      const arm = str(pick(r, ['arm', 'key', 'id']), 'unknown');
      const offers = num(pick(r, ['mature_offers', 'offers', 'n']), 0);
      const orders = num(pick(r, ['orders_7d', 'orders', 'conversions', 'k']), 0);
      return {
        arm,
        label: str(
          pick(r, ['label', 'name']),
          arm === 'bandit' ? 'Contextual Bandit (70%)' : 'Random Holdout (30%)'
        ),
        offers,
        orders_7d: orders,
        rate_7d: rateVal(pick(r, ['conv_rate_7d', 'rate_7d', 'conversion_rate']), offers > 0 ? orders / offers : 0),
        avg_discount_cents: num(pick(r, ['avg_discount_cents', 'mean_discount_cents']), 0),
        net_contribution_per_claimant_cents: num(
          pick(r, ['net_contribution_per_claimant_cents', 'net_contrib_cents', 'net_contribution_cents']),
          0
        ),
        lift_cents: optNum(pick(r, ['lift_cents', 'lift_vs_holdout_cents'])),
      };
    });
  }

  // Bandit Policy Evolution (parsed early so active policy_version feeds KPI card)
  const rawEvo = asArr(
    pick(banditRoot, ['policy_history', 'policy_evolution', 'evolution', 'snapshots']) ??
      pick(root, ['policy_history', 'policy_evolution', 'bandit_evolution', 'evolution'])
  );
  const policy_evolution: EvolutionPoint[] = rawEvo.map((item, idx) => {
    const r = asRec(item);
    const shares = asRec(pick(r, ['shares', 'allocations', 'discount_shares']));
    const s3 = rateVal(pick(r, ['share_300', 'pct_300', 'd300_share']) ?? shares['300'] ?? shares['3'], 1 / 3);
    const s6 = rateVal(pick(r, ['share_600', 'pct_600', 'd600_share']) ?? shares['600'] ?? shares['6'], 1 / 3);
    const s10 = rateVal(
      pick(r, ['share_1000', 'pct_1000', 'd1000_share']) ?? shares['1000'] ?? shares['10'],
      Math.max(0, 1 - s3 - s6)
    );
    const dayRaw = optNum(pick(r, ['day_index', 'day']));
    const day = dayRaw !== null ? (dayRaw === 0 ? 1 : dayRaw) : idx + 1;
    return {
      day,
      label: str(pick(r, ['label', 'day_label']), `Day ${day}`),
      policy_version: str(pick(r, ['policy_version', 'version']), `v${idx + 1}`),
      mature_observations: num(pick(r, ['mature_observations', 'observations', 'n']), 0),
      share_300: s3,
      share_600: s6,
      share_1000: s10,
      net_contribution_cents: optNum(
        pick(r, ['bandit_net_contribution_cents', 'net_contribution_cents', 'net_contrib_cents'])
      ),
    };
  });

  // Overview KPIs
  const mature_offers = num(pick(ov, ['mature_offers', 'mature_7d_offers', 'mature_count']), 0);
  const total_offers = num(pick(ov, ['total_offers', 'offers_total', 'offers']), mature_offers);
  const immature_offers = num(
    pick(ov, ['immature_offers', 'pending_offers']),
    Math.max(0, total_offers - mature_offers)
  );
  const orders_7d = num(pick(ov, ['orders_7d', 'mature_orders_7d', 'mature_orders', 'orders']), 0);
  const convFallback = mature_offers > 0 ? orders_7d / mature_offers : 0;
  const conversion_rate_7d = rateVal(
    pick(ov, ['conv_rate_7d', 'conversion_rate_7d', 'rate_7d', 'conversion_rate']),
    convFallback
  );
  const [wilsonLo, wilsonHi] = wilson95Bounds(orders_7d, mature_offers);
  const ciObj = asRec(pick(ov, ['conversion_ci', 'ci', 'wilson']));
  const ci_low = rateVal(pick(ov, ['ci_low', 'rate_ci_low']) ?? ciObj.low, wilsonLo);
  const ci_high = rateVal(pick(ov, ['ci_high', 'rate_ci_high']) ?? ciObj.high, wilsonHi);

  const bandit_lift_cents = num(
    pick(ov, ['bandit_lift_cents', 'bandit_lift_per_claimant_cents', 'lift_vs_random_cents']),
    arm_comparison[0]?.lift_cents ?? 0
  );
  const randomBaselineNet =
    arm_comparison.find((a) => a.arm === 'random_holdout')?.net_contribution_per_claimant_cents ?? 0;
  const computedLiftPct =
    randomBaselineNet > 0 ? (bandit_lift_cents / randomBaselineNet) * 100 : null;
  const latestPolicyVersion =
    policy_evolution.length > 0 ? policy_evolution[policy_evolution.length - 1].policy_version : 'v1';

  const overview: OverviewKpis = {
    total_visits: num(pick(ov, ['total_visits', 'visits']), 0),
    total_offers,
    mature_offers,
    immature_offers,
    orders_7d,
    conversion_rate_7d,
    ci_low,
    ci_high,
    net_contribution_per_claimant_cents: num(
      pick(ov, [
        'net_contribution_per_claimant_cents',
        'net_contrib_per_claimant_cents',
        'net_contribution_cents',
        'avg_net_contribution_cents',
      ]),
      0
    ),
    bandit_lift_cents,
    bandit_lift_pct: optNum(pick(ov, ['bandit_lift_pct', 'lift_vs_random_pct'])) ?? computedLiftPct,
    policy_version: str(
      pick(ov, ['policy_version', 'active_policy_version']) ?? banditRoot.policy_version,
      latestPolicyVersion
    ),
    window_label: str(pick(ov, ['window_label', 'date_range', 'cohort_window']), 'Last 30 days · 7-day maturity'),
  };

  // Intent Leaderboard
  const rawIntent = asArr(
    pick(root, ['intent_leaderboard', 'deconfounded_intent', 'answer_signals', 'signals', 'answers_intent'])
  );
  const intent_rows: IntentRow[] = rawIntent.map((item, idx) => {
    const r = asRec(item);
    const qKey = str(pick(r, ['question_key', 'question_id', 'key']), `q_${idx}`);
    const step = num(pick(r, ['step_index', 'step']), QUESTION_META[qKey]?.step ?? 0);
    const branch = str(pick(r, ['branch_key', 'branch']), QUESTION_META[qKey]?.branch ?? 'core');
    const naive = rateVal(pick(r, ['naive_rate', 'naive_conv_rate', 'naive_7d_rate', 'naive_conversion']), 0);
    const deconf = rateVal(
      pick(r, ['deconfounded_rate', 'de_confounded_rate', 'stratified_rate', 'adjusted_rate', 'true_rate']),
      0
    );
    const liftRaw = optNum(pick(r, ['lift_pp', 'intent_lift_pp', 'delta_pp', 'lift']));
    const lift_pp =
      liftRaw !== null
        ? Math.abs(liftRaw) <= 1 && pick(r, ['lift_pp', 'intent_lift_pp', 'delta_pp']) === undefined
          ? liftRaw * 100
          : liftRaw
        : (deconf - conversion_rate_7d) * 100;

    const ciLowPpRaw = optNum(pick(r, ['ci_low_pp', 'lift_ci_low_pp']));
    const ciHighPpRaw = optNum(pick(r, ['ci_high_pp', 'lift_ci_high_pp']));
    const ci_low_pp = ciLowPpRaw !== null ? ciLowPpRaw : lift_pp - 4.0;
    const ci_high_pp = ciHighPpRaw !== null ? ciHighPpRaw : lift_pp + 4.0;

    const p_value = optNum(pick(r, ['p_value', 'p', 'raw_p_value']));
    const fdr_q_value = optNum(pick(r, ['fdr_q_value', 'q_value', 'bh_q_value']));
    const fdrSigRaw = pick(r, ['fdr_significant', 'is_fdr_significant', 'bh_significant']);
    const fdr_significant =
      fdrSigRaw !== undefined
        ? bool(fdrSigRaw)
        : fdr_q_value !== null && fdr_q_value < 0.05;

    const diffPp = (naive - deconf) * 100;
    const misleadingFlag = pick(r, ['naive_misleading', 'is_misleading', 'confounded', 'divergent']);
    const naive_misleading =
      misleadingFlag !== undefined ? bool(misleadingFlag) : Math.abs(diffPp) >= 2.5;
    const bias_note = str(
      pick(r, ['misleading_reason', 'bias_note', 'divergence_note']),
      naive_misleading
        ? `${diffPp >= 0 ? '+' : ''}${diffPp.toFixed(1)}pp discount bias`
        : 'Aligned with holdout'
    );

    const matureRandomN = num(pick(r, ['mature_random_n', 'holdout_n']), 0);
    const allN = num(pick(r, ['sample_n', 'total_n', 'all_n', 'n']), matureRandomN);
    const shortTag = str(pick(r, ['short_tag', 'answer_label', 'label']), `Option ${idx + 1}`);
    const fullLabel = str(pick(r, ['answer_label', 'short_tag', 'label']), shortTag);

    return {
      id: `${qKey}_${num(pick(r, ['answer_index', 'option_index']), idx)}`,
      step_index: step,
      question_key: qKey,
      question_label: questionDisplay(qKey, step, branch),
      branch_key: branch,
      answer_index: num(pick(r, ['answer_index', 'option_index']), idx),
      short_tag: shortTag,
      answer_label: fullLabel,
      naive_rate: naive,
      deconfounded_rate: deconf,
      lift_pp,
      ci_low_pp,
      ci_high_pp,
      p_value,
      fdr_q_value,
      fdr_significant,
      sample_n: matureRandomN > 0 ? matureRandomN : allN,
      total_n: allN,
      naive_misleading,
      bias_note,
    };
  });

  // Price Elasticity
  const rawElasticity = asArr(
    pick(banditRoot, ['price_tiers', 'price_elasticity', 'elasticity', 'tiers']) ??
      pick(root, ['price_tiers', 'price_elasticity', 'elasticity'])
  );
  const price_elasticity: PriceElasticityRow[] = rawElasticity.map((item) => {
    const r = asRec(item);
    const discount_cents = num(pick(r, ['discount_cents', 'discount']), 300);
    const final_price_cents = num(pick(r, ['final_price_cents', 'price_cents']), 2500 - discount_cents);
    const unit_margin_cents = num(
      pick(r, ['margin_per_order_cents', 'unit_margin_cents', 'margin_cents']),
      final_price_cents - 1100
    );
    const offers = num(pick(r, ['random_mature_offers', 'offers', 'mature_offers', 'n']), 0);
    const orders_7d = num(pick(r, ['random_orders_7d', 'orders_7d', 'orders', 'k']), 0);
    const rate_7d = rateVal(
      pick(r, ['deconfounded_conv_rate', 'rate_7d', 'conversion_rate', 'rate']),
      offers > 0 ? orders_7d / offers : 0
    );
    const ci = asRec(pick(r, ['ci', 'wilson']));
    return {
      discount_cents,
      final_price_cents,
      unit_margin_cents,
      offers,
      orders_7d,
      rate_7d,
      ci_low: rateVal(pick(r, ['ci_low', 'low']) ?? ci.low, Math.max(0, rate_7d - 0.03)),
      ci_high: rateVal(pick(r, ['ci_high', 'high']) ?? ci.high, Math.min(1, rate_7d + 0.03)),
      net_contribution_per_claimant_cents: num(
        pick(r, [
          'expected_net_contribution_cents',
          'net_contribution_per_claimant_cents',
          'net_contribution_cents',
          'expected_profit_cents',
        ]),
        rate_7d * unit_margin_cents
      ),
    };
  });

  // Segment Uplift Matrix
  const rawSegments = asArr(
    pick(banditRoot, ['elasticity_segments', 'segment_uplift', 'uplift_matrix', 'segments']) ??
      pick(root, ['elasticity_segments', 'segment_uplift', 'uplift_matrix', 'segments'])
  );
  const segment_uplift: SegmentUpliftRow[] = rawSegments.map((item, idx) => {
    const r = asRec(item);
    const ratesMap = asRec(pick(r, ['rates_by_discount', 'tier_rates', 'conversion_by_tier']));
    const r300 = rateVal(
      pick(r, ['conv_300', 'rate_300', 'rate_3']) ?? ratesMap['300'] ?? ratesMap['3'],
      0
    );
    const r600 = rateVal(
      pick(r, ['conv_600', 'rate_600', 'rate_6']) ?? ratesMap['600'] ?? ratesMap['6'],
      0
    );
    const r1000 = rateVal(
      pick(r, ['conv_1000', 'rate_1000', 'rate_10']) ?? ratesMap['1000'] ?? ratesMap['10'],
      0
    );
    const upliftRaw = optNum(pick(r, ['uplift_pp', 'uplift_10_vs_3_pp', 'uplift']));
    const uplift_pp =
      upliftRaw !== null
        ? Math.abs(upliftRaw) <= 1 && pick(r, ['uplift_pp', 'uplift_10_vs_3_pp']) === undefined
          ? upliftRaw * 100
          : upliftRaw
        : (r1000 - r300) * 100;
    const sampleN =
      num(pick(r, ['mature_random_offers']), 0) + num(pick(r, ['mature_bandit_offers']), 0) ||
      num(pick(r, ['sample_n', 'n', 'total_observations', 'offers']), 0);
    return {
      segment_key: str(pick(r, ['segment', 'segment_key', 'key']), `seg_${idx}`),
      label: str(pick(r, ['segment_label', 'label', 'display_name', 'name']), `Segment ${idx + 1}`),
      archetype: str(pick(r, ['archetype', 'quadrant', 'category']), 'Persuadables'),
      description: str(pick(r, ['description', 'context']), ''),
      sample_n: sampleN,
      rate_300: r300,
      rate_600: r600,
      rate_1000: r1000,
      uplift_pp,
      recommended_discount_cents: num(
        pick(r, ['recommended_discount_cents', 'winning_discount_cents', 'optimal_discount_cents']),
        600
      ),
      net_contribution_cents: num(
        pick(r, ['bandit_lift_vs_random_cents', 'net_contribution_cents', 'expected_profit_cents']),
        0
      ),
    };
  });

  // Counterfactual Off-Policy Evaluation (IPS / SNIPS / Doubly Robust DR)
  const opeRawVal =
    pick(banditRoot, ['off_policy_eval', 'ope', 'counterfactual_eval']) ??
    pick(root, ['off_policy_eval']);
  let off_policy_eval: OffPolicyEvalData | null = null;
  if (opeRawVal && typeof opeRawVal === 'object' && !Array.isArray(opeRawVal)) {
    const opeObj = asRec(opeRawVal);
    const rawPolicies = asArr(pick(opeObj, ['policies', 'estimates', 'rows']));
    const policies: OffPolicyPolicyRow[] = rawPolicies.map((item, idx) => {
      const r = asRec(item);
      return {
        policy_key: str(pick(r, ['policy_key', 'key', 'id']), `policy_${idx}`),
        label: str(pick(r, ['label', 'name']), `Policy ${idx + 1}`),
        discount_cents: optNum(pick(r, ['discount_cents', 'discount'])),
        ips_ev_cents: num(pick(r, ['ips_ev_cents', 'ips_cents']), 0),
        ips_ci_low_cents: num(pick(r, ['ips_ci_low_cents', 'ips_low_cents']), 0),
        ips_ci_high_cents: num(pick(r, ['ips_ci_high_cents', 'ips_high_cents']), 0),
        snips_ev_cents: num(pick(r, ['snips_ev_cents', 'snips_cents']), 0),
        snips_ci_low_cents: num(pick(r, ['snips_ci_low_cents', 'snips_low_cents']), 0),
        snips_ci_high_cents: num(pick(r, ['snips_ci_high_cents', 'snips_high_cents']), 0),
        dr_ev_cents: optNum(pick(r, ['dr_ev_cents', 'dr_cents', 'doubly_robust_ev_cents'])),
        dr_ci_low_cents: optNum(pick(r, ['dr_ci_low_cents', 'dr_low_cents'])),
        dr_ci_high_cents: optNum(pick(r, ['dr_ci_high_cents', 'dr_high_cents'])),
        effective_sample_size: num(pick(r, ['effective_sample_size', 'ess', 'kish_ess']), 0),
        matched_observations: num(pick(r, ['matched_observations', 'matched', 'n']), 0),
        lift_vs_best_static_cents: num(pick(r, ['lift_vs_best_static_cents', 'lift_cents']), 0),
      };
    });
    if (policies.length > 0 || optNum(opeObj.mature_observations) !== null) {
      off_policy_eval = {
        mature_observations: num(pick(opeObj, ['mature_observations', 'n']), 0),
        estimator_note: str(
          pick(opeObj, ['estimator_note', 'note']),
          'Exact logged conditional 1/p IPS, Swaminathan-Joachims SNIPS, and Doubly Robust (DR) with 95% intervals.'
        ),
        best_static_policy_key: str(pick(opeObj, ['best_static_policy_key', 'best_static']), ''),
        best_static_snips_cents: num(pick(opeObj, ['best_static_snips_cents']), 0),
        policies,
      };
    }
  }

  // Funnel Stages
  const rawStages = asArr(
    pick(funnelRoot, ['stages', 'waterfall']) ?? pick(root, ['funnel_stages', 'stages', 'funnel'])
  );
  const firstCount = rawStages.length > 0 ? Math.max(1, num(asRec(rawStages[0]).count, 1)) : 1;
  const funnel_stages: FunnelStage[] = rawStages.map((item, idx) => {
    const r = asRec(item);
    const count = num(pick(r, ['count', 'value', 'n']), 0);
    const prevCount = idx > 0 ? Math.max(1, num(asRec(rawStages[idx - 1]).count, 1)) : Math.max(1, count);
    const pctRaw = optNum(pick(r, ['pct_of_visits', 'cumulative_rate', 'pct']));
    const stepRaw = optNum(pick(r, ['step_conversion_pct', 'step_rate', 'conversion_from_prev', 'step_conversion']));
    return {
      key: str(pick(r, ['stage_key', 'key', 'stage', 'id']), `stage_${idx}`),
      label: str(pick(r, ['label', 'name']), `Stage ${idx + 1}`),
      count,
      pct_of_visits: pctRaw !== null ? Math.min(1, Math.max(0, pctRaw / 100)) : count / firstCount,
      step_rate: stepRaw !== null ? Math.min(1, Math.max(0, stepRaw / 100)) : (idx === 0 ? 1 : count / prevCount),
    };
  });

  // Question-by-Question & Branch Drop-Off
  const rawDropoff = asArr(
    pick(funnelRoot, ['steps', 'question_dropoff', 'dropoff', 'questions']) ??
      pick(root, ['question_dropoff', 'dropoff', 'dropoffs'])
  );
  const question_dropoff: DropoffRow[] = rawDropoff.map((item, idx) => {
    const r = asRec(item);
    const qKey = str(pick(r, ['question_key', 'key']), `q_${idx}`);
    const step = num(pick(r, ['step_index', 'step']), QUESTION_META[qKey]?.step ?? idx);
    const branch = str(pick(r, ['branch_key', 'branch']), QUESTION_META[qKey]?.branch ?? 'core');
    const shown = num(pick(r, ['shown', 'exposed']), 0);
    const answered = num(pick(r, ['answered', 'completed']), 0);
    const bypassed = num(pick(r, ['bypassed', 'bypassed_by_branch']), 0);
    const pending = num(pick(r, ['pending', 'pending_recent', 'pending_30m', 'in_progress']), 0);
    const dropped = num(pick(r, ['dropped', 'abandoned']), Math.max(0, shown - answered - pending));
    const denom = Math.max(0, shown - pending);
    const dropRate = rateVal(
      pick(r, ['dropoff_rate', 'drop_rate', 'abandon_rate']),
      denom > 0 ? dropped / denom : 0
    );
    return {
      step_index: step,
      question_key: qKey,
      question_label: str(pick(r, ['title', 'question_label', 'label']), questionDisplay(qKey, step, branch)),
      branch_key: branch,
      shown,
      answered,
      bypassed_by_branch: bypassed,
      pending_recent: pending,
      dropped,
      dropoff_rate: dropRate,
      median_time_ms: optNum(pick(r, ['median_latency_ms', 'median_time_ms', 'median_ms'])),
    };
  });

  // Ad Links & Attribution
  const rawAds = asArr(pick(root, ['ad_attribution', 'ad_links', 'attribution', 'ads', 'campaigns']));
  const ad_links: AdLinkRow[] = rawAds.map((item, idx) => {
    const r = asRec(item);
    const utm_source = str(pick(r, ['source', 'utm_source']), 'direct');
    const utm_medium = str(pick(r, ['utm_medium', 'medium']), '');
    const utm_campaign = str(pick(r, ['campaign', 'utm_campaign']), '(none)');
    const utm_content = str(pick(r, ['utm_content', 'content']), '');
    const ad_id = str(pick(r, ['ad_id', 'ad', 'creative']), '—');
    const visits = num(pick(r, ['visits', 'sessions']), 0);
    const quizCompleted = num(pick(r, ['quiz_completed']), 0);
    const offersN = num(pick(r, ['offers', 'email_claims']), 0);
    const quizFallback = visits > 0 ? quizCompleted / visits : 0;
    const emailFallback = visits > 0 ? offersN / visits : 0;

    return {
      key: `${utm_source}|${utm_campaign}|${ad_id}|${idx}`,
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      ad_id,
      visits,
      quiz_rate: rateVal(pick(r, ['quiz_rate', 'quiz_completion_rate', 'quiz_pct']), quizFallback),
      email_rate: rateVal(pick(r, ['email_rate', 'email_claim_rate', 'email_pct']), emailFallback),
      orders: num(pick(r, ['orders', 'orders_7d']), 0),
      avg_discount_cents: num(pick(r, ['avg_discount_cents', 'mean_discount_cents']), 0),
      net_rev_per_visitor_cents: num(
        pick(r, ['net_rev_per_visitor_cents', 'net_revenue_per_visitor_cents', 'rev_per_visitor_cents']),
        0
      ),
      intent_index: num(pick(r, ['intent_index', 'quality_index']), 100),
      simulated_advisor_bookings: optNum(
        pick(r, ['simulated_advisor_calls', 'simulated_advisor_bookings', 'sim_advisor_bookings', 'advisor_bookings'])
      ),
      simulated_system_orders: optNum(
        pick(r, ['simulated_system_orders', 'sim_system_orders', 'system_orders'])
      ),
    };
  });

  // Today's Hot Leads
  const rawLeads = asArr(pick(root, ['hot_leads', 'todays_hot_leads', 'leads']));
  const hot_leads: HotLeadRow[] = rawLeads.map((item) => {
    const r = asRec(item);
    const rawReasons = asArr(pick(r, ['reasons', 'reason_chips', 'factors', 'explanations']));
    const reasons: LeadReason[] = rawReasons.map((chip) => {
      if (typeof chip === 'string') {
        const match = chip.match(/^([+-]?\d+(?:\.\d+)?)%/);
        return { label: chip, delta_pct: match ? Number(match[1]) : 0 };
      }
      const c = asRec(chip);
      const deltaRaw = num(pick(c, ['delta_pp', 'delta_pct', 'contribution_pct', 'weight_pct', 'delta']), 0);
      const delta_pct =
        Math.abs(deltaRaw) <= 1 && pick(c, ['delta_pp', 'delta_pct', 'contribution_pct']) === undefined
          ? deltaRaw * 100
          : deltaRaw;
      const baseLabel = str(pick(c, ['label', 'reason', 'text']), 'Signal');
      const hasPrefix = /^[+-]\d/.test(baseLabel);
      return {
        label: hasPrefix
          ? baseLabel
          : `${delta_pct >= 0 ? '+' : ''}${Math.round(delta_pct)}% ${baseLabel}`,
        delta_pct,
      };
    });

    const isSynth = pick(r, ['is_synthetic', 'synthetic']);
    const remStatus = str(pick(r, ['reminder_status', 'email_status']), 'eligible');
    const remLower = remStatus.toLowerCase();
    const unsubFlag = pick(r, ['unsubscribed', 'is_unsubscribed']);
    const unsubscribed = unsubFlag !== undefined ? bool(unsubFlag) : remLower.includes('unsub');
    const optInFlag = pick(r, ['reminder_opt_in', 'opted_in']);
    const reminder_opt_in =
      optInFlag !== undefined
        ? bool(optInFlag)
        : !unsubscribed &&
          !remLower.includes('no_opt') &&
          !remLower.includes('not_opted') &&
          !remLower.includes('opt_out') &&
          remLower !== 'none';

    return {
      email: str(pick(r, ['email', 'email_normalized']), 'unknown@example.com'),
      is_synthetic: isSynth !== undefined ? bool(isSynth) : scope === 'synthetic',
      buy_probability: rateVal(pick(r, ['buy_probability', 'calibrated_probability', 'probability', 'score']), 0),
      expected_ltv_cents: optNum(pick(r, ['expected_ltv_cents', 'expected_value_cents', 'ev_cents'])),
      reasons,
      offer_code: str(pick(r, ['offer_code', 'code']), '—'),
      discount_cents: num(pick(r, ['discount_cents', 'discount']), 0),
      arm: str(pick(r, ['arm']), 'bandit'),
      source_label: str(pick(r, ['source_label', 'utm_source', 'source']), 'direct'),
      reminder_opt_in,
      reminder_status: remStatus,
      unsubscribed,
      issued_at: normalizeTimestamp(pick(r, ['offered_at', 'issued_at', 'created_at'])),
    };
  });

  return {
    scope,
    overview,
    srm_arm,
    srm_price,
    intent_rows,
    arm_comparison,
    price_elasticity,
    segment_uplift,
    off_policy_eval,
    policy_evolution,
    funnel_stages,
    question_dropoff,
    ad_links,
    hot_leads,
  };
}

function normalizeVisitorsList(raw: unknown, scope: Scope): VisitorListItem[] {
  const arr = Array.isArray(raw)
    ? raw
    : asArr(pick(asRec(raw), ['matches', 'visitors', 'items', 'rows', 'results']));
  return arr.map((item) => {
    const r = asRec(item);
    const isSynth = pick(r, ['is_synthetic', 'synthetic']);
    return {
      email: str(pick(r, ['email', 'email_normalized']), ''),
      visitor_id: str(pick(r, ['visitor_id', 'person_id', 'id']), ''),
      is_synthetic: isSynth !== undefined ? bool(isSynth) : scope === 'synthetic',
      utm_source: str(pick(r, ['utm_source', 'source']), 'direct'),
      utm_campaign: str(pick(r, ['utm_campaign', 'campaign']), ''),
      branch_key: str(pick(r, ['branch_key', 'branch']), ''),
      offer_code: str(pick(r, ['offer_code', 'code']), ''),
      discount_cents: optNum(pick(r, ['discount_cents', 'discount'])),
      purchased: bool(pick(r, ['purchased', 'has_order', 'redeemed']), false),
      last_active_at: normalizeTimestamp(pick(r, ['offered_at', 'last_active_at', 'issued_at', 'created_at', 'first_seen_at'])),
    };
  });
}

function normalizeVisitorDetail(
  raw: unknown,
  scope: Scope,
  quizSchema: QuizSchemaResponse | null
): VisitorDetail {
  const root = asRec(raw);
  const person = asRec(pick(root, ['person', 'visitor']) ?? root);
  const attr = asRec(pick(root, ['attribution', 'visitor']) ?? root);
  const offerRaw = pick(root, ['offer']);
  const orderRaw = pick(root, ['order', 'receipt']);
  const briefRaw = pick(root, ['ai_result', 'sleep_brief', 'brief']);

  const offerRec = offerRaw ? asRec(offerRaw) : null;
  const orderRec = orderRaw ? asRec(orderRaw) : null;
  const briefRec = briefRaw ? asRec(briefRaw) : null;

  const rawAnswersVal = pick(root, ['answers', 'quiz_answers', 'responses']);
  const rawAnswers = Array.isArray(rawAnswersVal) ? rawAnswersVal : [];
  const rawAnswersObj =
    !Array.isArray(rawAnswersVal) && rawAnswersVal && typeof rawAnswersVal === 'object'
      ? asRec(rawAnswersVal)
      : null;
  const branchVal = str(pick(root, ['branch_key', 'branch']) ?? asRec(root.attempt).branch_key, '');
  const resolvedBranch =
    branchVal || branchFromQ1Answer(rawAnswersObj ? optNum(rawAnswersObj['0']) : null);

  const answers: VisitorAnswer[] =
    rawAnswers.length > 0
      ? rawAnswers.map((item, idx) => {
          const r = asRec(item);
          const qKey = str(pick(r, ['question_key', 'key']), `q_${idx}`);
          const step = num(pick(r, ['step_index', 'step']), idx);
          const optIdx = optNum(pick(r, ['answer_index', 'option_index']));
          const schemaQ = lookupSchemaQuestion(quizSchema, step, resolvedBranch);
          const schemaOpt =
            schemaQ && optIdx !== null
              ? (schemaQ.options.find((o) => o.index === optIdx) ?? schemaQ.options[optIdx])
              : undefined;
          return {
            step_index: step,
            question_key: qKey,
            question_label: str(
              pick(r, ['question_label', 'title', 'question']),
              schemaQ?.title ?? questionDisplay(qKey, step, resolvedBranch)
            ),
            answer_index: optIdx,
            answer_label: str(
              pick(r, ['answer_label', 'label', 'short_tag', 'answer']),
              schemaOpt?.label ?? (optIdx !== null ? `Option ${optIdx + 1}` : '—')
            ),
            latency_ms: optNum(pick(r, ['latency_ms', 'duration_ms'])),
          };
        })
      : rawAnswersObj
        ? Object.entries(rawAnswersObj)
            .map(([k, v]) => {
              const parsedStep = Number(k);
              const step = Number.isFinite(parsedStep) ? parsedStep : 0;
              const optIdx = optNum(v);
              const schemaQ = lookupSchemaQuestion(quizSchema, step, resolvedBranch);
              const schemaOpt =
                schemaQ && optIdx !== null
                  ? (schemaQ.options.find((o) => o.index === optIdx) ?? schemaQ.options[optIdx])
                  : undefined;
              const fallbackKey =
                step === 0
                  ? 'q1_disruption'
                  : step === 1
                    ? `q2_${resolvedBranch}`
                    : ['q3_partner', 'q4_frequency', 'q5_tried', 'q6_barrier', 'q7_readiness'][
                        step - 2
                      ] || `q_${step}`;
              const qKey = schemaQ?.key ?? fallbackKey;
              return {
                step_index: step,
                question_key: qKey,
                question_label: schemaQ?.title ?? questionDisplay(qKey, step, resolvedBranch),
                answer_index: optIdx,
                answer_label:
                  schemaOpt?.label ?? (optIdx !== null ? `Option ${optIdx + 1}` : str(v, '—')),
                latency_ms: null,
              };
            })
            .sort((a, b) => a.step_index - b.step_index)
        : [];

  const rawEmails = asArr(pick(root, ['email_jobs', 'emails', 'outbox']));
  const email_jobs: VisitorEmailJob[] = rawEmails.map((item) => {
    const r = asRec(item);
    return {
      job_type: str(pick(r, ['job_type', 'type']), 'welcome_code'),
      status: str(pick(r, ['status']), 'queued'),
      provider_message_id: str(pick(r, ['provider_message_id', 'message_id']), ''),
      sent_at: normalizeTimestamp(r.sent_at),
      delivered_at: normalizeTimestamp(r.delivered_at),
      opened_at: normalizeTimestamp(r.opened_at),
      clicked_at: normalizeTimestamp(r.clicked_at),
      last_error: str(r.last_error, ''),
    };
  });

  const rawEvents = asArr(pick(root, ['events', 'timeline']));
  const events: VisitorEvent[] = rawEvents.map((item, idx) => {
    const r = asRec(item);
    const detailVal = pick(r, ['detail_json', 'detail', 'payload', 'meta']);
    let detailStr = '';
    if (typeof detailVal === 'string') {
      detailStr = detailVal;
    } else if (detailVal !== undefined && detailVal !== null) {
      try {
        detailStr = JSON.stringify(detailVal);
      } catch {
        detailStr = '';
      }
    }
    return {
      id: (r.id as number | string | undefined) ?? idx,
      event_type: str(pick(r, ['event_type', 'type', 'name']), 'event'),
      occurred_at: normalizeTimestamp(pick(r, ['occurred_at', 'timestamp', 'created_at'])),
      detail: detailStr,
    };
  });

  const isSynth = pick(person, ['is_synthetic', 'synthetic']) ?? pick(root, ['is_synthetic']);

  return {
    email: str(pick(person, ['email', 'email_normalized']) ?? root.email, ''),
    visitor_id: str(pick(person, ['visitor_id', 'first_visitor_id']) ?? root.visitor_id, '—'),
    person_id: str(pick(person, ['person_id', 'id']) ?? root.person_id, '—'),
    is_synthetic: isSynth !== undefined ? bool(isSynth) : scope === 'synthetic',
    first_seen_at: normalizeTimestamp(pick(person, ['first_seen_at', 'created_at']) ?? root.first_seen_at),
    reminder_opt_in: bool(pick(person, ['reminder_opt_in']) ?? root.reminder_opt_in, false),
    unsubscribed_at: normalizeTimestamp(pick(person, ['unsubscribed_at']) ?? root.unsubscribed_at),
    attribution: {
      utm_source: str(pick(attr, ['utm_source', 'source']), 'direct'),
      utm_medium: str(pick(attr, ['utm_medium', 'medium']), '—'),
      utm_campaign: str(pick(attr, ['utm_campaign', 'campaign']), '—'),
      utm_content: str(pick(attr, ['utm_content', 'content']), '—'),
      ad_id: str(pick(attr, ['ad_id']), '—'),
      referrer: str(pick(attr, ['referrer']), '—'),
    },
    branch_key: str(pick(root, ['branch_key', 'branch']) ?? asRec(root.attempt).branch_key, '—'),
    answers,
    brief: briefRec && Object.keys(briefRec).length > 0
      ? {
          headline: str(briefRec.headline, 'Personalized Thermal Sleep Brief'),
          pattern_summary: str(briefRec.pattern_summary, ''),
          physiology_insight: str(briefRec.physiology_insight, ''),
          patch_value: str(briefRec.patch_value, ''),
          tonight_experiment: str(briefRec.tonight_experiment, ''),
          advisor_question: str(briefRec.advisor_question, ''),
          curve_profile: str(briefRec.curve_profile, ''),
          result_source: str(briefRec.result_source, 'rules_fallback'),
          model_id: str(briefRec.model_id, ''),
        }
      : null,
    offer: offerRec && Object.keys(offerRec).length > 0
      ? {
          code: str(offerRec.code, '—'),
          discount_cents: num(offerRec.discount_cents, 0),
          list_price_cents: num(offerRec.list_price_cents, 2500),
          final_price_cents: num(
            offerRec.final_price_cents,
            num(offerRec.list_price_cents, 2500) - num(offerRec.discount_cents, 0)
          ),
          arm: str(offerRec.arm, '—'),
          policy_version: str(offerRec.policy_version, '—'),
          propensity_score: num(offerRec.propensity_score, 0),
          is_exploration: bool(offerRec.is_exploration, false),
          retake_count: num(offerRec.retake_count, 0),
          issued_at: normalizeTimestamp(offerRec.issued_at),
        }
      : null,
    order: orderRec && Object.keys(orderRec).length > 0
      ? {
          order_id: str(pick(orderRec, ['order_id', 'id']), '—'),
          gross_cents: num(orderRec.gross_cents, 2500),
          discount_cents: num(orderRec.discount_cents, 0),
          net_cents: num(orderRec.net_cents, 0),
          payment_mode: str(orderRec.payment_mode, 'test_builtin'),
          payment_ref: str(orderRec.payment_ref, '—'),
          purchased_at: normalizeTimestamp(orderRec.purchased_at),
        }
      : null,
    email_jobs,
    events,
  };
}

// ============================================================================
// Formatting Helpers
// ============================================================================

function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtPct(rate: number, digits = 1): string {
  return `${(rate * 100).toFixed(digits)}%`;
}

function fmtSignedPp(pp: number): string {
  return `${pp > 0 ? '+' : ''}${pp.toFixed(1)} pp`;
}

function fmtCents(cents: number, signed = false): string {
  const abs = Math.abs(cents) / 100;
  const prefix = cents < 0 ? '-$' : signed && cents > 0 ? '+$' : '$';
  return `${prefix}${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDollarsWhole(cents: number): string {
  const val = cents / 100;
  return Number.isInteger(val) ? `$${val}` : `$${val.toFixed(2)}`;
}

function fmtDuration(ms: number | null): string {
  if (ms === null || ms <= 0) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function fmtDateTime(ms: number | null): string {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

function fmtPValue(p: number): string {
  if (p < 0.001) return '<0.001';
  return p.toFixed(3);
}

// ============================================================================
// Sub-Components
// ============================================================================

function ScopeBadge({ scope }: { scope: Scope }) {
  if (scope === 'synthetic') {
    return <span className="tm-badge tm-badge-fake">SYNTHETIC · LABELLED FAKE</span>;
  }
  return <span className="tm-badge tm-badge-real">LIVE · REAL TRAFFIC</span>;
}

// ============================================================================
// Main Component
// ============================================================================

export function TeamPage() {
  const [searchParams] = useSearchParams();
  const emailParam = searchParams.get('email')?.trim() || '';

  const [scope, setScope] = useState<Scope>(() => (emailParam ? 'real' : 'synthetic'));
  const [activeTab, setActiveTab] = useState<TabId>(() => (emailParam ? 'xray' : 'overview'));

  const [report, setReport] = useState<NormalizedReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);

  // Quiz Schema for decoding Visitor X-Ray answer maps into real labels
  const [quizSchema, setQuizSchema] = useState<QuizSchemaResponse | null>(null);
  const quizSchemaRef = useRef<QuizSchemaResponse | null>(null);

  // SRM Popover
  const [srmOpen, setSrmOpen] = useState<boolean>(false);
  const srmRef = useRef<HTMLDivElement | null>(null);

  // Tab 1 Filters
  const [questionFilter, setQuestionFilter] = useState<string>('all');
  const [onlyMisleading, setOnlyMisleading] = useState<boolean>(false);
  const [intentSort, setIntentSort] = useState<'lift' | 'deconf' | 'n'>('lift');

  // Tab 2 Simulate Step
  const [simulating, setSimulating] = useState<boolean>(false);
  const [actionToast, setActionToast] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  // Tab 4 Ad Link Sorting
  const [adSortKey, setAdSortKey] = useState<keyof AdLinkRow>('net_rev_per_visitor_cents');
  const [adSortDir, setAdSortDir] = useState<'asc' | 'desc'>('desc');

  // Tab 5 Hot Leads Reminder State
  const [sendingEmail, setSendingEmail] = useState<string | null>(null);
  const [sentEmails, setSentEmails] = useState<Record<string, string>>({});

  // Tab 6 Visitor X-Ray State
  const [searchQuery, setSearchQuery] = useState<string>(() => emailParam);
  const [visitors, setVisitors] = useState<VisitorListItem[]>([]);
  const [visitorsLoading, setVisitorsLoading] = useState<boolean>(false);
  const [selectedEmail, setSelectedEmail] = useState<string | null>(() => emailParam || null);
  const [visitorDetail, setVisitorDetail] = useState<VisitorDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const prevScopeRef = useRef<Scope>(scope);
  const lastSyncedEmailParamRef = useRef<string>(emailParam);

  // Fetch /api/quiz/schema once so Visitor X-Ray shows real question titles & option labels
  useEffect(() => {
    let cancelled = false;
    fetch('/api/quiz/schema')
      .then((res) => (res.ok ? (res.json() as Promise<QuizSchemaResponse>) : null))
      .then((data) => {
        if (!cancelled && data) {
          quizSchemaRef.current = data;
          setQuizSchema(data);
        }
      })
      .catch(() => {
        // Safe fallback to QUESTION_META / Option N labels if schema endpoint is unavailable
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Support deep-link navigation to /team?email=<addr> without locking the scope toggle afterwards
  useEffect(() => {
    if (emailParam && emailParam !== lastSyncedEmailParamRef.current) {
      lastSyncedEmailParamRef.current = emailParam;
      prevScopeRef.current = 'real';
      setScope('real');
      setActiveTab('xray');
      setSearchQuery(emailParam);
      setSelectedEmail(emailParam);
    }
  }, [emailParam]);

  // Close SRM popover on outside click
  useEffect(() => {
    if (!srmOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (srmRef.current && !srmRef.current.contains(e.target as Node)) {
        setSrmOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [srmOpen]);

  // Team Key Auth State (enforced whenever backend TEAM_KEY secret is configured)
  const [teamKey, setTeamKey] = useState<string>(() => sessionStorage.getItem('orient_team_key') || '');
  const [teamKeyDraft, setTeamKeyDraft] = useState<string>('');
  const [authRequired, setAuthRequired] = useState<boolean>(false);

  const teamHeaders = useCallback(
    (extra?: Record<string, string>): Record<string, string> => {
      const headers: Record<string, string> = { ...(extra ?? {}) };
      if (teamKey.trim()) {
        headers['Authorization'] = `Bearer ${teamKey.trim()}`;
      }
      return headers;
    },
    [teamKey]
  );

  // Fetch Main Report
  const fetchReport = useCallback(async (targetScope: Scope) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/team/report?scope=${targetScope}`, {
        cache: 'no-store',
        headers: teamHeaders(),
      });
      if (res.status === 401) {
        setAuthRequired(true);
        setLoading(false);
        return;
      }
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `Report failed with HTTP ${res.status}`);
      }
      setAuthRequired(false);
      const json: unknown = await res.json();
      setReport(normalizeReport(json, targetScope));
      setLastUpdated(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load /team report.');
    } finally {
      setLoading(false);
    }
  }, [teamHeaders]);

  useEffect(() => {
    if (prevScopeRef.current !== scope) {
      prevScopeRef.current = scope;
      setActionToast(null);
      setSelectedEmail(null);
      setVisitorDetail(null);
    }
    void fetchReport(scope);
  }, [scope, fetchReport]);

  // Fetch Visitors List for X-Ray
  const fetchVisitors = useCallback(async (targetScope: Scope, query: string) => {
    setVisitorsLoading(true);
    try {
      const params = new URLSearchParams({ scope: targetScope });
      if (query.trim()) params.set('q', query.trim());
      const res = await fetch(`/api/team/visitors?${params.toString()}`, {
        cache: 'no-store',
        headers: teamHeaders(),
      });
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json: unknown = await res.json();
      const list = normalizeVisitorsList(json, targetScope);
      setVisitors(list);
      setSelectedEmail((prev) => {
        if (prev) {
          const match = list.find((v) => v.email.toLowerCase() === prev.toLowerCase());
          if (match) return match.email;
          if (query.trim().toLowerCase() === prev.toLowerCase()) return prev;
        }
        return list.length > 0 && list[0].email ? list[0].email : prev;
      });
    } catch {
      setVisitors([]);
    } finally {
      setVisitorsLoading(false);
    }
  }, [teamHeaders]);

  useEffect(() => {
    if (activeTab !== 'xray') return;
    const timer = window.setTimeout(() => {
      void fetchVisitors(scope, searchQuery);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [activeTab, scope, searchQuery, fetchVisitors]);

  // Fetch Single Visitor Journey Detail
  const fetchVisitorDetail = useCallback(async (email: string, targetScope: Scope) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      const res = await fetch(
        `/api/team/visitor/${encodeURIComponent(email)}?scope=${targetScope}`,
        { cache: 'no-store', headers: teamHeaders() }
      );
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `Could not load visitor (${res.status})`);
      }
      const json: unknown = await res.json();
      setVisitorDetail(normalizeVisitorDetail(json, targetScope, quizSchemaRef.current));
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to load visitor journey.');
      setVisitorDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, [teamHeaders]);

  useEffect(() => {
    if (activeTab === 'xray' && selectedEmail) {
      void fetchVisitorDetail(selectedEmail, scope);
    }
  }, [activeTab, selectedEmail, scope, fetchVisitorDetail]);

  // Action: Simulate +500 Fake Visitors & Refit Bandit
  const handleSimulateStep = async () => {
    if (scope !== 'synthetic' || simulating) return;
    setSimulating(true);
    setActionToast(null);
    try {
      const res = await fetch('/api/team/simulate-step', {
        method: 'POST',
        headers: teamHeaders({ 'Content-Type': 'application/json' }),
      });
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `Simulation step failed (${res.status})`);
      }
      const raw = await res.json();
      const updated = normalizeReport(raw, 'synthetic');
      setReport(updated);
      setActionToast({
        tone: 'success',
        text: `Simulated +500 fake visitors & refit bandit (${fmtInt(updated.overview.total_visits)} total synthetic visits).`,
      });
    } catch (err) {
      setActionToast({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Could not run simulation step.',
      });
    } finally {
      setSimulating(false);
    }
  };

  // Action: Send Reminder Now
  const handleTriggerReminder = async (email: string) => {
    if (sendingEmail) return;
    setSendingEmail(email);
    setActionToast(null);
    try {
      const res = await fetch('/api/team/trigger-reminder', {
        method: 'POST',
        headers: teamHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ email }),
      });
      if (res.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (!res.ok) {
        const msg = await res.text();
        throw new Error(msg || `Reminder failed (${res.status})`);
      }
      const body = asRec(await res.json());
      const sent = num(body.sent, 0);
      const preview = num(body.preview, 0);
      const failed = num(body.failed, 0);
      const skipped = num(body.skipped_already_queued, 0);
      const checked = num(body.checked_eligible, 0);
      const status =
        sent > 0
          ? 'sent'
          : preview > 0
            ? 'preview'
            : failed > 0
              ? 'failed'
              : skipped > 0
                ? 'already_sent'
                : checked === 0
                  ? 'ineligible'
                  : 'skipped';
      if (sent > 0 || preview > 0) {
        setSentEmails((prev) => ({ ...prev, [email]: status }));
      }
      setActionToast({
        tone: failed > 0 || checked === 0 ? 'error' : 'success',
        text:
          sent > 0
            ? `Follow-up reminder sent to ${email}.`
            : preview > 0
              ? `Follow-up reminder previewed for ${email} (set RESEND_API_KEY + MAIL_FROM for live delivery).`
              : failed > 0
                ? `Reminder delivery failed for ${email}.`
                : skipped > 0
                  ? `Reminder already sent to ${email} (idempotency lock).`
                  : `${email} is not eligible (already purchased, unsubscribed, or not opted in).`,
      });
      if (activeTab === 'xray' && selectedEmail === email) {
        void fetchVisitorDetail(email, scope);
      } else {
        void fetchReport(scope);
      }
    } catch (err) {
      setActionToast({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Failed to send reminder.',
      });
    } finally {
      setSendingEmail(null);
    }
  };

  // Jump from Hot Leads → Visitor X-Ray
  const handleInspectJourney = (email: string) => {
    setSearchQuery(email);
    setSelectedEmail(email);
    setActiveTab('xray');
  };

  // Derived SRM status
  const srmStatus = useMemo(() => {
    if (!report) return { state: 'pending' as const, minP: 1, passed: true };
    const totalArm = report.srm_arm.observed.reduce((a, b) => a + b, 0);
    if (totalArm < 20) return { state: 'pending' as const, minP: 1, passed: true };
    const passed = report.srm_arm.passed && report.srm_price.passed;
    const minP = Math.min(report.srm_arm.p_value, report.srm_price.p_value);
    return { state: passed ? ('pass' as const) : ('fail' as const), minP, passed };
  }, [report]);

  // Derived Intent Rows
  const questionOptions = useMemo(() => {
    if (!report) return [];
    const seen = new Map<string, string>();
    for (const row of report.intent_rows) {
      if (!seen.has(row.question_key)) {
        seen.set(row.question_key, row.question_label);
      }
    }
    return Array.from(seen.entries());
  }, [report]);

  const fdrSummary = useMemo(() => {
    if (!report) return { hasFdr: false, significant: 0, total: 0 };
    const hasFdr = report.intent_rows.some((r) => r.fdr_q_value !== null || r.fdr_significant);
    const significant = report.intent_rows.filter((r) => r.fdr_significant).length;
    return { hasFdr, significant, total: report.intent_rows.length };
  }, [report]);

  const filteredIntentRows = useMemo(() => {
    if (!report) return [];
    const list = report.intent_rows.filter((r) => {
      if (questionFilter !== 'all' && r.question_key !== questionFilter) return false;
      if (onlyMisleading && !r.naive_misleading) return false;
      return true;
    });
    return [...list].sort((a, b) => {
      if (intentSort === 'deconf') return b.deconfounded_rate - a.deconfounded_rate;
      if (intentSort === 'n') return b.sample_n - a.sample_n;
      return b.lift_pp - a.lift_pp;
    });
  }, [report, questionFilter, onlyMisleading, intentSort]);

  const maxWhiskerAxis = useMemo(() => {
    if (filteredIntentRows.length === 0) return 15;
    const peak = Math.max(
      ...filteredIntentRows.map((r) => Math.max(Math.abs(r.ci_low_pp), Math.abs(r.ci_high_pp))),
      12
    );
    return Math.ceil(peak / 5) * 5;
  }, [filteredIntentRows]);

  // Policy Evolution points mapped to standalone PolicyEvolutionChart contract
  const policyEvolutionPoints: PolicyEvolutionPoint[] = useMemo(() => {
    if (!report) return [];
    return report.policy_evolution.map((pt) => ({
      label: pt.label,
      day: pt.day,
      share_300: pt.share_300,
      share_600: pt.share_600,
      share_1000: pt.share_1000,
      expected_margin_cents: pt.net_contribution_cents ?? 0,
    }));
  }, [report]);

  // Hydrate Visitor X-Ray answers with /api/quiz/schema even if schema finishes loading after detail
  const resolvedVisitorAnswers: VisitorAnswer[] = useMemo(() => {
    if (!visitorDetail) return [];
    if (!quizSchema) return visitorDetail.answers;
    const q1Ans = visitorDetail.answers.find((a) => a.step_index === 0);
    const branchKey =
      visitorDetail.branch_key && visitorDetail.branch_key !== '—'
        ? visitorDetail.branch_key
        : branchFromQ1Answer(q1Ans?.answer_index ?? null);
    return visitorDetail.answers.map((ans) => {
      const schemaQ = lookupSchemaQuestion(quizSchema, ans.step_index, branchKey);
      if (!schemaQ) return ans;
      const schemaOpt =
        ans.answer_index !== null
          ? (schemaQ.options.find((o) => o.index === ans.answer_index) ??
              schemaQ.options[ans.answer_index])
          : undefined;
      return {
        ...ans,
        question_key: schemaQ.key || ans.question_key,
        question_label: schemaQ.title || ans.question_label,
        answer_label: schemaOpt?.label ?? ans.answer_label,
      };
    });
  }, [visitorDetail, quizSchema]);

  // Derived Sorted Ad Links
  const sortedAdLinks = useMemo(() => {
    if (!report) return [];
    return [...report.ad_links].sort((a, b) => {
      const av = a[adSortKey];
      const bv = b[adSortKey];
      if (typeof av === 'string' && typeof bv === 'string') {
        return adSortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
      }
      const an = typeof av === 'number' ? av : -Infinity;
      const bn = typeof bv === 'number' ? bv : -Infinity;
      return adSortDir === 'asc' ? an - bn : bn - an;
    });
  }, [report, adSortKey, adSortDir]);

  const toggleAdSort = (key: keyof AdLinkRow) => {
    if (adSortKey === key) {
      setAdSortDir((d) => (d === 'desc' ? 'asc' : 'desc'));
    } else {
      setAdSortKey(key);
      setAdSortDir('desc');
    }
  };

  const tabs: { id: TabId; label: string; badge?: string }[] = [
    { id: 'overview', label: 'What We Learned' },
    { id: 'bandit', label: 'Self-Adjusting Discounts' },
    { id: 'funnel', label: 'Funnel & Drop-Off' },
    { id: 'ads', label: 'Ad Links & Attribution' },
    {
      id: 'leads',
      label: "Today's Hot Leads",
      badge: report ? fmtInt(report.hot_leads.length) : undefined,
    },
    { id: 'xray', label: 'Visitor X-Ray' },
    { id: 'plan', label: 'Learning Plan' },
  ];

  // ============================================================================
  // Render
  // ============================================================================

  if (authRequired) {
    return (
      <div className="tm-shell" data-scope={scope}>
        <header className="tm-header">
          <div className="tm-header-inner">
            <div className="tm-brand-group">
              <Link to="/" className="tm-back-link">
                ← Storefront
              </Link>
              <span className="tm-divider-v" aria-hidden="true" />
              <div className="tm-title-stack">
                <span className="tm-eyebrow">ORIENT SLEEP · /TEAM</span>
                <h1 className="tm-title">Team Access Required</h1>
              </div>
            </div>
          </div>
        </header>
        <main style={{ maxWidth: 460, margin: '64px auto', padding: '0 20px' }}>
          <section className="tm-card" style={{ padding: 28 }}>
            <p className="tm-eyebrow" style={{ marginBottom: 8 }}>
              PROTECTED ANALYTICS
            </p>
            <h2 style={{ margin: '0 0 10px', fontSize: 22, fontWeight: 600 }}>
              Enter Team Key
            </h2>
            <p style={{ margin: '0 0 20px', fontSize: 14, color: 'var(--tm-ink-2)', lineHeight: 1.5 }}>
              This dashboard is protected by the workspace <code className="mono">TEAM_KEY</code>.
              Enter the key to view funnel analytics, hot leads, and Visitor X-Ray.
            </p>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const cleaned = teamKeyDraft.trim();
                if (!cleaned) return;
                try {
                  sessionStorage.setItem('orient_team_key', cleaned);
                } catch {
                  // ignore storage restrictions
                }
                setTeamKey(cleaned);
                setTeamKeyDraft('');
                setAuthRequired(false);
              }}
              style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            >
              <label htmlFor="tm-team-key" style={{ fontSize: 13, fontWeight: 500 }}>
                Team Key
              </label>
              <input
                id="tm-team-key"
                type="password"
                autoComplete="off"
                placeholder="Paste TEAM_KEY"
                value={teamKeyDraft}
                onChange={(e) => setTeamKeyDraft(e.target.value)}
                style={{
                  padding: '10px 12px',
                  borderRadius: 8,
                  border: '1px solid var(--tm-border)',
                  background: 'var(--tm-bg)',
                  color: 'var(--tm-ink)',
                  fontSize: 14,
                }}
                required
              />
              {error && (
                <p role="alert" style={{ margin: 0, fontSize: 13, color: '#ef4444' }}>
                  {error}
                </p>
              )}
              <button
                type="submit"
                className="tm-scope-btn"
                data-active="true"
                style={{ justifyContent: 'center', padding: '11px 16px', marginTop: 4 }}
              >
                Unlock /team Dashboard →
              </button>
            </form>
          </section>
        </main>
      </div>
    );
  }

  return (
    <div className="tm-shell" data-scope={scope}>
      {/* Sticky Top Firewall Header */}
      <header className="tm-header">
        <div className="tm-header-inner">
          <div className="tm-brand-group">
            <Link to="/" className="tm-back-link">
              ← Storefront
            </Link>
            <span className="tm-divider-v" aria-hidden="true" />
            <div className="tm-title-stack">
              <span className="tm-eyebrow">ORIENT SLEEP · /TEAM</span>
              <h1 className="tm-title">Growth Command Center</h1>
            </div>
          </div>

          {/* Unmistakable Synthetic (FAKE) vs Live Real Traffic Firewall Toggle */}
          <div className="tm-scope-toggle" role="group" aria-label="Data scope firewall">
            <button
              type="button"
              className="tm-scope-btn"
              data-mode="synthetic"
              data-active={scope === 'synthetic'}
              aria-pressed={scope === 'synthetic'}
              onClick={() => setScope('synthetic')}
            >
              <span className="tm-dot-amber" aria-hidden="true" />
              30-Day Seeded Simulation (FAKE)
            </button>
            <button
              type="button"
              className="tm-scope-btn"
              data-mode="real"
              data-active={scope === 'real'}
              aria-pressed={scope === 'real'}
              onClick={() => setScope('real')}
            >
              <span className="tm-dot-pulse" aria-hidden="true" />
              Live Real Traffic
            </button>
          </div>

          {/* SRM Trust Badge + Popover + Refresh */}
          <div className="tm-header-actions" ref={srmRef}>
            <button
              type="button"
              className="tm-srm-btn"
              data-status={srmStatus.state}
              aria-expanded={srmOpen}
              onClick={() => setSrmOpen((o) => !o)}
            >
              {srmStatus.state === 'pass' && (
                <>✓ SRM Check: PASS (p = {fmtPValue(srmStatus.minP)})</>
              )}
              {srmStatus.state === 'fail' && (
                <>⚠ SRM ALERT (p = {fmtPValue(srmStatus.minP)})</>
              )}
              {srmStatus.state === 'pending' && <>○ SRM Check: Collecting n≥20</>}
            </button>

            <button
              type="button"
              className="tm-icon-btn"
              disabled={loading}
              onClick={() => void fetchReport(scope)}
            >
              {loading ? 'Loading…' : '↻ Refresh'}
            </button>

            {teamKey && (
              <button
                type="button"
                className="tm-icon-btn"
                onClick={() => {
                  try {
                    sessionStorage.removeItem('orient_team_key');
                  } catch {
                    // ignore
                  }
                  setTeamKey('');
                  setReport(null);
                  setAuthRequired(true);
                }}
              >
                Lock
              </button>
            )}

            {srmOpen && report && (
              <div className="tm-srm-popover" role="dialog" aria-label="Sample Ratio Mismatch Audit">
                <div className="tm-srm-pop-head">
                  <h2 className="tm-srm-pop-title">Randomization Integrity (SRM Audit)</h2>
                  <button
                    type="button"
                    className="tm-btn-ghost"
                    onClick={() => setSrmOpen(false)}
                  >
                    Close
                  </button>
                </div>
                <p style={{ margin: '0 0 8px', fontSize: 12, color: 'var(--tm-ink-2)' }}>
                  Chi-square goodness-of-fit test on first-claim offers (alerts when{' '}
                  <code className="mono">p &lt; 0.01</code>). Guards against silent split bugs or bot skew.
                </p>

                {[report.srm_arm, report.srm_price].map((split) => {
                  const total = split.observed.reduce((a, b) => a + b, 0);
                  const ratioSum = split.expected_ratios.reduce((a, b) => a + b, 0) || 1;
                  return (
                    <div key={split.label} className="tm-srm-section">
                      <div className="tm-srm-section-head">
                        <span>{split.label}</span>
                        <span
                          className={`tm-badge ${
                            total < 20
                              ? 'tm-badge-neutral'
                              : split.passed
                                ? 'tm-badge-real'
                                : 'tm-badge-danger'
                          }`}
                        >
                          {total < 20
                            ? 'LOW N'
                            : `${split.passed ? 'PASS' : 'ALERT'} · p=${fmtPValue(split.p_value)}`}
                        </span>
                      </div>
                      <div className="tm-srm-rows">
                        {split.observed.map((obs, idx) => {
                          const expShare = (split.expected_ratios[idx] ?? 0) / ratioSum;
                          const obsShare = total > 0 ? obs / total : 0;
                          return (
                            <div key={idx} className="tm-srm-row">
                              <span>{split.bucket_labels[idx] ?? `Bucket ${idx + 1}`}</span>
                              <span className="mono">
                                {fmtInt(obs)} ({fmtPct(obsShare, 1)})
                              </span>
                              <span className="mono" style={{ color: 'var(--tm-ink-3)' }}>
                                exp {fmtPct(expShare, 1)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Firewall Banner Strip */}
      <div className="tm-firewall-strip" data-scope={scope}>
        <div className="tm-firewall-strip-inner">
          <div className="tm-firewall-strip-left">
            <span className="tm-firewall-tag">
              {scope === 'synthetic' ? 'SYNTHETIC · LABELLED FAKE' : 'LIVE · REAL TRAFFIC'}
            </span>
            <span>
              {scope === 'synthetic'
                ? 'Viewing 30-day seeded simulation (is_synthetic = 1). All visitors, orders, and downstream Advisor / $2,495 System figures are fictional.'
                : 'Viewing real first-party visits, quiz completions, offers, and test-mode orders (is_synthetic = 0). Strictly isolated from simulation data.'}
            </span>
          </div>
          <span className="mono" style={{ fontSize: 11.5 }}>
            {report?.overview.window_label ?? '30-day cohort'}
            {lastUpdated ? ` · Synced ${fmtDateTime(lastUpdated)}` : ''}
          </span>
        </div>
      </div>

      {/* Focused 7-Tab Navigation Bar */}
      <div className="tm-nav-wrap">
        <nav className="tm-nav" role="tablist" aria-label="Growth Command Center Views">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              className="tm-tab"
              aria-selected={activeTab === t.id}
              onClick={() => setActiveTab(t.id)}
            >
              <span>{t.label}</span>
              {t.badge !== undefined && <span className="tm-tab-count">{t.badge}</span>}
            </button>
          ))}
        </nav>
      </div>

      {/* Main Content */}
      <main className="tm-main">
        {actionToast && (
          <div className="tm-toast" data-tone={actionToast.tone} role="status">
            <span>{actionToast.text}</span>
            <button
              type="button"
              className="tm-btn-ghost"
              onClick={() => setActionToast(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        {error && (
          <div className="tm-toast" data-tone="error" role="alert">
            <span>
              <strong>Backend report unavailable:</strong> {error}
            </span>
            <button
              type="button"
              className="tm-btn-ghost"
              onClick={() => void fetchReport(scope)}
            >
              Retry
            </button>
          </div>
        )}

        {/* ================================================================
            TAB 1: WHAT WE LEARNED (OVERVIEW + DE-CONFOUNDED INTENT)
           ================================================================ */}
        {activeTab === 'overview' && (
          <>
            {/* 4 KPI Cards */}
            <section className="tm-kpi-grid" aria-label="Key performance metrics">
              <article className="tm-kpi-card">
                <div className="tm-kpi-top">
                  <span className="tm-kpi-label">Mature 7-Day Offers</span>
                  <ScopeBadge scope={scope} />
                </div>
                <div className="tm-kpi-value">
                  {report ? fmtInt(report.overview.mature_offers) : '—'}
                </div>
                <div className="tm-kpi-meta">
                  {report
                    ? `${fmtInt(report.overview.total_offers)} total claimed · ${fmtInt(
                        report.overview.immature_offers
                      )} immature (<7d)`
                    : 'Loading mature cohorts…'}
                </div>
              </article>

              <article className="tm-kpi-card">
                <div className="tm-kpi-top">
                  <span className="tm-kpi-label">7-Day Conversion Rate</span>
                  <span className="tm-badge tm-badge-neutral">HOLDOUT + BANDIT</span>
                </div>
                <div className="tm-kpi-value">
                  {report ? fmtPct(report.overview.conversion_rate_7d) : '—'}
                </div>
                <div className="tm-kpi-meta">
                  {report
                    ? `${fmtInt(report.overview.orders_7d)} orders · 95% CI ${fmtPct(
                        report.overview.ci_low
                      )}–${fmtPct(report.overview.ci_high)}`
                    : 'Computing Wilson 95% CI…'}
                </div>
              </article>

              <article className="tm-kpi-card">
                <div className="tm-kpi-top">
                  <span className="tm-kpi-label">Net Contribution / Claimant</span>
                  <span className="tm-badge tm-badge-glacier">$25 − $11 COGS − d</span>
                </div>
                <div className="tm-kpi-value">
                  {report ? fmtCents(report.overview.net_contribution_per_claimant_cents) : '—'}
                </div>
                <div className="tm-kpi-meta">
                  {report
                    ? `Active policy: ${report.overview.policy_version} · Post-COGS unit economics`
                    : 'Computing margin contribution…'}
                </div>
              </article>

              <article className="tm-kpi-card">
                <div className="tm-kpi-top">
                  <span className="tm-kpi-label">Bandit Lift vs. Random Holdout</span>
                  <span className="tm-badge tm-badge-neutral">70% vs 30%</span>
                </div>
                <div
                  className="tm-kpi-value"
                  data-tone={
                    report && report.overview.bandit_lift_cents > 0
                      ? 'positive'
                      : report && report.overview.bandit_lift_cents < 0
                        ? 'negative'
                        : undefined
                  }
                >
                  {report ? fmtCents(report.overview.bandit_lift_cents, true) : '—'}
                </div>
                <div className="tm-kpi-meta">
                  {report
                    ? report.overview.bandit_lift_pct !== null
                      ? `${report.overview.bandit_lift_pct >= 0 ? '+' : ''}${report.overview.bandit_lift_pct.toFixed(
                          1
                        )}% net contribution / claimant vs uniform random`
                      : 'Net contribution delta per claimant'
                    : 'Evaluating bandit uplift…'}
                </div>
              </article>
            </section>

            {/* Hero Table: Naive vs True De-Confounded Intent Leaderboard */}
            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">
                      Naive vs. True De-Confounded Intent Leaderboard (All 7 Questions + Q2 Branches)
                    </h2>
                    <ScopeBadge scope={scope} />
                    {fdrSummary.hasFdr && (
                      <span className="tm-badge tm-badge-real">
                        BH-FDR q &lt; 0.05: {fmtInt(fdrSummary.significant)} / {fmtInt(fdrSummary.total)}
                      </span>
                    )}
                  </div>
                  <p className="tm-panel-sub">
                    Price-stratified equal-weight 7-day conversion computed strictly on the 30% uniform random
                    holdout ($3 / $6 / $10 off), with Benjamini-Hochberg FDR control across all 40 answer options.
                  </p>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={onlyMisleading}
                      onChange={(e) => setOnlyMisleading(e.target.checked)}
                    />
                    <span>Only NAIVE MISLEADING</span>
                  </label>
                  <select
                    className="tm-select"
                    aria-label="Sort intent leaderboard"
                    value={intentSort}
                    onChange={(e) => setIntentSort(e.target.value as 'lift' | 'deconf' | 'n')}
                  >
                    <option value="lift">Sort: Intent Lift (pp)</option>
                    <option value="deconf">Sort: De-Confounded Rate</option>
                    <option value="n">Sort: Holdout Sample N</option>
                  </select>
                </div>
              </div>

              <div className="tm-toolbar">
                <div className="tm-filter-pills" role="group" aria-label="Filter by question">
                  <button
                    type="button"
                    className="tm-pill-btn"
                    data-active={questionFilter === 'all'}
                    onClick={() => setQuestionFilter('all')}
                  >
                    All Questions ({report?.intent_rows.length ?? 0})
                  </button>
                  {questionOptions.map(([qKey, qLabel]) => (
                    <button
                      key={qKey}
                      type="button"
                      className="tm-pill-btn"
                      data-active={questionFilter === qKey}
                      onClick={() => setQuestionFilter(qKey)}
                    >
                      {qLabel}
                    </button>
                  ))}
                </div>
              </div>

              <div className="tm-panel-body-flush">
                {filteredIntentRows.length === 0 ? (
                  <div className="tm-empty">
                    <strong>{loading ? 'Loading de-confounded intent rankings…' : 'No matching answers yet'}</strong>
                    {scope === 'real'
                      ? 'Complete quizzes and mature 7-day holdout offers to populate live intent rankings.'
                      : 'Try clearing the question filter or unchecking "Only NAIVE MISLEADING".'}
                  </div>
                ) : (
                  <div className="tm-table-wrap">
                    <table className="tm-table">
                      <thead>
                        <tr>
                          <th>Answer</th>
                          <th className="tm-num">Naive 7d Conv</th>
                          <th className="tm-num">De-Confounded Rate</th>
                          <th className="tm-num">Intent Lift (pp)</th>
                          <th>95% CI Whisker</th>
                          <th className="tm-num">Sample N</th>
                          <th>Bias Audit &amp; Significance</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredIntentRows.map((row) => (
                          <tr
                            key={row.id}
                            className={row.naive_misleading ? 'tm-row-highlight' : undefined}
                          >
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <span
                                  style={{ fontWeight: 600, color: 'var(--tm-ink)' }}
                                  title={row.answer_label}
                                >
                                  {row.short_tag}
                                </span>
                                <span style={{ fontSize: 11.5, color: 'var(--tm-ink-3)' }}>
                                  {row.question_label}
                                  {row.branch_key !== 'core' && (
                                    <>
                                      {' · '}
                                      <span className="mono">{row.branch_key}</span>
                                    </>
                                  )}
                                </span>
                              </div>
                            </td>
                            <td
                              className="tm-num"
                              style={{
                                color: row.naive_misleading ? 'var(--tm-amber-strong)' : 'var(--tm-ink-2)',
                                textDecoration: row.naive_misleading ? 'underline dotted' : undefined,
                              }}
                            >
                              {fmtPct(row.naive_rate)}
                            </td>
                            <td className="tm-num" style={{ fontWeight: 600, color: 'var(--tm-ink)' }}>
                              {fmtPct(row.deconfounded_rate)}
                            </td>
                            <td
                              className="tm-num"
                              style={{
                                fontWeight: 600,
                                color:
                                  row.lift_pp >= 1.5
                                    ? 'var(--tm-emerald)'
                                    : row.lift_pp <= -1.5
                                      ? 'var(--tm-crimson)'
                                      : 'var(--tm-ink-2)',
                              }}
                            >
                              {fmtSignedPp(row.lift_pp)}
                            </td>
                            <td className="tm-whisker-cell">
                              <ConfidenceWhisker
                                liftPp={row.lift_pp}
                                lowPp={row.ci_low_pp}
                                highPp={row.ci_high_pp}
                                domainMin={-maxWhiskerAxis}
                                domainMax={maxWhiskerAxis}
                                highlight={row.naive_misleading}
                              />
                            </td>
                            <td className="tm-num">
                              <span>{fmtInt(row.sample_n)}</span>
                              {row.total_n > row.sample_n && (
                                <span style={{ color: 'var(--tm-ink-3)', fontSize: 11 }}>
                                  {' '}
                                  / {fmtInt(row.total_n)}
                                </span>
                              )}
                            </td>
                            <td>
                              <div className="tm-audit-cell">
                                {row.fdr_significant ? (
                                  <div className="tm-audit-row">
                                    <span
                                      className="tm-badge tm-badge-real"
                                      title={
                                        row.fdr_q_value !== null
                                          ? `Benjamini-Hochberg adjusted q = ${fmtPValue(row.fdr_q_value)}${
                                              row.p_value !== null ? ` · raw p = ${fmtPValue(row.p_value)}` : ''
                                            }`
                                          : 'Significant under Benjamini-Hochberg FDR control (q < 0.05)'
                                      }
                                    >
                                      FDR q &lt; 0.05
                                    </span>
                                    {row.fdr_q_value !== null && (
                                      <span className="tm-fdr-caption">
                                        q = {fmtPValue(row.fdr_q_value)}
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  row.fdr_q_value !== null && (
                                    <span
                                      className="tm-fdr-caption"
                                      title={
                                        row.p_value !== null
                                          ? `BH-FDR q = ${fmtPValue(row.fdr_q_value)} · raw p = ${fmtPValue(row.p_value)}`
                                          : `BH-FDR q = ${fmtPValue(row.fdr_q_value)}`
                                      }
                                    >
                                      q = {fmtPValue(row.fdr_q_value)}
                                    </span>
                                  )
                                )}
                                {row.naive_misleading ? (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                    <span className="tm-badge tm-badge-warn">NAIVE MISLEADING</span>
                                    <span style={{ fontSize: 11, color: 'var(--tm-amber-strong)' }}>
                                      {row.bias_note}
                                    </span>
                                  </div>
                                ) : (
                                  <span style={{ fontSize: 11.5, color: 'var(--tm-ink-3)' }}>
                                    {row.bias_note}
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </section>
          </>
        )}

        {/* ================================================================
            TAB 2: SELF-ADJUSTING DISCOUNTS & BANDIT
           ================================================================ */}
        {activeTab === 'bandit' && (
          <>
            {scope === 'synthetic' && (
              <div className="tm-sim-banner">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="tm-badge tm-badge-fake">SYNTHETIC · LIVE BANDIT SANDBOX</span>
                    <strong style={{ fontSize: 13.5, color: 'var(--tm-amber-strong)' }}>
                      Watch Thompson Sampling adapt pricing live
                    </strong>
                  </div>
                  <span style={{ fontSize: 12.5, color: 'var(--tm-amber-strong)' }}>
                    Appends 500 synthetic visitors (30% random holdout / 70% bandit), refits Beta posteriors on
                    mature net contribution, and appends a new policy snapshot. Real traffic is untouched.
                  </span>
                </div>
                <button
                  type="button"
                  className="tm-btn-amber"
                  disabled={simulating}
                  onClick={() => void handleSimulateStep()}
                >
                  {simulating
                    ? 'Simulating +500 & Refitting…'
                    : '⚡ Simulate +500 Fake Visitors & Refit Bandit'}
                </button>
              </div>
            )}

            {/* Bandit (70%) vs Random Holdout (30%) */}
            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">Bandit (70%) vs. Random Holdout (30%)</h2>
                    <ScopeBadge scope={scope} />
                  </div>
                  <p className="tm-panel-sub">
                    Intent-to-treat policy comparison on mature 7-day offers. Bandit optimizes expected net
                    contribution θ · ($25 − $11 COGS − d) with a 10% internal exploration floor.
                  </p>
                </div>
              </div>
              <div className="tm-panel-body-flush">
                {report && report.arm_comparison.length > 0 ? (
                  <div className="tm-table-wrap">
                    <table className="tm-table">
                      <thead>
                        <tr>
                          <th>Policy Arm</th>
                          <th className="tm-num">Mature Offers</th>
                          <th className="tm-num">7-Day Orders</th>
                          <th className="tm-num">7-Day Rate</th>
                          <th className="tm-num">Avg Discount</th>
                          <th className="tm-num">Net Contribution / Claimant</th>
                          <th className="tm-num">Lift vs. Random</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.arm_comparison.map((row) => (
                          <tr key={row.arm}>
                            <td>
                              <strong>{row.label}</strong>
                            </td>
                            <td className="tm-num">{fmtInt(row.offers)}</td>
                            <td className="tm-num">{fmtInt(row.orders_7d)}</td>
                            <td className="tm-num">{fmtPct(row.rate_7d)}</td>
                            <td className="tm-num">{fmtCents(row.avg_discount_cents)}</td>
                            <td className="tm-num" style={{ fontWeight: 700, color: 'var(--tm-ink)' }}>
                              {fmtCents(row.net_contribution_per_claimant_cents)}
                            </td>
                            <td
                              className="tm-num"
                              style={{
                                fontWeight: 600,
                                color:
                                  row.lift_cents !== null && row.lift_cents > 0
                                    ? 'var(--tm-emerald)'
                                    : row.lift_cents !== null && row.lift_cents < 0
                                      ? 'var(--tm-crimson)'
                                      : 'var(--tm-ink-3)',
                              }}
                            >
                              {row.lift_cents !== null ? fmtCents(row.lift_cents, true) : 'Baseline'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="tm-empty">
                    <strong>No arm comparison data yet</strong>
                    Claimed offers will split 30% Random Holdout / 70% Bandit automatically.
                  </div>
                )}
              </div>
            </section>

            {/* Price Elasticity + Segment Uplift Matrix */}
            <div className="tm-grid-2">
              <section className="tm-panel">
                <div className="tm-panel-head">
                  <div className="tm-panel-title-wrap">
                    <div className="tm-panel-title-row">
                      <h2 className="tm-panel-title">Price Elasticity (Random Holdout)</h2>
                      <ScopeBadge scope={scope} />
                    </div>
                    <p className="tm-panel-sub">
                      Unbiased demand curve across $3 off ($22), $6 off ($19), and $10 off ($15).
                    </p>
                  </div>
                </div>
                <div className="tm-panel-body-flush">
                  {report && report.price_elasticity.length > 0 ? (
                    <div className="tm-table-wrap">
                      <table className="tm-table">
                        <thead>
                          <tr>
                            <th>Discount Tier</th>
                            <th className="tm-num">Offers</th>
                            <th className="tm-num">7d Rate</th>
                            <th className="tm-num">Unit Margin</th>
                            <th className="tm-num">Net Contrib / Claimant</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.price_elasticity.map((row) => (
                            <tr key={row.discount_cents}>
                              <td>
                                <strong>{fmtDollarsWhole(row.discount_cents)} off</strong>
                                <span style={{ color: 'var(--tm-ink-3)', marginLeft: 6 }}>
                                  · {fmtDollarsWhole(row.final_price_cents)}
                                </span>
                              </td>
                              <td className="tm-num">{fmtInt(row.offers)}</td>
                              <td className="tm-num">
                                <div>{fmtPct(row.rate_7d)}</div>
                                <div style={{ fontSize: 10.5, color: 'var(--tm-ink-3)' }}>
                                  {fmtPct(row.ci_low)}–{fmtPct(row.ci_high)}
                                </div>
                              </td>
                              <td className="tm-num">{fmtCents(row.unit_margin_cents)}</td>
                              <td className="tm-num" style={{ fontWeight: 700 }}>
                                {fmtCents(row.net_contribution_per_claimant_cents)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="tm-empty">No random holdout price cells yet.</div>
                  )}
                </div>
              </section>

              <section className="tm-panel">
                <div className="tm-panel-head">
                  <div className="tm-panel-title-wrap">
                    <div className="tm-panel-title-row">
                      <h2 className="tm-panel-title">Segment Uplift Matrix</h2>
                      <ScopeBadge scope={scope} />
                    </div>
                    <p className="tm-panel-sub">
                      Sure Things vs. Persuadables vs. Lost Causes — strictly commercial context (never clinical symptoms).
                    </p>
                  </div>
                </div>
                <div className="tm-panel-body-flush">
                  {report && report.segment_uplift.length > 0 ? (
                    <div className="tm-table-wrap">
                      <table className="tm-table">
                        <thead>
                          <tr>
                            <th>Segment</th>
                            <th className="tm-num">$3 / $6 / $10</th>
                            <th className="tm-num">Uplift</th>
                            <th className="tm-num">Optimal</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.segment_uplift.map((seg) => {
                            const archLower = seg.archetype.toLowerCase();
                            const badgeCls = archLower.includes('sure')
                              ? 'tm-badge-glacier'
                              : archLower.includes('persuad')
                                ? 'tm-badge-real'
                                : 'tm-badge-neutral';
                            return (
                              <tr key={seg.segment_key}>
                                <td>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                      <strong style={{ fontSize: 12.5 }}>{seg.label}</strong>
                                      <span className={`tm-badge ${badgeCls}`}>{seg.archetype}</span>
                                    </div>
                                    {seg.description && (
                                      <span style={{ fontSize: 11.5, color: 'var(--tm-ink-3)' }}>
                                        {seg.description}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="tm-num" style={{ fontSize: 12 }}>
                                  {fmtPct(seg.rate_300, 0)} / {fmtPct(seg.rate_600, 0)} / {fmtPct(seg.rate_1000, 0)}
                                </td>
                                <td
                                  className="tm-num"
                                  style={{
                                    fontWeight: 600,
                                    color: seg.uplift_pp >= 5 ? 'var(--tm-emerald)' : 'var(--tm-ink-2)',
                                  }}
                                >
                                  {fmtSignedPp(seg.uplift_pp)}
                                </td>
                                <td className="tm-num">
                                  <strong>{fmtDollarsWhole(seg.recommended_discount_cents)} off</strong>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div className="tm-empty">No segment uplift observations yet.</div>
                  )}
                </div>
              </section>
            </div>

            {/* Counterfactual Off-Policy Evaluation (IPS / SNIPS / Doubly Robust DR) */}
            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">
                      Counterfactual Off-Policy Evaluation (IPS / SNIPS / Doubly Robust DR)
                    </h2>
                    <ScopeBadge scope={scope} />
                    {report?.off_policy_eval && report.off_policy_eval.mature_observations > 0 && (
                      <span className="tm-badge tm-badge-glacier">
                        n = {fmtInt(report.off_policy_eval.mature_observations)} mature
                      </span>
                    )}
                  </div>
                  <p className="tm-panel-sub">
                    {report?.off_policy_eval?.estimator_note ||
                      'Counterfactual net contribution per claimant across static discount policies and the cross-fitted bandit using exact logged 1/p propensities, SNIPS self-normalization, and Doubly Robust (DR) variance reduction.'}
                  </p>
                </div>
              </div>
              <div className="tm-panel-body-flush">
                {report?.off_policy_eval && report.off_policy_eval.policies.length > 0 ? (
                  <>
                    <div className="tm-table-wrap">
                      <table className="tm-table">
                        <thead>
                          <tr>
                            <th>Evaluated Policy</th>
                            <th className="tm-num">IPS (95% CI)</th>
                            <th className="tm-num">SNIPS (95% CI)</th>
                            <th className="tm-num">Doubly Robust DR (95% CI)</th>
                            <th className="tm-num">Kish ESS</th>
                            <th className="tm-num">Lift vs. Best Static</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.off_policy_eval.policies.map((pol) => {
                            const isBandit = pol.policy_key === 'current_bandit';
                            const isBestStatic =
                              pol.policy_key === report.off_policy_eval?.best_static_policy_key;
                            const isNeutralStatic =
                              isBestStatic && Math.abs(pol.lift_vs_best_static_cents) < 0.05;
                            return (
                              <tr
                                key={pol.policy_key}
                                className={isBandit ? 'tm-ope-bandit-row' : undefined}
                              >
                                <td>
                                  <div className="tm-ope-policy-cell">
                                    <strong>{pol.label}</strong>
                                    {isBandit && (
                                      <span className="tm-badge tm-badge-glacier">
                                        CROSS-FIT BANDIT
                                      </span>
                                    )}
                                    {isBestStatic && (
                                      <span className="tm-badge tm-badge-neutral">
                                        BEST STATIC
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="tm-num">
                                  <div>{fmtCents(pol.ips_ev_cents)}</div>
                                  <div className="tm-ope-ci">
                                    [{fmtCents(pol.ips_ci_low_cents)}, {fmtCents(pol.ips_ci_high_cents)}]
                                  </div>
                                </td>
                                <td className="tm-num">
                                  <div style={{ fontWeight: 600 }}>{fmtCents(pol.snips_ev_cents)}</div>
                                  <div className="tm-ope-ci">
                                    [{fmtCents(pol.snips_ci_low_cents)}, {fmtCents(pol.snips_ci_high_cents)}]
                                  </div>
                                </td>
                                <td className="tm-num">
                                  {pol.dr_ev_cents !== null ? (
                                    <>
                                      <div style={{ fontWeight: 700, color: 'var(--tm-ink)' }}>
                                        {fmtCents(pol.dr_ev_cents)}
                                      </div>
                                      {pol.dr_ci_low_cents !== null && pol.dr_ci_high_cents !== null && (
                                        <div className="tm-ope-ci">
                                          [{fmtCents(pol.dr_ci_low_cents)}, {fmtCents(pol.dr_ci_high_cents)}]
                                        </div>
                                      )}
                                    </>
                                  ) : (
                                    <span style={{ color: 'var(--tm-ink-3)' }}>—</span>
                                  )}
                                </td>
                                <td className="tm-num">
                                  <div>{fmtInt(pol.effective_sample_size)}</div>
                                  <div className="tm-ope-ci">
                                    {fmtInt(pol.matched_observations)} matched
                                  </div>
                                </td>
                                <td
                                  className="tm-num"
                                  style={{
                                    fontWeight: 600,
                                    color: isNeutralStatic
                                      ? 'var(--tm-ink-3)'
                                      : pol.lift_vs_best_static_cents > 0.05
                                        ? 'var(--tm-emerald)'
                                        : pol.lift_vs_best_static_cents < -0.05
                                          ? 'var(--tm-crimson)'
                                          : 'var(--tm-ink-2)',
                                  }}
                                >
                                  {isNeutralStatic
                                    ? 'Best Static'
                                    : fmtCents(pol.lift_vs_best_static_cents, true)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                    <div className="tm-ope-footer">
                      <span>
                        Best static baseline:{' '}
                        <strong className="mono">
                          {report.off_policy_eval.best_static_policy_key || '—'}
                        </strong>{' '}
                        ({fmtCents(report.off_policy_eval.best_static_snips_cents)} SNIPS net
                        contribution / claimant)
                      </span>
                      <span className="mono">
                        Kish ESS = (Σw)² / Σw² · 95% asymptotic CIs
                      </span>
                    </div>
                  </>
                ) : (
                  <div className="tm-empty">
                    <strong>No counterfactual off-policy estimates yet</strong>
                    IPS, SNIPS, and Doubly Robust (DR) estimates populate once mature 7-day offers
                    accumulate with logged propensity scores.
                  </div>
                )}
              </div>
            </section>

            {/* Bandit Policy Evolution SVG Chart */}
            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">Bandit Policy Evolution (Day 1 → Day 30)</h2>
                    <ScopeBadge scope={scope} />
                  </div>
                  <p className="tm-panel-sub">
                    How the 70% Thompson-Sampling bandit shifted discount allocations away from uniform 33/33/33 as
                    mature 7-day outcomes accumulated. Hover any day to inspect exact tier shares and expected net
                    contribution.
                  </p>
                </div>
              </div>
              <div className="tm-panel-body">
                <PolicyEvolutionChart points={policyEvolutionPoints} />
              </div>
            </section>
          </>
        )}

        {/* ================================================================
            TAB 3: FUNNEL & BRANCH-AWARE DROP-OFF
           ================================================================ */}
        {activeTab === 'funnel' && (
          <>
            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">Funnel Stage Waterfall</h2>
                    <ScopeBadge scope={scope} />
                  </div>
                  <p className="tm-panel-sub">
                    End-to-end conversion from ad landing to completed Night Audit, email claim, and 7-day order.
                  </p>
                </div>
              </div>
              <div className="tm-panel-body">
                {report && report.funnel_stages.length > 0 ? (
                  <div className="tm-waterfall">
                    {report.funnel_stages.map((st, idx) => (
                      <div key={st.key} className="tm-wf-row">
                        <div className="tm-wf-label">
                          <span className="tm-wf-name">{st.label}</span>
                          <span className="tm-wf-step-rate">
                            {idx === 0 ? 'Entry cohort' : `${fmtPct(st.step_rate)} from prev step`}
                          </span>
                        </div>
                        <div className="tm-wf-track">
                          <div
                            className="tm-wf-bar"
                            style={{ width: `${Math.max(1.5, Math.min(100, st.pct_of_visits * 100))}%` }}
                          />
                        </div>
                        <div className="tm-wf-stats">
                          <span className="tm-wf-count">{fmtInt(st.count)}</span>
                          <span className="tm-wf-pct">({fmtPct(st.pct_of_visits)})</span>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="tm-empty">No funnel stage data recorded yet.</div>
                )}
              </div>
            </section>

            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">Question-by-Question &amp; Q2 Adaptive Branch Drop-Off</h2>
                    <ScopeBadge scope={scope} />
                  </div>
                  <p className="tm-panel-sub">
                    Tracks each of the 4 Q2 branches separately with explicit{' '}
                    <code className="mono">bypassed_by_branch</code> accounting so adaptive routing never inflates
                    drop-off. Active sessions (&lt;30 min idle) are held in Pending rather than counted as drops.
                  </p>
                </div>
              </div>
              <div className="tm-panel-body-flush">
                {report && report.question_dropoff.length > 0 ? (
                  <div className="tm-table-wrap">
                    <table className="tm-table">
                      <thead>
                        <tr>
                          <th>Question / Adaptive Branch</th>
                          <th className="tm-num">Shown</th>
                          <th className="tm-num">Answered</th>
                          <th className="tm-num">Bypassed by Branch</th>
                          <th className="tm-num">Pending &lt;30m</th>
                          <th className="tm-num">Dropped</th>
                          <th className="tm-num">Drop-off %</th>
                          <th className="tm-num">Median Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {report.question_dropoff.map((row) => {
                          const isBranch = row.step_index === 1 && row.branch_key !== 'core';
                          const sev =
                            row.dropoff_rate >= 0.14
                              ? 'high'
                              : row.dropoff_rate >= 0.08
                                ? 'mid'
                                : 'low';
                          return (
                            <tr key={`${row.step_index}-${row.question_key}`}>
                              <td style={{ paddingLeft: isBranch ? 28 : 14 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                  {isBranch && (
                                    <span className="tm-badge tm-badge-glacier">{row.branch_key}</span>
                                  )}
                                  <span style={{ fontWeight: isBranch ? 500 : 600 }}>
                                    {row.question_label}
                                  </span>
                                </div>
                              </td>
                              <td className="tm-num">{fmtInt(row.shown)}</td>
                              <td className="tm-num">{fmtInt(row.answered)}</td>
                              <td className="tm-num" style={{ color: 'var(--tm-ink-3)' }}>
                                {row.bypassed_by_branch > 0 ? fmtInt(row.bypassed_by_branch) : '—'}
                              </td>
                              <td className="tm-num" style={{ color: 'var(--tm-ink-3)' }}>
                                {row.pending_recent > 0 ? fmtInt(row.pending_recent) : '0'}
                              </td>
                              <td className="tm-num">{fmtInt(row.dropped)}</td>
                              <td className="tm-num">
                                <span className="tm-mini-bar-wrap">
                                  <span className="tm-mini-track">
                                    <span
                                      className="tm-mini-fill"
                                      data-severity={sev}
                                      style={{ width: `${Math.min(100, row.dropoff_rate * 300)}%` }}
                                    />
                                  </span>
                                  <span>{fmtPct(row.dropoff_rate)}</span>
                                </span>
                              </td>
                              <td className="tm-num">{fmtDuration(row.median_time_ms)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="tm-empty">No question exposure records yet.</div>
                )}
              </div>
            </section>
          </>
        )}

        {/* ================================================================
            TAB 4: AD LINKS & ATTRIBUTION (+ LIVE LINK GENERATOR)
           ================================================================ */}
        {activeTab === 'ads' && (
          <>
            <section className="tm-panel">
              <div className="tm-panel-head">
                <div className="tm-panel-title-wrap">
                  <div className="tm-panel-title-row">
                    <h2 className="tm-panel-title">Ad Link Performance &amp; Full-Funnel Attribution</h2>
                    <ScopeBadge scope={scope} />
                  </div>
                  <p className="tm-panel-sub">
                    Click any column header to sort. Intent Index compares each ad cohort&apos;s de-confounded buyer
                    quality against the overall baseline (100 = average).
                  </p>
                </div>
              </div>
              <div className="tm-panel-body-flush">
                {sortedAdLinks.length > 0 ? (
                  <div className="tm-table-wrap">
                    <table className="tm-table">
                      <thead>
                        <tr>
                          <th className="tm-sortable" onClick={() => toggleAdSort('utm_source')}>
                            Source · Campaign · Ad {adSortKey === 'utm_source' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th className="tm-num tm-sortable" onClick={() => toggleAdSort('visits')}>
                            Visits {adSortKey === 'visits' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th className="tm-num tm-sortable" onClick={() => toggleAdSort('quiz_rate')}>
                            Quiz % {adSortKey === 'quiz_rate' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th className="tm-num tm-sortable" onClick={() => toggleAdSort('email_rate')}>
                            Email % {adSortKey === 'email_rate' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th className="tm-num tm-sortable" onClick={() => toggleAdSort('orders')}>
                            Orders {adSortKey === 'orders' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th className="tm-num tm-sortable" onClick={() => toggleAdSort('avg_discount_cents')}>
                            Avg Discount {adSortKey === 'avg_discount_cents' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th
                            className="tm-num tm-sortable"
                            onClick={() => toggleAdSort('net_rev_per_visitor_cents')}
                          >
                            Net Rev / Visitor{' '}
                            {adSortKey === 'net_rev_per_visitor_cents' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          <th className="tm-num tm-sortable" onClick={() => toggleAdSort('intent_index')}>
                            Intent Index {adSortKey === 'intent_index' ? (adSortDir === 'desc' ? '▼' : '▲') : ''}
                          </th>
                          {scope === 'synthetic' && (
                            <>
                              <th className="tm-num tm-col-sim">
                                Sim. Advisor <span className="tm-badge tm-badge-fake">FAKE</span>
                              </th>
                              <th className="tm-num tm-col-sim">
                                Sim. $2,495 System <span className="tm-badge tm-badge-fake">FAKE</span>
                              </th>
                            </>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {sortedAdLinks.map((row) => (
                          <tr key={row.key}>
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                <span style={{ fontWeight: 600 }}>
                                  {row.utm_source} · {row.utm_campaign}
                                </span>
                                <span className="mono" style={{ fontSize: 11, color: 'var(--tm-ink-3)' }}>
                                  ad_id: {row.ad_id}
                                  {row.utm_content ? ` · ${row.utm_content}` : ''}
                                </span>
                              </div>
                            </td>
                            <td className="tm-num">{fmtInt(row.visits)}</td>
                            <td className="tm-num">{fmtPct(row.quiz_rate)}</td>
                            <td className="tm-num">{fmtPct(row.email_rate)}</td>
                            <td className="tm-num">{fmtInt(row.orders)}</td>
                            <td className="tm-num">{fmtCents(row.avg_discount_cents)}</td>
                            <td className="tm-num" style={{ fontWeight: 700 }}>
                              {fmtCents(row.net_rev_per_visitor_cents)}
                            </td>
                            <td className="tm-num">
                              <span
                                className={`tm-badge ${
                                  row.intent_index >= 110
                                    ? 'tm-badge-real'
                                    : row.intent_index <= 90
                                      ? 'tm-badge-warn'
                                      : 'tm-badge-neutral'
                                }`}
                              >
                                {Math.round(row.intent_index)}
                              </span>
                            </td>
                            {scope === 'synthetic' && (
                              <>
                                <td className="tm-num tm-col-sim">
                                  {row.simulated_advisor_bookings !== null
                                    ? fmtInt(row.simulated_advisor_bookings)
                                    : '—'}
                                </td>
                                <td className="tm-num tm-col-sim">
                                  {row.simulated_system_orders !== null
                                    ? fmtInt(row.simulated_system_orders)
                                    : '—'}
                                </td>
                              </>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div className="tm-empty">
                    <strong>No attributed ad traffic yet</strong>
                    Use the Test Ad Link Builder below to open a tagged URL, complete the quiz, and switch to Live Real Traffic.
                  </div>
                )}
              </div>
            </section>

            {/* Standalone Live Ad Link Builder */}
            <LiveAdLinkCard />
          </>
        )}

        {/* ================================================================
            TAB 5: TODAY'S HOT LEADS
           ================================================================ */}
        {activeTab === 'leads' && (
          <section className="tm-panel">
            <div className="tm-panel-head">
              <div className="tm-panel-title-wrap">
                <div className="tm-panel-title-row">
                  <h2 className="tm-panel-title">Today&apos;s Hot Leads (Unpurchased, Non-Unsubscribed)</h2>
                  <ScopeBadge scope={scope} />
                </div>
                <p className="tm-panel-sub">
                  Ranked by calibrated 7-day buy probability and multi-action Expected Value (X-Style EV: test margin +
                  Advisor + $2,495 System LTV − unsubscribe penalty) with additive reason chips.
                </p>
              </div>
            </div>
            <div className="tm-panel-body-flush">
              {report && report.hot_leads.length > 0 ? (
                <div className="tm-table-wrap">
                  <table className="tm-table">
                    <thead>
                      <tr>
                        <th># · Lead</th>
                        <th>Calibrated Buy Prob</th>
                        <th className="tm-num">Expected Value (X-Style EV)</th>
                        <th>Reason Chips</th>
                        <th>Offer</th>
                        <th>Reminder Status</th>
                        <th className="tm-num">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.hot_leads.map((lead, idx) => {
                        const effectiveStatus = sentEmails[lead.email] ?? lead.reminder_status;
                        const alreadySent =
                          effectiveStatus === 'sent' || effectiveStatus === 'preview';
                        const canSendReminder =
                          !lead.is_synthetic &&
                          lead.reminder_opt_in &&
                          !lead.unsubscribed &&
                          !alreadySent;

                        return (
                          <tr key={lead.email}>
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                  <span className="mono" style={{ color: 'var(--tm-ink-3)', fontSize: 11.5 }}>
                                    #{idx + 1}
                                  </span>
                                  <strong className="mono" style={{ fontSize: 12.5 }}>
                                    {lead.email}
                                  </strong>
                                  <span
                                    className={`tm-badge ${
                                      lead.is_synthetic ? 'tm-badge-fake' : 'tm-badge-real'
                                    }`}
                                  >
                                    {lead.is_synthetic ? 'FAKE' : 'REAL'}
                                  </span>
                                </div>
                                <span style={{ fontSize: 11.5, color: 'var(--tm-ink-3)' }}>
                                  {lead.source_label}
                                  {lead.issued_at ? ` · ${fmtDateTime(lead.issued_at)}` : ''}
                                </span>
                              </div>
                            </td>
                            <td>
                              <div className="tm-prob-wrap">
                                <span className="mono" style={{ fontWeight: 700, minWidth: 42 }}>
                                  {fmtPct(lead.buy_probability, 0)}
                                </span>
                                <span className="tm-prob-bar">
                                  <span
                                    className="tm-prob-fill"
                                    style={{ width: `${Math.min(100, Math.round(lead.buy_probability * 100))}%` }}
                                  />
                                </span>
                              </div>
                            </td>
                            <td className="tm-num">
                              {lead.expected_ltv_cents !== null ? (
                                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1 }}>
                                  <strong style={{ color: 'var(--tm-ink)' }}>
                                    {fmtCents(lead.expected_ltv_cents)}
                                  </strong>
                                  <span style={{ fontSize: 10.5, color: 'var(--tm-ink-3)' }}>
                                    test + advisor + $2,495 EV
                                  </span>
                                </div>
                              ) : (
                                <span style={{ color: 'var(--tm-ink-3)' }}>—</span>
                              )}
                            </td>
                            <td>
                              <div className="tm-chips">
                                {lead.reasons.map((chip, cIdx) => (
                                  <span
                                    key={cIdx}
                                    className="tm-chip"
                                    data-dir={chip.delta_pct > 0 ? 'pos' : chip.delta_pct < 0 ? 'neg' : 'flat'}
                                  >
                                    {chip.label}
                                  </span>
                                ))}
                              </div>
                            </td>
                            <td>
                              <div className="mono" style={{ fontSize: 12 }}>
                                <strong>{lead.offer_code}</strong>
                              </div>
                              <div style={{ fontSize: 11, color: 'var(--tm-ink-3)' }}>
                                {fmtDollarsWhole(lead.discount_cents)} off · {lead.arm}
                              </div>
                            </td>
                            <td>
                              {lead.unsubscribed ? (
                                <span className="tm-badge tm-badge-danger">Unsubscribed</span>
                              ) : !lead.reminder_opt_in ? (
                                <span className="tm-badge tm-badge-neutral">Not Opted In</span>
                              ) : alreadySent ? (
                                <span className="tm-badge tm-badge-glacier">
                                  {effectiveStatus === 'preview' ? 'Preview Logged' : 'Reminder Sent'}
                                </span>
                              ) : (
                                <span className="tm-badge tm-badge-real">Opted In · Eligible</span>
                              )}
                            </td>
                            <td className="tm-num">
                              <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                <button
                                  type="button"
                                  className="tm-btn-ghost"
                                  onClick={() => handleInspectJourney(lead.email)}
                                >
                                  Inspect Journey →
                                </button>
                                {!lead.is_synthetic && (
                                  <button
                                    type="button"
                                    className="tm-btn-primary"
                                    disabled={!canSendReminder || sendingEmail === lead.email}
                                    title={
                                      canSendReminder
                                        ? 'Send immediate follow-up reminder via Resend'
                                        : 'Lead must be opted-in, unsubscribed=false, and not yet reminded'
                                    }
                                    onClick={() => void handleTriggerReminder(lead.email)}
                                  >
                                    {sendingEmail === lead.email ? 'Sending…' : 'Send Reminder Now'}
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="tm-empty">
                  <strong>No unpurchased hot leads in this scope</strong>
                  {scope === 'real'
                    ? 'Claim an offer with a test email without purchasing to see it scored and ranked live here.'
                    : 'Run a simulation step to populate synthetic leads.'}
                </div>
              )}
            </div>
          </section>
        )}

        {/* ================================================================
            TAB 6: VISITOR X-RAY (SEARCH BY EMAIL)
           ================================================================ */}
        {activeTab === 'xray' && (
          <div className="tm-xray-layout">
            {/* Left Master List */}
            <aside className="tm-xray-sidebar" aria-label="Visitor search list">
              <div className="tm-xray-search-box">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>Search Visitors</strong>
                  <ScopeBadge scope={scope} />
                </div>
                <input
                  type="search"
                  className="tm-input"
                  placeholder="Filter by email, code, or source…"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  aria-label="Search visitors by email"
                />
                <span style={{ fontSize: 11, color: 'var(--tm-ink-3)' }}>
                  {visitorsLoading
                    ? 'Searching…'
                    : `${fmtInt(visitors.length)} matching ${scope === 'synthetic' ? 'fake' : 'real'} records`}
                </span>
              </div>

              <div className="tm-xray-list">
                {visitors.length === 0 ? (
                  <div className="tm-empty" style={{ padding: '24px 14px' }}>
                    {visitorsLoading ? 'Loading…' : 'No visitors found matching query.'}
                  </div>
                ) : (
                  visitors.map((v) => (
                    <button
                      key={`${v.email}-${v.visitor_id}`}
                      type="button"
                      className="tm-xray-item"
                      data-selected={selectedEmail === v.email}
                      onClick={() => setSelectedEmail(v.email)}
                    >
                      <div className="tm-xray-item-top">
                        <span className="tm-xray-email">{v.email || v.visitor_id}</span>
                        <span className={`tm-badge ${v.is_synthetic ? 'tm-badge-fake' : 'tm-badge-real'}`}>
                          {v.is_synthetic ? 'FAKE' : 'REAL'}
                        </span>
                      </div>
                      <div className="tm-xray-meta">
                        <span>
                          {v.utm_source}
                          {v.offer_code ? ` · ${v.offer_code}` : ''}
                        </span>
                        <span
                          style={{
                            fontWeight: 600,
                            color: v.purchased ? 'var(--tm-emerald)' : 'var(--tm-ink-3)',
                          }}
                        >
                          {v.purchased ? 'Purchased' : v.offer_code ? 'Claimed' : 'Visited'}
                        </span>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </aside>

            {/* Right Chronological Journey Detail */}
            <section className="tm-xray-detail" aria-label="Visitor chronological journey">
              {detailLoading && (
                <div className="tm-panel">
                  <div className="tm-empty">Loading full chronological journey…</div>
                </div>
              )}

              {detailError && !detailLoading && (
                <div className="tm-toast" data-tone="error">
                  <span>{detailError}</span>
                </div>
              )}

              {!detailLoading && !detailError && !visitorDetail && (
                <div className="tm-panel">
                  <div className="tm-empty">
                    <strong>Select an email on the left to X-ray their full journey</strong>
                    Inspect ad attribution, adaptive branch answers, exact Claude Sleep Brief, locked offer
                    propensity, email lifecycle, order receipt, and immutable event timeline.
                  </div>
                </div>
              )}

              {visitorDetail && !detailLoading && (
                <>
                  {/* Identity & Attribution Card */}
                  <div className="tm-panel">
                    <div className="tm-panel-head">
                      <div className="tm-panel-title-wrap">
                        <div className="tm-panel-title-row">
                          <h2 className="tm-panel-title mono">{visitorDetail.email}</h2>
                          <span
                            className={`tm-badge ${
                              visitorDetail.is_synthetic ? 'tm-badge-fake' : 'tm-badge-real'
                            }`}
                          >
                            {visitorDetail.is_synthetic ? 'SYNTHETIC · LABELLED FAKE' : 'LIVE · REAL VISITOR'}
                          </span>
                          {visitorDetail.branch_key !== '—' && (
                            <span className="tm-badge tm-badge-glacier">
                              Branch: {visitorDetail.branch_key}
                            </span>
                          )}
                        </div>
                        <p className="tm-panel-sub mono">
                          visitor_id: {visitorDetail.visitor_id} · first_seen:{' '}
                          {fmtDateTime(visitorDetail.first_seen_at)}
                        </p>
                      </div>
                    </div>
                    <div className="tm-panel-body">
                      <div className="tm-kv-grid">
                        <div className="tm-kv">
                          <span className="tm-kv-k">utm_source</span>
                          <span className="tm-kv-v">{visitorDetail.attribution.utm_source}</span>
                        </div>
                        <div className="tm-kv">
                          <span className="tm-kv-k">utm_medium</span>
                          <span className="tm-kv-v">{visitorDetail.attribution.utm_medium}</span>
                        </div>
                        <div className="tm-kv">
                          <span className="tm-kv-k">utm_campaign</span>
                          <span className="tm-kv-v">{visitorDetail.attribution.utm_campaign}</span>
                        </div>
                        <div className="tm-kv">
                          <span className="tm-kv-k">ad_id</span>
                          <span className="tm-kv-v mono">{visitorDetail.attribution.ad_id}</span>
                        </div>
                        <div className="tm-kv">
                          <span className="tm-kv-k">utm_content</span>
                          <span className="tm-kv-v">{visitorDetail.attribution.utm_content}</span>
                        </div>
                        <div className="tm-kv">
                          <span className="tm-kv-k">referrer</span>
                          <span className="tm-kv-v">{visitorDetail.attribution.referrer}</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Offer + Order Cards Side by Side */}
                  <div className="tm-grid-2">
                    <div className="tm-panel">
                      <div className="tm-panel-head">
                        <div className="tm-panel-title-row">
                          <h3 className="tm-panel-title">Locked Offer &amp; Policy Audit</h3>
                          <ScopeBadge scope={scope} />
                        </div>
                      </div>
                      <div className="tm-panel-body">
                        {visitorDetail.offer ? (
                          <div className="tm-kv-grid">
                            <div className="tm-kv">
                              <span className="tm-kv-k">Code (Immutable)</span>
                              <span className="tm-kv-v mono" style={{ fontWeight: 700 }}>
                                {visitorDetail.offer.code}
                              </span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Discount / Final</span>
                              <span className="tm-kv-v mono">
                                {fmtDollarsWhole(visitorDetail.offer.discount_cents)} off →{' '}
                                {fmtDollarsWhole(visitorDetail.offer.final_price_cents)}
                              </span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Assignment Arm</span>
                              <span className="tm-kv-v mono">{visitorDetail.offer.arm}</span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Policy Version</span>
                              <span className="tm-kv-v mono">{visitorDetail.offer.policy_version}</span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Propensity Score</span>
                              <span className="tm-kv-v mono">
                                {visitorDetail.offer.propensity_score.toFixed(4)}
                                {visitorDetail.offer.is_exploration ? ' (explore)' : ''}
                              </span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Retake Count</span>
                              <span className="tm-kv-v mono">{visitorDetail.offer.retake_count}</span>
                            </div>
                          </div>
                        ) : (
                          <p style={{ margin: 0, color: 'var(--tm-ink-3)' }}>No offer claimed yet.</p>
                        )}
                      </div>
                    </div>

                    <div className="tm-panel">
                      <div className="tm-panel-head">
                        <div className="tm-panel-title-row">
                          <h3 className="tm-panel-title">Order &amp; Receipt</h3>
                          {visitorDetail.order ? (
                            <span className="tm-badge tm-badge-real">REDEEMED</span>
                          ) : (
                            <span className="tm-badge tm-badge-neutral">UNPURCHASED</span>
                          )}
                        </div>
                      </div>
                      <div className="tm-panel-body">
                        {visitorDetail.order ? (
                          <div className="tm-kv-grid">
                            <div className="tm-kv">
                              <span className="tm-kv-k">Order ID</span>
                              <span className="tm-kv-v mono">{visitorDetail.order.order_id}</span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Net Paid</span>
                              <span className="tm-kv-v mono" style={{ fontWeight: 700, color: 'var(--tm-emerald)' }}>
                                {fmtCents(visitorDetail.order.net_cents)}
                              </span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Gross / Discount</span>
                              <span className="tm-kv-v mono">
                                {fmtCents(visitorDetail.order.gross_cents)} −{' '}
                                {fmtCents(visitorDetail.order.discount_cents)}
                              </span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Payment Mode</span>
                              <span className="tm-kv-v mono">{visitorDetail.order.payment_mode}</span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Payment Ref</span>
                              <span className="tm-kv-v mono">{visitorDetail.order.payment_ref}</span>
                            </div>
                            <div className="tm-kv">
                              <span className="tm-kv-k">Purchased At</span>
                              <span className="tm-kv-v mono">{fmtDateTime(visitorDetail.order.purchased_at)}</span>
                            </div>
                          </div>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <p style={{ margin: 0, color: 'var(--tm-ink-3)' }}>
                              No order completed yet.
                            </p>
                            {!visitorDetail.is_synthetic &&
                              visitorDetail.reminder_opt_in &&
                              !visitorDetail.unsubscribed_at && (
                                <div>
                                  <button
                                    type="button"
                                    className="tm-btn-primary"
                                    disabled={sendingEmail === visitorDetail.email}
                                    onClick={() => void handleTriggerReminder(visitorDetail.email)}
                                  >
                                    {sendingEmail === visitorDetail.email
                                      ? 'Sending Reminder…'
                                      : 'Send Reminder Now'}
                                  </button>
                                </div>
                              )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Email Lifecycle Card */}
                  <div className="tm-panel">
                    <div className="tm-panel-head">
                      <div className="tm-panel-title-row">
                        <h3 className="tm-panel-title">Email Outbox &amp; Webhook Lifecycle</h3>
                        <span
                          className={`tm-badge ${
                            visitorDetail.unsubscribed_at
                              ? 'tm-badge-danger'
                              : visitorDetail.reminder_opt_in
                                ? 'tm-badge-real'
                                : 'tm-badge-neutral'
                          }`}
                        >
                          {visitorDetail.unsubscribed_at
                            ? `Unsubscribed ${fmtDateTime(visitorDetail.unsubscribed_at)}`
                            : visitorDetail.reminder_opt_in
                              ? '48h Reminder Opted In'
                              : 'No Reminder Opt-In'}
                        </span>
                      </div>
                    </div>
                    <div className="tm-panel-body-flush">
                      {visitorDetail.email_jobs.length > 0 ? (
                        <div className="tm-table-wrap">
                          <table className="tm-table">
                            <thead>
                              <tr>
                                <th>Job Type</th>
                                <th>Status</th>
                                <th>Sent</th>
                                <th>Delivered</th>
                                <th>Opened</th>
                                <th>Clicked</th>
                              </tr>
                            </thead>
                            <tbody>
                              {visitorDetail.email_jobs.map((job, idx) => (
                                <tr key={`${job.job_type}-${idx}`}>
                                  <td className="mono">{job.job_type}</td>
                                  <td>
                                    <span
                                      className={`tm-badge ${
                                        job.status === 'sent'
                                          ? 'tm-badge-real'
                                          : job.status === 'failed'
                                            ? 'tm-badge-danger'
                                            : 'tm-badge-neutral'
                                      }`}
                                    >
                                      {job.status}
                                    </span>
                                  </td>
                                  <td className="mono">{fmtDateTime(job.sent_at)}</td>
                                  <td className="mono">{fmtDateTime(job.delivered_at)}</td>
                                  <td className="mono">{fmtDateTime(job.opened_at)}</td>
                                  <td className="mono">{fmtDateTime(job.clicked_at)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="tm-empty" style={{ padding: 20 }}>
                          No email jobs recorded for this visitor.
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Exact AI Sleep Brief Shown */}
                  <div className="tm-panel">
                    <div className="tm-panel-head">
                      <div className="tm-panel-title-row">
                        <h3 className="tm-panel-title">Exact AI Sleep Brief Shown</h3>
                        {visitorDetail.brief && (
                          <span
                            className={`tm-badge ${
                              visitorDetail.brief.result_source === 'claude'
                                ? 'tm-badge-glacier'
                                : 'tm-badge-neutral'
                            }`}
                          >
                            {visitorDetail.brief.result_source}
                            {visitorDetail.brief.model_id ? ` · ${visitorDetail.brief.model_id}` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="tm-panel-body">
                      {visitorDetail.brief ? (
                        <div className="tm-brief-box">
                          <h4 className="tm-brief-headline">{visitorDetail.brief.headline}</h4>
                          <p style={{ margin: 0, color: 'var(--tm-ink-2)' }}>
                            {visitorDetail.brief.pattern_summary}
                          </p>
                          <div className="tm-brief-grid">
                            <div className="tm-brief-field">
                              <h4>Physiology Insight</h4>
                              <p>{visitorDetail.brief.physiology_insight}</p>
                            </div>
                            <div className="tm-brief-field">
                              <h4>Why the Patch Matters</h4>
                              <p>{visitorDetail.brief.patch_value}</p>
                            </div>
                            <div className="tm-brief-field">
                              <h4>Tonight&apos;s Experiment</h4>
                              <p>{visitorDetail.brief.tonight_experiment}</p>
                            </div>
                            <div className="tm-brief-field">
                              <h4>1:1 Sleep Advisor Question</h4>
                              <p>{visitorDetail.brief.advisor_question}</p>
                            </div>
                          </div>
                        </div>
                      ) : (
                        <p style={{ margin: 0, color: 'var(--tm-ink-3)' }}>
                          Sleep Brief not generated yet for this session.
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Answers & Adaptive Branch */}
                  <div className="tm-panel">
                    <div className="tm-panel-head">
                      <div className="tm-panel-title-row">
                        <h3 className="tm-panel-title">Night Audit Answers &amp; Branch</h3>
                        <span className="tm-badge tm-badge-glacier">
                          {visitorDetail.branch_key}
                        </span>
                      </div>
                    </div>
                    <div className="tm-panel-body-flush">
                      {resolvedVisitorAnswers.length > 0 ? (
                        <div className="tm-table-wrap">
                          <table className="tm-table">
                            <thead>
                              <tr>
                                <th>Step</th>
                                <th>Question</th>
                                <th>Selected Answer</th>
                                <th className="tm-num">Latency</th>
                              </tr>
                            </thead>
                            <tbody>
                              {resolvedVisitorAnswers.map((ans) => (
                                <tr key={`${ans.step_index}-${ans.question_key}`}>
                                  <td className="mono">Q{ans.step_index + 1}</td>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                      <span style={{ fontWeight: 500, color: 'var(--tm-ink)' }}>
                                        {ans.question_label}
                                      </span>
                                      <span
                                        className="mono"
                                        style={{ fontSize: 10.5, color: 'var(--tm-ink-3)' }}
                                      >
                                        {ans.question_key}
                                      </span>
                                    </div>
                                  </td>
                                  <td>
                                    <strong>{ans.answer_label}</strong>
                                  </td>
                                  <td className="tm-num">{fmtDuration(ans.latency_ms)}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <div className="tm-empty" style={{ padding: 20 }}>
                          No recorded quiz answers.
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Vertical Immutable Events Timeline */}
                  <div className="tm-panel">
                    <div className="tm-panel-head">
                      <div className="tm-panel-title-row">
                        <h3 className="tm-panel-title">
                          Immutable Event Timeline ({fmtInt(visitorDetail.events.length)})
                        </h3>
                        <ScopeBadge scope={scope} />
                      </div>
                    </div>
                    <div className="tm-panel-body">
                      {visitorDetail.events.length > 0 ? (
                        <div className="tm-timeline">
                          {visitorDetail.events.map((ev) => {
                            const kind = ev.event_type.includes('order') || ev.event_type.includes('checkout')
                              ? 'order'
                              : ev.event_type.includes('offer')
                                ? 'offer'
                                : ev.event_type.includes('email')
                                  ? 'email'
                                  : 'default';
                            return (
                              <div key={String(ev.id)} className="tm-tl-item">
                                <span className="tm-tl-dot" data-kind={kind} aria-hidden="true" />
                                <div className="tm-tl-head">
                                  <span className="tm-tl-type">{ev.event_type}</span>
                                  <span className="tm-tl-time">{fmtDateTime(ev.occurred_at)}</span>
                                </div>
                                {ev.detail && ev.detail !== '{}' && (
                                  <pre className="tm-tl-detail">{ev.detail}</pre>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <div className="tm-empty" style={{ padding: 16 }}>
                          No append-only events logged.
                        </div>
                      )}
                    </div>
                  </div>
                </>
              )}
            </section>
          </div>
        )}

        {/* ================================================================
            TAB 7: 1-PAGE LEARNING PLAN
           ================================================================ */}
        {activeTab === 'plan' && (
          <article className="tm-plan-sheet">
            <div className="tm-plan-hero">
              <span className="tm-eyebrow">ORIENT SLEEP · ONE-PAGE MEASUREMENT CONTRACT</span>
              <h2>30-Day Learning Plan</h2>
              <p>
                How we turn the 45-second Night Audit quiz into a self-improving acquisition and pricing engine for
                the $25 Overnight Thermal Sleep Test—without letting personalized discounts corrupt our causal
                measurement.
              </p>
            </div>

            <div className="tm-plan-grid">
              <section className="tm-plan-card">
                <h3>1. How Discounts Are Assigned</h3>
                <ul>
                  <li>
                    <strong>30% Uniform Random Holdout:</strong> Assigns $3 off ($22), $6 off ($19), or $10 off ($15)
                    with exact propensity <code className="mono">1/3</code>—our unbiased truth set for intent
                    ranking, price elasticity, and SRM health checks.
                  </li>
                  <li>
                    <strong>70% Contextual Thompson-Sampling Bandit:</strong> Optimizes expected net contribution{' '}
                    <code className="mono">θ · ($25 − $11 COGS − d)</code> with a 10% internal exploration floor so
                    learning never collapses.
                  </li>
                  <li>
                    <strong>Ethical Pricing Guardrail:</strong> Clinical sleep symptoms (Q1 disruption, Q2 adaptive
                    branch details, Q4 frequency) <em>never</em> raise price; only commercial readiness/objection
                    context informs discount allocation.
                  </li>
                  <li>
                    <strong>Immutable First-Claim Lock:</strong> <code className="mono">UNIQUE(email_normalized)</code>{' '}
                    locks the first code, discount, arm, and propensity forever so retaking the quiz cannot game
                    pricing.
                  </li>
                </ul>
              </section>

              <section className="tm-plan-card">
                <h3>2. What We Record (First-Party Log)</h3>
                <ul>
                  <li>
                    <strong>Ad Attribution:</strong> First-touch <code className="mono">utm_source</code>,{' '}
                    <code className="mono">utm_campaign</code>, <code className="mono">ad_id</code>, and referrer.
                  </li>
                  <li>
                    <strong>Branch-Aware Exposures:</strong> Logs <code className="mono">shown</code>,{' '}
                    <code className="mono">answered</code>, and <code className="mono">bypassed_by_branch</code> plus
                    latency so Q2&apos;s four branches never skew drop-off; 30-min idle separates pending from drops.
                  </li>
                  <li>
                    <strong>Zero-PII AI Sleep Briefs:</strong> Exact Claude or deterministic fallback brief stored in{' '}
                    <code className="mono">ai_results</code>; zero email or contact PII ever sent to the LLM.
                  </li>
                  <li>
                    <strong>Offers, Resend Outbox &amp; Atomic Orders:</strong> Logged with arm, policy version,
                    propensity, webhook delivery/open/click/unsubscribe state, and single-use{' '}
                    <code className="mono">UNIQUE(offer_id)</code> checkout, all behind an{' '}
                    <code className="mono">is_synthetic</code> firewall.
                  </li>
                </ul>
              </section>

              <section className="tm-plan-card" data-tone="can">
                <h3>3. What We CAN Conclude After 30 Days</h3>
                <ul>
                  <li>
                    <strong>De-Confounded Predictive Intent per Answer:</strong> Price-stratified 7-day conversion on
                    the 30% holdout with 95% Wilson/MOVER intervals and Benjamini-Hochberg FDR control—exposing where
                    naive overall conversion misleads.
                  </li>
                  <li>
                    <strong>Price Elasticity ($15 / $19 / $22):</strong> Exact conversion rate and post-COGS net
                    contribution across all three discount tiers.
                  </li>
                  <li>
                    <strong>Bandit Profit Lift:</strong> Whether the 70% contextual bandit beats random pricing on
                    net contribution per claimant, verified by chi-square SRM checks and IPS / SNIPS / DR off-policy
                    evaluation.
                  </li>
                  <li>
                    <strong>Exact Funnel, Branch &amp; Ad Quality:</strong> Per-question &amp; per-branch drop-off,
                    median answer latency, and full-funnel net revenue per visitor by ad link.
                  </li>
                </ul>
              </section>

              <section className="tm-plan-card" data-tone="cannot">
                <h3>4. What We CANNOT Conclude After 30 Days</h3>
                <ul>
                  <li>
                    <strong>Predictive Intent ≠ Causal Question Effect:</strong> Answering &ldquo;This week&rdquo;
                    predicts purchase; rewriting copy to nudge people into picking it does not create demand.
                  </li>
                  <li>
                    <strong>No $0 Full-Price or No-Quiz Control:</strong> We measure relative lift across $3 / $6 /
                    $10 off and bandit vs. random—not absolute quiz incrementality or undiscounted $25 demand.
                  </li>
                  <li>
                    <strong>Mature $2,495 Orient Sleep System LTV:</strong> 30 days is too short for late-month test
                    buyers to ship, wear the patch, complete a 1:1 Advisor review, and upgrade to the $2,495 system.
                  </li>
                  <li>
                    <strong>Fine-Grained 4-Way Interactions:</strong> Sparse slices (specific ad × Q2 branch ×
                    frequency × discount) stay exploratory until Month 2–3.
                  </li>
                </ul>
              </section>
            </div>

            <section className="tm-plan-card" data-tone="roadmap">
              <h3>
                <span>5. Month-2 Roadmap (Closing the 4 30-Day Gaps)</span>
                <span className="tm-badge tm-badge-glacier">CLOSED-LOOP UPGRADE PATH</span>
              </h3>
              <div className="tm-roadmap-grid">
                <div className="tm-roadmap-item">
                  <div className="tm-roadmap-item-head">
                    <span className="tm-roadmap-item-title">
                      Randomized <code className="mono">quiz_version</code> A/B Test
                    </span>
                    <span className="tm-badge tm-badge-neutral">MONTH 2</span>
                  </div>
                  <p>
                    Randomize visitors across <code className="mono">quiz_version</code> copy and framing variants to
                    isolate causal quiz-design lift from observational answer intent.
                  </p>
                </div>

                <div className="tm-roadmap-item">
                  <div className="tm-roadmap-item-head">
                    <span className="tm-roadmap-item-title">10% Direct-PDP / $0-Credit Control</span>
                    <span className="tm-badge tm-badge-neutral">MONTH 2</span>
                  </div>
                  <p>
                    Hold back 10% of ad traffic to a Direct-PDP / <code className="mono">$0</code>-credit control arm
                    to measure absolute Night Audit incrementality and undiscounted $25 baseline demand.
                  </p>
                </div>

                <div className="tm-roadmap-item">
                  <div className="tm-roadmap-item-head">
                    <span className="tm-roadmap-item-title">
                      5-Day Advisor Surrogate LTV + Kaplan-Meier Survival
                    </span>
                    <span className="tm-badge tm-badge-neutral">MONTH 2</span>
                  </div>
                  <p>
                    Combine 5-day 1:1 Sleep Advisor bookings as an early surrogate LTV signal with right-censored
                    Kaplan-Meier upgrade curves for the $2,495 Orient Sleep System.
                  </p>
                </div>

                <div className="tm-roadmap-item">
                  <div className="tm-roadmap-item-head">
                    <span className="tm-roadmap-item-title">Doubly Robust OPE + BH-FDR Control</span>
                    <span className="tm-badge tm-badge-real">LIVE IN RUST</span>
                  </div>
                  <p>
                    Already active in the Rust analytics engine today: cross-fitted Doubly Robust (DR) off-policy
                    evaluation (Tab 2) and Benjamini-Hochberg FDR q-values across all 40 options (Tab 1) guard against
                    variance and false discoveries on sparse slices.
                  </p>
                </div>
              </div>
            </section>
          </article>
        )}
      </main>
    </div>
  );
}

export default TeamPage;
