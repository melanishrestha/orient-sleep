export type Scope = 'synthetic' | 'real';
export type ArmType = 'bandit' | 'random_holdout';
export type TeamTab = 'overview' | 'pricing' | 'acquisition' | 'people' | 'method';

export function assertNever(value: never): never {
  throw new Error(`Unhandled variant: ${String(value)}`);
}

export interface QuizOption {
  index: number;
  label: string;
  short_tag: string;
}

export interface QuizQuestion {
  step_index: number;
  key: string;
  branch_key: string;
  eyebrow: string;
  title: string;
  subtitle?: string | null;
  options: QuizOption[];
}

export interface QuizSchemaResponse {
  quiz_version: string;
  total_steps: number;
  list_price_cents: number;
  discount_tiers_cents: number[];
  q1: QuizQuestion;
  q2_branches: Record<string, QuizQuestion>;
  shared_questions: QuizQuestion[];
  /** Indexed by the Q1 answer, then the Q2 answer. */
  night_profiles: NightProfile[][];
}

/** 0 low, 1 slight, 2 some, 3 high, 4 peak. */
export type HeatLevel = 0 | 1 | 2 | 3 | 4;

/** What the quiz answers suggest about the night. Inferred by the engine, never measured. */
export interface NightProfile {
  heat: 'likely' | 'possible' | 'unlikely';
  match_label: string;
  match_sub: string;
  /** Percent, indexed by the Q3 answer, then the Q4 answer. */
  match_pct: number[][];
  /** Half-hour slots from 10 PM, `end` exclusive. Null when heat looks unlikely. */
  window: { start: number; end: number; peak: number } | null;
  window_label: string;
  window_sub: string;
  callout: string;
  measure: string;
  stages: Array<{
    label: string;
    kind: 'onset' | 'deep' | 'rem' | 'light';
    start: number;
    span: number;
  }>;
  slots: Array<{ time: string; level: HeatLevel; note: string }>;
  drivers: Array<{ label: string; level: HeatLevel }>;
}

export interface SleepBrief {
  headline: string;
  pattern_summary: string;
  physiology_insight: string;
  patch_value: string;
  tonight_experiment: string;
  advisor_question: string;
  curve_profile: 'heat_spike' | 'rem_3am' | 'delayed_onset' | 'flat_recovery';
  result_source: 'claude' | 'rules_fallback';
  model_id: string;
}

export interface QuizResultResponse {
  attempt_id: string;
  branch_key: string;
  cached: boolean;
  answers?: Record<number, number>;
  brief: SleepBrief;
  created_at?: number;
}

export interface OfferSummary {
  offer_id: string;
  code: string;
  list_price_cents: number;
  discount_cents: number;
  final_price_cents: number;
  arm: ArmType;
  policy_version: string;
  propensity_score: number;
  is_retake_return: boolean;
  redeemed: boolean;
  email_status: string;
}

export type CheckStatus = 'pending' | 'passed' | 'failed';

export interface CheckoutApplyResponse {
  valid?: boolean;
  ok?: boolean;
  redeemed?: boolean;
  code?: string;
  offer_id?: string | null;
  attempt_id?: string | null;
  list_price_cents?: number;
  discount_cents?: number;
  final_price_cents?: number;
  reason?: string;
  error?: string;
  message?: string;
  offer?: Partial<OfferSummary>;
}

export interface SrmCheck {
  observed: number[];
  expected?: number[];
  expected_ratios?: number[];
  chi_square: number;
  p_value: number;
  passed: boolean;
  is_alert?: boolean;
  total_n?: number;
  min_n?: number;
  status?: CheckStatus;
}

export interface TeamKpis {
  total_visits: number;
  quiz_completed: number;
  total_offers: number;
  total_orders: number;
  total_net_revenue_cents: number;
  total_net_contribution_cents: number;
  avg_discount_cents: number;
  unsubscribed_count: number;
  overall_conv_rate: number;
  mature_offers: number;
  immature_offers: number;
  orders_7d: number;
  conv_rate_7d: number;
  net_contribution_per_claimant_cents: number;
  bandit_lift_cents: number;
}

export interface IntentSignalRow {
  step_index: number;
  question_key: string;
  question_title: string;
  branch_key: string;
  answer_index: number;
  answer_label: string;
  short_tag: string;
  naive_rate: number;
  deconfounded_rate: number;
  lift_pp: number;
  ci_low_pp: number;
  ci_high_pp: number;
  p_value: number;
  fdr_q_value: number;
  fdr_significant: boolean;
  sample_n: number;
  mature_random_n: number;
  avg_discount_bandit_cents: number;
  naive_misleading: boolean;
  misleading_reason: string | null;
}

export interface ArmMetrics {
  arm: string;
  total_offers: number;
  mature_offers: number;
  orders_7d: number;
  conv_rate_7d: number;
  conv_ci_low: number;
  conv_ci_high: number;
  avg_discount_cents: number;
  net_revenue_cents: number;
  net_contribution_cents: number;
  net_contribution_per_claimant_cents: number;
  discount_share_300: number;
  discount_share_600: number;
  discount_share_1000: number;
}

export interface PriceTierMetrics {
  discount_cents: number;
  final_price_cents: number;
  margin_per_order_cents: number;
  random_mature_offers: number;
  random_orders_7d: number;
  deconfounded_conv_rate: number;
  ci_low: number;
  ci_high: number;
  expected_net_contribution_cents: number;
  bandit_mature_offers: number;
  bandit_orders_7d: number;
}

export interface ElasticitySegment {
  segment: string;
  segment_label: string;
  archetype: string;
  description: string;
  mature_random_offers: number;
  random_tier_offers: [number, number, number];
  mature_bandit_offers: number;
  conv_300: number;
  conv_600: number;
  conv_1000: number;
  ev_300_cents: number;
  ev_600_cents: number;
  ev_1000_cents: number;
  recommended_discount_cents: number;
  bandit_avg_discount_cents: number;
  bandit_share_300: number;
  bandit_share_600: number;
  bandit_share_1000: number;
  bandit_lift_vs_random_cents: number;
}

export interface PolicyPoint {
  policy_version: string;
  day_index: number;
  timestamp_ms: number;
  mature_observations: number;
  share_300: number;
  share_600: number;
  share_1000: number;
  bandit_net_contribution_cents: number;
  random_net_contribution_cents: number;
}

export interface PolicySegmentAllocation {
  segment: string;
  label: string;
  archetype: string;
  arm_win_probabilities: Record<string, number>;
  arm_expected_profits_cents: Record<string, number>;
  recommended_discount_cents: number;
}

export interface OffPolicyEstimate {
  policy_key: string;
  label: string;
  discount_cents: number | null;
  ips_ev_cents: number;
  ips_ci_low_cents: number;
  ips_ci_high_cents: number;
  snips_ev_cents: number;
  snips_ci_low_cents: number;
  snips_ci_high_cents: number;
  dr_ev_cents: number;
  dr_ci_low_cents: number;
  dr_ci_high_cents: number;
  effective_sample_size: number;
  matched_observations: number;
  lift_vs_best_static_cents: number;
}

export interface FunnelStage {
  stage_key: string;
  label: string;
  count: number;
  pct_of_visits: number;
  step_conversion_pct: number;
}

export interface StepDropoffRow {
  step_index: number;
  question_key: string;
  branch_key: string;
  title: string;
  shown: number;
  answered: number;
  bypassed: number;
  dropped: number;
  pending: number;
  completion_rate: number;
  dropoff_rate: number;
  median_latency_ms: number;
  info_gain_bits?: number;
  friction_label?: string;
}

export type FunnelStepRow = StepDropoffRow;

export interface OnboardingSummary {
  median_quiz_seconds: number;
  biggest_drop_step: string;
  biggest_drop_rate: number;
  slowest_step: string;
  slowest_step_seconds: number;
  highest_signal_question: string;
  highest_signal_bits: number;
  lowest_signal_question: string;
  lowest_signal_bits: number;
  partner_shares_count: number;
  heatmap_interactions_count: number;
  plain_english_headline: string;
  biggest_macro_leak_label?: string;
  biggest_macro_leak_drop_pct?: number;
  preview_taps_count?: number;
  heatmap_claim_lift_pp?: number;
}

export interface FunnelDropoffReport {
  stages: FunnelStage[];
  steps: StepDropoffRow[];
  onboarding_summary?: OnboardingSummary;
}

export interface AdAttributionRow {
  source: string;
  campaign: string;
  ad_id: string;
  visits: number;
  quiz_started?: number;
  quiz_completed: number;
  offers: number;
  mature_offers: number;
  orders: number;
  avg_discount_cents: number;
  net_revenue_cents: number;
  net_rev_per_visitor_cents: number;
  net_contribution_per_visitor_cents?: number;
  intent_index: number;
  max_cac_cents?: number;
  is_zero_cac?: boolean;
  channel_action?: 'scale' | 'hold' | 'pause' | 'organic';
}

export interface HotLeadRow {
  person_id: string;
  email: string;
  offer_code: string;
  arm: string;
  source: string;
  reminder_opt_in: boolean;
  discount_cents: number;
  buy_probability: number;
  expected_test_margin_cents: number;
  reasons: Array<{ label: string; delta_pp: number }>;
  offered_at: number;
  reminder_status: string;
  is_synthetic: boolean;
}

export interface CalibrationMetrics {
  sample_n: number;
  positives: number;
  base_rate: number;
  roc_auc: number;
  brier_score: number;
  log_loss: number;
  ece: number;
  brier_skill_score: number;
  method: string;
}

export interface LiveTelemetry {
  email_counts: Record<string, number>;
  policy_version: string;
  policy_updated_at: number | null;
  refit_gate?: { srm_blocked: boolean; srm_reason: string; evaluated_at: number } | null;
  stripe_webhooks: Array<{ outcome: string; count: number; observed_at: number }>;
}

export interface TeamReport {
  scope: Scope;
  generated_at: number;
  kpis: TeamKpis;
  srm: {
    arm_split: SrmCheck;
    random_price_split: SrmCheck;
    promotion_gate?: { total_n: number; min_n: number; status: CheckStatus };
  };
  model_calibration?: CalibrationMetrics;
  intent_leaderboard: IntentSignalRow[];
  bandit_comparison: {
    bandit: ArmMetrics;
    random_holdout: ArmMetrics;
    price_tiers: PriceTierMetrics[];
    elasticity_segments: ElasticitySegment[];
    policy_history: PolicyPoint[];
    off_policy_eval: {
      mature_observations: number;
      estimator_note: string;
      best_static_policy_key: string;
      best_static_snips_cents: number;
      policies: OffPolicyEstimate[];
    };
  };
  policy_summary: PolicySegmentAllocation[];
  funnel_dropoff: FunnelDropoffReport;
  ad_attribution: AdAttributionRow[];
  hot_leads: HotLeadRow[];
  telemetry?: LiveTelemetry;
}

export interface TeamAiMemoResponse {
  ok: boolean;
  scope: 'real' | 'synthetic';
  source: 'claude' | 'fallback';
  model_id: string;
  headline: string;
  bullets: string[];
  next_action: string;
}

export interface VisitorListMatch {
  email: string;
  person_id: string;
  offer_code: string;
  discount_cents: number;
  arm: string;
  purchased: boolean;
  unsubscribed: boolean;
  offered_at: number;
  source: string;
  campaign: string;
  ad_id: string;
  is_synthetic: boolean;
}

export interface VisitorXRay {
  scope: Scope;
  is_synthetic: boolean;
  visitor_id: string;
  person_id: string;
  email: string;
  created_at: number;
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
  branch_key: string | null;
  answers: Record<string, number>;
  exposures?: Array<{ step_index: number; question_key: string; branch_key: string; answer_index: number | null; latency_ms: number | null }>;
  ai_result: SleepBrief | null;
  offer: {
    offer_id: string;
    code: string;
    list_price_cents: number;
    discount_cents: number;
    final_price_cents: number;
    arm: string;
    policy_version: string;
    propensity_score: number;
    is_exploration: boolean;
    retake_count: number;
    issued_at: number;
  } | null;
  order: {
    order_id: string;
    gross_cents: number;
    discount_cents: number;
    net_cents: number;
    payment_mode: string;
    payment_ref: string;
    purchased_at: number;
  } | null;
  email_jobs: Array<{
    id: string;
    job_type: string;
    status: string;
    provider_message_id: string | null;
    last_error?: string | null;
    created_at: number;
    sent_at: number | null;
    delivered_at: number | null;
    opened_at: number | null;
    clicked_at: number | null;
  }>;
  events: Array<{ id: string; event_type: string; detail: Record<string, unknown>; occurred_at: number }>;
}
