use crate::bandit::{
    policy_allocation_summary, refit_from_observations, thompson_win_probabilities, BanditPolicy,
    BetaArm, OfferObservation, PolicySegmentAllocation, SegmentKey,
};
use crate::hot_leads::{score_hot_leads_with_meta, train_hot_lead_model_with_events};
use crate::proof::MIN_GROUP;
use crate::{erfc_approx, wilson_95, CheckStatus, SrmCheck, SrmPromotionGate, PROMOTION_MIN_N};
use causal_engine::{
    evaluate_media_intelligence, evaluate_policy_cadr, pava_isotonic_nondecreasing,
    rank_probes_by_info_gain, sequential_srm_evalue, stable_order, stable_sort, LoggedBanditEvent,
    MediaChannelInput, MediaIntelligenceReport, ProbeCandidate, ProbeOptionDist, SequentialSrm,
};
use orion_core::{
    all_branch_keys, branch_key_for_q1, q2_for_branch, question_for_step, QuizQuestion,
    BANDIT_EXPLORE_FLOOR, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, RANDOM_HOLDOUT_PROB,
    TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const SEVEN_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const ONE_DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const DROP_IDLE_MS: i64 = 30 * 60 * 1000;
pub const MARGIN_SPREAD_CENTS: f64 =
    (TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - DISCOUNT_TIERS_CENTS[0]) as f64;

// ---------------------------------------------------------------------------
// Input Record Structs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordVisit {
    pub visit_id: String,
    pub visitor_id: String,
    pub started_at: i64,
    #[serde(default)]
    pub utm_source: Option<String>,
    #[serde(default)]
    pub utm_medium: Option<String>,
    #[serde(default)]
    pub utm_campaign: Option<String>,
    #[serde(default)]
    pub utm_content: Option<String>,
    #[serde(default)]
    pub ad_id: Option<String>,
    #[serde(default)]
    pub referrer: Option<String>,
    #[serde(default)]
    pub is_synthetic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordExposure {
    pub attempt_id: String,
    pub visit_id: String,
    pub visitor_id: String,
    pub step_index: usize,
    pub question_key: String,
    pub branch_key: String,
    pub shown_at: i64,
    #[serde(default)]
    pub answered_at: Option<i64>,
    #[serde(default)]
    pub answer_index: Option<usize>,
    #[serde(default)]
    pub latency_ms: Option<i64>,
    #[serde(default)]
    pub is_synthetic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordOffer {
    pub offer_id: String,
    pub attempt_id: String,
    pub visit_id: String,
    pub person_id: String,
    pub email: String,
    pub offer_code: String,
    pub arm: String,
    pub discount_cents: i64,
    pub list_price_cents: i64,
    pub final_price_cents: i64,
    pub propensity_score: f64,
    pub policy_version: String,
    pub segment_key: SegmentKey,
    #[serde(default)]
    pub answers: BTreeMap<usize, usize>,
    pub offered_at: i64,
    #[serde(default)]
    pub reminder_opt_in: bool,
    #[serde(default)]
    pub unsubscribed: bool,
    #[serde(default)]
    pub reminder_status: String,
    #[serde(default)]
    pub is_exploration: bool,
    #[serde(default)]
    pub is_retake_return: bool,
    #[serde(default)]
    pub is_synthetic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordOrder {
    pub order_id: String,
    pub offer_id: String,
    pub person_id: String,
    pub visit_id: String,
    pub offer_code: String,
    pub list_price_cents: i64,
    pub discount_cents: i64,
    pub net_paid_cents: i64,
    pub cogs_cents: i64,
    pub ordered_at: i64,
    #[serde(default)]
    pub advisor_call_booked: bool,
    #[serde(default)]
    pub system_ordered: bool,
    #[serde(default)]
    pub system_revenue_cents: i64,
    #[serde(default)]
    pub is_synthetic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordEvent {
    pub event_id: String,
    #[serde(default)]
    pub person_id: Option<String>,
    #[serde(default)]
    pub visit_id: Option<String>,
    #[serde(default)]
    pub offer_id: Option<String>,
    pub event_type: String,
    pub occurred_at: i64,
    #[serde(default)]
    pub is_synthetic: bool,
}

// ---------------------------------------------------------------------------
// Output Report Structs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct IsotonicTierAudit {
    pub segment: String,
    pub raw_rates: [f64; 3],
    pub isotonic_rates: [f64; 3],
    pub had_inversion: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct BackendIntelligenceSummary {
    pub engine_version: String,
    pub pricing_mode: String,
    pub contextual_pricing_active: bool,
    pub sequential_srm_max_evalue: f64,
    pub sequential_srm_safe: bool,
    pub cadr_best_policy_key: String,
    pub cadr_best_ev_cents: f64,
    pub cadr_lift_vs_best_static_cents: f64,
    pub isotonic_inversions_detected: usize,
    pub isotonic_audit: Vec<IsotonicTierAudit>,
    pub hot_lead_features: usize,
    pub hot_lead_uses_ips_aux: bool,
    pub hot_lead_mean_uncertainty_pp: f64,
    pub top_voi_question_key: Option<String>,
    pub top_voi_cents_per_min: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamReport {
    pub scope: String,
    pub generated_at: i64,
    pub kpis: TeamKpis,
    pub daily: Vec<DailyPoint>,
    pub srm: SrmReport,
    pub model_calibration: crate::CalibrationMetrics,
    pub intent_leaderboard: Vec<IntentSignalRow>,
    pub bandit_comparison: BanditComparison,
    pub policy_summary: Vec<PolicySegmentAllocation>,
    pub funnel_dropoff: FunnelDropoff,
    pub ad_attribution: Vec<AdAttributionRow>,
    pub hot_leads: Vec<HotLeadRow>,
    pub proof: crate::proof::ProofReport,
    #[serde(default)]
    pub intelligence: BackendIntelligenceSummary,
    #[serde(default)]
    pub media_intelligence: MediaIntelligenceReport,
}

/// Observed activity on one UTC calendar day. Each record counts on the day it happened.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct DailyPoint {
    pub day: String,
    pub visits: usize,
    pub quiz_completed: usize,
    pub offers: usize,
    pub orders: usize,
    pub net_revenue_cents: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamKpis {
    pub total_visits: usize,
    pub quiz_completed: usize,
    pub total_offers: usize,
    pub total_orders: usize,
    pub total_net_revenue_cents: i64,
    pub total_net_contribution_cents: i64,
    pub avg_discount_cents: f64,
    pub unsubscribed_count: usize,
    pub overall_conv_rate: f64,
    pub mature_offers: usize,
    pub immature_offers: usize,
    pub orders_7d: usize,
    pub conv_rate_7d: f64,
    pub net_contribution_per_claimant_cents: f64,
    pub bandit_lift_cents: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SrmReport {
    pub arm_split: SrmCheck,
    pub random_price_split: SrmCheck,
    pub promotion_gate: GateCheck,
    #[serde(default)]
    pub arm_sequential: Option<SequentialSrm>,
    #[serde(default)]
    pub price_sequential: Option<SequentialSrm>,
}

impl SrmReport {
    /// A split can already fail at 20 while promotion is still pending at 30.
    pub(crate) fn randomization(&self) -> CheckStatus {
        if [self.arm_split.status, self.random_price_split.status].contains(&CheckStatus::Failed) {
            CheckStatus::Failed
        } else {
            self.promotion_gate.status
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GateCheck {
    pub total_n: usize,
    pub min_n: usize,
    pub status: CheckStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IntentSignalRow {
    pub step_index: usize,
    pub question_key: String,
    pub question_title: String,
    pub branch_key: String,
    pub answer_index: usize,
    pub answer_label: String,
    pub short_tag: String,
    pub naive_rate: f64,
    pub deconfounded_rate: f64,
    pub lift_pp: f64,
    pub ci_low_pp: f64,
    pub ci_high_pp: f64,
    pub p_value: f64,
    pub fdr_q_value: f64,
    pub fdr_significant: bool,
    pub sample_n: usize,
    pub mature_random_n: usize,
    pub avg_discount_bandit_cents: f64,
    pub naive_misleading: bool,
    pub misleading_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OffPolicyEstimate {
    pub policy_key: String,
    pub label: String,
    pub discount_cents: Option<i64>,
    pub ips_ev_cents: f64,
    pub ips_ci_low_cents: f64,
    pub ips_ci_high_cents: f64,
    pub snips_ev_cents: f64,
    pub snips_ci_low_cents: f64,
    pub snips_ci_high_cents: f64,
    pub dr_ev_cents: f64,
    pub dr_ci_low_cents: f64,
    pub dr_ci_high_cents: f64,
    pub effective_sample_size: f64,
    pub matched_observations: usize,
    pub mean_weight: f64,
    pub max_weight: f64,
    pub lift_vs_best_static_cents: f64,
    #[serde(default)]
    pub cadr_ev_cents: f64,
    #[serde(default)]
    pub cadr_ci_low_cents: f64,
    #[serde(default)]
    pub cadr_ci_high_cents: f64,
    #[serde(default)]
    pub anytime_ci_low_cents: f64,
    #[serde(default)]
    pub anytime_ci_high_cents: f64,
    #[serde(default)]
    pub switch_dr_ev_cents: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OffPolicyEval {
    pub mature_observations: usize,
    pub estimator_note: String,
    pub best_static_policy_key: String,
    pub best_static_snips_cents: f64,
    pub policies: Vec<OffPolicyEstimate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BanditComparison {
    pub bandit: ArmMetrics,
    pub random_holdout: ArmMetrics,
    pub price_tiers: Vec<PriceTierMetrics>,
    pub elasticity_segments: Vec<ElasticitySegment>,
    pub policy_history: Vec<PolicyPoint>,
    pub off_policy_eval: OffPolicyEval,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ArmMetrics {
    pub arm: String,
    pub total_offers: usize,
    pub mature_offers: usize,
    pub orders_7d: usize,
    pub conv_rate_7d: f64,
    pub conv_ci_low: f64,
    pub conv_ci_high: f64,
    pub avg_discount_cents: f64,
    pub net_revenue_cents: i64,
    pub net_contribution_cents: i64,
    pub net_contribution_per_claimant_cents: f64,
    pub discount_share_300: f64,
    pub discount_share_600: f64,
    pub discount_share_1000: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PriceTierMetrics {
    pub discount_cents: i64,
    pub final_price_cents: i64,
    pub margin_per_order_cents: i64,
    pub random_mature_offers: usize,
    pub random_orders_7d: usize,
    pub deconfounded_conv_rate: f64,
    pub ci_low: f64,
    pub ci_high: f64,
    pub expected_net_contribution_cents: f64,
    pub bandit_mature_offers: usize,
    pub bandit_orders_7d: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ElasticitySegment {
    pub segment: SegmentKey,
    pub segment_label: String,
    pub archetype: String,
    pub description: String,
    pub mature_random_offers: usize,
    pub random_tier_offers: [usize; 3],
    pub mature_bandit_offers: usize,
    pub conv_300: f64,
    pub conv_600: f64,
    pub conv_1000: f64,
    pub ev_300_cents: f64,
    pub ev_600_cents: f64,
    pub ev_1000_cents: f64,
    pub recommended_discount_cents: i64,
    pub bandit_avg_discount_cents: f64,
    pub bandit_share_300: f64,
    pub bandit_share_600: f64,
    pub bandit_share_1000: f64,
    pub bandit_lift_vs_random_cents: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct PolicyPoint {
    #[serde(default)]
    pub policy_version: String,
    #[serde(default)]
    pub day_index: usize,
    #[serde(default)]
    pub timestamp_ms: i64,
    #[serde(default)]
    pub mature_observations: usize,
    #[serde(default)]
    pub share_300: f64,
    #[serde(default)]
    pub share_600: f64,
    #[serde(default)]
    pub share_1000: f64,
    #[serde(default)]
    pub bandit_net_contribution_cents: f64,
    #[serde(default)]
    pub random_net_contribution_cents: f64,
    #[serde(default)]
    pub segment_winners: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnboardingSummary {
    pub median_quiz_seconds: f64,
    pub biggest_drop_step: String,
    pub biggest_drop_rate: f64,
    pub slowest_step: String,
    pub slowest_step_seconds: f64,
    pub highest_signal_question: String,
    pub highest_signal_bits: f64,
    pub lowest_signal_question: String,
    pub lowest_signal_bits: f64,
    pub partner_shares_count: usize,
    pub heatmap_interactions_count: usize,
    pub preview_taps_count: usize,
    pub heatmap_claim_lift_pp: f64,
    pub biggest_macro_leak_label: String,
    pub biggest_macro_leak_drop_pct: f64,
    pub plain_english_headline: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunnelDropoff {
    pub stages: Vec<StageCount>,
    pub steps: Vec<StepDropoffRow>,
    pub onboarding_summary: OnboardingSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageCount {
    pub stage_key: String,
    pub label: String,
    pub count: usize,
    pub pct_of_visits: f64,
    /// Null at quiz start unless a measured landing denominator covers these starts.
    #[serde(default)]
    pub step_conversion_pct: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StepDropoffRow {
    pub step_index: usize,
    pub question_key: String,
    pub branch_key: String,
    pub title: String,
    pub shown: usize,
    pub answered: usize,
    pub bypassed: usize,
    pub dropped: usize,
    pub pending: usize,
    pub completion_rate: f64,
    pub dropoff_rate: f64,
    pub median_latency_ms: i64,
    pub info_gain_bits: f64,
    pub friction_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdAttributionRow {
    pub source: String,
    pub campaign: String,
    pub ad_id: String,
    pub visits: usize,
    pub quiz_started: usize,
    pub quiz_completed: usize,
    pub offers: usize,
    pub mature_offers: usize,
    pub orders: usize,
    pub avg_discount_cents: f64,
    pub net_revenue_cents: i64,
    pub net_rev_per_visitor_cents: f64,
    pub net_contribution_per_visitor_cents: f64,
    /// Visits and associated offers that have each had a full week to convert.
    #[serde(default)]
    pub settled_visits: usize,
    /// Seven-day contribution over settled visits, used for CAC and channel actions.
    #[serde(default)]
    pub settled_contribution_per_visitor_cents: f64,
    pub intent_index: f64,
    pub simulated_advisor_calls: usize,
    pub simulated_system_orders: usize,
    pub simulated_system_rev_cents: i64,
    pub max_cac_cents: i64,
    pub is_zero_cac: bool,
    pub channel_action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LeadReasonChip {
    pub label: String,
    pub delta_pp: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HotLeadRow {
    pub person_id: String,
    pub email: String,
    pub offer_code: String,
    pub arm: String,
    pub source: String,
    pub reminder_opt_in: bool,
    pub discount_cents: i64,
    pub buy_probability: f64,
    pub expected_test_margin_cents: f64,
    pub expected_ltv_cents: f64,
    pub reasons: Vec<LeadReasonChip>,
    pub offered_at: i64,
    pub reminder_status: String,
    pub is_synthetic: bool,
    #[serde(default)]
    pub buy_prob_ci_low: f64,
    #[serde(default)]
    pub buy_prob_ci_high: f64,
    #[serde(default)]
    pub uncertainty_pp: f64,
    #[serde(default)]
    pub freshness_multiplier: f64,
    #[serde(default)]
    pub risk_adjusted_ev_cents: f64,
}

// ---------------------------------------------------------------------------
// Core Statistical & Causal Computation
// ---------------------------------------------------------------------------

/// Compute a full publication-grade causal, bandit, funnel, attribution, and hot-lead report.
#[allow(clippy::too_many_arguments)]
pub fn compute_team_report(
    scope: &str,
    now_ms: i64,
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    policy_history: &[PolicyPoint],
) -> TeamReport {
    compute_team_report_with_landing(
        scope,
        now_ms,
        visits,
        exposures,
        offers,
        orders,
        events,
        policy_history,
        None,
    )
}

/// Live visit rows begin at quiz start. Only the separate landing counter
/// supplies an arrival denominator, and it may cover a shorter recording period.
#[allow(clippy::too_many_arguments)]
pub fn compute_team_report_with_landing(
    scope: &str,
    now_ms: i64,
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    policy_history: &[PolicyPoint],
    landing: Option<&crate::onboarding::Landing>,
) -> TeamReport {
    compute_team_report_with_policy(
        scope,
        now_ms,
        visits,
        exposures,
        offers,
        orders,
        events,
        policy_history,
        landing,
        None,
    )
}

/// Computes the full team report, optionally reusing a pre-fitted `BanditPolicy`
/// to avoid redundant 20-fold cross-validated IRLS + Laplace refitting.
#[allow(clippy::too_many_arguments)]
pub fn compute_team_report_with_policy(
    scope: &str,
    now_ms: i64,
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    policy_history: &[PolicyPoint],
    landing: Option<&crate::onboarding::Landing>,
    precomputed_policy: Option<&BanditPolicy>,
) -> TeamReport {
    // Index orders by offer_id (earliest order per offer, deterministic tie-break on order_id)
    let mut order_by_offer: HashMap<&str, &RecordOrder> = HashMap::with_capacity(orders.len());
    for ord in orders {
        order_by_offer
            .entry(ord.offer_id.as_str())
            .and_modify(|existing| {
                if (ord.ordered_at, ord.order_id.as_str())
                    < (existing.ordered_at, existing.order_id.as_str())
                {
                    *existing = ord;
                }
            })
            .or_insert(ord);
    }

    // Helper closures for maturity and 7-day conversion
    let is_mature =
        |offer: &RecordOffer| -> bool { now_ms.saturating_sub(offer.offered_at) >= SEVEN_DAYS_MS };
    let converted_7d = |offer: &RecordOffer| -> Option<&RecordOrder> {
        let ord = order_by_offer.get(offer.offer_id.as_str()).copied()?;
        if ord.ordered_at >= offer.offered_at
            && ord.ordered_at.saturating_sub(offer.offered_at) <= SEVEN_DAYS_MS
        {
            Some(ord)
        } else {
            None
        }
    };

    // 1. SRM checks (evaluated across ALL assigned offers, not just mature, to catch bugs immediately)
    let srm = compute_srm(offers);
    let randomization = srm.randomization();
    let split_failed = randomization == CheckStatus::Failed
        || !crate::proof::valid_draw(offers, scope == "synthetic");

    // Pre-filter mature offers + single-pass KPI offer counters
    let need_obs = precomputed_policy.is_none();
    let mut mature_offers: Vec<(&RecordOffer, Option<&RecordOrder>)> = Vec::new();
    let mut mature_obs: Vec<OfferObservation> = Vec::new();
    let mut mature_random_offers: Vec<(&RecordOffer, bool)> = Vec::new();
    let mut total_discount_sum = 0_i64;
    let mut unsubscribed_count = 0_usize;

    for o in offers {
        total_discount_sum = total_discount_sum.saturating_add(o.discount_cents);
        if o.unsubscribed {
            unsubscribed_count += 1;
        }
        if is_mature(o) {
            let ord_opt = converted_7d(o);
            let conv = ord_opt.is_some();
            mature_offers.push((o, ord_opt));
            if !split_failed && o.arm == "random_holdout" {
                mature_random_offers.push((o, conv));
            }
            if need_obs {
                let age_days =
                    (now_ms.saturating_sub(o.offered_at).max(0) as f64) / (ONE_DAY_MS as f64);
                if o.answers.is_empty() {
                    mature_obs.push(OfferObservation {
                        segment: o.segment_key,
                        discount_cents: o.discount_cents,
                        converted_7d: conv,
                        age_days: Some(age_days),
                        commercial_answers: None,
                    });
                } else {
                    let mut obs = OfferObservation::from_answers_with_age(
                        &o.answers,
                        o.discount_cents,
                        conv,
                        Some(age_days),
                    );
                    obs.segment = o.segment_key;
                    mature_obs.push(obs);
                }
            }
        }
    }

    // 2. Bandit vs Random Holdout comparison, Price Tiers, and Elasticity Segments
    let bandit_comparison = compute_bandit_comparison(offers, &mature_offers, policy_history);

    // 2b. Live Thompson Sampling segment allocation summary from mature observations (or precomputed policy)
    let owned_policy;
    let fitted_policy: &BanditPolicy = match precomputed_policy {
        Some(policy) => policy,
        None => {
            let latest_version = policy_history
                .last()
                .map(|p| p.policy_version.as_str())
                .unwrap_or("v1-prior");
            owned_policy = refit_from_observations(&mature_obs, latest_version);
            &owned_policy
        }
    };
    let policy_summary = policy_allocation_summary(fitted_policy);

    // 3. De-confounded Intent Leaderboard across all 7 questions & all 4 Q2 adaptive branches
    let mut intent_leaderboard = compute_intent_leaderboard(&mature_offers);
    if split_failed {
        for row in &mut intent_leaderboard {
            row.fdr_significant = false;
            row.naive_misleading = false;
            row.misleading_reason = None;
        }
    }

    // 4. Branch-aware Funnel Drop-off, Shannon question info-gain audit, and Onboarding Summary
    let completed = completed_attempts(exposures);
    let quiz_started = exposures
        .iter()
        .filter(|e| e.step_index == 0)
        .map(|e| e.attempt_id.as_str())
        .collect::<HashSet<_>>()
        .len();
    // Simulated visits are landing views. In live traffic a shorter counter
    // window or deduplicated people cannot be paired with all-time attempts.
    let landing_views = if scope == "synthetic" {
        Some(visits.len())
    } else {
        landing
            .filter(|l| l.started.rate.is_some() && l.started.count == quiz_started)
            .map(|l| l.views)
    };
    let mut funnel_dropoff = compute_funnel_dropoff(
        now_ms,
        visits,
        exposures,
        offers,
        orders,
        events,
        &mature_random_offers,
        &completed,
        quiz_started,
        landing_views,
    );

    // 5. Train calibrated hot-lead propensity model from mature cohort + behavioral events
    let hot_lead_model = train_hot_lead_model_with_events(now_ms, visits, offers, orders, events);

    // 6. Ad Attribution with deconfounded intent_index
    let ad_attribution = compute_ad_attribution(
        now_ms,
        visits,
        exposures,
        offers,
        orders,
        events,
        &hot_lead_model,
        &is_mature,
        &converted_7d,
        &completed,
    );

    // 7. Ranked Today's Hot Leads (unpurchased, non-unsubscribed, offered in last 24h)
    let (hot_leads, _lead_meta) =
        score_hot_leads_with_meta(now_ms, visits, offers, orders, events, &hot_lead_model);

    // 8. Top-line KPIs (both real-time operational totals and unbiased 7-day mature metrics)
    let total_visits = visits.len();
    let quiz_completed = completed.len();
    let total_offers = offers.len();
    let total_orders = orders.len();
    let mut total_net_revenue_cents = 0_i64;
    let mut total_net_contribution_cents = 0_i64;
    for o in orders {
        total_net_revenue_cents = total_net_revenue_cents.saturating_add(o.net_paid_cents);
        total_net_contribution_cents = total_net_contribution_cents
            .saturating_add(o.net_paid_cents.saturating_sub(o.cogs_cents));
    }
    let avg_discount_cents = if total_offers > 0 {
        total_discount_sum as f64 / total_offers as f64
    } else {
        0.0
    };
    let overall_conv_rate = if total_offers > 0 {
        total_orders as f64 / total_offers as f64
    } else {
        0.0
    };
    let mature_offers_count =
        bandit_comparison.bandit.mature_offers + bandit_comparison.random_holdout.mature_offers;
    let orders_7d = bandit_comparison.bandit.orders_7d + bandit_comparison.random_holdout.orders_7d;
    let conv_rate_7d = if mature_offers_count > 0 {
        orders_7d as f64 / mature_offers_count as f64
    } else {
        0.0
    };
    let mature_net_contrib_cents = bandit_comparison
        .bandit
        .net_contribution_cents
        .saturating_add(bandit_comparison.random_holdout.net_contribution_cents);
    let net_contribution_per_claimant_cents = if mature_offers_count > 0 {
        mature_net_contrib_cents as f64 / mature_offers_count as f64
    } else {
        0.0
    };
    let bandit_lift_cents = if bandit_comparison.bandit.mature_offers > 0
        && bandit_comparison.random_holdout.mature_offers > 0
    {
        bandit_comparison.bandit.net_contribution_per_claimant_cents
            - bandit_comparison
                .random_holdout
                .net_contribution_per_claimant_cents
    } else {
        0.0
    };

    let kpis = TeamKpis {
        total_visits,
        quiz_completed,
        total_offers,
        total_orders,
        total_net_revenue_cents,
        total_net_contribution_cents,
        avg_discount_cents,
        unsubscribed_count,
        overall_conv_rate,
        mature_offers: mature_offers_count,
        immature_offers: total_offers.saturating_sub(mature_offers_count),
        orders_7d,
        conv_rate_7d,
        net_contribution_per_claimant_cents,
        bandit_lift_cents,
    };

    // 9. How close the randomized group is to proving which answers predict buying
    let proof = crate::proof::compute_proof(
        scope,
        now_ms,
        visits,
        offers,
        &|o| is_mature(o),
        &|o| converted_7d(o).is_some(),
        &intent_leaderboard,
        &funnel_dropoff.steps,
        randomization,
    );
    if let Some(reason) = &proof.randomization_reason {
        funnel_dropoff
            .onboarding_summary
            .plain_english_headline
            .clone_from(reason);
    }

    // 10. Media intelligence (EB shrinkage, sequential creative fatigue, Hill budget allocation)
    let media_intelligence = compute_media_intelligence(
        now_ms,
        visits,
        offers,
        &hot_lead_model,
        &is_mature,
        &converted_7d,
    );

    // 11. Isotonic tier monotonicity audit + Backend Intelligence summary
    let (isotonic_audit, isotonic_inversions_detected) =
        compute_isotonic_audit(&bandit_comparison.elasticity_segments);

    let arm_seq_e = srm.arm_sequential.as_ref().map_or(1.0, |s| s.e_value);
    let price_seq_e = srm.price_sequential.as_ref().map_or(1.0, |s| s.e_value);
    let sequential_srm_max_evalue = arm_seq_e.max(price_seq_e);
    let sequential_srm_safe = !srm.arm_sequential.as_ref().is_some_and(|s| s.alert)
        && !srm.price_sequential.as_ref().is_some_and(|s| s.alert);

    let ope = &bandit_comparison.off_policy_eval;
    let (cadr_best_policy_key, cadr_best_ev_cents, cadr_lift_vs_best_static_cents) =
        if ope.mature_observations == 0 || ope.policies.is_empty() {
            (String::new(), 0.0, 0.0)
        } else {
            let mut best_key = String::new();
            let mut best_ev = f64::NEG_INFINITY;
            let mut best_static_ev = f64::NEG_INFINITY;
            for p in &ope.policies {
                if p.cadr_ev_cents.is_finite() && p.cadr_ev_cents > best_ev {
                    best_ev = p.cadr_ev_cents;
                    best_key.clone_from(&p.policy_key);
                }
                if p.discount_cents.is_some()
                    && p.cadr_ev_cents.is_finite()
                    && p.cadr_ev_cents > best_static_ev
                {
                    best_static_ev = p.cadr_ev_cents;
                }
            }
            let best_ev = if best_ev.is_finite() { best_ev } else { 0.0 };
            let best_static_ev = if best_static_ev.is_finite() {
                best_static_ev
            } else {
                0.0
            };
            let lift = best_ev - best_static_ev;
            (best_key, best_ev, if lift.is_finite() { lift } else { 0.0 })
        };

    let hot_lead_mean_uncertainty_pp = if hot_leads.is_empty() {
        0.0
    } else {
        hot_leads.iter().map(|l| l.uncertainty_pp).sum::<f64>() / (hot_leads.len() as f64)
    };

    let mut top_voi_question_key: Option<String> = None;
    let mut top_voi_cents_per_min = 0.0_f64;
    if !split_failed {
        for step in &funnel_dropoff.steps {
            if step.answered < 2 * MIN_GROUP
                || !(step.info_gain_bits > 0.0 && step.info_gain_bits.is_finite())
            {
                continue;
            }
            let surv = (1.0 - step.dropoff_rate).clamp(0.0, 1.0);
            let minutes = ((step.median_latency_ms.max(0) as f64 / 1000.0) / 60.0).max(0.05);
            let voi = (step.info_gain_bits * surv * MARGIN_SPREAD_CENTS) / minutes;
            if !voi.is_finite() {
                continue;
            }
            let better = match &top_voi_question_key {
                None => voi > 0.0,
                Some(best_key) => voi
                    .total_cmp(&top_voi_cents_per_min)
                    .then_with(|| best_key.cmp(&step.question_key))
                    .is_gt(),
            };
            if better {
                top_voi_cents_per_min = voi;
                top_voi_question_key = Some(step.question_key.clone());
            }
        }
    }

    let intelligence = BackendIntelligenceSummary {
        engine_version: "orient-causal-v2".to_string(),
        pricing_mode: fitted_policy.pricing_mode().to_string(),
        contextual_pricing_active: fitted_policy.contextual_model.is_some(),
        sequential_srm_max_evalue,
        sequential_srm_safe,
        cadr_best_policy_key,
        cadr_best_ev_cents,
        cadr_lift_vs_best_static_cents,
        isotonic_inversions_detected,
        isotonic_audit,
        hot_lead_features: hot_lead_model.n_features,
        hot_lead_uses_ips_aux: hot_lead_model.uses_ips_aux,
        hot_lead_mean_uncertainty_pp,
        top_voi_question_key,
        top_voi_cents_per_min,
    };

    TeamReport {
        scope: scope.to_string(),
        generated_at: now_ms,
        kpis,
        daily: compute_daily(now_ms, visits, &completed, offers, orders),
        srm,
        model_calibration: hot_lead_model.calibration,
        intent_leaderboard,
        bandit_comparison,
        policy_summary,
        funnel_dropoff,
        ad_attribution,
        hot_leads,
        proof,
        intelligence,
        media_intelligence,
    }
}

pub(crate) fn compute_srm(offers: &[RecordOffer]) -> SrmReport {
    let mut random_count = 0_usize;
    let mut bandit_count = 0_usize;
    let mut random_tier_counts = [0_usize; 3];

    for o in offers {
        if o.arm == "random_holdout" {
            random_count += 1;
            if let Some(pos) = DISCOUNT_TIERS_CENTS
                .iter()
                .position(|&d| d == o.discount_cents)
            {
                random_tier_counts[pos] += 1;
            }
        } else {
            bandit_count += 1;
        }
    }

    let arm_obs = [random_count, bandit_count];
    let gate = SrmPromotionGate::evaluate(
        &arm_obs,
        &[RANDOM_HOLDOUT_PROB, 1.0 - RANDOM_HOLDOUT_PROB],
        &random_tier_counts,
        &[1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0],
        PROMOTION_MIN_N,
    );
    let arm_seq = sequential_srm_evalue(&arm_obs, &[0.3, 0.7], 20.0);
    let price_seq = sequential_srm_evalue(&random_tier_counts, &[1.0, 1.0, 1.0], 20.0);
    let holdout_n: usize = random_tier_counts.iter().sum();
    let seq_failed = gate.total_n >= PROMOTION_MIN_N
        && (arm_seq.alert || (holdout_n >= crate::SRM_MIN_N && price_seq.alert));

    SrmReport {
        arm_split: gate.arm_srm,
        random_price_split: gate.holdout_srm,
        promotion_gate: GateCheck {
            total_n: gate.total_n,
            min_n: gate.min_n,
            status: if seq_failed {
                CheckStatus::Failed
            } else {
                gate.status
            },
        },
        arm_sequential: Some(arm_seq),
        price_sequential: Some(price_seq),
    }
}

const NUM_SEGMENTS: usize = SegmentKey::ALL.len();
const NUM_TIERS: usize = DISCOUNT_TIERS_CENTS.len();
type SegmentTierTable = [[f64; NUM_TIERS]; NUM_SEGMENTS];

#[derive(Default)]
struct ArmAccum {
    total_offers: usize,
    mature_offers: usize,
    orders_7d: usize,
    discount_sum_all: i64,
    discount_sum_mature: i64,
    net_revenue_cents: i64,
    net_contribution_cents: i64,
    tier_counts_all: [usize; NUM_TIERS],
    tier_counts_mature: [usize; NUM_TIERS],
}

impl ArmAccum {
    fn into_metrics(self, arm_name: &str) -> ArmMetrics {
        let (conv_rate_7d, conv_ci_low, conv_ci_high) =
            match wilson_95(self.orders_7d, self.mature_offers) {
                Some(w) => (w.rate, w.low, w.high),
                None => (0.0, 0.0, 0.0),
            };
        let avg_discount_cents = if self.mature_offers > 0 {
            self.discount_sum_mature as f64 / self.mature_offers as f64
        } else if self.total_offers > 0 {
            self.discount_sum_all as f64 / self.total_offers as f64
        } else {
            0.0
        };
        let net_contribution_per_claimant_cents = if self.mature_offers > 0 {
            self.net_contribution_cents as f64 / self.mature_offers as f64
        } else {
            0.0
        };
        let (tier_counts, denom) = if self.mature_offers > 0 {
            (self.tier_counts_mature, self.mature_offers as f64)
        } else {
            (self.tier_counts_all, self.total_offers.max(1) as f64)
        };
        ArmMetrics {
            arm: arm_name.to_string(),
            total_offers: self.total_offers,
            mature_offers: self.mature_offers,
            orders_7d: self.orders_7d,
            conv_rate_7d,
            conv_ci_low,
            conv_ci_high,
            avg_discount_cents,
            net_revenue_cents: self.net_revenue_cents,
            net_contribution_cents: self.net_contribution_cents,
            net_contribution_per_claimant_cents,
            discount_share_300: tier_counts[0] as f64 / denom,
            discount_share_600: tier_counts[1] as f64 / denom,
            discount_share_1000: tier_counts[2] as f64 / denom,
        }
    }
}

#[derive(Default, Clone, Copy)]
struct TierAccum {
    r_n: usize,
    r_k: usize,
    b_n: usize,
    b_k: usize,
}

#[derive(Default, Clone, Copy)]
struct ElasticitySegmentAccum {
    r_n_tier: [usize; NUM_TIERS],
    r_k_tier: [usize; NUM_TIERS],
    b_n_tier: [usize; NUM_TIERS],
    b_contrib_cents: i64,
    r_contrib_cents: i64,
    b_discount_sum: i64,
    b_total: usize,
    r_total: usize,
}

fn compute_bandit_comparison(
    offers: &[RecordOffer],
    mature_offers: &[(&RecordOffer, Option<&RecordOrder>)],
    policy_history: &[PolicyPoint],
) -> BanditComparison {
    let mut bandit_acc = ArmAccum::default();
    let mut random_acc = ArmAccum::default();
    for o in offers {
        let acc = if o.arm == "bandit" {
            &mut bandit_acc
        } else if o.arm == "random_holdout" {
            &mut random_acc
        } else {
            continue;
        };
        acc.total_offers += 1;
        acc.discount_sum_all = acc.discount_sum_all.saturating_add(o.discount_cents);
        if let Some(pos) = tier_index(o.discount_cents) {
            acc.tier_counts_all[pos] += 1;
        }
    }

    let mut tier_accums = [TierAccum::default(); NUM_TIERS];
    let mut seg_accums = [ElasticitySegmentAccum::default(); NUM_SEGMENTS];
    for &(o, ord_opt) in mature_offers {
        let tier_pos = tier_index(o.discount_cents);
        if o.arm == "bandit" || o.arm == "random_holdout" {
            let acc = if o.arm == "bandit" {
                &mut bandit_acc
            } else {
                &mut random_acc
            };
            acc.mature_offers += 1;
            acc.discount_sum_mature = acc.discount_sum_mature.saturating_add(o.discount_cents);
            if let Some(pos) = tier_pos {
                acc.tier_counts_mature[pos] += 1;
            }
            if let Some(ord) = ord_opt {
                acc.orders_7d += 1;
                acc.net_revenue_cents = acc.net_revenue_cents.saturating_add(ord.net_paid_cents);
                acc.net_contribution_cents = acc
                    .net_contribution_cents
                    .saturating_add(ord.net_paid_cents.saturating_sub(ord.cogs_cents));
            }
        }

        let Some(pos) = tier_pos else {
            continue;
        };
        let s_idx = segment_index(o.segment_key);
        let t_acc = &mut tier_accums[pos];
        let s_acc = &mut seg_accums[s_idx];
        if o.arm == "random_holdout" {
            t_acc.r_n += 1;
            s_acc.r_total += 1;
            s_acc.r_n_tier[pos] += 1;
            if let Some(ord) = ord_opt {
                t_acc.r_k += 1;
                s_acc.r_k_tier[pos] += 1;
                s_acc.r_contrib_cents = s_acc
                    .r_contrib_cents
                    .saturating_add(ord.net_paid_cents.saturating_sub(ord.cogs_cents));
            }
        } else if o.arm == "bandit" {
            t_acc.b_n += 1;
            s_acc.b_total += 1;
            s_acc.b_n_tier[pos] += 1;
            s_acc.b_discount_sum = s_acc.b_discount_sum.saturating_add(o.discount_cents);
            if let Some(ord) = ord_opt {
                t_acc.b_k += 1;
                s_acc.b_contrib_cents = s_acc
                    .b_contrib_cents
                    .saturating_add(ord.net_paid_cents.saturating_sub(ord.cogs_cents));
            }
        }
    }

    let bandit = bandit_acc.into_metrics("bandit");
    let random_holdout = random_acc.into_metrics("random_holdout");

    let mut price_tiers = Vec::with_capacity(NUM_TIERS);
    for (&discount, acc) in DISCOUNT_TIERS_CENTS.iter().zip(tier_accums.iter()) {
        let margin = TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - discount;
        let (rate, low, high) = match wilson_95(acc.r_k, acc.r_n) {
            Some(w) => (w.rate, w.low, w.high),
            None => (0.0, 0.0, 0.0),
        };
        price_tiers.push(PriceTierMetrics {
            discount_cents: discount,
            final_price_cents: TEST_PRICE_CENTS - discount,
            margin_per_order_cents: margin,
            random_mature_offers: acc.r_n,
            random_orders_7d: acc.r_k,
            deconfounded_conv_rate: rate,
            ci_low: low,
            ci_high: high,
            expected_net_contribution_cents: rate * (margin as f64),
            bandit_mature_offers: acc.b_n,
            bandit_orders_7d: acc.b_k,
        });
    }

    let mut elasticity_segments = Vec::with_capacity(NUM_SEGMENTS);
    for (&seg, acc) in SegmentKey::all().iter().zip(seg_accums.iter()) {
        let conv = |idx: usize| -> f64 {
            if acc.r_n_tier[idx] > 0 {
                acc.r_k_tier[idx] as f64 / acc.r_n_tier[idx] as f64
            } else {
                0.0
            }
        };
        let conv_300 = conv(0);
        let conv_600 = conv(1);
        let conv_1000 = conv(2);

        let ev_300 = conv_300 * ((TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - 300) as f64);
        let ev_600 = conv_600 * ((TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - 600) as f64);
        let ev_1000 = conv_1000 * ((TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - 1000) as f64);

        let all_tiers_observed = acc.r_n_tier.iter().all(|&n| n > 0);
        let max_ev = ev_300.max(ev_600).max(ev_1000);
        let recommended_discount_cents = if !all_tiers_observed || max_ev <= 0.0 {
            0
        } else if ev_300 >= ev_600 && ev_300 >= ev_1000 {
            300
        } else if ev_600 >= ev_1000 {
            600
        } else {
            1000
        };

        let b_denom = acc.b_total.max(1) as f64;
        let b_ev = if acc.b_total > 0 {
            acc.b_contrib_cents as f64 / acc.b_total as f64
        } else {
            0.0
        };
        let r_ev = if acc.r_total > 0 {
            acc.r_contrib_cents as f64 / acc.r_total as f64
        } else {
            0.0
        };

        elasticity_segments.push(ElasticitySegment {
            segment: seg,
            segment_label: seg.display_name().to_string(),
            archetype: seg.archetype().to_string(),
            description: seg.description().to_string(),
            mature_random_offers: acc.r_total,
            random_tier_offers: acc.r_n_tier,
            mature_bandit_offers: acc.b_total,
            conv_300,
            conv_600,
            conv_1000,
            ev_300_cents: ev_300,
            ev_600_cents: ev_600,
            ev_1000_cents: ev_1000,
            recommended_discount_cents,
            bandit_avg_discount_cents: if acc.b_total > 0 {
                acc.b_discount_sum as f64 / acc.b_total as f64
            } else {
                0.0
            },
            bandit_share_300: acc.b_n_tier[0] as f64 / b_denom,
            bandit_share_600: acc.b_n_tier[1] as f64 / b_denom,
            bandit_share_1000: acc.b_n_tier[2] as f64 / b_denom,
            bandit_lift_vs_random_cents: if acc.b_total > 0 && acc.r_total > 0 {
                b_ev - r_ev
            } else {
                0.0
            },
        });
    }

    let off_policy_eval = compute_off_policy_eval(mature_offers, policy_history);

    BanditComparison {
        bandit,
        random_holdout,
        price_tiers,
        elasticity_segments,
        policy_history: policy_history.to_vec(),
        off_policy_eval,
    }
}

fn segment_index(seg: SegmentKey) -> usize {
    match seg {
        SegmentKey::HighIntentLowFriction => 0,
        SegmentKey::PriceSensitiveReady => 1,
        SegmentKey::ModerateIntentInvested => 2,
        SegmentKey::SkepticalComparing => 3,
        SegmentKey::CuriousBrowser => 4,
    }
}

pub(crate) fn tier_index(discount_cents: i64) -> Option<usize> {
    DISCOUNT_TIERS_CENTS
        .iter()
        .position(|&d| d == discount_cents)
}

fn clamp_prob(p: f64) -> f64 {
    if p.is_finite() {
        p.clamp(0.0, 1.0)
    } else {
        0.0
    }
}

fn finite_ev_and_ci(ev: f64, se: f64, z: f64) -> (f64, f64, f64) {
    let ev = if ev.is_finite() { ev } else { 0.0 };
    let half_width = if se.is_finite() && se >= 0.0 {
        let hw = z * se;
        if hw.is_finite() && hw >= 0.0 {
            hw
        } else {
            0.0
        }
    } else {
        0.0
    };
    let low = ev - half_width;
    let high = ev + half_width;
    if low.is_finite() && high.is_finite() {
        (ev, low.min(ev), high.max(ev))
    } else {
        (ev, ev, ev)
    }
}

fn segment_policy_probs(policy: &BanditPolicy) -> SegmentTierTable {
    let mut table = [[0.0_f64; NUM_TIERS]; NUM_SEGMENTS];
    let uniform = 1.0 / (NUM_TIERS as f64);
    for &seg in SegmentKey::all() {
        let s_idx = segment_index(seg);
        let arms = policy.arms_for(seg);
        let computed_probs;
        let raw_win_probs: &BTreeMap<i64, f64> = match policy.cached_win_probs(seg) {
            Some(c) => c,
            None => {
                computed_probs = thompson_win_probabilities(arms);
                &computed_probs
            }
        };
        for arm in arms {
            if !arm.is_eligible() {
                continue;
            }
            if let Some(t_idx) = tier_index(arm.discount_cents) {
                let ts_p = *raw_win_probs.get(&arm.discount_cents).unwrap_or(&uniform);
                let eff_share =
                    BANDIT_EXPLORE_FLOOR * uniform + (1.0 - BANDIT_EXPLORE_FLOOR) * ts_p;
                table[s_idx][t_idx] = clamp_prob(eff_share);
            }
        }
    }
    table
}

fn segment_reward_means(policy: &BanditPolicy) -> SegmentTierTable {
    let mut table = [[0.0_f64; NUM_TIERS]; NUM_SEGMENTS];
    for &seg in SegmentKey::all() {
        let s_idx = segment_index(seg);
        for arm in policy.arms_for(seg) {
            if !arm.is_eligible() {
                continue;
            }
            if let Some(t_idx) = tier_index(arm.discount_cents) {
                let ev = arm.expected_net_contribution_cents();
                if ev.is_finite() {
                    table[s_idx][t_idx] = ev;
                }
            }
        }
    }
    table
}

fn segment_index_from_str(s: &str) -> Option<usize> {
    match s {
        "high_intent_low_friction" => Some(0),
        "price_sensitive_ready" => Some(1),
        "moderate_intent_invested" => Some(2),
        "skeptical_comparing" => Some(3),
        "curious_browser" => Some(4),
        _ => None,
    }
}

fn sanitize_cadr_metric(v: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

/// Vowpal-Wabbit-style IPS (Horvitz-Thompson), SNIPS (Swaminathan & Joachims 2015),
/// 2-fold cross-fitted Doubly Robust (AIPW), and CADR (Bibaut et al., 2021) counterfactual
/// evaluator over all mature offers with valid logged `propensity_score`.
///
/// Estimates expected net contribution per claimant (cents) with 95% intervals for:
/// - `always_300` ("Always $3 off")
/// - `always_600` ("Always $6 off")
/// - `always_1000` ("Always $10 off")
/// - `current_bandit` ("Current Bandit Policy", 2-fold cross-fitted when N >= 100)
fn compute_off_policy_eval(
    mature_offers: &[(&RecordOffer, Option<&RecordOrder>)],
    policy_history: &[PolicyPoint],
) -> OffPolicyEval {
    const Z_95: f64 = 1.95996398454;

    let mut valid: Vec<(&RecordOffer, bool, f64)> = mature_offers
        .iter()
        .filter(|&&(o, _)| {
            o.propensity_score.is_finite()
                && o.propensity_score >= 1e-6
                && o.propensity_score <= 1.0
        })
        .map(|&(o, ord_opt)| match ord_opt {
            Some(ord) => (
                o,
                true,
                ord.net_paid_cents.saturating_sub(ord.cogs_cents) as f64,
            ),
            None => (o, false, 0.0),
        })
        .collect();

    stable_sort(&mut valid, &|a, b| {
        a.0.offered_at
            .cmp(&b.0.offered_at)
            .then_with(|| a.0.offer_id.cmp(&b.0.offer_id))
    });

    let n = valid.len();
    let uniform = 1.0 / (NUM_TIERS as f64);

    let logged_events: Vec<LoggedBanditEvent> = valid
        .iter()
        .map(|&(o, _, r)| LoggedBanditEvent {
            context_id: o.segment_key.as_str().to_string(),
            arm_id: o.discount_cents,
            propensity_score: o.propensity_score,
            reward_cents: r,
        })
        .collect();

    // 2-fold cross-fitted policy & reward models avoid in-sample overfitting optimism.
    let zero_table = [[0.0_f64; NUM_TIERS]; NUM_SEGMENTS];
    let (
        use_cross_fit,
        fold_0_probs,
        fold_1_probs,
        fallback_probs,
        fold_0_mu,
        fold_1_mu,
        fallback_mu,
    ) = if n >= 100 {
        let mut obs_even = Vec::with_capacity(n / 2 + 1);
        let mut obs_odd = Vec::with_capacity(n / 2 + 1);
        for (idx, &(o, conv, _)) in valid.iter().enumerate() {
            let obs = OfferObservation {
                segment: o.segment_key,
                discount_cents: o.discount_cents,
                converted_7d: conv,
                age_days: None,
                commercial_answers: None,
            };
            if idx.is_multiple_of(2) {
                obs_even.push(obs);
            } else {
                obs_odd.push(obs);
            }
        }
        // Score even rows using odd-trained policy & reward model (fold 0), and odd rows using even-trained (fold 1).
        let pol0 = refit_from_observations(&obs_odd, "ope-fold0");
        let pol1 = refit_from_observations(&obs_even, "ope-fold1");
        let p0 = segment_policy_probs(&pol0);
        let p1 = segment_policy_probs(&pol1);
        let mu0 = segment_reward_means(&pol0);
        let mu1 = segment_reward_means(&pol1);
        (true, p0, p1, zero_table, mu0, mu1, zero_table)
    } else {
        let (fb, fb_mu) = if let Some(last) = policy_history.last() {
            let mut fb = zero_table;
            let mut fb_mu = zero_table;
            let mut prior_tier_mu = [0.0_f64; NUM_TIERS];
            for (t_idx, &tier) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
                let ev = BetaArm::new_prior(tier).expected_net_contribution_cents();
                if ev.is_finite() {
                    prior_tier_mu[t_idx] = ev;
                }
            }
            for &seg in SegmentKey::all() {
                let s_idx = segment_index(seg);
                fb_mu[s_idx] = prior_tier_mu;
                let winner = last
                    .segment_winners
                    .get(seg.as_str())
                    .copied()
                    .filter(|&d| tier_index(d).is_some())
                    .unwrap_or(DISCOUNT_TIERS_CENTS[0]);
                for (t_idx, &tier) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
                    let p = BANDIT_EXPLORE_FLOOR * uniform
                        + if tier == winner {
                            1.0 - BANDIT_EXPLORE_FLOOR
                        } else {
                            0.0
                        };
                    fb[s_idx][t_idx] = clamp_prob(p);
                }
            }
            (fb, fb_mu)
        } else {
            let prior_pol = BanditPolicy::default_prior("ope-prior");
            (
                segment_policy_probs(&prior_pol),
                segment_reward_means(&prior_pol),
            )
        };
        (
            false, zero_table, zero_table, fb, zero_table, zero_table, fb_mu,
        )
    };

    // CADR evaluates strictly past-only Empirical-Bayes outcome residuals against the
    // symmetric 2-fold policy ensemble (or snapshot/prior fallback when N < 100).
    let bandit_cadr_table: SegmentTierTable = if use_cross_fit {
        let mut avg = zero_table;
        for s in 0..NUM_SEGMENTS {
            for t in 0..NUM_TIERS {
                avg[s][t] = 0.5 * (fold_0_probs[s][t] + fold_1_probs[s][t]);
            }
        }
        avg
    } else {
        fallback_probs
    };

    let reward_model_for = |idx: usize, seg: SegmentKey, tier: i64| -> f64 {
        let Some(t_idx) = tier_index(tier) else {
            return 0.0;
        };
        let table = if use_cross_fit {
            if idx.is_multiple_of(2) {
                &fold_0_mu
            } else {
                &fold_1_mu
            }
        } else {
            &fallback_mu
        };
        table[segment_index(seg)][t_idx]
    };

    let evaluate = |key: &str,
                    label: &str,
                    discount_cents: Option<i64>,
                    target_prob_for_tier: &dyn Fn(usize, &RecordOffer, i64) -> f64,
                    cadr_target_prob: &dyn Fn(&str, i64) -> f64|
     -> OffPolicyEstimate {
        if n == 0 {
            return OffPolicyEstimate {
                policy_key: key.to_string(),
                label: label.to_string(),
                discount_cents,
                ips_ev_cents: 0.0,
                ips_ci_low_cents: 0.0,
                ips_ci_high_cents: 0.0,
                snips_ev_cents: 0.0,
                snips_ci_low_cents: 0.0,
                snips_ci_high_cents: 0.0,
                dr_ev_cents: 0.0,
                dr_ci_low_cents: 0.0,
                dr_ci_high_cents: 0.0,
                effective_sample_size: 0.0,
                matched_observations: 0,
                mean_weight: 0.0,
                max_weight: 0.0,
                lift_vs_best_static_cents: 0.0,
                cadr_ev_cents: 0.0,
                cadr_ci_low_cents: 0.0,
                cadr_ci_high_cents: 0.0,
                anytime_ci_low_cents: 0.0,
                anytime_ci_high_cents: 0.0,
                switch_dr_ev_cents: 0.0,
            };
        }

        let mut sum_w = 0.0_f64;
        let mut sum_w2 = 0.0_f64;
        let mut sum_wr = 0.0_f64;
        let mut sum_dr = 0.0_f64;
        let mut weights = Vec::with_capacity(n);
        let mut dr_scores = Vec::with_capacity(n);
        let mut matched = 0_usize;
        let mut max_w = 0.0_f64;

        for (idx, &(o, _, r)) in valid.iter().enumerate() {
            let pi_obs = clamp_prob(target_prob_for_tier(idx, o, o.discount_cents));
            let w_raw = pi_obs / o.propensity_score;
            let w = if w_raw.is_finite() && w_raw >= 0.0 {
                w_raw
            } else {
                0.0
            };
            if w > 0.0 {
                matched += 1;
            }
            if w > max_w {
                max_w = w;
            }
            sum_w += w;
            sum_w2 += w * w;
            sum_wr += w * r;

            // Doubly Robust (AIPW) influence score: sum_d pi(d|s) * mu_hat(s, d) + w * (r - mu_hat(s, a))
            let mut direct_ev = 0.0_f64;
            for &tier in &DISCOUNT_TIERS_CENTS {
                let pi_d = clamp_prob(target_prob_for_tier(idx, o, tier));
                direct_ev += pi_d * reward_model_for(idx, o.segment_key, tier);
            }
            let mu_obs = reward_model_for(idx, o.segment_key, o.discount_cents);
            let psi = direct_ev + w * (r - mu_obs);
            sum_dr += psi;
            weights.push(w);
            dr_scores.push(psi);
        }

        let nf = n as f64;
        let ips = sum_wr / nf;
        let snips = if sum_w > 0.0 { sum_wr / sum_w } else { 0.0 };
        let dr = sum_dr / nf;

        // Two-pass Bessel-corrected IPS & DR variance and Hajek/SNIPS ratio delta-method SE.
        let mut ips_ss = 0.0_f64;
        let mut snips_num = 0.0_f64;
        let mut dr_ss = 0.0_f64;
        for ((&(_, _, r), &w), &psi) in valid.iter().zip(weights.iter()).zip(dr_scores.iter()) {
            let wr = w * r;
            let d_ips = wr - ips;
            ips_ss += d_ips * d_ips;
            let snips_term = w * (r - snips);
            snips_num += snips_term * snips_term;
            let d_dr = psi - dr;
            dr_ss += d_dr * d_dr;
        }
        let ips_se = if n > 1 {
            (ips_ss / ((n - 1) as f64) / nf).sqrt()
        } else {
            0.0
        };
        let (ips_ev_cents, ips_ci_low_cents, ips_ci_high_cents) =
            finite_ev_and_ci(ips, ips_se, Z_95);

        let snips_se = if sum_w > 0.0 {
            snips_num.sqrt() / sum_w
        } else {
            0.0
        };
        let (snips_ev_cents, snips_ci_low_cents, snips_ci_high_cents) =
            finite_ev_and_ci(snips, snips_se, Z_95);

        let dr_se = if n > 1 {
            (dr_ss / ((n - 1) as f64) / nf).sqrt()
        } else {
            0.0
        };
        let (dr_ev_cents, dr_ci_low_cents, dr_ci_high_cents) = finite_ev_and_ci(dr, dr_se, Z_95);

        let ess = if sum_w2 > 0.0 {
            (sum_w * sum_w) / sum_w2
        } else {
            0.0
        };
        let mean_w = sum_w / nf;

        let cadr = evaluate_policy_cadr(
            &logged_events,
            &DISCOUNT_TIERS_CENTS,
            cadr_target_prob,
            MARGIN_SPREAD_CENTS,
        );

        OffPolicyEstimate {
            policy_key: key.to_string(),
            label: label.to_string(),
            discount_cents,
            ips_ev_cents,
            ips_ci_low_cents,
            ips_ci_high_cents,
            snips_ev_cents,
            snips_ci_low_cents,
            snips_ci_high_cents,
            dr_ev_cents,
            dr_ci_low_cents,
            dr_ci_high_cents,
            effective_sample_size: if ess.is_finite() { ess } else { 0.0 },
            matched_observations: matched,
            mean_weight: if mean_w.is_finite() { mean_w } else { 0.0 },
            max_weight: if max_w.is_finite() { max_w } else { 0.0 },
            lift_vs_best_static_cents: 0.0,
            cadr_ev_cents: sanitize_cadr_metric(cadr.cadr_ev_cents),
            cadr_ci_low_cents: sanitize_cadr_metric(cadr.cadr_ci_low_cents),
            cadr_ci_high_cents: sanitize_cadr_metric(cadr.cadr_ci_high_cents),
            anytime_ci_low_cents: sanitize_cadr_metric(cadr.anytime_ci_low_cents),
            anytime_ci_high_cents: sanitize_cadr_metric(cadr.anytime_ci_high_cents),
            switch_dr_ev_cents: sanitize_cadr_metric(cadr.switch_dr_ev_cents),
        }
    };

    let mut policies = vec![
        evaluate(
            "always_300",
            "Always $3 off",
            Some(300),
            &|_, _, tier| if tier == 300 { 1.0 } else { 0.0 },
            &|_, tier| if tier == 300 { 1.0 } else { 0.0 },
        ),
        evaluate(
            "always_600",
            "Always $6 off",
            Some(600),
            &|_, _, tier| if tier == 600 { 1.0 } else { 0.0 },
            &|_, tier| if tier == 600 { 1.0 } else { 0.0 },
        ),
        evaluate(
            "always_1000",
            "Always $10 off",
            Some(1000),
            &|_, _, tier| if tier == 1000 { 1.0 } else { 0.0 },
            &|_, tier| if tier == 1000 { 1.0 } else { 0.0 },
        ),
        evaluate(
            "current_bandit",
            "Current Bandit Policy",
            None,
            &|idx, o, tier| {
                let Some(t_idx) = tier_index(tier) else {
                    return 0.0;
                };
                let table = if use_cross_fit {
                    if idx.is_multiple_of(2) {
                        &fold_0_probs
                    } else {
                        &fold_1_probs
                    }
                } else {
                    &fallback_probs
                };
                table[segment_index(o.segment_key)][t_idx]
            },
            &|ctx, tier| match (segment_index_from_str(ctx), tier_index(tier)) {
                (Some(s_idx), Some(t_idx)) => bandit_cadr_table[s_idx][t_idx],
                _ => 0.0,
            },
        ),
    ];

    let mut best_static_policy_key = "always_300".to_string();
    let mut best_static_dr_cents = f64::NEG_INFINITY;
    let mut best_static_snips_cents = f64::NEG_INFINITY;
    for p in policies.iter().take(3) {
        if p.dr_ev_cents.is_finite() && p.dr_ev_cents.total_cmp(&best_static_dr_cents).is_gt() {
            best_static_dr_cents = p.dr_ev_cents;
            best_static_policy_key.clone_from(&p.policy_key);
        }
        if p.snips_ev_cents.is_finite()
            && p.snips_ev_cents.total_cmp(&best_static_snips_cents).is_gt()
        {
            best_static_snips_cents = p.snips_ev_cents;
        }
    }
    if !best_static_dr_cents.is_finite() {
        best_static_dr_cents = 0.0;
    }
    if !best_static_snips_cents.is_finite() {
        best_static_snips_cents = 0.0;
    }

    for p in &mut policies {
        let lift = p.dr_ev_cents - best_static_dr_cents;
        p.lift_vs_best_static_cents = if lift.is_finite() { lift } else { 0.0 };
    }

    let estimator_note = if use_cross_fit {
        "Monte Carlo conditional 1/p IPS, Swaminathan-Joachims SNIPS, and 2-fold cross-fitted Doubly Robust (AIPW) with 95% CIs.".to_string()
    } else {
        "Monte Carlo conditional 1/p IPS, Swaminathan-Joachims SNIPS, and Doubly Robust (AIPW) with 95% CIs; <100 mature offers uses latest snapshot/prior.".to_string()
    };

    OffPolicyEval {
        mature_observations: n,
        estimator_note,
        best_static_policy_key,
        best_static_snips_cents,
        policies,
    }
}

/// MOVER-Wilson 95% confidence interval for an equally weighted stratified mean across discount tiers.
/// Returns `(estimate, lower_95, upper_95)`.
pub(crate) fn stratified_mover_wilson(tier_counts: &[(usize, usize)]) -> (f64, f64, f64) {
    let populated_count = tier_counts.iter().filter(|&&(_, n)| n > 0).count();
    if populated_count == 0 {
        return (0.0, 0.0, 0.0);
    }
    let w = 1.0 / (populated_count as f64);
    let mut est = 0.0;
    let mut lower_var = 0.0;
    let mut upper_var = 0.0;

    for &(k, n) in tier_counts {
        if n == 0 {
            continue;
        }
        if let Some(wi) = wilson_95(k, n) {
            est += w * wi.rate;
            lower_var += (w * (wi.rate - wi.low)).powi(2);
            upper_var += (w * (wi.high - wi.rate)).powi(2);
        }
    }

    let low = (est - lower_var.sqrt()).clamp(0.0, 1.0);
    let high = (est + upper_var.sqrt()).clamp(0.0, 1.0);
    (est, low, high)
}

/// MOVER-Wilson 95% CI for difference `p1 - p0` given `(est, low, high)` for group 1 and group 0.
/// Returns `(lift_pp, ci_low_pp, ci_high_pp)`.
pub(crate) fn mover_diff_pp(g1: (f64, f64, f64), g0: (f64, f64, f64)) -> (f64, f64, f64) {
    let (p1, l1, u1) = g1;
    let (p0, l0, u0) = g0;
    let diff = p1 - p0;
    let half_low = ((p1 - l1).powi(2) + (u0 - p0).powi(2)).sqrt();
    let half_high = ((u1 - p1).powi(2) + (p0 - l0).powi(2)).sqrt();
    (
        diff * 100.0,
        (diff - half_low) * 100.0,
        (diff + half_high) * 100.0,
    )
}

/// Equally weighted difference in conversion across the discount strata both groups share, with
/// its pooled null variance. `None` when no stratum is shared or nobody (or everybody) converted.
pub(crate) fn stratified_diff(
    grp: &[(usize, usize)],
    comp: &[(usize, usize)],
) -> Option<(f64, f64)> {
    let mut active = 0.0_f64;
    let mut diff_sum = 0.0_f64;
    let mut var_sum = 0.0_f64;

    for (&(k1, n1), &(k0, n0)) in grp.iter().zip(comp.iter()) {
        if n1 == 0 || n0 == 0 {
            continue;
        }
        active += 1.0;
        let p1 = k1 as f64 / n1 as f64;
        let p0 = k0 as f64 / n0 as f64;
        let p_pool = (k1 + k0) as f64 / (n1 + n0) as f64;
        diff_sum += p1 - p0;
        var_sum += p_pool * (1.0 - p_pool) * (1.0 / (n1 as f64) + 1.0 / (n0 as f64));
    }

    if var_sum <= 1e-12 {
        return None;
    }
    Some((diff_sum / active, var_sum / (active * active)))
}

/// Two-sided normal p-value for a z statistic.
pub(crate) fn two_sided_p(z: f64) -> f64 {
    let p = erfc_approx(z.abs() / std::f64::consts::SQRT_2);
    if p.is_finite() {
        p.clamp(0.0, 1.0)
    } else {
        1.0
    }
}

/// Two-sided pooled stratified z-test p-value comparing group vs. complement across discount strata.
fn stratified_two_sided_p(grp: &[(usize, usize)], comp: &[(usize, usize)]) -> f64 {
    stratified_diff(grp, comp).map_or(1.0, |(diff, var)| two_sided_p(diff / var.sqrt()))
}

/// Benjamini-Hochberg (1995) step-up FDR q-values over eligible tested rows
/// (at least MIN_GROUP people on each side).
fn apply_benjamini_hochberg_fdr(rows: &mut [IntentSignalRow], comp_random_ns: &[usize]) {
    let tested: Vec<usize> = rows
        .iter()
        .enumerate()
        .filter(|&(idx, r)| r.mature_random_n >= MIN_GROUP && comp_random_ns[idx] >= MIN_GROUP)
        .map(|(idx, _)| idx)
        .collect();
    if tested.is_empty() {
        return;
    }
    let p_values: Vec<f64> = tested.iter().map(|&idx| rows[idx].p_value).collect();
    let q_values = causal_engine::benjamini_hochberg(&p_values);
    for (idx, q) in tested.into_iter().zip(q_values) {
        if let Some(row) = rows.get_mut(idx) {
            row.fdr_q_value = q;
            row.fdr_significant = q <= 0.05;
        }
    }
}

#[derive(Default, Clone, Copy)]
struct IntentOptionCounts {
    all_n: usize,
    all_k: usize,
    bandit_n: usize,
    bandit_disc_sum: i64,
    rand_tiers: [(usize, usize); NUM_TIERS], // (k, n)
}

fn build_descriptors() -> Vec<QuizQuestion> {
    let mut descriptors = Vec::with_capacity(10);
    if let Some(q1) = question_for_step(0, None) {
        descriptors.push(q1);
    }
    for branch in all_branch_keys() {
        descriptors.push(q2_for_branch(branch));
    }
    for step in 2..TOTAL_QUIZ_STEPS {
        if let Some(q) = question_for_step(step, None) {
            descriptors.push(q);
        }
    }
    descriptors
}

fn descriptor_index_for(
    questions: &[QuizQuestion],
    step_index: usize,
    branch_key: &str,
) -> Option<usize> {
    if step_index == 0 {
        questions.first().filter(|q| q.step_index == 0).map(|_| 0)
    } else if step_index == 1 {
        questions
            .iter()
            .position(|q| q.step_index == 1 && q.branch_key == branch_key)
    } else {
        questions
            .iter()
            .position(|q| q.step_index == step_index && q.branch_key == branch_key)
    }
}

fn compute_intent_leaderboard(
    mature_offers: &[(&RecordOffer, Option<&RecordOrder>)],
) -> Vec<IntentSignalRow> {
    let questions = build_descriptors();
    let branch_keys = all_branch_keys();
    let q2_slot_by_branch: [Option<usize>; 4] =
        std::array::from_fn(|b_idx| descriptor_index_for(&questions, 1, branch_keys[b_idx]));
    let core_slot_by_step: [Option<usize>; TOTAL_QUIZ_STEPS] = std::array::from_fn(|step| {
        if step == 1 {
            None
        } else {
            descriptor_index_for(&questions, step, "core")
        }
    });

    let mut opt_counts: Vec<Vec<IntentOptionCounts>> = questions
        .iter()
        .map(|q| vec![IntentOptionCounts::default(); q.options.len()])
        .collect();
    let mut total_rand_tiers = vec![[(0_usize, 0_usize); NUM_TIERS]; questions.len()];

    for &(o, ord_opt) in mature_offers {
        let conv = ord_opt.is_some();
        let rand_tier = if o.arm == "random_holdout" {
            tier_index(o.discount_cents)
        } else {
            None
        };
        let q1_branch_idx = o.answers.get(&0).and_then(|&q1_ans| {
            let b_key = branch_key_for_q1(q1_ans);
            branch_keys.iter().position(|&k| k == b_key)
        });

        for (&step_index, &ans) in &o.answers {
            let q_idx = if step_index == 1 {
                q1_branch_idx.and_then(|bi| q2_slot_by_branch[bi])
            } else {
                core_slot_by_step.get(step_index).copied().flatten()
            };
            let Some(q_idx) = q_idx else {
                continue;
            };
            let q = &questions[q_idx];
            let opt_pos = if q.options.get(ans).is_some_and(|opt| opt.index == ans) {
                Some(ans)
            } else {
                q.options.iter().position(|opt| opt.index == ans)
            };
            if let Some(pos) = opt_pos {
                let entry = &mut opt_counts[q_idx][pos];
                entry.all_n += 1;
                if conv {
                    entry.all_k += 1;
                }
                if o.arm != "random_holdout" {
                    entry.bandit_n += 1;
                    entry.bandit_disc_sum = entry.bandit_disc_sum.saturating_add(o.discount_cents);
                }
            }
            if let Some(t_idx) = rand_tier {
                total_rand_tiers[q_idx][t_idx].1 += 1;
                if conv {
                    total_rand_tiers[q_idx][t_idx].0 += 1;
                }
                if let Some(pos) = opt_pos {
                    opt_counts[q_idx][pos].rand_tiers[t_idx].1 += 1;
                    if conv {
                        opt_counts[q_idx][pos].rand_tiers[t_idx].0 += 1;
                    }
                }
            }
        }
    }

    let mut rows = Vec::with_capacity(40);
    let mut comp_random_ns = Vec::with_capacity(40);
    let uniform_avg_discount =
        DISCOUNT_TIERS_CENTS.iter().sum::<i64>() as f64 / DISCOUNT_TIERS_CENTS.len() as f64;

    for (q_idx, q) in questions.iter().enumerate() {
        for (opt, counts) in q.options.iter().zip(opt_counts[q_idx].iter()) {
            let grp_rand_tiers = counts.rand_tiers;
            let mut comp_rand_tiers = [(0_usize, 0_usize); NUM_TIERS];
            for ((comp, &tot), &grp) in comp_rand_tiers
                .iter_mut()
                .zip(total_rand_tiers[q_idx].iter())
                .zip(grp_rand_tiers.iter())
            {
                *comp = (tot.0.saturating_sub(grp.0), tot.1.saturating_sub(grp.1));
            }

            let naive_rate = if counts.all_n > 0 {
                counts.all_k as f64 / counts.all_n as f64
            } else {
                0.0
            };
            let mature_random_n: usize = grp_rand_tiers.iter().map(|&(_, n)| n).sum();
            let comp_random_n: usize = comp_rand_tiers.iter().map(|&(_, n)| n).sum();

            let grp_est = stratified_mover_wilson(&grp_rand_tiers);
            let mut common_grp_buf = [(0_usize, 0_usize); NUM_TIERS];
            let mut common_comp_buf = [(0_usize, 0_usize); NUM_TIERS];
            let mut common_len = 0_usize;
            for (&g, &c) in grp_rand_tiers.iter().zip(comp_rand_tiers.iter()) {
                if g.1 > 0 && c.1 > 0 {
                    common_grp_buf[common_len] = g;
                    common_comp_buf[common_len] = c;
                    common_len += 1;
                }
            }
            let common_grp = &common_grp_buf[..common_len];
            let common_comp = &common_comp_buf[..common_len];
            let (lift_pp, ci_low_pp, ci_high_pp) = if !common_grp.is_empty() {
                let common_grp_est = stratified_mover_wilson(common_grp);
                let common_comp_est = stratified_mover_wilson(common_comp);
                mover_diff_pp(common_grp_est, common_comp_est)
            } else {
                (0.0, 0.0, 0.0)
            };
            let p_value = stratified_two_sided_p(common_grp, common_comp);

            let avg_discount_bandit_cents = if counts.bandit_n > 0 {
                counts.bandit_disc_sum as f64 / counts.bandit_n as f64
            } else {
                uniform_avg_discount
            };

            comp_random_ns.push(comp_random_n);
            rows.push(IntentSignalRow {
                step_index: q.step_index,
                question_key: q.key.clone(),
                question_title: q.title.clone(),
                branch_key: q.branch_key.clone(),
                answer_index: opt.index,
                answer_label: opt.label.clone(),
                short_tag: opt.short_tag.clone(),
                naive_rate,
                deconfounded_rate: grp_est.0,
                lift_pp,
                ci_low_pp,
                ci_high_pp,
                p_value,
                fdr_q_value: 1.0,
                fdr_significant: false,
                sample_n: counts.all_n,
                mature_random_n,
                avg_discount_bandit_cents,
                naive_misleading: false,
                misleading_reason: None,
            });
        }
    }

    // Benjamini-Hochberg (1995) step-up FDR adjustment across all eligible tested answer options.
    apply_benjamini_hochberg_fdr(&mut rows, &comp_random_ns);

    // Detect rank shifts between naive ordering and de-confounded ordering to flag confounded rows
    let naive_order = stable_order(rows.len(), &|a, b| {
        rows[b]
            .naive_rate
            .total_cmp(&rows[a].naive_rate)
            .then_with(|| rows[b].sample_n.cmp(&rows[a].sample_n))
            .then_with(|| rows[a].step_index.cmp(&rows[b].step_index))
            .then_with(|| rows[a].branch_key.cmp(&rows[b].branch_key))
            .then_with(|| rows[a].answer_index.cmp(&rows[b].answer_index))
    });
    let deconf_order = stable_order(rows.len(), &|a, b| {
        rows[b]
            .deconfounded_rate
            .total_cmp(&rows[a].deconfounded_rate)
            .then_with(|| rows[b].lift_pp.total_cmp(&rows[a].lift_pp))
            .then_with(|| rows[a].step_index.cmp(&rows[b].step_index))
            .then_with(|| rows[a].branch_key.cmp(&rows[b].branch_key))
            .then_with(|| rows[a].answer_index.cmp(&rows[b].answer_index))
    });

    let mut naive_rank = vec![0_usize; rows.len()];
    let mut deconf_rank = vec![0_usize; rows.len()];
    for (rank, &idx) in naive_order.iter().enumerate() {
        naive_rank[idx] = rank + 1;
    }
    for (rank, &idx) in deconf_order.iter().enumerate() {
        deconf_rank[idx] = rank + 1;
    }

    for (idx, row) in rows.iter_mut().enumerate() {
        if row.mature_random_n < MIN_GROUP || comp_random_ns[idx] < MIN_GROUP || row.sample_n < 30 {
            continue;
        }
        let diff_pp = (row.naive_rate - row.deconfounded_rate) * 100.0;
        let discount_skew = row.avg_discount_bandit_cents - uniform_avg_discount;
        let rank_shift = naive_rank[idx].abs_diff(deconf_rank[idx]);

        let direct_confound = diff_pp.abs() >= 2.2 && discount_skew.abs() >= 75.0;
        let rank_confound = rank_shift >= 4 && diff_pp.abs() >= 1.5 && discount_skew.abs() >= 60.0;

        if diff_pp * discount_skew > 0.0 && (direct_confound || rank_confound) {
            row.naive_misleading = true;
            let avg_d = row.avg_discount_bandit_cents / 100.0;
            let unif_d = uniform_avg_discount / 100.0;
            let reason = format!(
                "Average bandit discount ${avg_d:.2} vs ${unif_d:.2} uniform. Observed conversion {:.1}% (rank #{}) vs equal-price estimate {:.1}% (rank #{}).",
                row.naive_rate * 100.0, naive_rank[idx], row.deconfounded_rate * 100.0, deconf_rank[idx]
            );
            row.misleading_reason = Some(reason);
        }
    }

    // Sort leaderboard by de-confounded conversion rate descending (highest true buyer intent first)
    stable_sort(&mut rows, &|a, b| {
        b.deconfounded_rate
            .total_cmp(&a.deconfounded_rate)
            .then_with(|| b.lift_pp.total_cmp(&a.lift_pp))
            .then_with(|| b.sample_n.cmp(&a.sample_n))
            .then_with(|| a.step_index.cmp(&b.step_index))
            .then_with(|| a.branch_key.cmp(&b.branch_key))
            .then_with(|| a.answer_index.cmp(&b.answer_index))
    });

    rows
}

/// An attempt reopened by changing Q1 can retain Q7 but lack its new Q2.
/// Count it on the day the last outstanding answer arrived.
fn completed_attempts(exposures: &[RecordExposure]) -> HashMap<&str, i64> {
    let mut answers = HashMap::new();
    for e in exposures {
        let Some(at) = e.answered_at else { continue };
        let times = answers
            .entry(e.attempt_id.as_str())
            .or_insert([None; TOTAL_QUIZ_STEPS]);
        if let Some(slot) = times.get_mut(e.step_index) {
            *slot = Some(slot.map_or(at, |first: i64| first.min(at)));
        }
    }
    answers
        .into_iter()
        .filter(|(_, times)| times.iter().all(Option::is_some))
        .filter_map(|(attempt, times)| Some((attempt, times.into_iter().flatten().max()?)))
        .collect()
}

/// ISO date (proleptic Gregorian) for a count of days since 1970-01-01.
fn iso_date(epoch_day: i64) -> String {
    let z = epoch_day + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// One point per UTC day from the first observed record through the report date.
/// Quiet days are real zeros; no records at all gives an empty series.
fn compute_daily(
    now_ms: i64,
    visits: &[RecordVisit],
    completed: &HashMap<&str, i64>,
    offers: &[RecordOffer],
    orders: &[RecordOrder],
) -> Vec<DailyPoint> {
    let last_day = now_ms.div_euclid(ONE_DAY_MS);
    let mut active: BTreeMap<i64, DailyPoint> = BTreeMap::new();
    let mut record = |at_ms: i64, add: &dyn Fn(&mut DailyPoint)| {
        let day = at_ms.div_euclid(ONE_DAY_MS);
        if (0..=last_day).contains(&day) {
            add(active.entry(day).or_default());
        }
    };
    for v in visits {
        record(v.started_at, &|p| p.visits += 1);
    }
    for &at in completed.values() {
        record(at, &|p| p.quiz_completed += 1);
    }
    for o in offers {
        record(o.offered_at, &|p| p.offers += 1);
    }
    for o in orders {
        record(o.ordered_at, &|p| {
            p.orders += 1;
            p.net_revenue_cents = p.net_revenue_cents.saturating_add(o.net_paid_cents);
        });
    }
    let Some(&first_day) = active.keys().next() else {
        return Vec::new();
    };
    (first_day..=last_day)
        .map(|day| DailyPoint {
            day: iso_date(day),
            ..active.remove(&day).unwrap_or_default()
        })
        .collect()
}

struct AttemptTiming {
    min_shown: i64,
    max_answered: i64,
    sum_latency_ms: i64,
}

fn step_display_label(step: &StepDropoffRow) -> String {
    match step.question_key.as_str() {
        "q1_disruption" => "Q1 · Sleep Pattern".to_string(),
        "q2_heat_trap" => "Q2 · Waking Hot".to_string(),
        "q2_wake_3am" => "Q2 · Night Wake-Ups".to_string(),
        "q2_sleep_onset" => "Q2 · Slow Onset".to_string(),
        "q2_morning_fog" => "Q2 · Morning Fatigue".to_string(),
        "q3_partner" => "Q3 · Partner Bed".to_string(),
        "q4_frequency" => "Q4 · Frequency".to_string(),
        "q5_tried" => "Q5 · Prior Solutions".to_string(),
        "q6_barrier" => "Q6 · $25 Barrier".to_string(),
        "q7_readiness" => "Q7 · Timeline".to_string(),
        _ => format!("Q{} · {}", step.step_index + 1, step.question_key),
    }
}

#[derive(Default)]
struct FunnelStepAccum {
    shown: usize,
    answered: usize,
    dropped: usize,
    pending: usize,
    latencies: Vec<i64>,
}

#[allow(clippy::too_many_arguments)]
fn compute_funnel_dropoff(
    now_ms: i64,
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    mature_random_offers: &[(&RecordOffer, bool)],
    completed: &HashMap<&str, i64>,
    quiz_started: usize,
    landing_views: Option<usize>,
) -> FunnelDropoff {
    let total_visits = landing_views.unwrap_or(visits.len());
    let visit_label = if landing_views.is_some() {
        "Landing Visits"
    } else {
        "Recorded Visits"
    };
    let quiz_completed = completed.len();
    let offer_claimed = offers.len();

    let mut offer_by_visit: HashMap<&str, (i64, &str)> = HashMap::with_capacity(offers.len() * 2);
    let mut offer_by_person: HashMap<&str, (i64, &str)> = HashMap::with_capacity(offers.len());
    for o in offers {
        let val = (o.offered_at, o.offer_id.as_str());
        for key in [o.visit_id.as_str(), o.attempt_id.as_str()] {
            offer_by_visit
                .entry(key)
                .and_modify(|prev| {
                    if val < *prev {
                        *prev = val;
                    }
                })
                .or_insert(val);
        }
        offer_by_person
            .entry(o.person_id.as_str())
            .and_modify(|prev| {
                if val < *prev {
                    *prev = val;
                }
            })
            .or_insert(val);
    }

    let mut checkout_started_set: HashSet<(u8, &str)> = HashSet::new();
    for ev in events {
        if ev.event_type == "checkout_started" {
            if let Some(oid) = ev.offer_id.as_deref().filter(|s| !s.is_empty()) {
                checkout_started_set.insert((0_u8, oid));
            } else if let Some(&(_, oid)) = ev
                .person_id
                .as_deref()
                .and_then(|pid| offer_by_person.get(pid))
            {
                checkout_started_set.insert((0_u8, oid));
            } else if let Some(vid) = ev.visit_id.as_deref().filter(|s| !s.is_empty()) {
                if let Some(&(_, oid)) = offer_by_visit.get(vid) {
                    checkout_started_set.insert((0_u8, oid));
                } else {
                    checkout_started_set.insert((1_u8, vid));
                }
            }
        }
    }
    // Any completed order also implies checkout started
    for ord in orders {
        checkout_started_set.insert((0_u8, ord.offer_id.as_str()));
    }
    let checkout_started = checkout_started_set.len();
    let order_completed = orders.len();

    let raw_stages = [
        ("visits", visit_label, total_visits),
        ("quiz_started", "Quiz Started", quiz_started),
        ("quiz_completed", "Quiz Completed (7/7)", quiz_completed),
        ("offer_claimed", "Offer Claimed", offer_claimed),
        ("checkout_started", "Checkout Started", checkout_started),
        ("order_completed", "Test Kit Purchased", order_completed),
    ];

    let mut stages = Vec::with_capacity(raw_stages.len());
    let mut prev_count = total_visits;
    for (idx, (key, label, count)) in raw_stages.into_iter().enumerate() {
        let pct_of_visits = if total_visits > 0 {
            (count as f64 / total_visits as f64) * 100.0
        } else {
            0.0
        };
        let step_conversion_pct = match idx {
            0 => Some(100.0),
            1 if landing_views.is_none() || prev_count < MIN_GROUP || count > prev_count => None,
            _ if prev_count > 0 => Some(count as f64 / prev_count as f64 * 100.0),
            _ => Some(0.0),
        };
        stages.push(StageCount {
            stage_key: key.to_string(),
            label: label.to_string(),
            count,
            pct_of_visits,
            step_conversion_pct,
        });
        prev_count = count;
    }

    let descriptors = build_descriptors();
    let branch_keys = all_branch_keys();
    let q2_slot_by_branch: [Option<usize>; 4] =
        std::array::from_fn(|b_idx| descriptor_index_for(&descriptors, 1, branch_keys[b_idx]));
    let core_slot_by_step: [Option<usize>; TOTAL_QUIZ_STEPS] = std::array::from_fn(|step| {
        if step == 1 {
            None
        } else {
            descriptor_index_for(&descriptors, step, "core")
        }
    });

    // Shannon information gain (bits) per (step_index, branch_key) on mature randomized holdout in 1 pass
    let mut probe_opt_counts: Vec<Vec<(usize, usize)>> = descriptors
        .iter()
        .map(|q| vec![(0_usize, 0_usize); q.options.len()])
        .collect();
    let mut step_holdout_counts: Vec<usize> = vec![0_usize; descriptors.len()];
    for &(o, conv) in mature_random_offers {
        let q1_branch_idx = o.answers.get(&0).and_then(|&q1_ans| {
            let b_key = branch_key_for_q1(q1_ans);
            branch_keys.iter().position(|&k| k == b_key)
        });
        for (&step_index, &ans) in &o.answers {
            let q_idx = if step_index == 1 {
                q1_branch_idx.and_then(|bi| q2_slot_by_branch[bi])
            } else {
                core_slot_by_step.get(step_index).copied().flatten()
            };
            let Some(q_idx) = q_idx else {
                continue;
            };
            let q = &descriptors[q_idx];
            let opt_pos = if q.options.get(ans).is_some_and(|opt| opt.index == ans) {
                Some(ans)
            } else {
                q.options.iter().position(|opt| opt.index == ans)
            };
            if let Some(pos) = opt_pos {
                probe_opt_counts[q_idx][pos].1 += 1;
                if conv {
                    probe_opt_counts[q_idx][pos].0 += 1;
                }
                step_holdout_counts[q_idx] += 1;
            }
        }
    }
    let probe_candidates: Vec<ProbeCandidate> = descriptors
        .iter()
        .zip(probe_opt_counts)
        .map(|(q, opt_counts)| {
            let options = opt_counts
                .into_iter()
                .filter(|&(_, n)| n > 0)
                .map(|(k, n)| ProbeOptionDist {
                    option_prob: n as f64,
                    positive_rate: k as f64 / n as f64,
                })
                .collect();
            ProbeCandidate {
                key: format!("{}:{}", q.step_index, q.branch_key),
                options,
            }
        })
        .collect();
    let probe_rankings = rank_probes_by_info_gain(&probe_candidates);
    let info_gain_by_key: HashMap<&str, f64> = probe_rankings
        .iter()
        .map(|r| {
            let bits = if r.info_gain_bits.is_finite() {
                r.info_gain_bits.max(0.0)
            } else {
                0.0
            };
            (r.key.as_str(), bits)
        })
        .collect();

    // Single pass over exposures for step drop-off, Q1 answered count, quiz duration, and visitor map
    let mut step_accums: Vec<FunnelStepAccum> = (0..descriptors.len())
        .map(|_| FunnelStepAccum::default())
        .collect();
    let mut q1_answered: HashSet<&str> = HashSet::new();
    let mut attempt_timings: HashMap<&str, AttemptTiming> = HashMap::new();
    let mut visitor_by_key_ts: HashMap<&str, (&str, i64)> =
        HashMap::with_capacity(visits.len() * 2 + quiz_started);
    for v in visits {
        let val = (v.visitor_id.as_str(), v.started_at);
        visitor_by_key_ts
            .entry(v.visit_id.as_str())
            .and_modify(|prev| {
                if (val.1, val.0) < (prev.1, prev.0) {
                    *prev = val;
                }
            })
            .or_insert(val);
        if !v.visitor_id.is_empty() {
            visitor_by_key_ts
                .entry(v.visitor_id.as_str())
                .and_modify(|prev| {
                    if (val.1, val.0) < (prev.1, prev.0) {
                        *prev = val;
                    }
                })
                .or_insert(val);
        }
    }

    let mut completed_visitors: HashSet<&str> = HashSet::new();
    for e in exposures {
        let ev_val = (e.visitor_id.as_str(), e.shown_at);
        for key in [e.attempt_id.as_str(), e.visit_id.as_str()] {
            visitor_by_key_ts
                .entry(key)
                .and_modify(|prev| {
                    if (ev_val.1, ev_val.0) < (prev.1, prev.0) {
                        *prev = ev_val;
                    }
                })
                .or_insert(ev_val);
        }
        if !e.visitor_id.is_empty() {
            visitor_by_key_ts
                .entry(e.visitor_id.as_str())
                .and_modify(|prev| {
                    if (ev_val.1, ev_val.0) < (prev.1, prev.0) {
                        *prev = ev_val;
                    }
                })
                .or_insert(ev_val);
        }
        if completed.contains_key(e.attempt_id.as_str()) {
            completed_visitors.insert(e.visitor_id.as_str());
        }
        if e.step_index == 0 && e.answered_at.is_some() {
            q1_answered.insert(e.attempt_id.as_str());
        }
        if let Some(ans_ts) = e.answered_at {
            let lat = e
                .latency_ms
                .unwrap_or_else(|| ans_ts.saturating_sub(e.shown_at).max(0))
                .max(0);
            attempt_timings
                .entry(e.attempt_id.as_str())
                .and_modify(|t| {
                    t.min_shown = t.min_shown.min(e.shown_at);
                    t.max_answered = t.max_answered.max(ans_ts);
                    t.sum_latency_ms = t.sum_latency_ms.saturating_add(lat);
                })
                .or_insert(AttemptTiming {
                    min_shown: e.shown_at,
                    max_answered: ans_ts,
                    sum_latency_ms: lat,
                });
        }
        let q_idx = if e.step_index == 1 {
            branch_keys
                .iter()
                .position(|&k| k == e.branch_key.as_str())
                .and_then(|bi| q2_slot_by_branch[bi])
        } else {
            core_slot_by_step
                .get(e.step_index)
                .copied()
                .flatten()
                .filter(|_| e.branch_key == "core")
        };
        if let Some(q_idx) = q_idx {
            let acc = &mut step_accums[q_idx];
            acc.shown += 1;
            if let Some(ans_ts) = e.answered_at {
                acc.answered += 1;
                let lat = e
                    .latency_ms
                    .unwrap_or_else(|| ans_ts.saturating_sub(e.shown_at).max(0));
                acc.latencies.push(lat);
            } else if now_ms.saturating_sub(e.shown_at) > DROP_IDLE_MS {
                acc.dropped += 1;
            } else {
                acc.pending += 1;
            }
        }
    }
    let q1_answered_attempts = q1_answered.len();

    let mut steps = Vec::with_capacity(descriptors.len());
    for (q, acc) in descriptors.into_iter().zip(step_accums) {
        let shown = acc.shown;
        let answered = acc.answered;
        let dropped = acc.dropped;
        let pending = acc.pending;
        let bypassed = if q.step_index == 1 {
            q1_answered_attempts.saturating_sub(shown)
        } else {
            0
        };

        let resolved = answered + dropped;
        let completion_rate = if resolved > 0 {
            answered as f64 / resolved as f64
        } else {
            0.0
        };
        let dropoff_rate = if resolved > 0 {
            dropped as f64 / resolved as f64
        } else {
            0.0
        };
        let median_latency_ms = median_i64(&acc.latencies);
        let probe_key = format!("{}:{}", q.step_index, q.branch_key);
        let info_gain_bits = *info_gain_by_key.get(probe_key.as_str()).unwrap_or(&0.0);

        steps.push(StepDropoffRow {
            step_index: q.step_index,
            question_key: q.key,
            branch_key: q.branch_key,
            title: q.title,
            shown,
            answered,
            bypassed,
            dropped,
            pending,
            completion_rate,
            dropoff_rate,
            median_latency_ms,
            info_gain_bits,
            friction_label: String::new(),
        });
    }

    let mut biggest_drop_idx: Option<usize> = None;
    let mut slowest_idx: Option<usize> = None;
    let mut highest_signal_idx: Option<usize> = None;
    let mut lowest_signal_idx: Option<usize> = None;

    for (idx, step) in steps.iter().enumerate() {
        let resolved = step.answered + step.dropped;
        if step.dropped > 0 && resolved >= MIN_GROUP {
            let better = match biggest_drop_idx {
                None => true,
                Some(best) => {
                    let b = &steps[best];
                    step.dropoff_rate
                        .total_cmp(&b.dropoff_rate)
                        .then_with(|| step.dropped.cmp(&b.dropped))
                        .is_gt()
                }
            };
            if better {
                biggest_drop_idx = Some(idx);
            }
        }
        if step.answered >= MIN_GROUP && step.median_latency_ms > 0 {
            let better = match slowest_idx {
                None => true,
                Some(best) => {
                    let b = &steps[best];
                    step.median_latency_ms
                        .cmp(&b.median_latency_ms)
                        .then_with(|| step.answered.cmp(&b.answered))
                        .is_gt()
                }
            };
            if better {
                slowest_idx = Some(idx);
            }
        }
        if step_holdout_counts.get(idx).copied().unwrap_or(0) > 0 {
            if step.info_gain_bits > 0.0 {
                let higher = match highest_signal_idx {
                    None => true,
                    Some(best) => {
                        let b = &steps[best];
                        step.info_gain_bits
                            .total_cmp(&b.info_gain_bits)
                            .then_with(|| b.question_key.cmp(&step.question_key))
                            .is_gt()
                    }
                };
                if higher {
                    highest_signal_idx = Some(idx);
                }
            }
            let lower = match lowest_signal_idx {
                None => true,
                Some(best) => {
                    let b = &steps[best];
                    step.info_gain_bits
                        .total_cmp(&b.info_gain_bits)
                        .then_with(|| step.question_key.cmp(&b.question_key))
                        .is_lt()
                }
            };
            if lower {
                lowest_signal_idx = Some(idx);
            }
        }
    }
    if highest_signal_idx.is_none() {
        lowest_signal_idx = None;
    }

    let has_mature_holdout = !mature_random_offers.is_empty();
    for (idx, step) in steps.iter_mut().enumerate() {
        step.friction_label = if biggest_drop_idx == Some(idx) {
            "Top drop-off"
        } else if step.answered >= MIN_GROUP && step.median_latency_ms >= 6_500 {
            "Slow hesitation"
        } else if step.info_gain_bits >= 0.015 {
            "High signal"
        } else if has_mature_holdout && step.info_gain_bits < 0.002 && step.answered >= 40 {
            "Low signal"
        } else {
            "Healthy"
        }
        .to_string();
    }

    let attempt_duration_ms = |t: &AttemptTiming| -> i64 {
        let wall_ms = t.max_answered.saturating_sub(t.min_shown).max(0);
        if wall_ms > 0 && wall_ms <= DROP_IDLE_MS {
            wall_ms
        } else {
            t.sum_latency_ms.min(DROP_IDLE_MS)
        }
    };
    let completed_durations_ms: Vec<i64> = attempt_timings
        .iter()
        .filter(|(id, _)| completed.contains_key(**id))
        .map(|(_, t)| attempt_duration_ms(t))
        .collect();
    let median_quiz_ms = if !completed_durations_ms.is_empty() {
        median_i64(&completed_durations_ms)
    } else {
        let any_ms: Vec<i64> = attempt_timings.values().map(attempt_duration_ms).collect();
        median_i64(&any_ms)
    };
    let median_quiz_seconds = (median_quiz_ms as f64 / 100.0).round() / 10.0;

    let (biggest_drop_step, biggest_drop_rate) = match biggest_drop_idx {
        Some(idx) => (step_display_label(&steps[idx]), steps[idx].dropoff_rate),
        None => ("None yet".to_string(), 0.0),
    };
    let (slowest_step, slowest_step_seconds) = match slowest_idx {
        Some(idx) => (
            step_display_label(&steps[idx]),
            (steps[idx].median_latency_ms as f64 / 100.0).round() / 10.0,
        ),
        None => ("None yet".to_string(), 0.0),
    };
    let (highest_signal_question, highest_signal_bits) = match highest_signal_idx {
        Some(idx) => {
            let bits = steps[idx].info_gain_bits;
            if bits > 0.0 {
                (step_display_label(&steps[idx]), bits)
            } else {
                (String::new(), 0.0)
            }
        }
        None => (String::new(), 0.0),
    };
    let (lowest_signal_question, lowest_signal_bits) = if highest_signal_bits > 0.0 {
        match lowest_signal_idx {
            Some(idx) => (step_display_label(&steps[idx]), steps[idx].info_gain_bits),
            None => (String::new(), 0.0),
        }
    } else {
        (String::new(), 0.0)
    };

    // Deduplicate partner shares, heatmap taps, and preview taps by distinct visitor / attempt actor
    let mut visitor_by_offer: HashMap<&str, &str> = HashMap::with_capacity(offers.len());
    let mut visitor_by_person_ts: HashMap<&str, (i64, &str, &str)> =
        HashMap::with_capacity(offers.len());
    let mut claimed_visitors: HashSet<&str> = HashSet::with_capacity(offers.len());
    for o in offers {
        let resolved_visitor = visitor_by_key_ts
            .get(o.attempt_id.as_str())
            .or_else(|| visitor_by_key_ts.get(o.visit_id.as_str()))
            .map(|&(vid, _)| vid);
        if let Some(vid) = resolved_visitor {
            visitor_by_offer.insert(o.offer_id.as_str(), vid);
            visitor_by_person_ts
                .entry(o.person_id.as_str())
                .and_modify(|prev| {
                    if (o.offered_at, o.offer_id.as_str()) < (prev.0, prev.1) {
                        *prev = (o.offered_at, o.offer_id.as_str(), vid);
                    }
                })
                .or_insert((o.offered_at, o.offer_id.as_str(), vid));
            claimed_visitors.insert(vid);
        }
    }
    let mut partner_share_actors: HashSet<(u8, &str)> = HashSet::new();
    let mut heatmap_tap_actors: HashSet<(u8, &str)> = HashSet::new();
    let mut preview_tap_actors: HashSet<(u8, &str)> = HashSet::new();
    for ev in events {
        let target = if ev.event_type == "partner_link_shared" {
            Some(&mut partner_share_actors)
        } else if ev.event_type == "result_heatmap_tapped" {
            Some(&mut heatmap_tap_actors)
        } else if ev.event_type == "preview_pattern_tapped" {
            Some(&mut preview_tap_actors)
        } else {
            None
        };
        if let Some(set) = target {
            let actor = if let Some(vid) = ev.visit_id.as_deref().filter(|s| !s.is_empty()) {
                if let Some(&(visitor, _)) = visitor_by_key_ts.get(vid) {
                    (0_u8, visitor)
                } else {
                    (1_u8, vid)
                }
            } else if let Some(oid) = ev.offer_id.as_deref().filter(|s| !s.is_empty()) {
                if let Some(&visitor) = visitor_by_offer.get(oid) {
                    (0_u8, visitor)
                } else {
                    (2_u8, oid)
                }
            } else if let Some(pid) = ev.person_id.as_deref().filter(|s| !s.is_empty()) {
                if let Some(&(_, _, visitor)) = visitor_by_person_ts.get(pid) {
                    (0_u8, visitor)
                } else {
                    (3_u8, pid)
                }
            } else {
                (4_u8, ev.event_id.as_str())
            };
            set.insert(actor);
        }
    }
    let partner_shares_count = partner_share_actors.len();
    let heatmap_interactions_count = heatmap_tap_actors.len();
    let preview_taps_count = preview_tap_actors.len();

    let mut tapped_total = 0_usize;
    let mut tapped_claimed = 0_usize;
    let mut untapped_total = 0_usize;
    let mut untapped_claimed = 0_usize;
    for &vid in &completed_visitors {
        let tapped = heatmap_tap_actors.contains(&(0_u8, vid));
        let claimed = claimed_visitors.contains(vid);
        if tapped {
            tapped_total += 1;
            if claimed {
                tapped_claimed += 1;
            }
        } else {
            untapped_total += 1;
            if claimed {
                untapped_claimed += 1;
            }
        }
    }
    let heatmap_claim_lift_pp = if tapped_total > 0 && untapped_total > 0 {
        let tapped_pct = (tapped_claimed as f64 / tapped_total as f64) * 100.0;
        let untapped_pct = (untapped_claimed as f64 / untapped_total as f64) * 100.0;
        let diff = tapped_pct - untapped_pct;
        if diff.is_finite() {
            diff
        } else {
            0.0
        }
    } else {
        0.0
    };

    // Largest stage-to-stage macro funnel leak across the 5 consecutive stage transitions
    let macro_transitions = [
        (0_usize, 1_usize, "Landing -> Quiz Start"),
        (1_usize, 2_usize, "Quiz Start -> Quiz Done"),
        (2_usize, 3_usize, "Quiz Done -> Email Gate"),
        (3_usize, 4_usize, "Email Gate -> Checkout"),
        (4_usize, 5_usize, "Checkout -> Paid"),
    ];
    let mut best_macro_leak: Option<(&'static str, f64, usize)> = None;
    for (from_idx, to_idx, label) in macro_transitions {
        if let (Some(from_stage), Some(to_stage)) = (stages.get(from_idx), stages.get(to_idx)) {
            if from_stage.count == 0 || to_stage.step_conversion_pct.is_none() {
                continue;
            }
            let dropped_count = from_stage.count.saturating_sub(to_stage.count);
            if dropped_count == 0 {
                continue;
            }
            let drop_pct =
                ((dropped_count as f64 / from_stage.count as f64) * 100.0).clamp(0.0, 100.0);
            let better = match best_macro_leak {
                None => true,
                Some((_, best_pct, best_dropped)) => drop_pct
                    .total_cmp(&best_pct)
                    .then_with(|| dropped_count.cmp(&best_dropped))
                    .is_gt(),
            };
            if better {
                best_macro_leak = Some((label, drop_pct, dropped_count));
            }
        }
    }
    let (biggest_macro_leak_label, biggest_macro_leak_drop_pct) = match best_macro_leak {
        Some((label, pct, _)) => (label.to_string(), pct),
        None => ("None yet".to_string(), 0.0),
    };

    let drop_pct = biggest_drop_rate * 100.0;
    let has_signal = highest_signal_bits > 0.0;
    let macro_dominates = best_macro_leak.is_some() && biggest_macro_leak_drop_pct > drop_pct;
    let visit_word = if total_visits == 1 { "visit" } else { "visits" };
    let quiz_word = if quiz_started == 1 { "quiz" } else { "quizzes" };
    let plain_english_headline = if has_signal {
        let drop_summary = if macro_dominates {
            let mut summary = format!(
                "The biggest drop is {biggest_macro_leak_label} ({biggest_macro_leak_drop_pct:.1}%)."
            );
            if biggest_drop_idx.is_some() {
                summary.push_str(&format!(
                    " Within the quiz, the biggest drop is {biggest_drop_step} ({drop_pct:.1}%)."
                ));
            }
            summary
        } else if biggest_drop_idx.is_some() {
            if biggest_drop_idx == slowest_idx {
                format!("{biggest_drop_step} has the highest drop-off ({drop_pct:.1}%) and takes longest ({slowest_step_seconds:.1}s).")
            } else {
                format!("{biggest_drop_step} has the highest drop-off ({drop_pct:.1}%). {slowest_step} takes longest ({slowest_step_seconds:.1}s).")
            }
        } else {
            "No drop-off was recorded.".to_string()
        };
        format!(
            "Median quiz time is {median_quiz_seconds:.0}s. {drop_summary} {highest_signal_question} has the strongest observed association with buying ({highest_signal_bits:.3} bits)."
        )
    } else if macro_dominates && quiz_started > 0 {
        format!(
            "Median quiz time is {median_quiz_seconds:.0}s across {total_visits} {visit_word} ({quiz_started} {quiz_word} started). The biggest drop is {biggest_macro_leak_label} ({biggest_macro_leak_drop_pct:.1}%). Purchase prediction needs a week-old group."
        )
    } else if macro_dominates {
        format!(
            "{total_visits} {visit_word} recorded so far; the biggest drop is {biggest_macro_leak_label} ({biggest_macro_leak_drop_pct:.1}%). Quiz timing and purchase prediction fill in as people start Q1."
        )
    } else if biggest_drop_idx.is_some() {
        format!(
            "Median quiz time is {median_quiz_seconds:.0}s across {quiz_started} {quiz_word}. {biggest_drop_step} has the highest drop-off ({drop_pct:.1}%). Purchase prediction needs a week-old group."
        )
    } else if slowest_idx.is_some() {
        format!(
            "Median quiz time is {median_quiz_seconds:.0}s across {quiz_started} {quiz_word} with no drop-off yet. {slowest_step} takes longest ({slowest_step_seconds:.1}s). Purchase prediction needs a week-old group."
        )
    } else if quiz_started > 0 {
        format!(
            "{quiz_started} {quiz_word} started so far. Timing, drop-off, and purchase prediction fill in as people finish and a week passes."
        )
    } else {
        "No live visits yet; timing, drop-off, and purchase prediction appear as people arrive."
            .to_string()
    };

    let onboarding_summary = OnboardingSummary {
        median_quiz_seconds,
        biggest_drop_step,
        biggest_drop_rate,
        slowest_step,
        slowest_step_seconds,
        highest_signal_question,
        highest_signal_bits,
        lowest_signal_question,
        lowest_signal_bits,
        partner_shares_count,
        heatmap_interactions_count,
        preview_taps_count,
        heatmap_claim_lift_pp,
        biggest_macro_leak_label,
        biggest_macro_leak_drop_pct,
        plain_english_headline,
    };

    FunnelDropoff {
        stages,
        steps,
        onboarding_summary,
    }
}

fn median_i64(values: &[i64]) -> i64 {
    let len = values.len();
    if len == 0 {
        return 0;
    }
    let mid = len / 2;
    let order = stable_order(len, &|a, b| values[a].cmp(&values[b]));
    let upper_mid = values[order[mid]];
    if len.is_multiple_of(2) {
        let lower_mid = values[order[mid - 1]];
        lower_mid + (upper_mid.abs_diff(lower_mid) / 2) as i64
    } else {
        upper_mid
    }
}

#[derive(Default)]
struct AdBucket {
    visits: usize,
    quiz_started: usize,
    quiz_completed: usize,
    offers: usize,
    mature_offers: usize,
    discount_sum: i64,
    intent_sum: f64,
    orders: usize,
    net_revenue_cents: i64,
    net_contribution_cents: i64,
    settled_visits: usize,
    settled_buyers: usize,
    settled_contribution_cents: i64,
    advisor_calls: usize,
    system_orders: usize,
    system_revenue_cents: i64,
}

fn norm_attr<'a>(raw: Option<&'a str>, fallback: &'a str) -> &'a str {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
}

#[allow(clippy::too_many_arguments)]
fn compute_ad_attribution<'a>(
    now_ms: i64,
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    hot_lead_model: &crate::hot_leads::HotLeadModel,
    is_mature: &impl Fn(&RecordOffer) -> bool,
    converted_7d: &impl Fn(&RecordOffer) -> Option<&'a RecordOrder>,
    completed: &HashMap<&str, i64>,
) -> Vec<AdAttributionRow> {
    const DEFAULT_AD_KEY: (&str, &str, &str) = ("direct", "organic", "none");

    // Map visit_id -> ((source, campaign, ad_id), started_at) without cloning Strings
    let mut visit_key_map: HashMap<&str, ((&str, &str, &str), i64)> =
        HashMap::with_capacity(visits.len());
    let mut buckets: BTreeMap<(&str, &str, &str), AdBucket> = BTreeMap::new();

    // A visit can predate its offer. Wait until each is seven days old
    // before using either in acquisition decisions, even for early buyers.
    let waiting: HashSet<_> = offers
        .iter()
        .filter(|o| !is_mature(o))
        .map(|o| o.visit_id.as_str())
        .collect();
    let mut settled = HashSet::new();
    let mut buyers = HashSet::new();
    for v in visits {
        let key = (
            norm_attr(v.utm_source.as_deref(), "direct"),
            norm_attr(v.utm_campaign.as_deref(), "organic"),
            norm_attr(v.ad_id.as_deref(), "none"),
        );
        let bucket = buckets.entry(key).or_default();
        bucket.visits += 1;
        if now_ms.saturating_sub(v.started_at) >= SEVEN_DAYS_MS
            && !waiting.contains(v.visit_id.as_str())
            && settled.insert(v.visit_id.as_str())
        {
            bucket.settled_visits += 1;
        }
        visit_key_map
            .entry(v.visit_id.as_str())
            .and_modify(|prev| {
                if (v.started_at, key) < (prev.1, prev.0) {
                    *prev = (key, v.started_at);
                }
            })
            .or_insert((key, v.started_at));
    }

    // Started and completed quiz attempts per ad key
    let mut started_visits: HashSet<&str> = HashSet::new();
    let mut completed_visits: HashSet<&str> = HashSet::new();
    for e in exposures {
        started_visits.insert(e.visit_id.as_str());
        if completed.contains_key(e.attempt_id.as_str()) {
            completed_visits.insert(e.visit_id.as_str());
        }
    }
    for ev in events {
        if ev.event_type == "quiz_started" || ev.event_type == "question_answered" {
            if let Some(vid) = ev.visit_id.as_deref() {
                started_visits.insert(vid);
            }
        }
    }
    for o in offers {
        started_visits.insert(o.visit_id.as_str());
    }
    for vid in started_visits {
        if let Some(&(key, _)) = visit_key_map.get(vid) {
            if let Some(bucket) = buckets.get_mut(&key) {
                bucket.quiz_started += 1;
            }
        }
    }
    for vid in completed_visits {
        if let Some(&(key, _)) = visit_key_map.get(vid) {
            if let Some(bucket) = buckets.get_mut(&key) {
                bucket.quiz_completed += 1;
            }
        }
    }

    // Offers, discounts, and deconfounded quiz intent scores per ad key
    let mut global_intent_sum = 0.0_f64;
    let mut global_intent_n = 0_usize;

    for o in offers {
        // De-confounded underlying quiz buyer propensity (no live events or discount bias)
        let quiz_prob = hot_lead_model.quiz_only_propensity(&o.answers);
        let quiz_prob = if quiz_prob.is_finite() {
            quiz_prob
        } else {
            0.0
        };
        global_intent_sum += quiz_prob;
        global_intent_n += 1;

        let key = visit_key_map
            .get(o.visit_id.as_str())
            .map_or(DEFAULT_AD_KEY, |&(k, _)| k);
        if let Some(bucket) = buckets.get_mut(&key) {
            bucket.offers += 1;
            bucket.mature_offers += usize::from(is_mature(o));
            if settled.contains(o.visit_id.as_str()) {
                if let Some(ord) = converted_7d(o) {
                    bucket.settled_buyers += usize::from(buyers.insert(o.visit_id.as_str()));
                    bucket.settled_contribution_cents = bucket
                        .settled_contribution_cents
                        .saturating_add(ord.net_paid_cents.saturating_sub(ord.cogs_cents));
                }
            }
            bucket.discount_sum = bucket.discount_sum.saturating_add(o.discount_cents);
            bucket.intent_sum += quiz_prob;
        }
    }

    let global_avg_intent = if global_intent_n > 0 {
        (global_intent_sum / global_intent_n as f64).max(1e-6)
    } else {
        0.10
    };

    // Orders & downstream Orion system outcomes per ad key
    for ord in orders {
        let key = visit_key_map
            .get(ord.visit_id.as_str())
            .map_or(DEFAULT_AD_KEY, |&(k, _)| k);
        if let Some(bucket) = buckets.get_mut(&key) {
            bucket.orders += 1;
            bucket.net_revenue_cents = bucket.net_revenue_cents.saturating_add(ord.net_paid_cents);
            bucket.net_contribution_cents = bucket
                .net_contribution_cents
                .saturating_add(ord.net_paid_cents.saturating_sub(ord.cogs_cents));
            if ord.advisor_call_booked {
                bucket.advisor_calls += 1;
            }
            if ord.system_ordered {
                bucket.system_orders += 1;
                bucket.system_revenue_cents = bucket
                    .system_revenue_cents
                    .saturating_add(ord.system_revenue_cents);
            }
        }
    }

    let mut rows = Vec::with_capacity(buckets.len());
    for ((source, campaign, ad_id), bucket) in buckets {
        let avg_discount_cents = if bucket.offers > 0 {
            bucket.discount_sum as f64 / bucket.offers as f64
        } else {
            0.0
        };
        let net_rev_per_visitor_cents = if bucket.visits > 0 {
            bucket.net_revenue_cents as f64 / bucket.visits as f64
        } else {
            0.0
        };
        let intent_index = if bucket.offers > 0 {
            let ad_avg = bucket.intent_sum / bucket.offers as f64;
            (ad_avg / global_avg_intent) * 100.0
        } else {
            100.0
        };
        let net_contribution_per_visitor_cents = if bucket.visits > 0 {
            bucket.net_contribution_cents as f64 / bucket.visits as f64
        } else {
            0.0
        };
        // All-visit revenue and contribution stay descriptive, on the same
        // denominator as visits. CAC and actions use only settled visits.
        let settled_margin_raw =
            bucket.settled_contribution_cents as f64 / bucket.settled_visits.max(1) as f64;
        let settled_margin = if settled_margin_raw.is_finite() {
            settled_margin_raw
        } else {
            0.0
        };
        let max_cac_cents = if settled_margin.is_finite() {
            settled_margin.round().max(0.0) as i64
        } else {
            0
        };
        let is_zero_cac = is_zero_cac_source(source);
        let conv_ci_low =
            wilson_95(bucket.settled_buyers, bucket.settled_visits).map_or(0.0, |w| w.low);
        let channel_action = if is_zero_cac {
            "organic"
        } else if bucket.settled_visits >= 30 && settled_margin >= 150.0 && conv_ci_low >= 0.06 {
            "scale"
        } else if bucket.settled_visits >= 40 && settled_margin < 50.0 {
            "pause"
        } else {
            "hold"
        }
        .to_string();

        rows.push(AdAttributionRow {
            source: source.to_string(),
            campaign: campaign.to_string(),
            ad_id: ad_id.to_string(),
            visits: bucket.visits,
            quiz_started: bucket.quiz_started,
            quiz_completed: bucket.quiz_completed,
            offers: bucket.offers,
            mature_offers: bucket.mature_offers,
            orders: bucket.orders,
            avg_discount_cents,
            net_revenue_cents: bucket.net_revenue_cents,
            net_rev_per_visitor_cents,
            net_contribution_per_visitor_cents,
            settled_visits: bucket.settled_visits,
            settled_contribution_per_visitor_cents: settled_margin,
            intent_index,
            simulated_advisor_calls: bucket.advisor_calls,
            simulated_system_orders: bucket.system_orders,
            simulated_system_rev_cents: bucket.system_revenue_cents,
            max_cac_cents,
            is_zero_cac,
            channel_action,
        });
    }

    // Sort by net revenue per visitor descending
    stable_sort(&mut rows, &|a, b| {
        b.net_rev_per_visitor_cents
            .total_cmp(&a.net_rev_per_visitor_cents)
            .then_with(|| a.source.cmp(&b.source))
            .then_with(|| a.campaign.cmp(&b.campaign))
            .then_with(|| a.ad_id.cmp(&b.ad_id))
    });

    rows
}

#[derive(Default)]
struct MediaBucket {
    is_organic: bool,
    visits: usize,
    mature_visits: usize,
    mature_offers: usize,
    conversions_7d: usize,
    net_contribution_cents: f64,
    recent_visits: usize,
    recent_conversions: usize,
    prior_visits: usize,
    prior_conversions: usize,
    intent_sum: f64,
    intent_n: usize,
}

fn is_zero_cac_source(source: &str) -> bool {
    let trimmed = source.trim();
    trimmed.eq_ignore_ascii_case("referral")
        || trimmed.eq_ignore_ascii_case("direct")
        || trimmed.eq_ignore_ascii_case("organic")
}

#[inline(never)]
fn compute_isotonic_audit(
    elasticity_segments: &[ElasticitySegment],
) -> (Vec<IsotonicTierAudit>, usize) {
    let mut isotonic_audit = Vec::with_capacity(elasticity_segments.len());
    let mut isotonic_inversions_detected = 0_usize;
    for seg in elasticity_segments {
        let raw_rates = [seg.conv_300, seg.conv_600, seg.conv_1000];
        let n = seg.random_tier_offers;
        let mut pop_idx = [0_usize; NUM_TIERS];
        let mut pop_rates = [0.0_f64; NUM_TIERS];
        let mut pop_weights = [0.0_f64; NUM_TIERS];
        let mut pop_len = 0_usize;
        for t in 0..NUM_TIERS {
            if n[t] > 0 {
                pop_idx[pop_len] = t;
                pop_rates[pop_len] = raw_rates[t];
                pop_weights[pop_len] = n[t] as f64;
                pop_len += 1;
            }
        }
        let mut isotonic_rates = [0.0_f64; NUM_TIERS];
        if pop_len > 0 {
            let iso = pava_isotonic_nondecreasing(&pop_rates[..pop_len], &pop_weights[..pop_len]);
            let mut has_obs = [false; NUM_TIERS];
            for (k, &tier_pos) in pop_idx[..pop_len].iter().enumerate() {
                isotonic_rates[tier_pos] = iso.get(k).copied().unwrap_or(0.0);
                has_obs[tier_pos] = true;
            }
            // Carry populated isotonic value forward into unobserved upper/middle tiers without pulling populated tiers down.
            let mut last = 0.0_f64;
            for t in 0..NUM_TIERS {
                if has_obs[t] {
                    last = isotonic_rates[t];
                } else {
                    isotonic_rates[t] = last;
                }
            }
        }
        let inv_01 = n[0] > 0 && n[1] > 0 && raw_rates[0] > raw_rates[1] + 1e-6;
        let inv_12 = n[1] > 0 && n[2] > 0 && raw_rates[1] > raw_rates[2] + 1e-6;
        let inv_02 = n[0] > 0 && n[1] == 0 && n[2] > 0 && raw_rates[0] > raw_rates[2] + 1e-6;
        let had_inversion = inv_01 || inv_12 || inv_02;
        if had_inversion {
            isotonic_inversions_detected += 1;
        }
        isotonic_audit.push(IsotonicTierAudit {
            segment: seg.segment.as_str().to_string(),
            raw_rates,
            isotonic_rates,
            had_inversion,
        });
    }
    (isotonic_audit, isotonic_inversions_detected)
}

#[inline(never)]
fn compute_media_intelligence<'a>(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    hot_lead_model: &crate::hot_leads::HotLeadModel,
    is_mature: &impl Fn(&RecordOffer) -> bool,
    converted_7d: &impl Fn(&RecordOffer) -> Option<&'a RecordOrder>,
) -> MediaIntelligenceReport {
    let mut visit_info: HashMap<&str, ((&str, &str), i64)> = HashMap::with_capacity(visits.len());
    let mut buckets: BTreeMap<(&str, &str), MediaBucket> = BTreeMap::new();

    for v in visits {
        let source = norm_attr(v.utm_source.as_deref(), "direct");
        let creative = v
            .utm_content
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| norm_attr(v.ad_id.as_deref(), "none"));
        let key = (source, creative);
        visit_info
            .entry(v.visit_id.as_str())
            .and_modify(|prev| {
                if (v.started_at, key) < (prev.1, prev.0) {
                    *prev = (key, v.started_at);
                }
            })
            .or_insert((key, v.started_at));
        let bucket = buckets.entry(key).or_insert_with(|| MediaBucket {
            is_organic: is_zero_cac_source(source),
            ..MediaBucket::default()
        });
        bucket.visits += 1;
        let age_ms = now_ms.saturating_sub(v.started_at);
        if age_ms >= SEVEN_DAYS_MS {
            bucket.mature_visits += 1;
            if age_ms <= 2 * SEVEN_DAYS_MS {
                bucket.recent_visits += 1;
            } else {
                bucket.prior_visits += 1;
            }
        }
    }

    for o in offers {
        let Some(&(key, started_at)) = visit_info.get(o.visit_id.as_str()) else {
            continue;
        };
        let Some(bucket) = buckets.get_mut(&key) else {
            continue;
        };
        let qp = hot_lead_model.quiz_only_propensity(&o.answers);
        if qp.is_finite() {
            bucket.intent_sum += qp;
            bucket.intent_n += 1;
        }
        let ord_opt = converted_7d(o);
        if is_mature(o) {
            bucket.mature_offers += 1;
            if let Some(ord) = ord_opt {
                bucket.conversions_7d += 1;
                bucket.net_contribution_cents +=
                    ord.net_paid_cents.saturating_sub(ord.cogs_cents) as f64;
                let visit_age_ms = now_ms.saturating_sub(started_at);
                if (SEVEN_DAYS_MS..=2 * SEVEN_DAYS_MS).contains(&visit_age_ms) {
                    bucket.recent_conversions += 1;
                } else if visit_age_ms > 2 * SEVEN_DAYS_MS {
                    bucket.prior_conversions += 1;
                }
            }
        }
    }

    let inputs: Vec<MediaChannelInput> = buckets
        .into_iter()
        .map(|((channel, creative), b)| MediaChannelInput {
            channel_id: channel.to_string(),
            creative_id: creative.to_string(),
            is_organic: b.is_organic,
            visits: b.visits,
            mature_visits: b.mature_visits,
            mature_offers: b.mature_offers,
            conversions_7d: b.conversions_7d,
            net_contribution_cents: b.net_contribution_cents,
            recent_visits: b.recent_visits,
            recent_conversions: b.recent_conversions,
            prior_visits: b.prior_visits,
            prior_conversions: b.prior_conversions,
            intent_score: if b.intent_n > 0 {
                b.intent_sum / (b.intent_n as f64)
            } else {
                hot_lead_model.base_rate
            },
        })
        .collect();

    evaluate_media_intelligence(&inputs, 800.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn median_i64_handles_empty_odd_even_and_extremes() {
        let empty: [i64; 0] = [];
        assert_eq!(median_i64(&empty), 0);

        let single = [42];
        assert_eq!(median_i64(&single), 42);

        let odd = [9, 1, 5, 3, 7];
        assert_eq!(median_i64(&odd), 5);

        let even = [100, 1, 50, 20];
        assert_eq!(median_i64(&even), 35);

        let max_pair = [i64::MAX, i64::MAX];
        assert_eq!(median_i64(&max_pair), i64::MAX);

        let near_max = [i64::MAX, i64::MAX - 2];
        assert_eq!(median_i64(&near_max), i64::MAX - 1);

        let min_pair = [i64::MIN, i64::MIN];
        assert_eq!(median_i64(&min_pair), i64::MIN);

        let span = [i64::MAX, i64::MIN];
        assert_eq!(median_i64(&span), -1);
    }

    #[test]
    fn segment_tables_match_policy_allocation_summary() {
        let obs = [
            OfferObservation {
                segment: SegmentKey::HighIntentLowFriction,
                discount_cents: 300,
                converted_7d: true,
                age_days: None,
                commercial_answers: None,
            },
            OfferObservation {
                segment: SegmentKey::PriceSensitiveReady,
                discount_cents: 1000,
                converted_7d: true,
                age_days: None,
                commercial_answers: None,
            },
            OfferObservation {
                segment: SegmentKey::CuriousBrowser,
                discount_cents: 600,
                converted_7d: false,
                age_days: None,
                commercial_answers: None,
            },
        ];
        let policy = refit_from_observations(&obs, "v-test");
        let summary = policy_allocation_summary(&policy);
        let mu_table = segment_reward_means(&policy);
        let prob_table = segment_policy_probs(&policy);

        for row in summary {
            let s_idx = segment_index(row.segment);
            for (t_idx, &tier) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
                if let Some(&expected_mu) = row.arm_expected_profits_cents.get(&tier) {
                    assert!((mu_table[s_idx][t_idx] - expected_mu).abs() < 1e-12);
                }
                if let Some(&expected_p) = row.arm_win_probabilities.get(&tier) {
                    assert!((prob_table[s_idx][t_idx] - expected_p).abs() < 1e-12);
                }
            }
        }
    }

    #[test]
    fn ope_out_of_tier_discount_gets_zero_weight_and_ci_bounds_hold() {
        let (ev, low, high) = finite_ev_and_ci(250.0, f64::INFINITY, 1.96);
        assert!(ev.is_finite() && low.is_finite() && high.is_finite());
        assert!(low <= ev && ev <= high);
        assert!((ev - 250.0).abs() < 1e-12);

        let (ev_nan, low_nan, high_nan) = finite_ev_and_ci(f64::NAN, f64::NAN, 1.96);
        assert!(ev_nan.is_finite() && low_nan.is_finite() && high_nan.is_finite());
        assert!(low_nan <= ev_nan && ev_nan <= high_nan);

        let (ev_max, low_max, high_max) = finite_ev_and_ci(f64::MAX, 1e307, 1.96);
        assert!(ev_max.is_finite() && low_max.is_finite() && high_max.is_finite());
        assert!(low_max <= ev_max && ev_max <= high_max);

        let offer = RecordOffer {
            offer_id: "off-out-of-tier".to_string(),
            attempt_id: "att-1".to_string(),
            visit_id: "vis-1".to_string(),
            person_id: "per-1".to_string(),
            email: "a@example.com".to_string(),
            offer_code: "CODE500".to_string(),
            arm: "bandit".to_string(),
            discount_cents: 500,
            list_price_cents: TEST_PRICE_CENTS,
            final_price_cents: TEST_PRICE_CENTS - 500,
            propensity_score: 0.25,
            policy_version: "v1".to_string(),
            segment_key: SegmentKey::HighIntentLowFriction,
            answers: BTreeMap::new(),
            offered_at: 0,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "none".to_string(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        };
        let mature = [(&offer, None)];
        let ope = compute_off_policy_eval(&mature, &[]);
        for est in &ope.policies {
            assert!(est.ips_ev_cents.is_finite());
            assert!(est.ips_ci_low_cents <= est.ips_ev_cents);
            assert!(est.ips_ev_cents <= est.ips_ci_high_cents);
            assert!(est.snips_ev_cents.is_finite());
            assert!(est.snips_ci_low_cents <= est.snips_ev_cents);
            assert!(est.snips_ev_cents <= est.snips_ci_high_cents);
            assert!(est.dr_ev_cents.is_finite());
            assert!(est.dr_ci_low_cents <= est.dr_ev_cents);
            assert!(est.dr_ev_cents <= est.dr_ci_high_cents);
            assert!(est.mean_weight.is_finite());
            assert!(est.max_weight.is_finite());
            assert_eq!(est.matched_observations, 0);
            assert!(est.mean_weight.abs() < 1e-12);
            assert!(est.max_weight.abs() < 1e-12);
        }
    }

    #[test]
    fn extreme_timestamps_do_not_overflow_report() {
        let visits = [RecordVisit {
            visit_id: "v1".to_string(),
            visitor_id: "u1".to_string(),
            started_at: i64::MIN,
            utm_source: Some("meta".to_string()),
            utm_medium: None,
            utm_campaign: Some("c1".to_string()),
            utm_content: None,
            ad_id: Some("ad1".to_string()),
            referrer: None,
            is_synthetic: false,
        }];
        let exposures = [RecordExposure {
            attempt_id: "a1".to_string(),
            visit_id: "v1".to_string(),
            visitor_id: "u1".to_string(),
            step_index: 0,
            question_key: "q1_disruption".to_string(),
            branch_key: "core".to_string(),
            shown_at: i64::MIN,
            answered_at: Some(i64::MAX),
            answer_index: Some(0),
            latency_ms: None,
            is_synthetic: false,
        }];
        let offers = [RecordOffer {
            offer_id: "o1".to_string(),
            attempt_id: "a1".to_string(),
            visit_id: "v1".to_string(),
            person_id: "p1".to_string(),
            email: "e@example.com".to_string(),
            offer_code: "CODE300".to_string(),
            arm: "random_holdout".to_string(),
            discount_cents: 300,
            list_price_cents: TEST_PRICE_CENTS,
            final_price_cents: TEST_PRICE_CENTS - 300,
            propensity_score: 1.0 / 3.0,
            policy_version: "v1".to_string(),
            segment_key: SegmentKey::HighIntentLowFriction,
            answers: BTreeMap::new(),
            offered_at: i64::MIN,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "none".to_string(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        }];
        let orders = [RecordOrder {
            order_id: "ord1".to_string(),
            offer_id: "o1".to_string(),
            person_id: "p1".to_string(),
            visit_id: "v1".to_string(),
            offer_code: "CODE300".to_string(),
            list_price_cents: TEST_PRICE_CENTS,
            discount_cents: 300,
            net_paid_cents: TEST_PRICE_CENTS - 300,
            cogs_cents: ESTIMATED_COGS_CENTS,
            ordered_at: i64::MAX,
            advisor_call_booked: false,
            system_ordered: false,
            system_revenue_cents: 0,
            is_synthetic: false,
        }];

        let report = compute_team_report(
            "live",
            i64::MAX,
            &visits,
            &exposures,
            &offers,
            &orders,
            &[],
            &[],
        );
        assert_eq!(report.kpis.mature_offers, 1);
        assert_eq!(report.kpis.orders_7d, 0);
        assert_eq!(report.ad_attribution.len(), 1);
        assert_eq!(report.ad_attribution[0].visits, 1);
        assert_eq!(report.ad_attribution[0].offers, 1);
        assert_eq!(report.ad_attribution[0].orders, 1);
    }

    #[test]
    fn onboarding_summary_pre_maturity_dedupe_and_macro_leak() {
        let now = 1_750_000_000_000_i64;
        let mk_visit = |i: usize| RecordVisit {
            visit_id: format!("v{i}"),
            visitor_id: format!("u{i}"),
            started_at: now - 60_000,
            utm_source: Some("meta".to_string()),
            utm_medium: None,
            utm_campaign: Some("c1".to_string()),
            utm_content: None,
            ad_id: Some("ad1".to_string()),
            referrer: None,
            is_synthetic: false,
        };
        let visits = [mk_visit(1), mk_visit(2), mk_visit(3), mk_visit(4)];

        let mut exposures = Vec::new();
        for step in 0..TOTAL_QUIZ_STEPS {
            let shown = now - 50_000 + (step as i64) * 4_000;
            let branch = if step == 1 { "heat_trap" } else { "core" };
            exposures.push(RecordExposure {
                attempt_id: "a1".to_string(),
                visit_id: "v1".to_string(),
                visitor_id: "u1".to_string(),
                step_index: step,
                question_key: format!("q{step}"),
                branch_key: branch.to_string(),
                shown_at: shown,
                answered_at: Some(shown + 3_000),
                answer_index: Some(0),
                latency_ms: Some(3_000),
                is_synthetic: false,
            });
            exposures.push(RecordExposure {
                attempt_id: "a2".to_string(),
                visit_id: "v2".to_string(),
                visitor_id: "u2".to_string(),
                step_index: step,
                question_key: format!("q{step}"),
                branch_key: branch.to_string(),
                shown_at: shown + 5_000,
                answered_at: Some(shown + 8_500),
                answer_index: Some(0),
                latency_ms: Some(3_500),
                is_synthetic: false,
            });
        }

        let offers = [RecordOffer {
            offer_id: "o1".to_string(),
            attempt_id: "a1".to_string(),
            visit_id: "v1".to_string(),
            person_id: "p1".to_string(),
            email: "a@example.com".to_string(),
            offer_code: "CODE300".to_string(),
            arm: "random_holdout".to_string(),
            discount_cents: 300,
            list_price_cents: TEST_PRICE_CENTS,
            final_price_cents: TEST_PRICE_CENTS - 300,
            propensity_score: 1.0 / 3.0,
            policy_version: "v1".to_string(),
            segment_key: SegmentKey::HighIntentLowFriction,
            answers: BTreeMap::new(),
            offered_at: now - 10_000,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "none".to_string(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        }];

        let mut events = Vec::new();
        for tap in 0..16_usize {
            let tap_key = if tap < 8 { "v1" } else { "a1" };
            events.push(RecordEvent {
                event_id: format!("ev-hm-1-{tap}"),
                person_id: None,
                visit_id: Some(tap_key.to_string()),
                offer_id: None,
                event_type: "result_heatmap_tapped".to_string(),
                occurred_at: now - 9_000 + tap as i64,
                is_synthetic: false,
            });
        }
        events.push(RecordEvent {
            event_id: "ev-hm-2-0".to_string(),
            person_id: None,
            visit_id: Some("a2".to_string()),
            offer_id: None,
            event_type: "result_heatmap_tapped".to_string(),
            occurred_at: now - 8_000,
            is_synthetic: false,
        });
        events.push(RecordEvent {
            event_id: "ev-share-1a".to_string(),
            person_id: None,
            visit_id: Some("a1".to_string()),
            offer_id: None,
            event_type: "partner_link_shared".to_string(),
            occurred_at: now - 7_000,
            is_synthetic: false,
        });
        events.push(RecordEvent {
            event_id: "ev-share-1b".to_string(),
            person_id: Some("p1".to_string()),
            visit_id: None,
            offer_id: None,
            event_type: "partner_link_shared".to_string(),
            occurred_at: now - 6_000,
            is_synthetic: false,
        });
        events.push(RecordEvent {
            event_id: "ev-co-1".to_string(),
            person_id: Some("p1".to_string()),
            visit_id: Some("a1".to_string()),
            offer_id: Some("o1".to_string()),
            event_type: "checkout_started".to_string(),
            occurred_at: now - 5_000,
            is_synthetic: false,
        });

        let report =
            compute_team_report("live", now, &visits, &exposures, &offers, &[], &events, &[]);
        let summary = &report.funnel_dropoff.onboarding_summary;

        assert_eq!(summary.highest_signal_question, "");
        assert_eq!(summary.lowest_signal_question, "");
        assert!(summary.highest_signal_bits.abs() < 1e-12);
        assert!(summary.lowest_signal_bits.abs() < 1e-12);
        assert!(!summary
            .plain_english_headline
            .contains("Pending 7d maturity"));
        assert_eq!(summary.heatmap_interactions_count, 2);
        assert_eq!(summary.partner_shares_count, 1);
        assert_eq!(summary.preview_taps_count, 0);
        assert!(summary.heatmap_claim_lift_pp.abs() < 1e-12);
        assert_eq!(summary.biggest_macro_leak_label, "Checkout -> Paid");
        assert!((summary.biggest_macro_leak_drop_pct - 100.0).abs() < 1e-9);
        assert!(summary.plain_english_headline.contains("Checkout -> Paid"));
    }

    #[test]
    fn onboarding_summary_preview_taps_heatmap_lift_and_ad_quiz_started() {
        let now = 1_750_000_000_000_i64;
        let mk_visit = |i: usize, src: &str, camp: &str, ad: &str| RecordVisit {
            visit_id: format!("v{i}"),
            visitor_id: format!("u{i}"),
            started_at: now - 60_000,
            utm_source: Some(src.to_string()),
            utm_medium: None,
            utm_campaign: Some(camp.to_string()),
            utm_content: None,
            ad_id: Some(ad.to_string()),
            referrer: None,
            is_synthetic: false,
        };
        let visits = [
            mk_visit(1, "meta", "c1", "ad1"),
            mk_visit(2, "meta", "c1", "ad1"),
            mk_visit(3, "meta", "c1", "ad1"),
            mk_visit(4, "meta", "c1", "ad1"),
            mk_visit(5, "google", "c2", "ad2"),
            mk_visit(6, "google", "c2", "ad2"),
        ];

        let mut exposures = Vec::new();
        for (aid, vid, uid) in [("a1", "v1", "u1"), ("a2", "v2", "u2"), ("a3", "v3", "u3")] {
            for step in 0..TOTAL_QUIZ_STEPS {
                let shown = now - 50_000 + (step as i64) * 3_000;
                let branch = if step == 1 { "heat_trap" } else { "core" };
                exposures.push(RecordExposure {
                    attempt_id: aid.to_string(),
                    visit_id: vid.to_string(),
                    visitor_id: uid.to_string(),
                    step_index: step,
                    question_key: format!("q{step}"),
                    branch_key: branch.to_string(),
                    shown_at: shown,
                    answered_at: Some(shown + 2_000),
                    answer_index: Some(0),
                    latency_ms: Some(2_000),
                    is_synthetic: false,
                });
            }
        }

        let offers = [RecordOffer {
            offer_id: "o1".to_string(),
            attempt_id: "a1".to_string(),
            visit_id: "v1".to_string(),
            person_id: "p1".to_string(),
            email: "u1@example.com".to_string(),
            offer_code: "CODE300".to_string(),
            arm: "random_holdout".to_string(),
            discount_cents: 300,
            list_price_cents: TEST_PRICE_CENTS,
            final_price_cents: TEST_PRICE_CENTS - 300,
            propensity_score: 1.0 / 3.0,
            policy_version: "v1".to_string(),
            segment_key: SegmentKey::HighIntentLowFriction,
            answers: BTreeMap::new(),
            offered_at: now - 10_000,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "none".to_string(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        }];

        let events = [
            // Heatmap taps: u1 (claimed) + u2 (not claimed); u3 did not tap (not claimed)
            RecordEvent {
                event_id: "ev-hm-1a".to_string(),
                person_id: None,
                visit_id: Some("v1".to_string()),
                offer_id: None,
                event_type: "result_heatmap_tapped".to_string(),
                occurred_at: now - 12_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-hm-1b".to_string(),
                person_id: None,
                visit_id: Some("a1".to_string()),
                offer_id: None,
                event_type: "result_heatmap_tapped".to_string(),
                occurred_at: now - 11_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-hm-2".to_string(),
                person_id: None,
                visit_id: Some("a2".to_string()),
                offer_id: None,
                event_type: "result_heatmap_tapped".to_string(),
                occurred_at: now - 10_500,
                is_synthetic: false,
            },
            // Preview taps: u1 twice (dedupes to 1) + u6 once + 1 anonymous = 3 distinct actors
            RecordEvent {
                event_id: "ev-prev-1a".to_string(),
                person_id: None,
                visit_id: Some("v1".to_string()),
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 58_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-prev-1b".to_string(),
                person_id: None,
                visit_id: Some("a1".to_string()),
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 57_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-prev-6".to_string(),
                person_id: None,
                visit_id: Some("v6".to_string()),
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 56_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-prev-anon".to_string(),
                person_id: None,
                visit_id: None,
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 55_000,
                is_synthetic: false,
            },
            // Event-only quiz start for google visit v5 (no exposures recorded yet)
            RecordEvent {
                event_id: "ev-qs-5".to_string(),
                person_id: None,
                visit_id: Some("v5".to_string()),
                offer_id: None,
                event_type: "quiz_started".to_string(),
                occurred_at: now - 40_000,
                is_synthetic: false,
            },
        ];

        let report =
            compute_team_report("live", now, &visits, &exposures, &offers, &[], &events, &[]);
        let summary = &report.funnel_dropoff.onboarding_summary;

        assert_eq!(summary.preview_taps_count, 3);
        assert_eq!(summary.heatmap_interactions_count, 2);
        // 1/2 (50%) tapped completers claimed vs 0/1 (0%) untapped completers -> +50.0 pp
        assert!((summary.heatmap_claim_lift_pp - 50.0).abs() < 1e-9);

        let meta_row = report.ad_attribution.iter().find(|r| r.source == "meta");
        let google_row = report.ad_attribution.iter().find(|r| r.source == "google");
        assert!(meta_row.is_some());
        assert!(google_row.is_some());
        if let Some(m) = meta_row {
            assert_eq!(m.visits, 4);
            assert_eq!(m.quiz_started, 3);
            assert_eq!(m.quiz_completed, 3);
        }
        if let Some(g) = google_row {
            assert_eq!(g.visits, 2);
            assert_eq!(g.quiz_started, 1);
            assert_eq!(g.quiz_completed, 0);
        }
    }

    #[test]
    fn intelligence_summary_cadr_sequential_srm_isotonic_and_media_wiring() {
        let now = 1_767_000_000_000_i64;
        let ds = crate::simulator::generate_synthetic_dataset(now, 1800, 2026);
        let report = compute_team_report(
            "synthetic",
            now,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );

        assert!(report.srm.arm_sequential.is_some());
        assert!(report.srm.price_sequential.is_some());
        if let (Some(arm_seq), Some(price_seq)) =
            (&report.srm.arm_sequential, &report.srm.price_sequential)
        {
            assert!(arm_seq.e_value.is_finite() && arm_seq.e_value > 0.0);
            assert!(price_seq.e_value.is_finite() && price_seq.e_value > 0.0);
            assert!(!arm_seq.alert);
            assert!(!price_seq.alert);
        }

        for est in &report.bandit_comparison.off_policy_eval.policies {
            assert!(est.cadr_ev_cents.is_finite());
            assert!(est.cadr_ci_low_cents <= est.cadr_ev_cents + 1e-9);
            assert!(est.cadr_ev_cents <= est.cadr_ci_high_cents + 1e-9);
            assert!(est.anytime_ci_low_cents <= est.anytime_ci_high_cents + 1e-9);
            assert!(est.switch_dr_ev_cents.is_finite());
        }

        assert!(!report.hot_leads.is_empty());
        for lead in &report.hot_leads {
            assert!(lead.buy_prob_ci_low <= lead.buy_probability + 1e-9);
            assert!(lead.buy_probability <= lead.buy_prob_ci_high + 1e-9);
            assert!(lead.uncertainty_pp.is_finite() && lead.uncertainty_pp > 0.0);
            assert!(lead.freshness_multiplier >= 0.55 && lead.freshness_multiplier <= 1.0);
            assert!(lead.risk_adjusted_ev_cents.is_finite() && lead.risk_adjusted_ev_cents >= 0.0);
        }

        let intel = &report.intelligence;
        assert_eq!(intel.engine_version, "orient-causal-v2");
        assert_eq!(intel.pricing_mode, "contextual_laplace_ts");
        assert!(intel.contextual_pricing_active);
        assert!(intel.sequential_srm_safe);
        assert!(intel.sequential_srm_max_evalue.is_finite());
        assert!(!intel.cadr_best_policy_key.is_empty());
        assert!(intel.cadr_best_ev_cents.is_finite());
        assert!(intel.cadr_lift_vs_best_static_cents.is_finite());
        assert_eq!(intel.isotonic_audit.len(), SegmentKey::all().len());
        for row in &intel.isotonic_audit {
            assert!(row.isotonic_rates[0] <= row.isotonic_rates[1] + 1e-12);
            assert!(row.isotonic_rates[1] <= row.isotonic_rates[2] + 1e-12);
        }
        assert!(intel.hot_lead_features > 0);
        assert!(intel.hot_lead_mean_uncertainty_pp > 0.0);
        assert!(intel.top_voi_question_key.is_some());
        assert!(intel.top_voi_cents_per_min > 0.0);

        let media = &report.media_intelligence;
        assert!(!media.channels.is_empty());
        assert!(media.total_paid_visits > 0);
        assert!(media.total_organic_visits > 0);
        assert!(media.zero_cac_share > 0.0 && media.zero_cac_share < 1.0);
        assert!(media.organic_leverage_multiplier >= 1.0);
        assert!(media.portfolio_eb_cpa_ceiling_cents > 0.0);
    }

    #[test]
    fn media_intelligence_3600_dataset_is_right_censoring_safe() {
        let now = 1_767_052_800_000_i64;
        let ds = crate::simulator::generate_synthetic_dataset(now, 3600, 2026);
        let report = compute_team_report(
            "synthetic",
            now,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        let media = &report.media_intelligence;
        // T3's calibrated simulator halves conversion probabilities (0.5 * sigmoid),
        // keeping youtube's honest 95% LCB CPA below the 100c Scale threshold.
        let youtube = media.channels.iter().find(|c| c.channel_id == "youtube");
        assert!(
            youtube.is_some(),
            "Expected youtube channel in media_intelligence: {:?}",
            media.channels
        );
        if let Some(yt) = youtube {
            assert!(
                yt.raw_max_cpa_cents >= 80.0,
                "youtube raw CPA deflated: {yt:?}"
            );
            assert!(
                yt.eb_max_cpa_cents >= 75.0,
                "youtube EB CPA deflated: {yt:?}"
            );
            assert!(
                yt.recommended_budget_share > 0.5,
                "youtube should hold majority budget share: {yt:?}"
            );
            assert_ne!(yt.action, causal_engine::MediaAction::Pause, "{yt:?}");
            assert_eq!(
                yt.fatigue_status,
                causal_engine::FatigueStatus::Fresh,
                "{yt:?}"
            );
        }
        let referral = media.channels.iter().find(|c| c.channel_id == "referral");
        assert!(referral.is_some());
        if let Some(ref_ch) = referral {
            assert_eq!(ref_ch.fatigue_status, causal_engine::FatigueStatus::Fresh);
        }

        // Immature-only visits (started 1 hour ago) must stay finite with Explore/OrganicLeverage.
        let fresh_visits = vec![
            RecordVisit {
                visit_id: "imm-paid".to_string(),
                visitor_id: "imm-u1".to_string(),
                started_at: now - 3_600_000,
                utm_source: Some("google".to_string()),
                utm_medium: Some("cpc".to_string()),
                utm_campaign: Some("test".to_string()),
                utm_content: Some("ad1".to_string()),
                ad_id: Some("ad1".to_string()),
                referrer: None,
                is_synthetic: false,
            },
            RecordVisit {
                visit_id: "imm-org".to_string(),
                visitor_id: "imm-u2".to_string(),
                started_at: now - 3_600_000,
                utm_source: Some("referral".to_string()),
                utm_medium: Some("share".to_string()),
                utm_campaign: Some("share".to_string()),
                utm_content: Some("link".to_string()),
                ad_id: Some("link".to_string()),
                referrer: None,
                is_synthetic: false,
            },
        ];
        let imm_rep = compute_team_report("real", now, &fresh_visits, &[], &[], &[], &[], &[]);
        for ch in &imm_rep.media_intelligence.channels {
            assert!(ch.raw_max_cpa_cents.is_finite());
            assert!(ch.eb_max_cpa_cents.is_finite());
            assert!(ch.eb_max_cpa_lcb_cents.is_finite());
            if ch.is_organic {
                assert_eq!(ch.action, causal_engine::MediaAction::OrganicLeverage);
            } else {
                assert_eq!(ch.action, causal_engine::MediaAction::Explore);
            }
        }
    }

    #[test]
    fn isotonic_audit_detects_and_repairs_tier_inversion() {
        let now = 1_767_000_000_000_i64;
        let offered_at = now - SEVEN_DAYS_MS - 3_600_000;
        let mut offers = Vec::new();
        let mut orders = Vec::new();

        // HighIntentLowFriction: $3 converts 6/10 (60%), $6 converts 1/10 (10%), $10 converts 5/10 (50%).
        for (tier, buys) in [(300_i64, 6_usize), (600, 1), (1000, 5)] {
            for idx in 0..10_usize {
                let id = format!("iso-{tier}-{idx}");
                offers.push(RecordOffer {
                    offer_id: id.clone(),
                    attempt_id: format!("att-{id}"),
                    visit_id: format!("vis-{id}"),
                    person_id: format!("per-{id}"),
                    email: format!("{id}@example.com"),
                    offer_code: format!("CODE-{id}"),
                    arm: "random_holdout".to_string(),
                    discount_cents: tier,
                    list_price_cents: TEST_PRICE_CENTS,
                    final_price_cents: TEST_PRICE_CENTS - tier,
                    propensity_score: 1.0 / 3.0,
                    policy_version: "v1".to_string(),
                    segment_key: SegmentKey::HighIntentLowFriction,
                    answers: BTreeMap::new(),
                    offered_at,
                    reminder_opt_in: false,
                    unsubscribed: false,
                    reminder_status: "none".to_string(),
                    is_exploration: false,
                    is_retake_return: false,
                    is_synthetic: false,
                });
                if idx < buys {
                    orders.push(RecordOrder {
                        order_id: format!("ord-{id}"),
                        offer_id: id.clone(),
                        person_id: format!("per-{id}"),
                        visit_id: format!("vis-{id}"),
                        offer_code: format!("CODE-{id}"),
                        list_price_cents: TEST_PRICE_CENTS,
                        discount_cents: tier,
                        net_paid_cents: TEST_PRICE_CENTS - tier,
                        cogs_cents: ESTIMATED_COGS_CENTS,
                        ordered_at: offered_at + 1_800_000,
                        advisor_call_booked: false,
                        system_ordered: false,
                        system_revenue_cents: 0,
                        is_synthetic: false,
                    });
                }
            }
        }

        let report = compute_team_report("real", now, &[], &[], &offers, &orders, &[], &[]);
        assert_eq!(report.intelligence.isotonic_inversions_detected, 1);
        let seg = report
            .intelligence
            .isotonic_audit
            .iter()
            .find(|a| a.segment == "high_intent_low_friction");
        assert!(seg.is_some());
        if let Some(s) = seg {
            assert!(s.had_inversion);
            assert!((s.raw_rates[0] - 0.6).abs() < 1e-12);
            assert!((s.raw_rates[1] - 0.1).abs() < 1e-12);
            assert!((s.raw_rates[2] - 0.5).abs() < 1e-12);
            assert!(s.isotonic_rates[0] <= s.isotonic_rates[1] + 1e-12);
            assert!(s.isotonic_rates[1] <= s.isotonic_rates[2] + 1e-12);
        }
    }

    #[test]
    fn policy_point_deserializes_without_segment_winners() {
        let json = r#"{
            "policy_version": "v1",
            "day_index": 0,
            "timestamp_ms": 1700000000000,
            "mature_observations": 100,
            "share_300": 0.33,
            "share_600": 0.33,
            "share_1000": 0.34,
            "bandit_net_contribution_cents": 5000.0,
            "random_net_contribution_cents": 4000.0
        }"#;
        let parsed: Result<PolicyPoint, _> = serde_json::from_str(json);
        assert!(parsed.is_ok(), "legacy PolicyPoint failed: {parsed:?}");
        if let Ok(point) = parsed {
            assert_eq!(point.policy_version, "v1");
            assert!(point.segment_winners.is_empty());
            let rep =
                compute_team_report("real", 1_700_000_000_000, &[], &[], &[], &[], &[], &[point]);
            assert_eq!(rep.bandit_comparison.policy_history.len(), 1);
        }

        let minimal_policy: Result<PolicyPoint, _> =
            serde_json::from_str(r#"{"policy_version":"v0","day_index":1}"#);
        assert!(
            minimal_policy.is_ok(),
            "minimal PolicyPoint failed: {minimal_policy:?}"
        );

        let legacy_visit: Result<RecordVisit, _> =
            serde_json::from_str(r#"{"visit_id":"v1","visitor_id":"u1","started_at":100}"#);
        let legacy_exposure: Result<RecordExposure, _> = serde_json::from_str(
            r#"{"attempt_id":"a1","visit_id":"v1","visitor_id":"u1","step_index":0,"question_key":"q1","branch_key":"core","shown_at":100}"#,
        );
        let legacy_offer: Result<RecordOffer, _> = serde_json::from_str(
            r#"{"offer_id":"o1","attempt_id":"a1","visit_id":"v1","person_id":"p1","email":"a@example.com","offer_code":"ORION-1","arm":"bandit","discount_cents":300,"list_price_cents":2500,"final_price_cents":2200,"propensity_score":0.7,"policy_version":"v1","segment_key":"curious_browser","offered_at":200}"#,
        );
        let legacy_order: Result<RecordOrder, _> = serde_json::from_str(
            r#"{"order_id":"ord1","offer_id":"o1","person_id":"p1","visit_id":"v1","offer_code":"ORION-1","list_price_cents":2500,"discount_cents":300,"net_paid_cents":2200,"cogs_cents":1100,"ordered_at":300}"#,
        );
        let legacy_event: Result<RecordEvent, _> = serde_json::from_str(
            r#"{"event_id":"e1","event_type":"quiz_started","occurred_at":100}"#,
        );
        assert!(
            legacy_visit.is_ok()
                && legacy_exposure.is_ok()
                && legacy_offer.is_ok()
                && legacy_order.is_ok()
                && legacy_event.is_ok()
        );
    }

    #[test]
    fn top_voi_and_friction_labels_require_min_sample_and_calm_headline() {
        let now = 1_767_000_000_000_i64;
        let shown_at = now - SEVEN_DAYS_MS - 10_000_000;
        let mut visits = Vec::new();
        let mut exposures = Vec::new();
        let mut offers = Vec::new();
        let mut orders = Vec::new();
        // 15 attempts (< MIN_GROUP = 20): 5 drop at Q1 and 10 finish with slow 9s Q3 latency.
        for i in 0..15_usize {
            let aid = format!("small-a{i:02}");
            let vid = format!("small-v{i:02}");
            let uid = format!("small-u{i:02}");
            visits.push(RecordVisit {
                visit_id: vid.clone(),
                visitor_id: uid.clone(),
                started_at: shown_at,
                utm_source: Some("meta".to_string()),
                utm_medium: None,
                utm_campaign: Some("c1".to_string()),
                utm_content: None,
                ad_id: Some("ad1".to_string()),
                referrer: None,
                is_synthetic: false,
            });
            for step in 0..TOTAL_QUIZ_STEPS {
                let branch = if step == 1 { "heat_trap" } else { "core" };
                let dropped_here = i < 5 && step == 0;
                if i < 5 && step > 0 {
                    break;
                }
                let lat = if step == 2 { 9_000 } else { 2_000 };
                exposures.push(RecordExposure {
                    attempt_id: aid.clone(),
                    visit_id: vid.clone(),
                    visitor_id: uid.clone(),
                    step_index: step,
                    question_key: if step == 1 {
                        q2_for_branch(branch).key
                    } else {
                        question_for_step(step, None)
                            .map(|q| q.key)
                            .unwrap_or_default()
                    },
                    branch_key: branch.to_string(),
                    shown_at: shown_at + (step as i64) * 10_000,
                    answered_at: if dropped_here {
                        None
                    } else {
                        Some(shown_at + (step as i64) * 10_000 + lat)
                    },
                    answer_index: if dropped_here { None } else { Some(i % 2) },
                    latency_ms: if dropped_here { None } else { Some(lat) },
                    is_synthetic: false,
                });
            }
            if i >= 5 {
                let mut answers = BTreeMap::new();
                for s in 0..TOTAL_QUIZ_STEPS {
                    answers.insert(s, if s == 6 { i % 2 } else { 0 });
                }
                let tier = DISCOUNT_TIERS_CENTS[i % 3];
                offers.push(RecordOffer {
                    offer_id: format!("off-{i:02}"),
                    attempt_id: aid,
                    visit_id: vid.clone(),
                    person_id: format!("per-{i:02}"),
                    email: format!("u{i:02}@example.com"),
                    offer_code: format!("CODE-{i:02}"),
                    arm: "random_holdout".to_string(),
                    discount_cents: tier,
                    list_price_cents: TEST_PRICE_CENTS,
                    final_price_cents: TEST_PRICE_CENTS - tier,
                    propensity_score: 1.0 / 3.0,
                    policy_version: "v1".to_string(),
                    segment_key: SegmentKey::HighIntentLowFriction,
                    answers,
                    offered_at: shown_at + 100_000,
                    reminder_opt_in: false,
                    unsubscribed: false,
                    reminder_status: "none".to_string(),
                    is_exploration: false,
                    is_retake_return: false,
                    is_synthetic: false,
                });
                if i % 2 == 0 {
                    orders.push(RecordOrder {
                        order_id: format!("ord-{i:02}"),
                        offer_id: format!("off-{i:02}"),
                        person_id: format!("per-{i:02}"),
                        visit_id: vid,
                        offer_code: format!("CODE-{i:02}"),
                        list_price_cents: TEST_PRICE_CENTS,
                        discount_cents: tier,
                        net_paid_cents: TEST_PRICE_CENTS - tier,
                        cogs_cents: ESTIMATED_COGS_CENTS,
                        ordered_at: shown_at + 200_000,
                        advisor_call_booked: false,
                        system_ordered: false,
                        system_revenue_cents: 0,
                        is_synthetic: false,
                    });
                }
            }
        }
        let report =
            compute_team_report("real", now, &visits, &exposures, &offers, &orders, &[], &[]);
        assert_eq!(report.intelligence.top_voi_question_key, None);
        assert!(report.intelligence.top_voi_cents_per_min.abs() < 1e-12);
        assert_eq!(
            report.funnel_dropoff.onboarding_summary.biggest_drop_step,
            "None yet"
        );
        assert_eq!(
            report.funnel_dropoff.onboarding_summary.slowest_step,
            "None yet"
        );
        assert!(report
            .funnel_dropoff
            .steps
            .iter()
            .all(|s| s.friction_label != "Top drop-off" && s.friction_label != "Slow hesitation"));
        assert!(!report
            .funnel_dropoff
            .onboarding_summary
            .plain_english_headline
            .contains("Early live cohort"));
    }

    #[test]
    fn ope_same_timestamp_offers_are_order_independent() {
        let offered_at = 1_760_000_000_000_i64;
        let mut offers = Vec::with_capacity(120);
        let mut orders = Vec::with_capacity(40);
        for i in 0..120_usize {
            let tier = DISCOUNT_TIERS_CENTS[i % 3];
            let seg = SegmentKey::ALL[i % SegmentKey::ALL.len()];
            let oid = format!("same-ts-off-{i:03}");
            offers.push(RecordOffer {
                offer_id: oid.clone(),
                attempt_id: format!("att-{i:03}"),
                visit_id: format!("vis-{i:03}"),
                person_id: format!("per-{i:03}"),
                email: format!("u{i:03}@example.com"),
                offer_code: format!("CODE-{i:03}"),
                arm: if i % 3 == 0 {
                    "random_holdout"
                } else {
                    "bandit"
                }
                .to_string(),
                discount_cents: tier,
                list_price_cents: TEST_PRICE_CENTS,
                final_price_cents: TEST_PRICE_CENTS - tier,
                propensity_score: if i % 3 == 0 { 0.3 } else { 0.5 },
                policy_version: "v1".to_string(),
                segment_key: seg,
                answers: BTreeMap::new(),
                offered_at,
                reminder_opt_in: false,
                unsubscribed: false,
                reminder_status: "none".to_string(),
                is_exploration: false,
                is_retake_return: false,
                is_synthetic: false,
            });
            if i % 3 == 0 {
                orders.push(RecordOrder {
                    order_id: format!("ord-{i:03}"),
                    offer_id: oid,
                    person_id: format!("per-{i:03}"),
                    visit_id: format!("vis-{i:03}"),
                    offer_code: format!("CODE-{i:03}"),
                    list_price_cents: TEST_PRICE_CENTS,
                    discount_cents: tier,
                    net_paid_cents: TEST_PRICE_CENTS - tier,
                    cogs_cents: ESTIMATED_COGS_CENTS,
                    ordered_at: offered_at + 10_000,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }
        let fwd_pairs: Vec<(&RecordOffer, Option<&RecordOrder>)> = offers
            .iter()
            .map(|o| (o, orders.iter().find(|ord| ord.offer_id == o.offer_id)))
            .collect();
        let mut rev_pairs = fwd_pairs.clone();
        rev_pairs.reverse();

        let fwd = compute_off_policy_eval(&fwd_pairs, &[]);
        let rev = compute_off_policy_eval(&rev_pairs, &[]);
        for (a, b) in fwd.policies.iter().zip(rev.policies.iter()) {
            assert_eq!(a.policy_key, b.policy_key);
            assert!((a.dr_ev_cents - b.dr_ev_cents).abs() < 1e-12);
            assert!((a.cadr_ev_cents - b.cadr_ev_cents).abs() < 1e-12);
        }
    }

    #[test]
    fn isotonic_audit_ignores_unpopulated_tiers_and_preserves_monotonicity() {
        let seg = ElasticitySegment {
            segment: SegmentKey::HighIntentLowFriction,
            segment_label: "High Intent".to_string(),
            archetype: "test".to_string(),
            description: "test".to_string(),
            mature_random_offers: 20,
            random_tier_offers: [10, 0, 10],
            mature_bandit_offers: 0,
            conv_300: 0.60,
            conv_600: 0.0,
            conv_1000: 0.50,
            ev_300_cents: 0.0,
            ev_600_cents: 0.0,
            ev_1000_cents: 0.0,
            recommended_discount_cents: 300,
            bandit_avg_discount_cents: 0.0,
            bandit_share_300: 0.0,
            bandit_share_600: 0.0,
            bandit_share_1000: 0.0,
            bandit_lift_vs_random_cents: 0.0,
        };
        let (rows, inv_cnt) = compute_isotonic_audit(&[seg]);
        assert_eq!(inv_cnt, 1);
        assert_eq!(rows.len(), 1);
        // Unpopulated $6 tier must NOT pull the $3/$10 weighted pool (11/20 = 0.55) down to 6/11.
        for r in rows[0].isotonic_rates {
            assert!((r - 0.55).abs() < 1e-12, "got {r}");
        }
    }

    #[test]
    fn pre_quiz_and_post_quiz_preview_taps_dedupe_and_empty_utm_normalizes() {
        let now = 1_767_000_000_000_i64;
        let visits = [RecordVisit {
            visit_id: "att-1".to_string(),
            visitor_id: "vis-u1".to_string(),
            started_at: now - 60_000,
            utm_source: Some("   ".to_string()),
            utm_medium: None,
            utm_campaign: Some("".to_string()),
            utm_content: None,
            ad_id: Some("  ".to_string()),
            referrer: None,
            is_synthetic: false,
        }];
        let exposures = [RecordExposure {
            attempt_id: "att-1".to_string(),
            visit_id: "att-1".to_string(),
            visitor_id: "vis-u1".to_string(),
            step_index: 0,
            question_key: "q1_disruption".to_string(),
            branch_key: "core".to_string(),
            shown_at: now - 50_000,
            answered_at: Some(now - 45_000),
            answer_index: Some(0),
            latency_ms: Some(5_000),
            is_synthetic: false,
        }];
        let offers = [RecordOffer {
            offer_id: "off-1".to_string(),
            attempt_id: "att-1".to_string(),
            visit_id: "att-1".to_string(),
            person_id: "per-1".to_string(),
            email: "u1@example.com".to_string(),
            offer_code: "CODE1".to_string(),
            arm: "bandit".to_string(),
            discount_cents: 300,
            list_price_cents: TEST_PRICE_CENTS,
            final_price_cents: TEST_PRICE_CENTS - 300,
            propensity_score: 0.7,
            policy_version: "v1".to_string(),
            segment_key: SegmentKey::CuriousBrowser,
            answers: BTreeMap::new(),
            offered_at: now - 20_000,
            reminder_opt_in: false,
            unsubscribed: false,
            reminder_status: "none".to_string(),
            is_exploration: false,
            is_retake_return: false,
            is_synthetic: false,
        }];
        let events = [
            // Pre-quiz landing tap carrying visitor_id in visit_id
            RecordEvent {
                event_id: "ev-pre-1".to_string(),
                person_id: None,
                visit_id: Some("vis-u1".to_string()),
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 59_000,
                is_synthetic: false,
            },
            // Second tap on landing + third tap carrying attempt_id -> all 3 collapse to 1 visitor
            RecordEvent {
                event_id: "ev-pre-2".to_string(),
                person_id: None,
                visit_id: Some("vis-u1".to_string()),
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 58_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-post-1".to_string(),
                person_id: None,
                visit_id: Some("att-1".to_string()),
                offer_id: None,
                event_type: "preview_pattern_tapped".to_string(),
                occurred_at: now - 15_000,
                is_synthetic: false,
            },
            // Checkout started once by visit_id (no offer_id) + once by offer_id -> dedupes to 1
            RecordEvent {
                event_id: "ev-co-visit".to_string(),
                person_id: None,
                visit_id: Some("att-1".to_string()),
                offer_id: None,
                event_type: "checkout_started".to_string(),
                occurred_at: now - 10_000,
                is_synthetic: false,
            },
            RecordEvent {
                event_id: "ev-co-offer".to_string(),
                person_id: None,
                visit_id: None,
                offer_id: Some("off-1".to_string()),
                event_type: "checkout_started".to_string(),
                occurred_at: now - 9_000,
                is_synthetic: false,
            },
        ];

        let report =
            compute_team_report("real", now, &visits, &exposures, &offers, &[], &events, &[]);
        assert_eq!(
            report.funnel_dropoff.onboarding_summary.preview_taps_count,
            1
        );
        let co_stage = report
            .funnel_dropoff
            .stages
            .iter()
            .find(|s| s.stage_key == "checkout_started");
        assert_eq!(co_stage.map(|s| s.count), Some(1));
        assert_eq!(report.ad_attribution.len(), 1);
        assert_eq!(report.ad_attribution[0].source, "direct");
        assert_eq!(report.ad_attribution[0].campaign, "organic");
        assert_eq!(report.ad_attribution[0].ad_id, "none");
        assert!(report.ad_attribution[0].is_zero_cac);
        assert_eq!(report.media_intelligence.channels[0].channel_id, "direct");
    }

    #[test]
    fn compute_team_report_with_policy_reuses_precomputed_policy() {
        let now = 1_767_000_000_000_i64;
        let ds = crate::simulator::generate_synthetic_dataset(now, 120, 2026);
        let precomputed = compute_team_report_with_policy(
            "synthetic",
            now,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
            None,
            Some(&ds.current_policy),
        );
        let recomputed = compute_team_report(
            "synthetic",
            now,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        assert_eq!(
            format!("{:?}", precomputed.kpis),
            format!("{:?}", recomputed.kpis)
        );
        assert_eq!(
            format!("{:?}", precomputed.policy_summary),
            format!("{:?}", policy_allocation_summary(&ds.current_policy))
        );
        assert_eq!(
            precomputed.intelligence.pricing_mode,
            ds.current_policy.pricing_mode()
        );
    }
}
