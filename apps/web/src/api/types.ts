export type Scope = 'synthetic' | 'real';
export type ArmType = 'bandit' | 'random_holdout';
export type TeamTab = 'overview' | 'pricing' | 'acquisition' | 'onboarding' | 'people' | 'method';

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
  /** The saved brief failed today's safety check, so this rule-based one is shown instead. */
  substituted?: true;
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

export interface SrmCheck {
  observed: number[];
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
  segment_winners?: Record<string, number>;
}

export interface PolicySegmentAllocation {
  segment: string;
  segment_label: string;
  winning_discount_cents: number;
  expected_profit_cents: number;
  expected_conversion_rate: number | null;
  arm_win_probabilities: Record<string, number>;
  arm_expected_profits_cents: Record<string, number>;
  total_observations: number;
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
  cadr_ev_cents?: number;
  cadr_ci_low_cents?: number;
  cadr_ci_high_cents?: number;
  anytime_ci_low_cents?: number;
  anytime_ci_high_cents?: number;
  switch_dr_ev_cents?: number;
  max_weight?: number;
  mean_weight?: number;
}

export interface FunnelStage {
  stage_key: string;
  label: string;
  count: number;
  pct_of_visits: number | null;
  /** Null when the step has no valid denominator, or too few people to read. */
  step_conversion_pct: number | null;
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
  biggest_macro_leak_drop_pct?: number | null;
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
  /** Visits whose offers have also had seven days to buy. */
  settled_visits?: number;
  settled_contribution_per_visitor_cents?: number;
  intent_index: number;
  max_cac_cents?: number;
  is_zero_cac?: boolean;
  channel_action?: 'scale' | 'hold' | 'pause' | 'organic';
  simulated_advisor_calls?: number;
  simulated_system_orders?: number;
  simulated_system_rev_cents?: number;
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
  buy_prob_ci_low?: number;
  buy_prob_ci_high?: number;
  uncertainty_pp?: number;
  freshness_multiplier?: number;
  risk_adjusted_ev_cents?: number;
  expected_ltv_cents?: number;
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

// ---------------------------------------------------------------------------
// Onboarding section. Rates and shares are fractions from 0 to 1, `_pp` is percentage points,
// `_ms` is milliseconds. A value is null until its `status` is 'ready'.
// ---------------------------------------------------------------------------

export type OnboardingStatus = 'pending' | 'ready';
export type OnboardingVerdict = 'higher' | 'lower' | 'no_clear_difference';

export interface OnboardingShare {
  count: number;
  n: number;
  status: OnboardingStatus;
  rate: number | null;
  ci_low: number | null;
  ci_high: number | null;
}

export interface OnboardingSpread {
  n: number;
  status: OnboardingStatus;
  p25_ms: number | null;
  median_ms: number | null;
  p75_ms: number | null;
  p90_ms: number | null;
}

/** `group` minus `reference`. An association, not a cause. */
export interface OnboardingComparison {
  status: OnboardingStatus;
  group: OnboardingShare;
  reference: OnboardingShare;
  diff_pp: number | null;
  ci_low_pp: number | null;
  ci_high_pp: number | null;
  q_value: number | null;
  verdict: OnboardingVerdict | null;
}

export interface OnboardingQuestionRef {
  step_index: number;
  number: string;
  question_key: string;
  branch_key: string;
  title: string;
}

export interface OnboardingFinding {
  kind: 'quiz_leak' | 'stall' | 'best_question' | 'channel_leak' | 'behaviour_signal';
  subject_key: string | null;
  subject_label: string | null;
  /** Step key for `channel_leak`, test name for `behaviour_signal`. */
  segment_key: string | null;
  value: number | null;
  ci_low: number | null;
  ci_high: number | null;
  unit: 'share' | 'bits_per_minute' | 'pp';
  n: number;
  min_n: number;
  status: OnboardingStatus;
  /** Behaviour comparisons are looked at many times, so they need a follow-up before they are relied on. */
  exploratory?: boolean;
  /** False with status 'ready' means enough data and nothing found. */
  detected: boolean;
}

export interface OnboardingArrivalSlot {
  index: number;
  starts: number;
  finished: OnboardingShare;
}

export interface OnboardingReport {
  minimums: { group: number; arrival_cell: number; path: number; arrival_pattern: number };
  basis: {
    attempts: number;
    people: number;
    extra_attempts_excluded: number;
    in_progress: number;
    finished: number;
    claimed: number;
    mature_offers: number;
    bought_7d: number;
  };
  findings: OnboardingFinding[];
  landing: {
    recorded: boolean;
    recorded_since: number | null;
    views: number;
    started: OnboardingShare;
  };
  survival: Array<{
    /** 'all' or a Q2 branch key. */
    branch_key: string;
    starts: number;
    points: Array<{
      /** 'q1' to 'q7', 'finished', 'claimed'. */
      key: string;
      still_in: OnboardingShare;
      time_to_reach: OnboardingSpread;
    }>;
  }>;
  hesitation: Array<{
    question: OnboardingQuestionRef;
    everyone: OnboardingSpread;
    buyers: OnboardingSpread;
    non_buyers: OnboardingSpread;
    slow_above_ms: number | null;
    claim_slow_vs_fast: OnboardingComparison;
    buy_slow_vs_fast: OnboardingComparison;
  }>;
  second_thoughts: {
    people: OnboardingShare;
    questions: Array<{
      question: OnboardingQuestionRef;
      changed: OnboardingShare;
      top_switch: { from_label: string; to_label: string; count: number } | null;
      claim_changed_vs_kept: OnboardingComparison;
      buy_changed_vs_kept: OnboardingComparison;
    }>;
  };
  pace: {
    n: number;
    min_n: number;
    status: OnboardingStatus;
    groups: Array<{
      key: 'fast' | 'steady' | 'slow';
      from_ms: number | null;
      to_ms: number | null;
      people: number;
      claimed: OnboardingShare;
      bought: OnboardingShare;
    }>;
    claim_slow_vs_fast: OnboardingComparison;
    buy_slow_vs_fast: OnboardingComparison;
  };
  question_value: Array<{
    question: OnboardingQuestionRef;
    rank: number | null;
    median_ms: number | null;
    left_here: OnboardingShare;
    n: number;
    min_n: number;
    status: OnboardingStatus;
    answers_compared: number;
    measured_bits: number | null;
    noise_bits: number | null;
    signal_bits: number | null;
    bits_per_minute: number | null;
    q_value: number | null;
    signal_proven: boolean;
    advice: 'keep' | 'shorten' | 'move_later' | null;
  }>;
  paths: {
    n: number;
    min_n: number;
    status: OnboardingStatus;
    /** Columns 0 to 5: start, Q1 answer, Q2 answer, quiz, claim, purchase. */
    nodes: Array<{ id: string; column: number; label: string; count: number }>;
    links: Array<{ from: string; to: string; count: number }>;
    top_paths: Array<{ node_ids: string[]; count: number; share: number }>;
  };
  channels: Array<{
    channel: string;
    starts: number;
    steps: Array<{
      /** 'landing', 'q1' to 'q7', 'claim'. */
      step_key: string;
      left: OnboardingShare;
      vs_others_pp: number | null;
      vs_others_low_pp: number | null;
      vs_others_high_pp: number | null;
      q_value: number | null;
      verdict: OnboardingVerdict | null;
    }>;
    worst_step_key: string | null;
  }>;
  gaps: Array<{
    key: 'quiz_to_claim' | 'claim_to_checkout' | 'checkout_to_paid';
    from: string;
    to: string;
    moved_on: OnboardingShare;
    stalled: number;
    still_open: number;
    time: OnboardingSpread;
    /** The last bucket has no upper edge. */
    buckets: Array<{ up_to_ms: number | null; count: number }>;
  }>;
  arrivals: {
    timezone: string;
    timezone_label: string;
    n: number;
    min_n: number;
    status: OnboardingStatus;
    pattern_p_value: number | null;
    follows_clock: boolean | null;
    /** Set only when `follows_clock` is true. */
    busiest_hour: number | null;
    hours: OnboardingArrivalSlot[];
    /** Monday is 0. */
    days: OnboardingArrivalSlot[];
    cells: Array<{
      day: number;
      hour: number;
      starts: number;
      n: number;
      finish_rate: number | null;
      status: OnboardingStatus;
    }>;
  };
}

/** Observed activity on one UTC calendar day; quiet days are zeros. */
export interface DailyPoint {
  /** ISO date, YYYY-MM-DD (UTC). */
  day: string;
  visits: number;
  quiz_completed: number;
  offers: number;
  orders: number;
  net_revenue_cents: number;
}

export interface TeamReport {
  scope: Scope;
  generated_at: number;
  /** Simulated scope only: how many extra batches are loaded. One more step past the last starts over. */
  simulation?: { batches: number; max_batches: number };
  kpis: TeamKpis;
  /** First observed day through the report date, oldest first; empty when nothing has happened. */
  daily: DailyPoint[];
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
  onboarding: OnboardingReport;
  ad_attribution: AdAttributionRow[];
  hot_leads: HotLeadRow[];
  telemetry?: LiveTelemetry;
  proof: ProofReport;
  intelligence?: Record<string, unknown>;
  media_intelligence?: Record<string, unknown>;
}

/** `result` is null, and `more_needed` above zero, until every compared group has `min_sample` people. */
export interface ProofGate<T> {
  status: 'pending' | 'ready';
  n: number;
  more_needed: number;
  result: T | null;
}

export type ProofStabilityLabel = 'holds_up' | 'not_stable_yet';

export interface ProofStability {
  status: 'pending' | 'ready';
  more_needed: number;
  first_half_pp: number | null;
  second_half_pp: number | null;
  channels_checked: number;
  channels_agreeing: number;
  label: ProofStabilityLabel | null;
}

/** Random-price people only. Dates are ISO 8601 in UTC. */
export interface ProofReport {
  randomization: CheckStatus;
  /** Why the split failed or its assignment data is invalid. */
  randomization_reason?: string | null;
  min_sample: number;
  clock: ProofGate<{
    percent: number;
    expected_at: string | null;
    with_q2_percent: number;
    with_q2_expected_at: string | null;
    answers_total: number;
    answers_settled: number;
    proven: number;
    likely: number;
    could_be_luck: number;
    holdout_people_per_day: number;
    waiting_to_mature: number;
    planned_effect_pp: number;
  }>;
  answers: Array<ProofGate<{
    lift_pp: number;
    ci_low_pp: number;
    ci_high_pp: number;
    p_value: number;
    q_value: number;
    verdict: 'proven' | 'likely' | 'could_be_luck' | 'no_large_difference' | 'no_difference_yet';
    daily_q_value: number;
    daily_low_pp: number | null;
    daily_high_pp: number | null;
    faded: boolean;
    settled: boolean;
    progress_pct: number;
    more_people: number;
    expected_at: string | null;
    more_people_at_current_effect: number | null;
    stability: ProofStability;
  }> & {
    question_key: string;
    branch_key: string;
    answer_index: number;
    subject: string;
    used_for_pricing: boolean;
  }>;
  discount_response: Array<ProofGate<{
    buy_rate_300: number;
    buy_rate_600: number;
    buy_rate_1000: number;
    uplift_pp: number;
    ci_low_pp: number;
    ci_high_pp: number;
    q_value: number;
    need: 'needs_discount' | 'lift_not_worth_it' | 'buys_anyway' | 'rarely_buys' | 'not_clear_yet';
    best_discount_cents: number;
    best_is_clear: boolean;
  }> & { question_key: string; answer_index: number; subject: string }>;
  group_pricing: Array<ProofGate<{
    one_price_cents_per_100_offers: number;
    by_group_cents_per_100_offers: number;
    gain_cents_per_100_offers: number;
    ci_low_cents: number;
    ci_high_cents: number;
    gain_is_clear: boolean;
  }> & { question_key: string }>;
  questions: Array<ProofGate<{
    unique_share_pct: number | null;
    unique_low_pct: number | null;
    unique_high_pct: number | null;
    alone_share_pct: number | null;
    q_value: number;
    most_similar_question: string | null;
    similarity_pct: number | null;
    lost_pct: number | null;
    loses_more_than_others: boolean;
    verdict: 'keep' | 'shorten' | 'kept_for_pricing' | 'candidate_to_cut' | 'not_clear_yet';
  }> & { question_key: string; used_for_pricing: boolean; people_reached: number; people_lost: number }>;
  shortest_quiz: ProofGate<{ question_keys: string[]; signal_kept_pct: number }> & { target_pct: number };
  combinations: {
    status: 'pending' | 'ready';
    n: number;
    more_needed: number;
    tested: number;
    survived: number;
    top: Array<{
      subject: string;
      n: number;
      lift_pp: number;
      ci_low_pp: number;
      ci_high_pp: number;
      best_single_pp: number;
      q_value: number;
      survives: boolean;
      stability: ProofStability;
    }>;
  };
  findings: Array<{
    kind:
      | 'answer_predicts_buying'
      | 'needs_discount'
      | 'group_pricing_gain'
      | 'combination_predicts_buying'
      | 'question_worth_keeping'
      | 'shortest_quiz'
      | 'question_to_cut';
    subject: string;
    effect: number;
    unit: 'pp' | 'cents_per_100_offers' | 'pct_of_signal';
    strength: 'proven' | 'likely' | 'suggestive';
    n: number;
    stability: ProofStabilityLabel | null;
  }>;
}

/** What the product agent concludes from one scope's report. The worker decides, words and formats everything. */
export type VerdictOverall = 'working' | 'mixed' | 'not_working' | 'too_early';
export type VerdictTopic = 'pricing' | 'quiz' | 'funnel' | 'channels' | 'data_quality' | 'proof';
export type VerdictList = 'working' | 'not_working' | 'uncertain';
/** Only `strong` and `likely` items can be in `working` or `not_working`. */
export type VerdictEvidence = 'strong' | 'likely' | 'suggestive' | 'none';
/** `share` is a fraction from 0 to 1, `pp` is percentage points, `percent` is 0 to 100. */
export type VerdictUnit = 'cents_per_offer' | 'cents_per_visit' | 'share' | 'pp' | 'percent';
/** `random_group` is the only one that supports saying the price made the difference. */
export type VerdictCaveatKey =
  | 'association'
  | 'random_group'
  | 'plain_count'
  | 'early_sign'
  | 'no_clear_answer'
  | 'not_enough_people'
  | 'split_not_fair';
export type VerdictClaimKey =
  | 'split_check'
  | 'smart_pricing_vs_random'
  | 'big_discount_sales'
  | 'big_discount_earnings'
  | 'needs_big_discount'
  | 'group_pricing_gain'
  | 'answer_predicts_buying'
  | 'question_adds_little'
  | 'answer_check_progress'
  | 'behaviour_signal'
  | 'quiz_finished'
  | 'offer_claimed'
  | 'checkout_reached'
  | 'checkout_paid'
  | 'question_loses_people'
  | 'channel_value'
  | 'channel_leak'
  | 'channels_undecided';

export interface VerdictItem {
  id: string;
  topic: VerdictTopic;
  claim_key: VerdictClaimKey;
  subject: string;
  value: number | null;
  unit: VerdictUnit | null;
  range_low: number | null;
  range_high: number | null;
  n: number;
  evidence: VerdictEvidence;
  /** The report field the item was read from. */
  basis: string;
  caveat_key: VerdictCaveatKey;
  sentence: string;
  /** `caveat_key` in words. */
  caveat: string;
  /** `value` ready to show, such as "$0.41" or "17 points". */
  value_text: string | null;
}

export type VerdictActionKey =
  | 'fix_split'
  | 'pause_channel'
  | 'fix_step'
  | 'fix_question'
  | 'keep_smart_pricing'
  | 'grow_channel'
  | 'collect_more';

export interface VerdictAction {
  id: string;
  action_key: VerdictActionKey;
  subject: string;
  why_item_id: string;
  expected_effect: {
    value: number;
    unit: VerdictUnit;
    range_low: number;
    range_high: number;
    text: string;
  } | null;
  confidence: VerdictEvidence;
  sentence: string;
}

export interface VerdictPending {
  /** Offers younger than `details.offer_days` days. They count as neither buyers nor non-buyers. */
  offers_waiting: number;
  /** ISO dates (UTC): when the oldest and the newest waiting offer are ready. */
  next_ready_on: string | null;
  all_ready_on: string | null;
  sentence: string;
  questions: Array<{
    claim_key: VerdictClaimKey;
    subject: string;
    /** Counted people only, so offers still waiting go towards it. Null when the gap is too small to say. */
    more_people: number | null;
    who: 'people_with_offers' | 'random_discount_group' | 'quiz_starters';
    /** `minimum`: to pass the 20-person floor. `planned`: to finish the planned check. `current_gap`: if the gap stays as it is. */
    basis: 'minimum' | 'planned' | 'current_gap';
    expected_on: string | null;
    sentence: string;
  }>;
}

/** The exact statistics behind one claim, for the on-demand view. */
export interface VerdictStat {
  /** Matches `VerdictItem.id`. `shown` is false when the claim did not fit in its list. */
  id: string;
  claim_key: VerdictClaimKey;
  topic: VerdictTopic;
  subject: string;
  list: VerdictList;
  shown: boolean;
  basis: string;
  method: string;
  groups: Array<{
    label: string;
    /** Null where the report has no size for this one group. */
    n: number | null;
    count: number | null;
    rate: number | null;
    rate_low: number | null;
    rate_high: number | null;
    mean_cents: number | null;
  }>;
  value: number | null;
  unit: VerdictUnit | null;
  range_low: number | null;
  range_high: number | null;
  p_value: number | null;
  /** `p_value` after allowing for the other checks in its family. */
  adjusted_p: number | null;
  /** All of the above, formatted and ready to list. */
  rows: Array<{ label: string; value: string }>;
}

export interface TeamVerdictResponse {
  ok: boolean;
  scope: Scope;
  /** "Simulated data" or "Live data". Always show it. */
  scope_label: string;
  generated_at: number;
  source: 'claude' | 'rules';
  model_id: string;
  overall: VerdictOverall;
  overall_rule: { key: string; text: string };
  headline: string;
  working: VerdictItem[];
  not_working: VerdictItem[];
  uncertain: VerdictItem[];
  next: VerdictAction[];
  pending: VerdictPending;
  details: { min_group: number; offer_days: number; stats: VerdictStat[] };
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
