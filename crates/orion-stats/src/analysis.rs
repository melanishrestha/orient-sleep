use crate::bandit::{
    policy_allocation_summary, refit_from_observations, BanditPolicy, OfferObservation,
    PolicySegmentAllocation, SegmentKey,
};
use crate::hot_leads::{score_hot_leads, train_hot_lead_model};
use crate::{erfc_approx, srm_chi_square, wilson_95, SrmCheck};
use orion_core::{
    all_branch_keys, branch_key_for_q1, q2_for_branch, question_for_step, BANDIT_EXPLORE_FLOOR,
    DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, RANDOM_HOLDOUT_PROB, TEST_PRICE_CENTS,
    TOTAL_QUIZ_STEPS,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const SEVEN_DAYS_MS: i64 = 7 * 24 * 60 * 60 * 1000;
pub const ONE_DAY_MS: i64 = 24 * 60 * 60 * 1000;
pub const DROP_IDLE_MS: i64 = 30 * 60 * 1000;

// ---------------------------------------------------------------------------
// Input Record Structs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordVisit {
    pub visit_id: String,
    pub visitor_id: String,
    pub started_at: i64,
    pub utm_source: Option<String>,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
    pub utm_content: Option<String>,
    pub ad_id: Option<String>,
    pub referrer: Option<String>,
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
    pub answered_at: Option<i64>,
    pub answer_index: Option<usize>,
    pub latency_ms: Option<i64>,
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
    pub answers: BTreeMap<usize, usize>,
    pub offered_at: i64,
    pub reminder_opt_in: bool,
    pub unsubscribed: bool,
    pub reminder_status: String,
    pub is_retake_return: bool,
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
    pub advisor_call_booked: bool,
    pub system_ordered: bool,
    pub system_revenue_cents: i64,
    pub is_synthetic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecordEvent {
    pub event_id: String,
    pub person_id: Option<String>,
    pub visit_id: Option<String>,
    pub offer_id: Option<String>,
    pub event_type: String,
    pub occurred_at: i64,
    pub is_synthetic: bool,
}

// ---------------------------------------------------------------------------
// Output Report Structs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TeamReport {
    pub scope: String,
    pub generated_at: i64,
    pub kpis: TeamKpis,
    pub srm: SrmReport,
    pub model_calibration: crate::CalibrationMetrics,
    pub intent_leaderboard: Vec<IntentSignalRow>,
    pub bandit_comparison: BanditComparison,
    pub policy_summary: Vec<PolicySegmentAllocation>,
    pub funnel_dropoff: FunnelDropoff,
    pub ad_attribution: Vec<AdAttributionRow>,
    pub hot_leads: Vec<HotLeadRow>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PolicyPoint {
    pub policy_version: String,
    pub day_index: usize,
    pub timestamp_ms: i64,
    pub mature_observations: usize,
    pub share_300: f64,
    pub share_600: f64,
    pub share_1000: f64,
    pub bandit_net_contribution_cents: f64,
    pub random_net_contribution_cents: f64,
    pub segment_winners: BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FunnelDropoff {
    pub stages: Vec<StageCount>,
    pub steps: Vec<StepDropoffRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StageCount {
    pub stage_key: String,
    pub label: String,
    pub count: usize,
    pub pct_of_visits: f64,
    pub step_conversion_pct: f64,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdAttributionRow {
    pub source: String,
    pub campaign: String,
    pub ad_id: String,
    pub visits: usize,
    pub quiz_completed: usize,
    pub offers: usize,
    pub orders: usize,
    pub avg_discount_cents: f64,
    pub net_revenue_cents: i64,
    pub net_rev_per_visitor_cents: f64,
    pub intent_index: f64,
    pub simulated_advisor_calls: usize,
    pub simulated_system_orders: usize,
    pub simulated_system_rev_cents: i64,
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
    // Index orders by offer_id (earliest order per offer)
    let mut order_by_offer: HashMap<&str, &RecordOrder> = HashMap::new();
    for ord in orders {
        order_by_offer
            .entry(ord.offer_id.as_str())
            .and_modify(|existing| {
                if ord.ordered_at < existing.ordered_at {
                    *existing = ord;
                }
            })
            .or_insert(ord);
    }

    // Helper closures for maturity and 7-day conversion
    let is_mature = |offer: &RecordOffer| -> bool { now_ms - offer.offered_at >= SEVEN_DAYS_MS };
    let converted_7d = |offer: &RecordOffer| -> Option<&RecordOrder> {
        let ord = order_by_offer.get(offer.offer_id.as_str()).copied()?;
        if ord.ordered_at >= offer.offered_at
            && (ord.ordered_at - offer.offered_at) <= SEVEN_DAYS_MS
        {
            Some(ord)
        } else {
            None
        }
    };

    // 1. SRM checks (evaluated across ALL assigned offers, not just mature, to catch bugs immediately)
    let srm = compute_srm(offers);

    // 2. Bandit vs Random Holdout comparison, Price Tiers, and Elasticity Segments
    let bandit_comparison =
        compute_bandit_comparison(offers, &is_mature, &converted_7d, policy_history);

    // 2b. Live Thompson Sampling segment allocation summary from mature observations
    let mature_obs: Vec<OfferObservation> = offers
        .iter()
        .filter(|o| is_mature(o))
        .map(|o| OfferObservation {
            segment: o.segment_key,
            discount_cents: o.discount_cents,
            converted_7d: converted_7d(o).is_some(),
        })
        .collect();
    let latest_version = policy_history
        .last()
        .map(|p| p.policy_version.as_str())
        .unwrap_or("v1-prior");
    let fitted_policy = refit_from_observations(&mature_obs, latest_version);
    let policy_summary = policy_allocation_summary(&fitted_policy);

    // 3. De-confounded Intent Leaderboard across all 7 questions & all 4 Q2 adaptive branches
    let intent_leaderboard = compute_intent_leaderboard(offers, &is_mature, &converted_7d);

    // 4. Branch-aware Funnel Drop-off
    let funnel_dropoff = compute_funnel_dropoff(now_ms, visits, exposures, offers, orders, events);

    // 5. Train calibrated hot-lead propensity model from mature randomized cohort
    let hot_lead_model = train_hot_lead_model(now_ms, visits, offers, orders);

    // 6. Ad Attribution with deconfounded intent_index
    let ad_attribution = compute_ad_attribution(visits, exposures, offers, orders, &hot_lead_model);

    // 7. Ranked Today's Hot Leads (unpurchased, non-unsubscribed, offered in last 24h)
    let hot_leads = score_hot_leads(now_ms, visits, offers, orders, events, &hot_lead_model);

    // 8. Top-line KPIs (both real-time operational totals and unbiased 7-day mature metrics)
    let total_visits = visits.len();
    let quiz_completed = count_completed_attempts(exposures);
    let total_offers = offers.len();
    let total_orders = orders.len();
    let total_net_revenue_cents: i64 = orders.iter().map(|o| o.net_paid_cents).sum();
    let total_net_contribution_cents: i64 =
        orders.iter().map(|o| o.net_paid_cents - o.cogs_cents).sum();
    let avg_discount_cents = if total_offers > 0 {
        offers.iter().map(|o| o.discount_cents).sum::<i64>() as f64 / total_offers as f64
    } else {
        0.0
    };
    let unsubscribed_count = offers.iter().filter(|o| o.unsubscribed).count();
    let overall_conv_rate = if total_offers > 0 {
        total_orders as f64 / total_offers as f64
    } else {
        0.0
    };
    let mature_offers =
        bandit_comparison.bandit.mature_offers + bandit_comparison.random_holdout.mature_offers;
    let orders_7d = bandit_comparison.bandit.orders_7d + bandit_comparison.random_holdout.orders_7d;
    let conv_rate_7d = if mature_offers > 0 {
        orders_7d as f64 / mature_offers as f64
    } else {
        0.0
    };
    let mature_net_contrib_cents = bandit_comparison.bandit.net_contribution_cents
        + bandit_comparison.random_holdout.net_contribution_cents;
    let net_contribution_per_claimant_cents = if mature_offers > 0 {
        mature_net_contrib_cents as f64 / mature_offers as f64
    } else if total_offers > 0 {
        total_net_contribution_cents as f64 / total_offers as f64
    } else {
        0.0
    };
    let bandit_lift_cents = bandit_comparison.bandit.net_contribution_per_claimant_cents
        - bandit_comparison
            .random_holdout
            .net_contribution_per_claimant_cents;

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
        mature_offers,
        immature_offers: total_offers.saturating_sub(mature_offers),
        orders_7d,
        conv_rate_7d,
        net_contribution_per_claimant_cents,
        bandit_lift_cents,
    };

    TeamReport {
        scope: scope.to_string(),
        generated_at: now_ms,
        kpis,
        srm,
        model_calibration: hot_lead_model.calibration,
        intent_leaderboard,
        bandit_comparison,
        policy_summary,
        funnel_dropoff,
        ad_attribution,
        hot_leads,
    }
}

fn compute_srm(offers: &[RecordOffer]) -> SrmReport {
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

    let arm_split = srm_chi_square(
        &[random_count, bandit_count],
        &[RANDOM_HOLDOUT_PROB, 1.0 - RANDOM_HOLDOUT_PROB],
    );
    let random_price_split =
        srm_chi_square(&random_tier_counts, &[1.0 / 3.0, 1.0 / 3.0, 1.0 / 3.0]);

    SrmReport {
        arm_split,
        random_price_split,
    }
}

fn compute_arm_metrics<'a>(
    arm_name: &str,
    offers: &[RecordOffer],
    is_mature: &impl Fn(&RecordOffer) -> bool,
    converted_7d: &impl Fn(&RecordOffer) -> Option<&'a RecordOrder>,
) -> ArmMetrics {
    let mut total_offers = 0_usize;
    let mut mature_offers = 0_usize;
    let mut orders_7d = 0_usize;
    let mut discount_sum_mature = 0_i64;
    let mut net_revenue_cents = 0_i64;
    let mut net_contribution_cents = 0_i64;
    let mut tier_counts_all = [0_usize; 3];
    let mut tier_counts_mature = [0_usize; 3];

    for o in offers {
        if o.arm != arm_name {
            continue;
        }
        total_offers += 1;
        let tier_pos = DISCOUNT_TIERS_CENTS
            .iter()
            .position(|&d| d == o.discount_cents);
        if let Some(pos) = tier_pos {
            tier_counts_all[pos] += 1;
        }
        if is_mature(o) {
            mature_offers += 1;
            discount_sum_mature += o.discount_cents;
            if let Some(pos) = tier_pos {
                tier_counts_mature[pos] += 1;
            }
            if let Some(ord) = converted_7d(o) {
                orders_7d += 1;
                net_revenue_cents += ord.net_paid_cents;
                net_contribution_cents += ord.net_paid_cents - ord.cogs_cents;
            }
        }
    }

    let (conv_rate_7d, conv_ci_low, conv_ci_high) = match wilson_95(orders_7d, mature_offers) {
        Some(w) => (w.rate, w.low, w.high),
        None => (0.0, 0.0, 0.0),
    };
    let avg_discount_cents = if mature_offers > 0 {
        discount_sum_mature as f64 / mature_offers as f64
    } else if total_offers > 0 {
        let sum: i64 = offers
            .iter()
            .filter(|o| o.arm == arm_name)
            .map(|o| o.discount_cents)
            .sum();
        sum as f64 / total_offers as f64
    } else {
        0.0
    };
    let net_contribution_per_claimant_cents = if mature_offers > 0 {
        net_contribution_cents as f64 / mature_offers as f64
    } else {
        0.0
    };
    let (tier_counts, denom) = if mature_offers > 0 {
        (tier_counts_mature, mature_offers as f64)
    } else {
        (tier_counts_all, total_offers.max(1) as f64)
    };

    ArmMetrics {
        arm: arm_name.to_string(),
        total_offers,
        mature_offers,
        orders_7d,
        conv_rate_7d,
        conv_ci_low,
        conv_ci_high,
        avg_discount_cents,
        net_revenue_cents,
        net_contribution_cents,
        net_contribution_per_claimant_cents,
        discount_share_300: tier_counts[0] as f64 / denom,
        discount_share_600: tier_counts[1] as f64 / denom,
        discount_share_1000: tier_counts[2] as f64 / denom,
    }
}

fn compute_bandit_comparison<'a>(
    offers: &[RecordOffer],
    is_mature: &impl Fn(&RecordOffer) -> bool,
    converted_7d: &impl Fn(&RecordOffer) -> Option<&'a RecordOrder>,
    policy_history: &[PolicyPoint],
) -> BanditComparison {
    let bandit = compute_arm_metrics("bandit", offers, is_mature, converted_7d);
    let random_holdout = compute_arm_metrics("random_holdout", offers, is_mature, converted_7d);

    let mut price_tiers = Vec::with_capacity(DISCOUNT_TIERS_CENTS.len());
    for &discount in &DISCOUNT_TIERS_CENTS {
        let mut r_n = 0_usize;
        let mut r_k = 0_usize;
        let mut b_n = 0_usize;
        let mut b_k = 0_usize;
        for o in offers {
            if !is_mature(o) || o.discount_cents != discount {
                continue;
            }
            let conv = converted_7d(o).is_some();
            if o.arm == "random_holdout" {
                r_n += 1;
                if conv {
                    r_k += 1;
                }
            } else {
                b_n += 1;
                if conv {
                    b_k += 1;
                }
            }
        }
        let margin = TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - discount;
        let (rate, low, high) = match wilson_95(r_k, r_n) {
            Some(w) => (w.rate, w.low, w.high),
            None => (0.0, 0.0, 0.0),
        };
        price_tiers.push(PriceTierMetrics {
            discount_cents: discount,
            final_price_cents: TEST_PRICE_CENTS - discount,
            margin_per_order_cents: margin,
            random_mature_offers: r_n,
            random_orders_7d: r_k,
            deconfounded_conv_rate: rate,
            ci_low: low,
            ci_high: high,
            expected_net_contribution_cents: rate * (margin as f64),
            bandit_mature_offers: b_n,
            bandit_orders_7d: b_k,
        });
    }

    let mut elasticity_segments = Vec::with_capacity(SegmentKey::all().len());
    for &seg in SegmentKey::all() {
        let mut r_n_tier = [0_usize; 3];
        let mut r_k_tier = [0_usize; 3];
        let mut b_n_tier = [0_usize; 3];
        let mut b_contrib_cents = 0_i64;
        let mut r_contrib_cents = 0_i64;
        let mut b_discount_sum = 0_i64;
        let mut b_total = 0_usize;
        let mut r_total = 0_usize;

        for o in offers {
            if !is_mature(o) || o.segment_key != seg {
                continue;
            }
            let Some(pos) = DISCOUNT_TIERS_CENTS
                .iter()
                .position(|&d| d == o.discount_cents)
            else {
                continue;
            };
            let ord_opt = converted_7d(o);
            if o.arm == "random_holdout" {
                r_total += 1;
                r_n_tier[pos] += 1;
                if let Some(ord) = ord_opt {
                    r_k_tier[pos] += 1;
                    r_contrib_cents += ord.net_paid_cents - ord.cogs_cents;
                }
            } else {
                b_total += 1;
                b_n_tier[pos] += 1;
                b_discount_sum += o.discount_cents;
                if let Some(ord) = ord_opt {
                    b_contrib_cents += ord.net_paid_cents - ord.cogs_cents;
                }
            }
        }

        let conv = |idx: usize| -> f64 {
            if r_n_tier[idx] > 0 {
                r_k_tier[idx] as f64 / r_n_tier[idx] as f64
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

        let recommended_discount_cents = if r_total == 0 {
            0
        } else if ev_300 >= ev_600 && ev_300 >= ev_1000 {
            300
        } else if ev_600 >= ev_1000 {
            600
        } else {
            1000
        };

        let b_denom = b_total.max(1) as f64;
        let b_ev = if b_total > 0 {
            b_contrib_cents as f64 / b_total as f64
        } else {
            0.0
        };
        let r_ev = if r_total > 0 {
            r_contrib_cents as f64 / r_total as f64
        } else {
            0.0
        };

        elasticity_segments.push(ElasticitySegment {
            segment: seg,
            segment_label: seg.display_name().to_string(),
            archetype: seg.archetype().to_string(),
            description: seg.description().to_string(),
            mature_random_offers: r_total,
            mature_bandit_offers: b_total,
            conv_300,
            conv_600,
            conv_1000,
            ev_300_cents: ev_300,
            ev_600_cents: ev_600,
            ev_1000_cents: ev_1000,
            recommended_discount_cents,
            bandit_avg_discount_cents: if b_total > 0 {
                b_discount_sum as f64 / b_total as f64
            } else {
                0.0
            },
            bandit_share_300: b_n_tier[0] as f64 / b_denom,
            bandit_share_600: b_n_tier[1] as f64 / b_denom,
            bandit_share_1000: b_n_tier[2] as f64 / b_denom,
            bandit_lift_vs_random_cents: b_ev - r_ev,
        });
    }

    let off_policy_eval = compute_off_policy_eval(offers, is_mature, converted_7d, policy_history);

    BanditComparison {
        bandit,
        random_holdout,
        price_tiers,
        elasticity_segments,
        policy_history: policy_history.to_vec(),
        off_policy_eval,
    }
}

fn segment_policy_probs(policy: &BanditPolicy) -> HashMap<SegmentKey, BTreeMap<i64, f64>> {
    policy_allocation_summary(policy)
        .into_iter()
        .map(|row| (row.segment, row.arm_win_probabilities))
        .collect()
}

fn segment_reward_means(policy: &BanditPolicy) -> HashMap<SegmentKey, BTreeMap<i64, f64>> {
    policy_allocation_summary(policy)
        .into_iter()
        .map(|row| (row.segment, row.arm_expected_profits_cents))
        .collect()
}

/// Vowpal-Wabbit-style IPS (Horvitz-Thompson), SNIPS (Swaminathan & Joachims 2015),
/// and 2-fold cross-fitted Doubly Robust (AIPW) counterfactual evaluator over all mature
/// offers with valid logged `propensity_score`.
///
/// Estimates expected net contribution per claimant (cents) with 95% intervals for:
/// - `always_300` ("Always $3 off")
/// - `always_600` ("Always $6 off")
/// - `always_1000` ("Always $10 off")
/// - `current_bandit` ("Current Bandit Policy", 2-fold cross-fitted when N >= 100)
fn compute_off_policy_eval<'a>(
    offers: &[RecordOffer],
    is_mature: &impl Fn(&RecordOffer) -> bool,
    converted_7d: &impl Fn(&RecordOffer) -> Option<&'a RecordOrder>,
    policy_history: &[PolicyPoint],
) -> OffPolicyEval {
    const Z_95: f64 = 1.95996398454;

    let valid: Vec<(&RecordOffer, bool, f64)> = offers
        .iter()
        .filter(|o| {
            is_mature(o)
                && o.propensity_score.is_finite()
                && o.propensity_score >= 1e-6
                && o.propensity_score <= 1.0
        })
        .map(|o| match converted_7d(o) {
            Some(ord) => (o, true, (ord.net_paid_cents - ord.cogs_cents) as f64),
            None => (o, false, 0.0),
        })
        .collect();

    let n = valid.len();
    let uniform = 1.0 / (DISCOUNT_TIERS_CENTS.len() as f64);

    // 2-fold cross-fitted policy & reward models avoid in-sample overfitting optimism.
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
            };
            if idx % 2 == 0 {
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
        (true, p0, p1, HashMap::new(), mu0, mu1, HashMap::new())
    } else {
        let prior_pol = BanditPolicy::default_prior("ope-prior");
        let fb_mu = segment_reward_means(&prior_pol);
        let mut fb: HashMap<SegmentKey, BTreeMap<i64, f64>> = HashMap::new();
        if let Some(last) = policy_history.last() {
            for &seg in SegmentKey::all() {
                let winner = last
                    .segment_winners
                    .get(seg.as_str())
                    .copied()
                    .unwrap_or(DISCOUNT_TIERS_CENTS[0]);
                let mut m = BTreeMap::new();
                for &tier in &DISCOUNT_TIERS_CENTS {
                    let p = BANDIT_EXPLORE_FLOOR * uniform
                        + if tier == winner {
                            1.0 - BANDIT_EXPLORE_FLOOR
                        } else {
                            0.0
                        };
                    m.insert(tier, p);
                }
                fb.insert(seg, m);
            }
        } else {
            fb = segment_policy_probs(&prior_pol);
        }
        (
            false,
            HashMap::new(),
            HashMap::new(),
            fb,
            HashMap::new(),
            HashMap::new(),
            fb_mu,
        )
    };

    let reward_model_for = |idx: usize, seg: SegmentKey, tier: i64| -> f64 {
        let map = if use_cross_fit {
            if idx.is_multiple_of(2) {
                &fold_0_mu
            } else {
                &fold_1_mu
            }
        } else {
            &fallback_mu
        };
        map.get(&seg)
            .and_then(|arms| arms.get(&tier))
            .copied()
            .unwrap_or(0.0)
    };

    let evaluate = |key: &str,
                    label: &str,
                    discount_cents: Option<i64>,
                    target_prob_for_tier: &dyn Fn(usize, &RecordOffer, i64) -> f64|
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
            };
        }

        let mut sum_w = 0.0_f64;
        let mut sum_w2 = 0.0_f64;
        let mut sum_wr = 0.0_f64;
        let mut sum_dr = 0.0_f64;
        let mut dr_scores = Vec::with_capacity(n);
        let mut matched = 0_usize;
        let mut max_w = 0.0_f64;

        for (idx, &(o, _, r)) in valid.iter().enumerate() {
            let pi_obs = target_prob_for_tier(idx, o, o.discount_cents).clamp(0.0, 1.0);
            let w = pi_obs / o.propensity_score;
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
                let pi_d = target_prob_for_tier(idx, o, tier).clamp(0.0, 1.0);
                direct_ev += pi_d * reward_model_for(idx, o.segment_key, tier);
            }
            let mu_obs = reward_model_for(idx, o.segment_key, o.discount_cents);
            let psi = direct_ev + w * (r - mu_obs);
            sum_dr += psi;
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
        for (idx, &(o, _, r)) in valid.iter().enumerate() {
            let w =
                target_prob_for_tier(idx, o, o.discount_cents).clamp(0.0, 1.0) / o.propensity_score;
            let wr = w * r;
            let d_ips = wr - ips;
            ips_ss += d_ips * d_ips;
            let d_snips = r - snips;
            snips_num += w * w * d_snips * d_snips;
            let d_dr = dr_scores[idx] - dr;
            dr_ss += d_dr * d_dr;
        }
        let ips_se = if n > 1 {
            (ips_ss / ((n - 1) as f64) / nf).sqrt()
        } else {
            0.0
        };
        let ips_ci_low = ips - Z_95 * ips_se;
        let ips_ci_high = ips + Z_95 * ips_se;

        let snips_se = if sum_w > 0.0 {
            snips_num.sqrt() / sum_w
        } else {
            0.0
        };
        let snips_ci_low = snips - Z_95 * snips_se;
        let snips_ci_high = snips + Z_95 * snips_se;

        let dr_se = if n > 1 {
            (dr_ss / ((n - 1) as f64) / nf).sqrt()
        } else {
            0.0
        };
        let dr_ci_low = dr - Z_95 * dr_se;
        let dr_ci_high = dr + Z_95 * dr_se;

        let ess = if sum_w2 > 0.0 {
            (sum_w * sum_w) / sum_w2
        } else {
            0.0
        };

        OffPolicyEstimate {
            policy_key: key.to_string(),
            label: label.to_string(),
            discount_cents,
            ips_ev_cents: if ips.is_finite() { ips } else { 0.0 },
            ips_ci_low_cents: if ips_ci_low.is_finite() {
                ips_ci_low
            } else {
                0.0
            },
            ips_ci_high_cents: if ips_ci_high.is_finite() {
                ips_ci_high
            } else {
                0.0
            },
            snips_ev_cents: if snips.is_finite() { snips } else { 0.0 },
            snips_ci_low_cents: if snips_ci_low.is_finite() {
                snips_ci_low
            } else {
                0.0
            },
            snips_ci_high_cents: if snips_ci_high.is_finite() {
                snips_ci_high
            } else {
                0.0
            },
            dr_ev_cents: if dr.is_finite() { dr } else { 0.0 },
            dr_ci_low_cents: if dr_ci_low.is_finite() {
                dr_ci_low
            } else {
                0.0
            },
            dr_ci_high_cents: if dr_ci_high.is_finite() {
                dr_ci_high
            } else {
                0.0
            },
            effective_sample_size: if ess.is_finite() { ess } else { 0.0 },
            matched_observations: matched,
            mean_weight: sum_w / nf,
            max_weight: max_w,
            lift_vs_best_static_cents: 0.0,
        }
    };

    let mut policies = vec![
        evaluate("always_300", "Always $3 off", Some(300), &|_, _, tier| {
            if tier == 300 {
                1.0
            } else {
                0.0
            }
        }),
        evaluate("always_600", "Always $6 off", Some(600), &|_, _, tier| {
            if tier == 600 {
                1.0
            } else {
                0.0
            }
        }),
        evaluate(
            "always_1000",
            "Always $10 off",
            Some(1000),
            &|_, _, tier| {
                if tier == 1000 {
                    1.0
                } else {
                    0.0
                }
            },
        ),
        evaluate(
            "current_bandit",
            "Current Bandit Policy",
            None,
            &|idx, o, tier| {
                let map = if use_cross_fit {
                    if idx % 2 == 0 {
                        &fold_0_probs
                    } else {
                        &fold_1_probs
                    }
                } else {
                    &fallback_probs
                };
                map.get(&o.segment_key)
                    .and_then(|arms| arms.get(&tier))
                    .copied()
                    .unwrap_or(uniform)
            },
        ),
    ];

    let mut best_static_policy_key = "always_300".to_string();
    let mut best_static_snips_cents = f64::NEG_INFINITY;
    for p in policies.iter().take(3) {
        if p.snips_ev_cents > best_static_snips_cents {
            best_static_snips_cents = p.snips_ev_cents;
            best_static_policy_key = p.policy_key.clone();
        }
    }
    if !best_static_snips_cents.is_finite() {
        best_static_snips_cents = 0.0;
    }

    for p in &mut policies {
        p.lift_vs_best_static_cents = p.snips_ev_cents - best_static_snips_cents;
    }

    let estimator_note = if use_cross_fit {
        "Exact logged conditional 1/p IPS, Swaminathan-Joachims SNIPS, and 2-fold cross-fitted Doubly Robust (AIPW) with 95% CIs.".to_string()
    } else {
        "Exact logged conditional 1/p IPS, Swaminathan-Joachims SNIPS, and Doubly Robust (AIPW) with 95% CIs; <100 mature offers uses latest snapshot/prior.".to_string()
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
fn stratified_mover_wilson(tier_counts: &[(usize, usize)]) -> (f64, f64, f64) {
    let populated: Vec<(usize, usize)> = tier_counts
        .iter()
        .copied()
        .filter(|&(_, n)| n > 0)
        .collect();
    if populated.is_empty() {
        return (0.0, 0.0, 0.0);
    }
    let w = 1.0 / (populated.len() as f64);
    let mut est = 0.0;
    let mut lower_var = 0.0;
    let mut upper_var = 0.0;

    for (k, n) in populated {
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
fn mover_diff_pp(g1: (f64, f64, f64), g0: (f64, f64, f64)) -> (f64, f64, f64) {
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

/// Two-sided pooled stratified z-test p-value comparing group vs. complement across discount strata.
fn stratified_two_sided_p(grp: &[(usize, usize)], comp: &[(usize, usize)]) -> f64 {
    let mut active = 0_usize;
    let mut diff_sum = 0.0_f64;
    let mut var_sum = 0.0_f64;

    for (&(k1, n1), &(k0, n0)) in grp.iter().zip(comp.iter()) {
        if n1 == 0 || n0 == 0 {
            continue;
        }
        active += 1;
        let p1 = k1 as f64 / n1 as f64;
        let p0 = k0 as f64 / n0 as f64;
        let p_pool = (k1 + k0) as f64 / (n1 + n0) as f64;
        diff_sum += p1 - p0;
        var_sum += p_pool * (1.0 - p_pool) * (1.0 / (n1 as f64) + 1.0 / (n0 as f64));
    }

    if active == 0 || var_sum <= 1e-12 {
        return 1.0;
    }
    let z = (diff_sum / var_sum.sqrt()).abs();
    let p = erfc_approx(z / std::f64::consts::SQRT_2);
    if p.is_finite() {
        p.clamp(0.0, 1.0)
    } else {
        1.0
    }
}

/// Benjamini-Hochberg (1995) step-up FDR q-values over all tested rows (`mature_random_n > 0`).
fn apply_benjamini_hochberg_fdr(rows: &mut [IntentSignalRow]) {
    let mut tested: Vec<usize> = rows
        .iter()
        .enumerate()
        .filter(|(_, r)| r.mature_random_n > 0)
        .map(|(idx, _)| idx)
        .collect();
    let m = tested.len();
    if m == 0 {
        return;
    }
    tested.sort_by(|&a, &b| {
        rows[a]
            .p_value
            .partial_cmp(&rows[b].p_value)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let mf = m as f64;
    let mut running_min = 1.0_f64;
    for rev_i in (0..m).rev() {
        let rank = (rev_i + 1) as f64;
        let idx = tested[rev_i];
        let raw_q = (rows[idx].p_value * mf / rank).clamp(0.0, 1.0);
        running_min = running_min.min(raw_q);
        rows[idx].fdr_q_value = running_min;
        rows[idx].fdr_significant = rows[idx].mature_random_n >= 15 && running_min <= 0.05;
    }
}

fn compute_intent_leaderboard<'a>(
    offers: &[RecordOffer],
    is_mature: &impl Fn(&RecordOffer) -> bool,
    converted_7d: &impl Fn(&RecordOffer) -> Option<&'a RecordOrder>,
) -> Vec<IntentSignalRow> {
    // Collect all 10 question definitions: Q1, 4 Q2 adaptive branches, Q3..Q7
    let mut questions = Vec::with_capacity(10);
    if let Some(q1) = question_for_step(0, None) {
        questions.push(q1);
    }
    for branch in all_branch_keys() {
        questions.push(q2_for_branch(branch));
    }
    for step in 2..TOTAL_QUIZ_STEPS {
        if let Some(q) = question_for_step(step, None) {
            questions.push(q);
        }
    }

    let mature_offers: Vec<(&RecordOffer, bool)> = offers
        .iter()
        .filter(|o| is_mature(o))
        .map(|o| (o, converted_7d(o).is_some()))
        .collect();

    let mut rows = Vec::with_capacity(40);
    let uniform_avg_discount =
        DISCOUNT_TIERS_CENTS.iter().sum::<i64>() as f64 / DISCOUNT_TIERS_CENTS.len() as f64;

    for q in &questions {
        // Eligible offers for this question:
        // - For core steps (step != 1): any mature offer that has an answer for `q.step_index`.
        // - For Q2 adaptive branches (step == 1): mature offers whose Q1 routed them to `q.branch_key`.
        let eligible: Vec<(&RecordOffer, bool, usize)> = mature_offers
            .iter()
            .filter_map(|&(o, conv)| {
                if q.step_index == 1 {
                    let q1_ans = *o.answers.get(&0)?;
                    if branch_key_for_q1(q1_ans) != q.branch_key {
                        return None;
                    }
                }
                let ans = *o.answers.get(&q.step_index)?;
                Some((o, conv, ans))
            })
            .collect();

        for opt in &q.options {
            let mut all_n = 0_usize;
            let mut all_k = 0_usize;
            let mut bandit_n = 0_usize;
            let mut bandit_disc_sum = 0_i64;

            let mut grp_rand_tiers = [(0_usize, 0_usize); 3]; // (k, n)
            let mut comp_rand_tiers = [(0_usize, 0_usize); 3]; // (k, n) for complement in eligible population

            for &(o, conv, ans) in &eligible {
                let is_target = ans == opt.index;
                if is_target {
                    all_n += 1;
                    if conv {
                        all_k += 1;
                    }
                    if o.arm != "random_holdout" {
                        bandit_n += 1;
                        bandit_disc_sum += o.discount_cents;
                    }
                }
                if o.arm == "random_holdout" {
                    if let Some(pos) = DISCOUNT_TIERS_CENTS
                        .iter()
                        .position(|&d| d == o.discount_cents)
                    {
                        if is_target {
                            grp_rand_tiers[pos].1 += 1;
                            if conv {
                                grp_rand_tiers[pos].0 += 1;
                            }
                        } else {
                            comp_rand_tiers[pos].1 += 1;
                            if conv {
                                comp_rand_tiers[pos].0 += 1;
                            }
                        }
                    }
                }
            }

            let naive_rate = if all_n > 0 {
                all_k as f64 / all_n as f64
            } else {
                0.0
            };
            let mature_random_n: usize = grp_rand_tiers.iter().map(|&(_, n)| n).sum();
            let comp_random_n: usize = comp_rand_tiers.iter().map(|&(_, n)| n).sum();

            let grp_est = stratified_mover_wilson(&grp_rand_tiers);
            let comp_est = stratified_mover_wilson(&comp_rand_tiers);
            let (lift_pp, ci_low_pp, ci_high_pp) = if mature_random_n > 0 && comp_random_n > 0 {
                mover_diff_pp(grp_est, comp_est)
            } else {
                (0.0, 0.0, 0.0)
            };
            let p_value = stratified_two_sided_p(&grp_rand_tiers, &comp_rand_tiers);

            let avg_discount_bandit_cents = if bandit_n > 0 {
                bandit_disc_sum as f64 / bandit_n as f64
            } else {
                uniform_avg_discount
            };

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
                sample_n: all_n,
                mature_random_n,
                avg_discount_bandit_cents,
                naive_misleading: false,
                misleading_reason: None,
            });
        }
    }

    // Benjamini-Hochberg (1995) step-up FDR adjustment across all tested answer options.
    apply_benjamini_hochberg_fdr(&mut rows);

    // Detect rank shifts between naive ordering and de-confounded ordering to flag confounded rows
    let mut naive_order: Vec<usize> = (0..rows.len()).collect();
    naive_order.sort_by(|&a, &b| {
        rows[b]
            .naive_rate
            .partial_cmp(&rows[a].naive_rate)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut deconf_order: Vec<usize> = (0..rows.len()).collect();
    deconf_order.sort_by(|&a, &b| {
        rows[b]
            .deconfounded_rate
            .partial_cmp(&rows[a].deconfounded_rate)
            .unwrap_or(std::cmp::Ordering::Equal)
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
        if row.mature_random_n < 15 || row.sample_n < 30 {
            continue;
        }
        let diff_pp = (row.naive_rate - row.deconfounded_rate) * 100.0;
        let discount_skew = row.avg_discount_bandit_cents - uniform_avg_discount;
        let rank_shift = naive_rank[idx].abs_diff(deconf_rank[idx]);

        let direct_confound = diff_pp.abs() >= 2.2 && discount_skew.abs() >= 75.0;
        let rank_confound = rank_shift >= 4 && diff_pp.abs() >= 1.5 && discount_skew.abs() >= 60.0;

        if direct_confound || rank_confound {
            row.naive_misleading = true;
            let avg_d = row.avg_discount_bandit_cents / 100.0;
            let unif_d = uniform_avg_discount / 100.0;
            let reason = if diff_pp > 0.0 {
                format!(
                    "Bandit assigned heavier discounts (avg ${:.2} vs ${:.2} uniform), inflating naive conversion by +{:.1} pp (naive rank #{} vs de-confounded #{})",
                    avg_d, unif_d, diff_pp, naive_rank[idx], deconf_rank[idx]
                )
            } else {
                format!(
                    "Bandit preserved margin with smaller discounts (avg ${:.2} vs ${:.2} uniform), depressing naive conversion by {:.1} pp (naive rank #{} vs de-confounded #{})",
                    avg_d, unif_d, diff_pp, naive_rank[idx], deconf_rank[idx]
                )
            };
            row.misleading_reason = Some(reason);
        }
    }

    // Sort leaderboard by de-confounded conversion rate descending (highest true buyer intent first)
    rows.sort_by(|a, b| {
        b.deconfounded_rate
            .partial_cmp(&a.deconfounded_rate)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.lift_pp
                    .partial_cmp(&a.lift_pp)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });

    rows
}

fn count_completed_attempts(exposures: &[RecordExposure]) -> usize {
    let mut completed: HashSet<&str> = HashSet::new();
    for e in exposures {
        if e.step_index == TOTAL_QUIZ_STEPS - 1 && e.answered_at.is_some() {
            completed.insert(e.attempt_id.as_str());
        }
    }
    completed.len()
}

fn compute_funnel_dropoff(
    now_ms: i64,
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
) -> FunnelDropoff {
    // Stage counts
    let total_visits = visits.len();
    let started_attempts: HashSet<&str> = exposures
        .iter()
        .filter(|e| e.step_index == 0)
        .map(|e| e.attempt_id.as_str())
        .collect();
    let quiz_started = started_attempts.len();
    let quiz_completed = count_completed_attempts(exposures);
    let offer_claimed = offers.len();

    let offer_by_visit: HashMap<&str, &str> = offers
        .iter()
        .map(|o| (o.visit_id.as_str(), o.offer_id.as_str()))
        .collect();
    let offer_by_person: HashMap<&str, &str> = offers
        .iter()
        .map(|o| (o.person_id.as_str(), o.offer_id.as_str()))
        .collect();

    let mut checkout_started_set: HashSet<&str> = HashSet::new();
    for ev in events {
        if ev.event_type == "checkout_started" {
            if let Some(ref oid) = ev.offer_id {
                checkout_started_set.insert(oid.as_str());
            } else if let Some(oid) = ev
                .person_id
                .as_deref()
                .and_then(|pid| offer_by_person.get(pid).copied())
            {
                checkout_started_set.insert(oid);
            } else if let Some(ref vid) = ev.visit_id {
                let key = offer_by_visit
                    .get(vid.as_str())
                    .copied()
                    .unwrap_or(vid.as_str());
                checkout_started_set.insert(key);
            }
        }
    }
    // Any completed order also implies checkout started
    for ord in orders {
        checkout_started_set.insert(ord.offer_id.as_str());
    }
    let checkout_started = checkout_started_set.len();
    let order_completed = orders.len();

    let raw_stages = [
        ("visits", "Landing Visits", total_visits),
        ("quiz_started", "Quiz Started", quiz_started),
        ("quiz_completed", "Quiz Completed (7/7)", quiz_completed),
        ("offer_claimed", "Offer Claimed", offer_claimed),
        ("checkout_started", "Checkout Started", checkout_started),
        ("order_completed", "Test Kit Purchased", order_completed),
    ];

    let mut stages = Vec::with_capacity(raw_stages.len());
    let mut prev_count = total_visits.max(1);
    for (idx, (key, label, count)) in raw_stages.into_iter().enumerate() {
        let pct_of_visits = if total_visits > 0 {
            (count as f64 / total_visits as f64) * 100.0
        } else {
            0.0
        };
        let step_conversion_pct = if idx == 0 {
            100.0
        } else if prev_count > 0 {
            (count as f64 / prev_count as f64) * 100.0
        } else {
            0.0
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

    // Count total Q1 answered attempts so we can compute exact `bypassed` counts for each Q2 branch
    let q1_answered_attempts: usize = exposures
        .iter()
        .filter(|e| e.step_index == 0 && e.answered_at.is_some())
        .map(|e| e.attempt_id.as_str())
        .collect::<HashSet<_>>()
        .len();

    // Build ordered list of 10 step-branch descriptors
    let mut descriptors = Vec::with_capacity(10);
    if let Some(q1) = question_for_step(0, None) {
        descriptors.push(q1);
    }
    for b in all_branch_keys() {
        descriptors.push(q2_for_branch(b));
    }
    for step in 2..TOTAL_QUIZ_STEPS {
        if let Some(q) = question_for_step(step, None) {
            descriptors.push(q);
        }
    }

    // Group exposures by (step_index, branch_key)
    let mut grouped: HashMap<(usize, &str), Vec<&RecordExposure>> = HashMap::new();
    for e in exposures {
        grouped
            .entry((e.step_index, e.branch_key.as_str()))
            .or_default()
            .push(e);
    }

    let mut steps = Vec::with_capacity(descriptors.len());
    for q in descriptors {
        let empty: Vec<&RecordExposure> = Vec::new();
        let exps = grouped
            .get(&(q.step_index, q.branch_key.as_str()))
            .unwrap_or(&empty);

        let shown = exps.len();
        let mut answered = 0_usize;
        let mut dropped = 0_usize;
        let mut pending = 0_usize;
        let mut latencies: Vec<i64> = Vec::with_capacity(shown);

        for e in exps {
            if let Some(ans_ts) = e.answered_at {
                answered += 1;
                let lat = e.latency_ms.unwrap_or((ans_ts - e.shown_at).max(0));
                latencies.push(lat);
            } else if now_ms - e.shown_at > DROP_IDLE_MS {
                dropped += 1;
            } else {
                pending += 1;
            }
        }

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
        let dropoff_rate = if shown > 0 {
            dropped as f64 / shown as f64
        } else {
            0.0
        };
        let median_latency_ms = median_i64(&mut latencies);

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
        });
    }

    FunnelDropoff { stages, steps }
}

fn median_i64(values: &mut [i64]) -> i64 {
    if values.is_empty() {
        return 0;
    }
    values.sort_unstable();
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        values[mid]
    } else {
        (values[mid - 1] + values[mid]) / 2
    }
}

fn compute_ad_attribution(
    visits: &[RecordVisit],
    exposures: &[RecordExposure],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    hot_lead_model: &crate::hot_leads::HotLeadModel,
) -> Vec<AdAttributionRow> {
    // Map visit_id -> (source, campaign, ad_id)
    let mut visit_key_map: HashMap<&str, (String, String, String)> = HashMap::new();
    let mut ad_visits: BTreeMap<(String, String, String), usize> = BTreeMap::new();

    for v in visits {
        let key = (
            v.utm_source.clone().unwrap_or_else(|| "direct".to_string()),
            v.utm_campaign
                .clone()
                .unwrap_or_else(|| "organic".to_string()),
            v.ad_id.clone().unwrap_or_else(|| "none".to_string()),
        );
        *ad_visits.entry(key.clone()).or_insert(0) += 1;
        visit_key_map.insert(v.visit_id.as_str(), key);
    }

    // Completed quiz attempts per ad key
    let mut completed_visits: HashSet<&str> = HashSet::new();
    for e in exposures {
        if e.step_index == TOTAL_QUIZ_STEPS - 1 && e.answered_at.is_some() {
            completed_visits.insert(e.visit_id.as_str());
        }
    }
    let mut ad_completed: HashMap<(String, String, String), usize> = HashMap::new();
    for vid in completed_visits {
        if let Some(key) = visit_key_map.get(vid) {
            *ad_completed.entry(key.clone()).or_insert(0) += 1;
        }
    }

    // Offers, discounts, and deconfounded quiz intent scores per ad key
    let mut ad_offers: HashMap<(String, String, String), usize> = HashMap::new();
    let mut ad_discount_sum: HashMap<(String, String, String), i64> = HashMap::new();
    let mut ad_intent_sum: HashMap<(String, String, String), f64> = HashMap::new();
    let mut global_intent_sum = 0.0;
    let mut global_intent_n = 0_usize;

    for o in offers {
        let key = visit_key_map
            .get(o.visit_id.as_str())
            .cloned()
            .unwrap_or_else(|| ("direct".into(), "organic".into(), "none".into()));
        *ad_offers.entry(key.clone()).or_insert(0) += 1;
        *ad_discount_sum.entry(key.clone()).or_insert(0) += o.discount_cents;

        // De-confounded underlying quiz buyer propensity (no live events or discount bias)
        let quiz_prob = hot_lead_model.quiz_only_propensity(&o.answers);
        *ad_intent_sum.entry(key).or_insert(0.0) += quiz_prob;
        global_intent_sum += quiz_prob;
        global_intent_n += 1;
    }

    let global_avg_intent = if global_intent_n > 0 {
        (global_intent_sum / global_intent_n as f64).max(1e-6)
    } else {
        0.10
    };

    // Orders & downstream Orion system outcomes per ad key
    let mut ad_orders: HashMap<(String, String, String), usize> = HashMap::new();
    let mut ad_net_rev: HashMap<(String, String, String), i64> = HashMap::new();
    let mut ad_calls: HashMap<(String, String, String), usize> = HashMap::new();
    let mut ad_sys_orders: HashMap<(String, String, String), usize> = HashMap::new();
    let mut ad_sys_rev: HashMap<(String, String, String), i64> = HashMap::new();

    for ord in orders {
        let key = visit_key_map
            .get(ord.visit_id.as_str())
            .cloned()
            .unwrap_or_else(|| ("direct".into(), "organic".into(), "none".into()));
        *ad_orders.entry(key.clone()).or_insert(0) += 1;
        *ad_net_rev.entry(key.clone()).or_insert(0) += ord.net_paid_cents;
        if ord.advisor_call_booked {
            *ad_calls.entry(key.clone()).or_insert(0) += 1;
        }
        if ord.system_ordered {
            *ad_sys_orders.entry(key.clone()).or_insert(0) += 1;
            *ad_sys_rev.entry(key).or_insert(0) += ord.system_revenue_cents;
        }
    }

    let mut rows = Vec::with_capacity(ad_visits.len());
    for (key, v_count) in ad_visits {
        let offers_n = *ad_offers.get(&key).unwrap_or(&0);
        let orders_n = *ad_orders.get(&key).unwrap_or(&0);
        let disc_sum = *ad_discount_sum.get(&key).unwrap_or(&0);
        let net_rev = *ad_net_rev.get(&key).unwrap_or(&0);
        let avg_discount_cents = if offers_n > 0 {
            disc_sum as f64 / offers_n as f64
        } else {
            0.0
        };
        let net_rev_per_visitor_cents = if v_count > 0 {
            net_rev as f64 / v_count as f64
        } else {
            0.0
        };
        let intent_index = if offers_n > 0 {
            let ad_avg = *ad_intent_sum.get(&key).unwrap_or(&0.0) / offers_n as f64;
            (ad_avg / global_avg_intent) * 100.0
        } else {
            100.0
        };

        rows.push(AdAttributionRow {
            source: key.0.clone(),
            campaign: key.1.clone(),
            ad_id: key.2.clone(),
            visits: v_count,
            quiz_completed: *ad_completed.get(&key).unwrap_or(&0),
            offers: offers_n,
            orders: orders_n,
            avg_discount_cents,
            net_revenue_cents: net_rev,
            net_rev_per_visitor_cents,
            intent_index,
            simulated_advisor_calls: *ad_calls.get(&key).unwrap_or(&0),
            simulated_system_orders: *ad_sys_orders.get(&key).unwrap_or(&0),
            simulated_system_rev_cents: *ad_sys_rev.get(&key).unwrap_or(&0),
        });
    }

    // Sort by net revenue per visitor descending
    rows.sort_by(|a, b| {
        b.net_rev_per_visitor_cents
            .partial_cmp(&a.net_rev_per_visitor_cents)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    rows
}
