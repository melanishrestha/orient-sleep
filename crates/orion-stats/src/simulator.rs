use crate::analysis::{
    PolicyPoint, RecordEvent, RecordExposure, RecordOffer, RecordOrder, RecordVisit, ONE_DAY_MS,
    SEVEN_DAYS_MS,
};
use crate::bandit::{
    assign_discount_for_context, policy_allocation_summary, refit_from_observations, BanditPolicy,
    OfferObservation, SegmentKey,
};
use crate::hot_leads::sigmoid;
use crate::onboarding::AnswerChange;
use orion_core::{
    branch_key_for_q1, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, TEST_PRICE_CENTS,
    TOTAL_QUIZ_STEPS,
};
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use std::borrow::Borrow;
use std::collections::{BTreeMap, HashMap};
use std::hash::Hash;

pub const SYSTEM_PRICE_CENTS: i64 = 249_500; // $2,495 Orion Sleep System

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SyntheticDataset {
    pub visits: Vec<RecordVisit>,
    pub exposures: Vec<RecordExposure>,
    pub offers: Vec<RecordOffer>,
    pub orders: Vec<RecordOrder>,
    pub events: Vec<RecordEvent>,
    pub policy_history: Vec<PolicyPoint>,
    pub current_policy: BanditPolicy,
    pub next_seed: u64,
    pub total_generated_visitors: usize,
}

#[derive(Debug, Clone, Copy)]
struct AdProfile {
    source: &'static str,
    medium: &'static str,
    campaign: &'static str,
    content: &'static str,
    ad_id: &'static str,
    traffic_weight: f64,
    quiz_start_prob: f64,
    offer_claim_mult: f64,
    // Categorical distributions [opt0, opt1, opt2, opt3]
    q1_probs: [f64; 4],
    q2_heat_probs: [f64; 4],
    q2_wake_probs: [f64; 4],
    q2_onset_probs: [f64; 4],
    q2_fog_probs: [f64; 4],
    q3_partner_probs: [f64; 4],
    q4_freq_probs: [f64; 4],
    q5_tried_probs: [f64; 4],
    q6_barrier_probs: [f64; 4],
    q7_readiness_probs: [f64; 4],
    ad_logit_shift: f64,
    advisor_call_prob: f64,
    system_upgrade_prob: f64,
}

const AD_PROFILES: [AdProfile; 6] = [
    // 1. Google Search: high urgency, lower price sensitivity, high wearable ownership
    AdProfile {
        source: "google",
        medium: "cpc",
        campaign: "sleep-disruption-test",
        content: "exact-overnight-temp-test",
        ad_id: "search-hsat-01",
        traffic_weight: 0.17,
        quiz_start_prob: 0.91,
        offer_claim_mult: 1.08,
        q1_probs: [0.30, 0.34, 0.14, 0.22],
        q2_heat_probs: [0.22, 0.36, 0.24, 0.18],
        q2_wake_probs: [0.42, 0.24, 0.16, 0.18],
        q2_onset_probs: [0.34, 0.26, 0.26, 0.14],
        q2_fog_probs: [0.24, 0.18, 0.30, 0.28],
        q3_partner_probs: [0.28, 0.34, 0.20, 0.18],
        q4_freq_probs: [0.06, 0.22, 0.34, 0.38],
        q5_tried_probs: [0.18, 0.48, 0.22, 0.12],
        q6_barrier_probs: [0.14, 0.28, 0.14, 0.44],
        q7_readiness_probs: [0.48, 0.30, 0.14, 0.08],
        ad_logit_shift: 0.22,
        advisor_call_prob: 0.76,
        system_upgrade_prob: 0.33,
    },
    // 2. Instagram Cooler Nights: hot sleepers & couples, medium intent, HIGH price sensitivity (Persuadables!)
    AdProfile {
        source: "instagram",
        medium: "paid_social",
        campaign: "cooler-nights",
        content: "couple-thermostat-reel",
        ad_id: "reel-04",
        traffic_weight: 0.24,
        quiz_start_prob: 0.84,
        offer_claim_mult: 1.00,
        q1_probs: [0.56, 0.24, 0.10, 0.10],
        q2_heat_probs: [0.24, 0.46, 0.18, 0.12],
        q2_wake_probs: [0.46, 0.18, 0.24, 0.12],
        q2_onset_probs: [0.48, 0.22, 0.18, 0.12],
        q2_fog_probs: [0.26, 0.22, 0.32, 0.20],
        q3_partner_probs: [0.16, 0.48, 0.22, 0.14],
        q4_freq_probs: [0.10, 0.28, 0.36, 0.26],
        q5_tried_probs: [0.44, 0.18, 0.18, 0.20],
        q6_barrier_probs: [0.54, 0.18, 0.14, 0.14],
        q7_readiness_probs: [0.24, 0.44, 0.20, 0.12],
        ad_logit_shift: 0.02,
        advisor_call_prob: 0.68,
        system_upgrade_prob: 0.29,
    },
    // 3. Instagram Menopause Relief: sudden hot flashes, high intent, moderate price sensitivity
    AdProfile {
        source: "instagram",
        medium: "paid_social",
        campaign: "menopause-relief",
        content: "night-sweat-carousel",
        ad_id: "carousel-02",
        traffic_weight: 0.14,
        quiz_start_prob: 0.88,
        offer_claim_mult: 1.06,
        q1_probs: [0.68, 0.18, 0.06, 0.08],
        q2_heat_probs: [0.08, 0.18, 0.12, 0.62],
        q2_wake_probs: [0.50, 0.20, 0.16, 0.14],
        q2_onset_probs: [0.44, 0.18, 0.22, 0.16],
        q2_fog_probs: [0.22, 0.18, 0.28, 0.32],
        q3_partner_probs: [0.26, 0.36, 0.22, 0.16],
        q4_freq_probs: [0.04, 0.16, 0.28, 0.52],
        q5_tried_probs: [0.42, 0.22, 0.24, 0.12],
        q6_barrier_probs: [0.30, 0.18, 0.22, 0.30],
        q7_readiness_probs: [0.42, 0.34, 0.16, 0.08],
        ad_logit_shift: 0.16,
        advisor_call_prob: 0.74,
        system_upgrade_prob: 0.31,
    },
    // 4. TikTok 3AM Wakeup: high volume, mostly curious browsers (Lost Causes!)
    AdProfile {
        source: "tiktok",
        medium: "paid_social",
        campaign: "3am-wakeup",
        content: "creator-pov-3am",
        ad_id: "creator-03",
        traffic_weight: 0.24,
        quiz_start_prob: 0.73,
        offer_claim_mult: 0.82,
        q1_probs: [0.16, 0.46, 0.26, 0.12],
        q2_heat_probs: [0.32, 0.34, 0.22, 0.12],
        q2_wake_probs: [0.18, 0.42, 0.14, 0.26],
        q2_onset_probs: [0.18, 0.22, 0.38, 0.22],
        q2_fog_probs: [0.30, 0.24, 0.30, 0.16],
        q3_partner_probs: [0.48, 0.16, 0.14, 0.22],
        q4_freq_probs: [0.28, 0.38, 0.22, 0.12],
        q5_tried_probs: [0.22, 0.10, 0.08, 0.60],
        q6_barrier_probs: [0.38, 0.28, 0.26, 0.08],
        q7_readiness_probs: [0.06, 0.14, 0.26, 0.54],
        ad_logit_shift: -0.28,
        advisor_call_prob: 0.50,
        system_upgrade_prob: 0.14,
    },
    // 5. YouTube Wearable vs Patch: Oura/Whoop owners, strong intent (Sure Things!)
    AdProfile {
        source: "youtube",
        medium: "influencer",
        campaign: "wearable-vs-patch",
        content: "oura-whoop-temp-review",
        ad_id: "review-01",
        traffic_weight: 0.13,
        quiz_start_prob: 0.90,
        offer_claim_mult: 1.10,
        q1_probs: [0.28, 0.32, 0.14, 0.26],
        q2_heat_probs: [0.26, 0.36, 0.24, 0.14],
        q2_wake_probs: [0.40, 0.20, 0.18, 0.22],
        q2_onset_probs: [0.30, 0.28, 0.26, 0.16],
        q2_fog_probs: [0.20, 0.16, 0.32, 0.32],
        q3_partner_probs: [0.30, 0.34, 0.16, 0.20],
        q4_freq_probs: [0.08, 0.24, 0.36, 0.32],
        q5_tried_probs: [0.10, 0.66, 0.18, 0.06],
        q6_barrier_probs: [0.10, 0.32, 0.10, 0.48],
        q7_readiness_probs: [0.46, 0.34, 0.14, 0.06],
        ad_logit_shift: 0.20,
        advisor_call_prob: 0.78,
        system_upgrade_prob: 0.36,
    },
    // 6. Zero-CAC Partner Referral: shared-bed couples & warm word-of-mouth ($0 CAC)
    AdProfile {
        source: "referral",
        medium: "partner_share",
        campaign: "partner_share",
        content: "result-partner-link",
        ad_id: "share_rem_3am",
        traffic_weight: 0.08,
        quiz_start_prob: 0.93,
        offer_claim_mult: 1.12,
        q1_probs: [0.42, 0.36, 0.10, 0.12],
        q2_heat_probs: [0.20, 0.42, 0.16, 0.22],
        q2_wake_probs: [0.52, 0.18, 0.16, 0.14],
        q2_onset_probs: [0.42, 0.24, 0.20, 0.14],
        q2_fog_probs: [0.24, 0.20, 0.30, 0.26],
        q3_partner_probs: [0.14, 0.52, 0.22, 0.12],
        q4_freq_probs: [0.04, 0.18, 0.36, 0.42],
        q5_tried_probs: [0.34, 0.34, 0.24, 0.08],
        q6_barrier_probs: [0.08, 0.24, 0.14, 0.54],
        q7_readiness_probs: [0.34, 0.36, 0.20, 0.10],
        ad_logit_shift: 0.26,
        advisor_call_prob: 0.80,
        system_upgrade_prob: 0.38,
    },
];

const FIRST_NAMES: [&str; 28] = [
    "maya", "daniel", "priya", "jordan", "elena", "marcus", "hannah", "devon", "claire", "noah",
    "rachel", "carlos", "tessa", "liam", "nadia", "owen", "simone", "ethan", "lauren", "kevin",
    "sophia", "benjamin", "chloe", "derek", "amara", "lucas", "melissa", "gavin",
];

const LAST_NAMES: [&str; 24] = [
    "chen", "patel", "brooks", "alvarez", "kim", "bennett", "reed", "nakamura", "foster", "santos",
    "morgan", "hayes", "okafor", "walsh", "lin", "grant", "rossi", "turner", "shah", "parker",
    "collins", "cho", "wright", "diaz",
];

/// Reserved by RFC 2606, so a simulated address can never reach a real inbox.
const EMAIL_DOMAIN: &str = "example.com";

fn sample_categorical<R: Rng>(rng: &mut R, probs: &[f64]) -> usize {
    let sum: f64 = probs.iter().sum();
    let mut u = rng.gen::<f64>() * sum;
    for (i, &p) in probs.iter().enumerate() {
        u -= p;
        if u <= 0.0 {
            return i;
        }
    }
    probs.len().saturating_sub(1)
}

fn pick_ad_profile<R: Rng>(rng: &mut R) -> &'static AdProfile {
    const WEIGHTS: [f64; 6] = [
        AD_PROFILES[0].traffic_weight,
        AD_PROFILES[1].traffic_weight,
        AD_PROFILES[2].traffic_weight,
        AD_PROFILES[3].traffic_weight,
        AD_PROFILES[4].traffic_weight,
        AD_PROFILES[5].traffic_weight,
    ];
    let idx = sample_categorical(rng, &WEIGHTS);
    &AD_PROFILES[idx]
}

/// Structural causal conversion probability `P(convert within 7d | answers, ad, discount_cents)`.
///
/// Calibrated so:
/// - True high-intent signals (`Ready this week`, `Zero friction`, `Sleep wearable owner`,
///   `Opposite-temp couple`, `Sudden hot flashes`) genuinely convert at high rates.
/// - `HighIntentLowFriction` ("Sure Things") is optimal at `$3` ($11 margin).
/// - `ModerateIntentInvested` and `SkepticalComparing` are optimal at `$6` ($8 margin).
/// - `PriceSensitiveReady` ("Price / ROI pause" + active timeline) has steep elasticity
///   so `$10` ($4 margin) is strictly profit-optimal, creating realistic naive confounding!
/// - `CuriousBrowser` ("Lost Causes") is optimal at `$3` (never waste $10 discounts).
fn true_conversion_prob(
    answers: &BTreeMap<usize, usize>,
    ad: &AdProfile,
    discount_cents: i64,
) -> f64 {
    let seg = SegmentKey::from_answers(answers);

    // 1. Segment x Price structural elasticity core (determines true profit-maximizing arm)
    let base_prob_by_seg_price: f64 = match (seg, discount_cents) {
        // Sure Things: high base conversion, flat elasticity -> $3 wins (32%*$11 = $3.52 vs 34%*$8 = $2.72 vs 36%*$4 = $1.44)
        (SegmentKey::HighIntentLowFriction, 300) => 0.320,
        (SegmentKey::HighIntentLowFriction, 600) => 0.340,
        (SegmentKey::HighIntentLowFriction, _) => 0.360,

        // Price-Paused Ready Buyers: steep jump at $10 -> $10 wins (36%*$4 = $1.44 vs 8.5%*$8 = $0.68 vs 3.8%*$11 = $0.42)
        (SegmentKey::PriceSensitiveReady, 300) => 0.038,
        (SegmentKey::PriceSensitiveReady, 600) => 0.085,
        (SegmentKey::PriceSensitiveReady, _) => 0.360,

        // Invested Mid-Intent Shoppers: sweet spot at $6 -> $6 wins (23.5%*$8 = $1.88 vs 9.5%*$11 = $1.05 vs 27%*$4 = $1.08)
        (SegmentKey::ModerateIntentInvested, 300) => 0.095,
        (SegmentKey::ModerateIntentInvested, 600) => 0.235,
        (SegmentKey::ModerateIntentInvested, _) => 0.270,

        // Cautious Evaluators: sweet spot at $6 -> $6 wins (16.5%*$8 = $1.32 vs 6.5%*$11 = $0.72 vs 19%*$4 = $0.76)
        (SegmentKey::SkepticalComparing, 300) => 0.065,
        (SegmentKey::SkepticalComparing, 600) => 0.165,
        (SegmentKey::SkepticalComparing, _) => 0.190,

        // Low-Intent Browsers: flat low conversion -> $3 wins (2.8%*$11 = $0.31 vs 3.4%*$8 = $0.27 vs 4.2%*$4 = $0.17)
        (SegmentKey::CuriousBrowser, 300) => 0.028,
        (SegmentKey::CuriousBrowser, 600) => 0.034,
        (SegmentKey::CuriousBrowser, _) => 0.042,
    };

    let mut z = (base_prob_by_seg_price / (1.0 - base_prob_by_seg_price)).ln();

    // 2. Zero-centered fine-grained feature effects so individual quiz signals separate
    //    cleanly in the de-confounded leaderboard while keeping realistic DTC rates
    let q1 = *answers.get(&0).unwrap_or(&0);
    let q2 = *answers.get(&1).unwrap_or(&0);
    let q3 = *answers.get(&2).unwrap_or(&0);
    let q4 = *answers.get(&3).unwrap_or(&1);
    let q5 = *answers.get(&4).unwrap_or(&3);
    let q6 = *answers.get(&5).unwrap_or(&1);
    let q7 = *answers.get(&6).unwrap_or(&2);

    z += match q1 {
        0 => 0.09,  // Midnight heat trap
        1 => 0.03,  // 3 AM wake-ups
        2 => -0.10, // Slow sleep onset
        _ => -0.04, // Unrefreshed mornings
    };
    z += match (q1, q2) {
        (0, 3) => 0.26,  // Sudden hot flashes
        (0, 1) => 0.08,  // Mid-night heat
        (1, 0) => 0.18,  // Stuffy microclimate
        (1, 1) => -0.14, // Racing mind
        (2, 0) => 0.14,  // Warm bed onset
        (2, 2) => -0.14, // Busy mind onset
        (3, 3) => 0.16,  // All-day fatigue
        _ => -0.04,
    };
    z += match q3 {
        1 => 0.18,  // Opposite-temp couple
        2 => 0.06,  // Restless partner impact
        0 => -0.08, // Solo sleeper
        _ => -0.12, // Aligned couple
    };
    z += match q4 {
        3 => 0.16,  // 6–7 nights/wk
        2 => 0.04,  // 4–5 nights/wk
        1 => -0.08, // 2–3 nights/wk
        _ => -0.20, // Rarely (<1/wk)
    };
    z += match q5 {
        1 => 0.22,  // Sleep wearable owner
        2 => 0.12,  // Mattress/topper spend
        0 => -0.02, // Cooling bedding/fan
        _ => -0.22, // Nothing yet
    };
    z += match q6 {
        3 => 0.14,  // Zero friction
        1 => -0.06, // Proof skepticism
        2 => -0.14, // Patch comfort friction
        _ => 0.0,   // Price / ROI pause governed by segment elasticity
    };
    z += match q7 {
        0 => 0.16,  // Ready this week
        1 => 0.0,   // This month
        2 => -0.12, // Comparing options
        _ => -0.18, // Just curious
    };

    z += ad.ad_logit_shift * 0.30;

    sigmoid(z).clamp(0.01, 0.72)
}

fn step_keys(step: usize, q1: usize) -> (&'static str, &'static str) {
    match step {
        0 => ("q1_disruption", "core"),
        1 => match branch_key_for_q1(q1) {
            "heat_trap" => ("q2_heat_trap", "heat_trap"),
            "wake_3am" => ("q2_wake_3am", "wake_3am"),
            "sleep_onset" => ("q2_sleep_onset", "sleep_onset"),
            _ => ("q2_morning_fog", "morning_fog"),
        },
        2 => ("q3_partner", "core"),
        3 => ("q4_frequency", "core"),
        4 => ("q5_tried", "core"),
        5 => ("q6_barrier", "core"),
        _ => ("q7_readiness", "core"),
    }
}

fn step_median_latency_ms(step_index: usize) -> f64 {
    match step_index {
        0 => 4_400.0, // Q1 hook
        1 => 6_100.0, // Q2 adaptive
        2 => 4_800.0, // Q3 partner
        3 => 3_900.0, // Q4 frequency
        4 => 5_700.0, // Q5 tried
        5 => 8_600.0, // Q6 $25 barrier (deliberation hotspot)
        _ => 5_100.0, // Q7 readiness
    }
}

fn step_continue_prob(step_index: usize, branch_key: &str, ad: &AdProfile) -> f64 {
    let base: f64 = match step_index {
        0 => 0.945,
        1 => match branch_key {
            "heat_trap" => 0.960,
            "wake_3am" => 0.945,
            "sleep_onset" => 0.915,
            _ => 0.935,
        },
        2 => 0.968,
        3 => 0.975,
        4 => 0.965,
        5 => 0.905, // Noticeable friction on the $25 honest check question
        _ => 0.972,
    };
    let ad_adj: f64 = if ad.source == "tiktok" { -0.020 } else { 0.008 };
    (base + ad_adj).clamp(0.78, 0.99)
}

fn sample_latency_ms<R: Rng>(rng: &mut R, median_ms: f64) -> i64 {
    // Log-normal-like spread around median_ms
    let u1: f64 = rng.gen::<f64>().max(1e-9);
    let u2: f64 = rng.gen::<f64>();
    let z = (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos();
    let mult = (0.38 * z).exp().clamp(0.35, 3.8);
    (median_ms * mult).round() as i64
}

fn make_offer_code(visitor_seq: usize, discount_cents: i64) -> String {
    let tier = discount_cents / 100;
    // Deterministic readable code like ORION6-4K92
    let hash = (visitor_seq as u64)
        .wrapping_mul(2_654_435_761)
        .wrapping_add(0x9E37_79B9);
    let alphabet = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut suffix = String::with_capacity(4);
    let mut x = hash;
    for _ in 0..4 {
        suffix.push(alphabet[(x as usize) % alphabet.len()] as char);
        x >>= 5;
    }
    format!("ORION{}-{}", tier, suffix)
}

struct ResultEngagementCtx<'a> {
    seq: usize,
    visit_ts: i64,
    result_ts: i64,
    share_anchor_ts: i64,
    now_ms: i64,
    ad: &'a AdProfile,
    answers: &'a BTreeMap<usize, usize>,
    visit_id: &'a str,
    person_id: Option<&'a str>,
    offer_id: Option<&'a str>,
}

#[inline]
fn splitmix64_next(state: &mut u64) -> u64 {
    *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
    let mut z = *state;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

#[inline]
fn splitmix64_unit_f64(state: &mut u64) -> f64 {
    (splitmix64_next(state) >> 11) as f64 / 9_007_199_254_740_992.0
}

#[inline]
fn splitmix64_range_i64(state: &mut u64, lo: i64, hi_exclusive: i64) -> i64 {
    let span = hi_exclusive.saturating_sub(lo).max(1) as u64;
    lo.saturating_add((splitmix64_next(state) % span) as i64)
}

/// Emit realistic `/result` heatmap-tap and partner-share micro-telemetry events using an
/// independent deterministic SplitMix64 mixer derived from `(seq, visit_ts)` so the primary
/// visitor/offer/order RNG stream remains bit-for-bit unchanged.
fn emit_result_engagement_events(ctx: &ResultEngagementCtx<'_>, events: &mut Vec<RecordEvent>) {
    let mut ev_state = 0x51A0_EA17_2026_0001_u64
        ^ (ctx.seq as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ (ctx.visit_ts as u64).rotate_left(19);

    let q1 = ctx.answers.get(&0).copied().unwrap_or(0);
    let q2 = ctx.answers.get(&1).copied().unwrap_or(0);
    let q3 = ctx.answers.get(&2).copied().unwrap_or(0);
    let q4 = ctx.answers.get(&3).copied().unwrap_or(1);

    // Heatmap interaction correlates with quiz completion + thermal discomfort severity.
    let mut heatmap_prob = 0.34_f64;
    heatmap_prob += match q1 {
        0 => 0.18, // Midnight heat trap
        1 => 0.12, // 3 AM wake-ups
        2 => 0.04, // Slow sleep onset
        _ => 0.0,  // Unrefreshed mornings
    };
    heatmap_prob += match (q1, q2) {
        (0, 3) => 0.10, // Sudden hot flashes
        (0, 1) | (1, 0) | (2, 0) => 0.07,
        _ => 0.0,
    };
    heatmap_prob += match q4 {
        3 => 0.08, // 6-7 nights/wk
        2 => 0.04, // 4-5 nights/wk
        _ => 0.0,
    };
    if splitmix64_unit_f64(&mut ev_state) < heatmap_prob.clamp(0.22, 0.78) {
        let tap_delay = splitmix64_range_i64(&mut ev_state, 2_500, 16_000);
        // Claiming the code leaves the result page, so a claimer taps before that.
        let tap_cap = if ctx.offer_id.is_some() {
            ctx.share_anchor_ts.saturating_sub(1_000).max(ctx.result_ts)
        } else {
            ctx.now_ms
        };
        let tap_ts = ctx
            .result_ts
            .saturating_add(tap_delay)
            .min(tap_cap)
            .min(ctx.now_ms);
        events.push(RecordEvent {
            event_id: format!("syn-ev-hm-{}", ctx.seq),
            person_id: ctx.person_id.map(str::to_string),
            visit_id: Some(ctx.visit_id.to_string()),
            offer_id: ctx.offer_id.map(str::to_string),
            event_type: "result_heatmap_tapped".to_string(),
            occurred_at: tap_ts,
            is_synthetic: true,
        });
    }

    // Partner link sharing correlates with Q3 shared-bed conflict + zero-CAC referral traffic.
    let mut share_prob = 0.035_f64;
    share_prob += match q3 {
        1 => 0.13, // Opposite-temp couple
        2 => 0.07, // Restless partner impact
        3 => 0.02, // Aligned couple
        _ => 0.0,  // Solo sleeper
    };
    if ctx.ad.source.eq_ignore_ascii_case("referral") {
        share_prob += 0.09;
    }
    if q1 == 0 || q1 == 1 {
        share_prob += 0.02;
    }
    if ctx.offer_id.is_some() {
        share_prob += 0.02;
    }
    if splitmix64_unit_f64(&mut ev_state) < share_prob.clamp(0.02, 0.36) {
        let share_delay = splitmix64_range_i64(&mut ev_state, 9_000, 42_000);
        let share_ts = ctx
            .share_anchor_ts
            .saturating_add(share_delay)
            .min(ctx.now_ms);
        events.push(RecordEvent {
            event_id: format!("syn-ev-share-{}", ctx.seq),
            person_id: ctx.person_id.map(str::to_string),
            visit_id: Some(ctx.visit_id.to_string()),
            offer_id: ctx.offer_id.map(str::to_string),
            event_type: "partner_link_shared".to_string(),
            occurred_at: share_ts,
            is_synthetic: true,
        });
    }
}

#[allow(clippy::too_many_arguments)]
fn simulate_visitor<R: Rng>(
    rng: &mut R,
    seq: usize,
    visit_ts: i64,
    now_ms: i64,
    policy: &BanditPolicy,
    visits: &mut Vec<RecordVisit>,
    exposures: &mut Vec<RecordExposure>,
    offers: &mut Vec<RecordOffer>,
    orders: &mut Vec<RecordOrder>,
    events: &mut Vec<RecordEvent>,
) {
    let ad = pick_ad_profile(rng);
    let visit_id = format!("syn-v-{:05}", seq);
    let visitor_id = format!("syn-u-{:05}", seq);
    let attempt_id = format!("syn-a-{:05}", seq);
    let person_id = format!("syn-p-{:05}", seq);

    visits.push(RecordVisit {
        visit_id: visit_id.clone(),
        visitor_id: visitor_id.clone(),
        started_at: visit_ts,
        utm_source: Some(ad.source.to_string()),
        utm_medium: Some(ad.medium.to_string()),
        utm_campaign: Some(ad.campaign.to_string()),
        utm_content: Some(ad.content.to_string()),
        ad_id: Some(ad.ad_id.to_string()),
        referrer: Some(format!("https://{}.com/{}", ad.source, ad.campaign)),
        is_synthetic: true,
    });

    if rng.gen::<f64>() > ad.quiz_start_prob {
        return;
    }

    // Walk through the 7-step adaptive Night Audit
    let mut answers: BTreeMap<usize, usize> = BTreeMap::new();
    let mut cursor_ts = visit_ts + rng.gen_range(1_500..6_000);
    let mut q1_answer = 0_usize;

    for step in 0..TOTAL_QUIZ_STEPS {
        let (question_key, branch_key) = step_keys(step, q1_answer);

        let shown_at = cursor_ts;
        let cont_p = step_continue_prob(step, branch_key, ad);

        // If the visit happened within the last 22 minutes, allow a few active in-progress pending steps
        let is_very_recent = now_ms.saturating_sub(shown_at) < 22 * 60 * 1000;
        let dropped_here = rng.gen::<f64>() > cont_p || (is_very_recent && rng.gen::<f64>() < 0.14);

        if dropped_here {
            exposures.push(RecordExposure {
                attempt_id: attempt_id.clone(),
                visit_id: visit_id.clone(),
                visitor_id: visitor_id.clone(),
                step_index: step,
                question_key: question_key.to_string(),
                branch_key: branch_key.to_string(),
                shown_at,
                answered_at: None,
                answer_index: None,
                latency_ms: None,
                is_synthetic: true,
            });
            return;
        }

        let ans = match step {
            0 => {
                let a = sample_categorical(rng, &ad.q1_probs);
                q1_answer = a;
                a
            }
            1 => match q1_answer {
                0 => sample_categorical(rng, &ad.q2_heat_probs),
                1 => sample_categorical(rng, &ad.q2_wake_probs),
                2 => sample_categorical(rng, &ad.q2_onset_probs),
                _ => sample_categorical(rng, &ad.q2_fog_probs),
            },
            2 => sample_categorical(rng, &ad.q3_partner_probs),
            3 => sample_categorical(rng, &ad.q4_freq_probs),
            4 => sample_categorical(rng, &ad.q5_tried_probs),
            5 => sample_categorical(rng, &ad.q6_barrier_probs),
            _ => sample_categorical(rng, &ad.q7_readiness_probs),
        };

        let lat = sample_latency_ms(rng, step_median_latency_ms(step));
        let answered_at = (shown_at + lat).min(now_ms);
        answers.insert(step, ans);

        exposures.push(RecordExposure {
            attempt_id: attempt_id.clone(),
            visit_id: visit_id.clone(),
            visitor_id: visitor_id.clone(),
            step_index: step,
            question_key: question_key.to_string(),
            branch_key: branch_key.to_string(),
            shown_at,
            answered_at: Some(answered_at),
            answer_index: Some(ans),
            latency_ms: Some(lat),
            is_synthetic: true,
        });

        cursor_ts = answered_at + rng.gen_range(400..1_500);
    }

    // Quiz completed! Determine whether they claim their email offer
    let q7 = *answers.get(&6).unwrap_or(&2);
    let base_claim_p = match q7 {
        0 => 0.87,
        1 => 0.81,
        2 => 0.74,
        _ => 0.62,
    };
    if rng.gen::<f64>() > (base_claim_p * ad.offer_claim_mult).clamp(0.40, 0.95) {
        emit_result_engagement_events(
            &ResultEngagementCtx {
                seq,
                visit_ts,
                result_ts: cursor_ts,
                share_anchor_ts: cursor_ts,
                now_ms,
                ad,
                answers: &answers,
                visit_id: &visit_id,
                person_id: None,
                offer_id: None,
            },
            events,
        );
        return;
    }

    let offered_at = (cursor_ts + rng.gen_range(8_000..45_000)).min(now_ms.saturating_sub(1_000));
    let decision = assign_discount_for_context(rng, policy, &answers);
    let offer_id = format!("syn-off-{:05}", seq);
    let offer_code = make_offer_code(seq, decision.discount_cents);

    let first = FIRST_NAMES[seq % FIRST_NAMES.len()];
    let last = LAST_NAMES[(seq / FIRST_NAMES.len() + seq * 3) % LAST_NAMES.len()];
    let email = format!("{}.{}{}@{}", first, last, (seq % 89) + 10, EMAIL_DOMAIN);

    let reminder_opt_in = rng.gen::<f64>() < 0.84;
    let unsubscribed = !reminder_opt_in && rng.gen::<f64>() < 0.25 || rng.gen::<f64>() < 0.035;
    let is_retake_return = rng.gen::<f64>() < 0.09;

    let age_ms = now_ms.saturating_sub(offered_at);
    let reminder_status = if unsubscribed {
        "unsubscribed".to_string()
    } else if !reminder_opt_in {
        "opt_out".to_string()
    } else if age_ms >= 3 * ONE_DAY_MS {
        "sent_72h".to_string()
    } else if age_ms >= ONE_DAY_MS {
        "sent_24h".to_string()
    } else if age_ms >= 4 * 3_600 * 1000 {
        "queued_24h".to_string()
    } else {
        "brief_sent".to_string()
    };

    offers.push(RecordOffer {
        offer_id: offer_id.clone(),
        attempt_id,
        visit_id: visit_id.clone(),
        person_id: person_id.clone(),
        email,
        offer_code: offer_code.clone(),
        arm: decision.arm.clone(),
        discount_cents: decision.discount_cents,
        list_price_cents: TEST_PRICE_CENTS,
        final_price_cents: TEST_PRICE_CENTS - decision.discount_cents,
        propensity_score: decision.propensity_score,
        policy_version: decision.policy_version,
        segment_key: decision.segment,
        answers: answers.clone(),
        offered_at,
        reminder_opt_in,
        unsubscribed,
        reminder_status,
        is_retake_return,
        is_synthetic: true,
    });

    emit_result_engagement_events(
        &ResultEngagementCtx {
            seq,
            visit_ts,
            result_ts: cursor_ts,
            share_anchor_ts: offered_at,
            now_ms,
            ad,
            answers: &answers,
            visit_id: &visit_id,
            person_id: Some(person_id.as_str()),
            offer_id: Some(offer_id.as_str()),
        },
        events,
    );

    if unsubscribed {
        events.push(RecordEvent {
            event_id: format!("syn-ev-unsub-{}", seq),
            person_id: Some(person_id.clone()),
            visit_id: Some(visit_id.clone()),
            offer_id: Some(offer_id.clone()),
            event_type: "unsubscribe".to_string(),
            occurred_at: (offered_at + rng.gen_range(600_000..7_200_000)).min(now_ms),
            is_synthetic: true,
        });
    }

    // Structural 7-day purchase outcome
    let p_buy_7d = true_conversion_prob(&answers, ad, decision.discount_cents);
    let will_buy_7d = rng.gen::<f64>() < p_buy_7d;

    // Sample purchase delay within 7 days (realistic DTC impulse + 24h reminder: ~78% within 48h, ~22% on days 3-7)
    let purchase_delay_ms = if rng.gen::<f64>() < 0.78 {
        rng.gen_range(120_000..(2 * ONE_DAY_MS))
    } else {
        rng.gen_range((2 * ONE_DAY_MS)..SEVEN_DAYS_MS)
    };
    let realized_buy = will_buy_7d && (offered_at + purchase_delay_ms <= now_ms);

    // Emit realistic engagement events (email_opened, email_clicked, code_applied, checkout_started, retake_detected)
    let mut ev_counter = 0_usize;
    let mut push_ev = |ev_type: &str, ts: i64| {
        ev_counter += 1;
        events.push(RecordEvent {
            event_id: format!("syn-ev-{}-{}", seq, ev_counter),
            person_id: Some(person_id.clone()),
            visit_id: Some(visit_id.clone()),
            offer_id: Some(offer_id.clone()),
            event_type: ev_type.to_string(),
            occurred_at: ts.min(now_ms),
            is_synthetic: true,
        });
    };

    // A retake is a later visit, after the email has had time to be opened and before any order.
    let retake_at =
        offered_at + 45 * 60_000 + (seq as i64).wrapping_mul(7_919_333) % (5 * 3_600_000);
    if is_retake_return
        && retake_at <= now_ms
        && !(realized_buy && retake_at >= offered_at + purchase_delay_ms)
    {
        push_ev("retake_detected", retake_at);
    } else if let Some(offer) = offers.last_mut() {
        offer.is_retake_return = false;
    }

    // Engaged non-buyers & buyers alike open emails and start checkout at realistic rates correlated with intent
    let open_prob = if realized_buy || will_buy_7d {
        0.82
    } else {
        (0.28 + p_buy_7d * 1.15).min(0.75)
    };
    if rng.gen::<f64>() < open_prob {
        let open_ts = offered_at + rng.gen_range(60_000..1_800_000);
        if open_ts <= now_ms {
            push_ev("email_opened", open_ts);
            let click_prob = if realized_buy || will_buy_7d {
                0.68
            } else {
                (0.20 + p_buy_7d * 0.95).min(0.62)
            };
            if rng.gen::<f64>() < click_prob {
                let click_ts = open_ts + rng.gen_range(30_000..600_000);
                let already_paid = realized_buy && click_ts >= offered_at + purchase_delay_ms;
                if click_ts <= now_ms && !already_paid {
                    push_ev("email_clicked", click_ts);
                }
            }
        }
    }

    if realized_buy {
        let ordered_at = offered_at + purchase_delay_ms;
        push_ev(
            "code_applied",
            ordered_at.saturating_sub(90_000).max(offered_at + 5_000),
        );
        push_ev(
            "checkout_started",
            ordered_at.saturating_sub(60_000).max(offered_at + 10_000),
        );

        let advisor_call_booked = rng.gen::<f64>() < ad.advisor_call_prob;
        let system_ordered = advisor_call_booked && rng.gen::<f64>() < ad.system_upgrade_prob;
        let system_revenue_cents = if system_ordered {
            SYSTEM_PRICE_CENTS
        } else {
            0
        };

        orders.push(RecordOrder {
            order_id: format!("syn-ord-{:05}", seq),
            offer_id,
            person_id,
            visit_id,
            offer_code,
            list_price_cents: TEST_PRICE_CENTS,
            discount_cents: decision.discount_cents,
            net_paid_cents: TEST_PRICE_CENTS - decision.discount_cents,
            cogs_cents: ESTIMATED_COGS_CENTS,
            ordered_at,
            advisor_call_booked,
            system_ordered,
            system_revenue_cents,
            is_synthetic: true,
        });
    } else if !unsubscribed {
        // High-intent unpurchased leads frequently apply their code or start checkout before hesitating!
        let intent_boost = if will_buy_7d { 0.42 } else { p_buy_7d * 0.72 };
        if rng.gen::<f64>() < intent_boost.min(0.55) {
            let apply_ts = offered_at + rng.gen_range(120_000..3_600_000);
            if apply_ts <= now_ms {
                push_ev("code_applied", apply_ts);
                if rng.gen::<f64>() < 0.62 {
                    let chk_ts = apply_ts + rng.gen_range(20_000..300_000);
                    if chk_ts <= now_ms {
                        push_ev("checkout_started", chk_ts);
                    }
                }
            }
        }
    }
}

/// One claimer's whole journey in order: the steps already held by the visit, exposure, offer
/// and order records, merged with the recorded engagement events.
pub fn visitor_timeline(
    visit: Option<&RecordVisit>,
    exposures: &[&RecordExposure],
    offer: &RecordOffer,
    order: Option<&RecordOrder>,
    reminder_sent_at: Option<i64>,
    recorded: &[&RecordEvent],
) -> Vec<RecordEvent> {
    let mut steps: Vec<(&str, i64)> = Vec::new();
    if let Some(v) = visit {
        steps.push(("landing_viewed", v.started_at));
    }
    if let Some(first) = exposures.iter().map(|e| e.shown_at).min() {
        steps.push(("quiz_started", first));
    }
    steps.extend(
        exposures
            .iter()
            .filter_map(|e| e.answered_at)
            .map(|at| ("question_answered", at)),
    );
    if let Some(done) = exposures.iter().filter_map(|e| e.answered_at).max() {
        steps.push(("quiz_completed", done));
        steps.push(("result_viewed", (done + 400).min(offer.offered_at)));
    }
    steps.push(("email_submitted", offer.offered_at));
    steps.push(("discount_assigned", offer.offered_at));
    steps.push(("email_sent", offer.offered_at + 1_200));
    steps.push(("email_delivered", offer.offered_at + 4_500));
    if let Some(o) = order {
        steps.push(("purchase_completed", o.ordered_at));
    }
    if let Some(at) = reminder_sent_at {
        steps.push(("reminder_sent", at));
    }

    let mut timeline: Vec<RecordEvent> = steps
        .into_iter()
        .enumerate()
        .map(|(i, (event_type, occurred_at))| RecordEvent {
            event_id: format!("{}-step-{i}", offer.offer_id),
            person_id: Some(offer.person_id.clone()),
            visit_id: Some(offer.visit_id.clone()),
            offer_id: Some(offer.offer_id.clone()),
            event_type: event_type.to_string(),
            occurred_at,
            is_synthetic: true,
        })
        .collect();
    timeline.extend(recorded.iter().map(|&e| e.clone()));
    timeline.sort_by_key(|e| e.occurred_at);
    timeline
}

#[inline]
fn converted_within_7d(ts: i64, offered_at: i64, as_of_ms: i64) -> bool {
    ts <= as_of_ms && ts >= offered_at && ts.saturating_sub(offered_at) <= SEVEN_DAYS_MS
}

fn index_new_orders_owned(order_ts: &mut HashMap<String, i64>, orders: &[RecordOrder]) {
    for ord in orders {
        order_ts
            .entry(ord.offer_id.clone())
            .and_modify(|ts| {
                if ord.ordered_at < *ts {
                    *ts = ord.ordered_at;
                }
            })
            .or_insert(ord.ordered_at);
    }
}

fn build_order_ts_index(orders: &[RecordOrder]) -> HashMap<&str, i64> {
    let mut order_ts: HashMap<&str, i64> = HashMap::with_capacity(orders.len());
    for ord in orders {
        order_ts
            .entry(ord.offer_id.as_str())
            .and_modify(|ts| {
                if ord.ordered_at < *ts {
                    *ts = ord.ordered_at;
                }
            })
            .or_insert(ord.ordered_at);
    }
    order_ts
}

fn build_policy_point<K>(
    policy: &BanditPolicy,
    day_index: usize,
    timestamp_ms: i64,
    offers: &[RecordOffer],
    order_ts: &HashMap<K, i64>,
    eval_as_of_ms: i64,
) -> PolicyPoint
where
    K: Borrow<str> + Eq + Hash,
{
    // Aggregate expected allocation shares across all segments weighted by empirical segment traffic
    let mut seg_counts: HashMap<SegmentKey, usize> = HashMap::new();
    let mut mature_obs = 0_usize;
    let mut b_n = 0_usize;
    let mut b_contrib = 0_i64;
    let mut r_n = 0_usize;
    let mut r_contrib = 0_i64;

    for o in offers {
        if o.offered_at > eval_as_of_ms {
            continue;
        }
        *seg_counts.entry(o.segment_key).or_insert(0) += 1;

        let is_mature = eval_as_of_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS;
        let conv = order_ts
            .get(o.offer_id.as_str())
            .is_some_and(|&ts| converted_within_7d(ts, o.offered_at, eval_as_of_ms));

        if is_mature {
            mature_obs += 1;
            let contrib = if conv {
                (o.final_price_cents - ESTIMATED_COGS_CENTS).max(0)
            } else {
                0
            };
            if o.arm == "random_holdout" {
                r_n += 1;
                r_contrib += contrib;
            } else {
                b_n += 1;
                b_contrib += contrib;
            }
        }
    }

    let summary = policy_allocation_summary(policy);
    let total_seg_traffic: usize = seg_counts.values().sum();
    let mut share_300 = 0.0;
    let mut share_600 = 0.0;
    let mut share_1000 = 0.0;
    let mut segment_winners = BTreeMap::new();

    for s in &summary {
        let weight = if total_seg_traffic > 0 {
            (*seg_counts.get(&s.segment).unwrap_or(&0) as f64) / (total_seg_traffic as f64)
        } else {
            1.0 / (summary.len().max(1) as f64)
        };
        share_300 += weight
            * s.arm_win_probabilities
                .get(&300)
                .copied()
                .unwrap_or(1.0 / 3.0);
        share_600 += weight
            * s.arm_win_probabilities
                .get(&600)
                .copied()
                .unwrap_or(1.0 / 3.0);
        share_1000 += weight
            * s.arm_win_probabilities
                .get(&1000)
                .copied()
                .unwrap_or(1.0 / 3.0);
        segment_winners.insert(s.segment.as_str().to_string(), s.winning_discount_cents);
    }

    // If Day 1 has no mature 7-day offers yet, compute expected contribution from policy summary
    let (bandit_ev, random_ev) = if b_n >= 20 && r_n >= 10 {
        (b_contrib as f64 / b_n as f64, r_contrib as f64 / r_n as f64)
    } else {
        // Prior expected contribution across tiers: 10% * average($11, $8, $4) = 76.7¢
        let avg_margin: f64 = DISCOUNT_TIERS_CENTS
            .iter()
            .map(|&d| (TEST_PRICE_CENTS - ESTIMATED_COGS_CENTS - d) as f64)
            .sum::<f64>()
            / (DISCOUNT_TIERS_CENTS.len() as f64);
        let prior_ev = 0.10 * avg_margin;
        (prior_ev, prior_ev)
    };

    PolicyPoint {
        policy_version: policy.policy_version.clone(),
        day_index,
        timestamp_ms,
        mature_observations: mature_obs,
        share_300,
        share_600,
        share_1000,
        bandit_net_contribution_cents: bandit_ev,
        random_net_contribution_cents: random_ev,
        segment_winners,
    }
}

fn collect_mature_observations<K>(
    offers: &[RecordOffer],
    order_ts: &HashMap<K, i64>,
    as_of_ms: i64,
    min_age_ms: i64,
) -> Vec<OfferObservation>
where
    K: Borrow<str> + Eq + Hash,
{
    offers
        .iter()
        .filter(|o| o.offered_at <= as_of_ms && as_of_ms.saturating_sub(o.offered_at) >= min_age_ms)
        .map(|o| {
            let conv = order_ts
                .get(o.offer_id.as_str())
                .is_some_and(|&ts| converted_within_7d(ts, o.offered_at, as_of_ms));
            OfferObservation {
                segment: o.segment_key,
                discount_cents: o.discount_cents,
                converted_7d: conv,
            }
        })
        .collect()
}

/// Generate a deterministic 30-day structural causal synthetic dataset (default `n_visitors = 3600`).
///
/// Includes:
/// - 6 distinct acquisition channels (`google`, `instagram/cooler-nights`, `instagram/menopause-relief`,
///   `tiktok`, `youtube`, and zero-CAC `referral/partner_share`) with realistic audience & elasticity profiles
/// - Weekly bandit refitting across Day 1 → Day 30 with `policy_history` snapshots
/// - Deliberate realistic price-confounding on the bandit arm (exposed by de-confounded leaderboard)
/// - ~18+ realistic unpurchased leads from TODAY so Today's Hot Leads is rich immediately.
pub fn generate_synthetic_dataset(now_ms: i64, n_visitors: usize, seed: u64) -> SyntheticDataset {
    let mut rng = StdRng::seed_from_u64(seed);
    let mut visits = Vec::with_capacity(n_visitors);
    let mut exposures = Vec::with_capacity(n_visitors * 6);
    let mut offers = Vec::with_capacity(n_visitors / 2);
    let mut orders = Vec::with_capacity(n_visitors / 8);
    let mut events = Vec::with_capacity(n_visitors.saturating_mul(4));
    let mut policy_history = Vec::with_capacity(5);
    let mut order_ts: HashMap<String, i64> = HashMap::with_capacity(n_visitors / 8);
    let mut indexed_orders = 0_usize;

    let start_ms = now_ms.saturating_sub(30 * ONE_DAY_MS);
    let mut current_policy = BanditPolicy::default_prior("v1-day1");
    policy_history.push(build_policy_point(
        &current_policy,
        1,
        start_ms,
        &offers,
        &order_ts,
        start_ms,
    ));

    // Reserve ~52 visitors for TODAY (last 24h) so ~18–22 realistic unpurchased hot leads exist immediately
    let today_visitors = if n_visitors >= 300 {
        52
    } else {
        (n_visitors / 5).max(12).min(n_visitors)
    };
    let hist_visitors = n_visitors.saturating_sub(today_visitors);

    // 4 historical epochs across Days 1..=29:
    // Epoch 0: Days 0..7   (v1-day1)
    // Epoch 1: Days 7..14  (v2-day8)
    // Epoch 2: Days 14..21 (v3-day15)
    // Epoch 3: Days 21..29 (v4-day22)
    let epoch_ranges: [(i64, i64, usize, &str); 4] = [
        (0, 7, 8, "v2-day8"),
        (7, 14, 15, "v3-day15"),
        (14, 21, 22, "v4-day22"),
        (21, 29, 30, "v5-day30"),
    ];

    let mut seq = 1_usize;
    let mut assigned_hist = 0_usize;

    for (ep_idx, &(d_start, d_end, next_day_label, next_ver)) in epoch_ranges.iter().enumerate() {
        let ep_count = if ep_idx == epoch_ranges.len() - 1 {
            hist_visitors.saturating_sub(assigned_hist)
        } else {
            ((hist_visitors as f64) * ((d_end - d_start) as f64 / 29.0)).round() as usize
        };
        assigned_hist += ep_count;

        let win_start = start_ms + d_start * ONE_DAY_MS;
        let win_end = start_ms + d_end * ONE_DAY_MS;

        for _ in 0..ep_count {
            let ts = rng.gen_range(win_start..win_end);
            simulate_visitor(
                &mut rng,
                seq,
                ts,
                now_ms,
                &current_policy,
                &mut visits,
                &mut exposures,
                &mut offers,
                &mut orders,
                &mut events,
            );
            seq += 1;
        }

        // Refit policy at the end of each week!
        // At Day 8, allow 2-day early warm-start observations so Week 2 visibly starts learning;
        // from Day 15 onward, use strictly 7-day mature observations!
        let refit_ts = win_end;
        let min_age = if ep_idx == 0 {
            2 * ONE_DAY_MS
        } else {
            SEVEN_DAYS_MS
        };
        if let Some(new_orders) = orders.get(indexed_orders..) {
            index_new_orders_owned(&mut order_ts, new_orders);
        }
        indexed_orders = orders.len();
        let obs = collect_mature_observations(&offers, &order_ts, refit_ts, min_age);
        current_policy = refit_from_observations(&obs, next_ver);
        policy_history.push(build_policy_point(
            &current_policy,
            next_day_label,
            refit_ts,
            &offers,
            &order_ts,
            refit_ts,
        ));
    }

    // Simulate TODAY (last 24 hours) under the converged Day-30 policy (`v5-day30`)
    let today_start = now_ms.saturating_sub(ONE_DAY_MS - 60_000);
    let today_end = now_ms.saturating_sub(120_000);
    for _ in 0..today_visitors {
        let ts = rng.gen_range(today_start..today_end);
        simulate_visitor(
            &mut rng,
            seq,
            ts,
            now_ms,
            &current_policy,
            &mut visits,
            &mut exposures,
            &mut offers,
            &mut orders,
            &mut events,
        );
        seq += 1;
    }

    SyntheticDataset {
        visits,
        exposures,
        offers,
        orders,
        events,
        policy_history,
        current_policy,
        next_seed: seed.wrapping_add(10_007),
        total_generated_visitors: n_visitors,
    }
}

/// Simulated people who went back and changed an answer, derived from the answered steps with the
/// independent SplitMix64 mixer so the visitor/offer/order RNG stream stays bit-for-bit unchanged.
/// The chance depends only on the question: no link to claiming or buying is built in.
pub fn simulate_answer_changes(exposures: &[RecordExposure]) -> Vec<AnswerChange> {
    const CHANGE_PROB: [f64; TOTAL_QUIZ_STEPS] = [0.05, 0.06, 0.03, 0.03, 0.04, 0.08, 0.05];
    exposures
        .iter()
        .filter_map(|e| {
            let to_answer = e.answer_index?;
            let mut state = e
                .attempt_id
                .bytes()
                .fold(0x0C4A_16E5_2026_0001_u64, |h, b| {
                    (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01B3)
                })
                ^ (e.step_index as u64).rotate_left(40);
            let roll = splitmix64_unit_f64(&mut state);
            if roll >= *CHANGE_PROB.get(e.step_index)? {
                return None;
            }
            let shift = splitmix64_range_i64(&mut state, 1, 4) as usize;
            Some(AnswerChange {
                attempt_id: e.attempt_id.clone(),
                question_key: e.question_key.clone(),
                from_answer: (to_answer + shift) % 4,
                to_answer,
            })
        })
        .collect()
}

/// Simulate an additional batch of visitors (e.g., `+500`) under the current policy,
/// refit the Thompson-Sampling bandit from all mature 7-day observations, and append a new `PolicyPoint`.
pub fn append_synthetic_batch(
    dataset: &mut SyntheticDataset,
    now_ms: i64,
    additional_visitors: usize,
) -> PolicyPoint {
    let mut rng = StdRng::seed_from_u64(dataset.next_seed);
    dataset.next_seed = dataset.next_seed.wrapping_add(10_007);
    dataset
        .events
        .reserve(additional_visitors.saturating_mul(4));

    let mut seq = dataset.total_generated_visitors + 1;

    // 88% of batch arrives in the mature evaluation window [now_ms - 15d, now_ms - 7d - 2h]
    // so live refit immediately sharpens mature 7-day posteriors, plus 12% arrive TODAY for fresh leads.
    let today_count = (additional_visitors / 12).max(6).min(additional_visitors);
    let mature_count = additional_visitors.saturating_sub(today_count);

    let mat_start = now_ms.saturating_sub(15 * ONE_DAY_MS);
    let mat_end = now_ms.saturating_sub(SEVEN_DAYS_MS + 2 * 3_600 * 1000);
    for _ in 0..mature_count {
        let ts = rng.gen_range(mat_start..mat_end);
        simulate_visitor(
            &mut rng,
            seq,
            ts,
            now_ms,
            &dataset.current_policy,
            &mut dataset.visits,
            &mut dataset.exposures,
            &mut dataset.offers,
            &mut dataset.orders,
            &mut dataset.events,
        );
        seq += 1;
    }

    let today_start = now_ms.saturating_sub(ONE_DAY_MS - 60_000);
    let today_end = now_ms.saturating_sub(120_000);
    for _ in 0..today_count {
        let ts = rng.gen_range(today_start..today_end);
        simulate_visitor(
            &mut rng,
            seq,
            ts,
            now_ms,
            &dataset.current_policy,
            &mut dataset.visits,
            &mut dataset.exposures,
            &mut dataset.offers,
            &mut dataset.orders,
            &mut dataset.events,
        );
        seq += 1;
    }

    dataset.total_generated_visitors += additional_visitors;

    // Refit bandit from ALL mature 7-day observations
    let next_ver_num = dataset.policy_history.len() + 1;
    let next_day_index = dataset
        .policy_history
        .last()
        .map(|p| p.day_index + 1)
        .unwrap_or(31);
    let next_version = format!("v{}-batch{}", next_ver_num, next_ver_num);

    let order_ts = build_order_ts_index(&dataset.orders);
    let obs = collect_mature_observations(&dataset.offers, &order_ts, now_ms, SEVEN_DAYS_MS);
    dataset.current_policy = refit_from_observations(&obs, &next_version);

    let point = build_policy_point(
        &dataset.current_policy,
        next_day_index,
        now_ms,
        &dataset.offers,
        &order_ts,
        now_ms,
    );
    dataset.policy_history.push(point.clone());
    point
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simulated_emails_are_unique_and_use_the_reserved_domain() {
        let ds = generate_synthetic_dataset(1_767_000_000_000, 15_000, 2026);
        let emails: std::collections::HashSet<&str> =
            ds.offers.iter().map(|o| o.email.as_str()).collect();
        assert!(ds.offers.len() > 5_000);
        assert_eq!(emails.len(), ds.offers.len());
        assert!(emails.iter().all(|e| e.ends_with("@example.com")));
    }

    #[test]
    fn simulated_timelines_run_in_a_believable_order() {
        let now_ms = 1_767_000_000_000_i64;
        let ds = generate_synthetic_dataset(now_ms, 3_600, 2026);
        let mut retakes = 0_usize;
        for offer in &ds.offers {
            let visit = ds.visits.iter().find(|v| v.visit_id == offer.visit_id);
            let exposures: Vec<&RecordExposure> = ds
                .exposures
                .iter()
                .filter(|e| e.attempt_id == offer.attempt_id)
                .collect();
            let order = ds.orders.iter().find(|o| o.offer_id == offer.offer_id);
            let recorded: Vec<&RecordEvent> = ds
                .events
                .iter()
                .filter(|e| e.visit_id.as_deref() == Some(offer.visit_id.as_str()))
                .collect();
            let timeline = visitor_timeline(visit, &exposures, offer, order, None, &recorded);
            let at = |kind: &str| timeline.iter().position(|e| e.event_type == kind);

            // Every claimer landed, took the quiz, saw the result, then claimed.
            let journey = [
                "landing_viewed",
                "quiz_started",
                "question_answered",
                "quiz_completed",
                "result_viewed",
                "email_submitted",
                "discount_assigned",
                "email_sent",
            ]
            .map(|kind| at(kind).unwrap_or_else(|| panic!("{} missing {kind}", offer.offer_id)));
            assert!(journey.is_sorted(), "{}: {journey:?}", offer.offer_id);
            if let Some(tap) = at("result_heatmap_tapped") {
                assert!(journey[4] < tap && tap < journey[5], "{}", offer.offer_id);
            }
            if let Some(opened) = at("email_opened") {
                assert!(at("email_delivered") < Some(opened), "{}", offer.offer_id);
                assert!(at("email_clicked").is_none_or(|c| c > opened));
                assert!(at("retake_detected").is_none_or(|r| r > opened));
            }
            if let Some(paid) = at("purchase_completed") {
                assert!(at("checkout_started").is_some_and(|c| c < paid));
                assert!(at("email_clicked").is_none_or(|c| c < paid));
                assert!(at("retake_detected").is_none_or(|r| r < paid));
            }
            assert_eq!(at("retake_detected").is_some(), offer.is_retake_return);
            retakes += usize::from(offer.is_retake_return);
        }
        assert!(retakes > 20);
    }

    #[test]
    fn simulator_emits_correlated_heatmap_and_partner_share_events_deterministically() {
        let now_ms = 1_767_000_000_000_i64;
        let ds1 = generate_synthetic_dataset(now_ms, 1800, 2026);
        let ds2 = generate_synthetic_dataset(now_ms, 1800, 2026);

        assert_eq!(ds1.visits.len(), ds2.visits.len());
        assert_eq!(ds1.offers.len(), ds2.offers.len());
        assert_eq!(ds1.orders.len(), ds2.orders.len());
        assert_eq!(ds1.events.len(), ds2.events.len());

        let completed_visits: std::collections::HashSet<&str> = ds1
            .exposures
            .iter()
            .filter(|e| e.step_index == TOTAL_QUIZ_STEPS - 1 && e.answered_at.is_some())
            .map(|e| e.visit_id.as_str())
            .collect();
        let heatmap_visits: std::collections::HashSet<&str> = ds1
            .events
            .iter()
            .filter(|e| e.event_type == "result_heatmap_tapped")
            .filter_map(|e| e.visit_id.as_deref())
            .collect();
        let share_visits: std::collections::HashSet<&str> = ds1
            .events
            .iter()
            .filter(|e| e.event_type == "partner_link_shared")
            .filter_map(|e| e.visit_id.as_deref())
            .collect();

        assert!(!heatmap_visits.is_empty());
        assert!(!share_visits.is_empty());
        assert!(heatmap_visits.is_subset(&completed_visits));
        assert!(share_visits.is_subset(&completed_visits));

        let visit_sources: HashMap<&str, &str> = ds1
            .visits
            .iter()
            .filter_map(|v| v.utm_source.as_deref().map(|s| (v.visit_id.as_str(), s)))
            .collect();

        // Heat trap (q1=0) taps the heatmap more often than morning fog (q1=3).
        let mut heat_total = 0_usize;
        let mut heat_tapped = 0_usize;
        let mut fog_total = 0_usize;
        let mut fog_tapped = 0_usize;

        // Shared-bed conflict (q3=1) or referral shares more than solo paid (q3=0).
        let mut couple_or_ref_total = 0_usize;
        let mut couple_or_ref_shared = 0_usize;
        let mut solo_paid_total = 0_usize;
        let mut solo_paid_shared = 0_usize;

        for offer in &ds1.offers {
            let vid = offer.visit_id.as_str();
            let q1 = offer.answers.get(&0).copied().unwrap_or(0);
            let q3 = offer.answers.get(&2).copied().unwrap_or(0);
            let src = visit_sources.get(vid).copied().unwrap_or("");
            let is_ref = src.eq_ignore_ascii_case("referral");

            if q1 == 0 {
                heat_total += 1;
                if heatmap_visits.contains(vid) {
                    heat_tapped += 1;
                }
            } else if q1 == 3 {
                fog_total += 1;
                if heatmap_visits.contains(vid) {
                    fog_tapped += 1;
                }
            }

            if q3 == 1 || is_ref {
                couple_or_ref_total += 1;
                if share_visits.contains(vid) {
                    couple_or_ref_shared += 1;
                }
            } else if q3 == 0 {
                solo_paid_total += 1;
                if share_visits.contains(vid) {
                    solo_paid_shared += 1;
                }
            }
        }

        assert!(heat_total > 50 && fog_total > 50);
        assert!(couple_or_ref_total > 50 && solo_paid_total > 50);

        let heat_rate = heat_tapped as f64 / heat_total as f64;
        let fog_rate = fog_tapped as f64 / fog_total as f64;
        assert!(
            heat_rate > fog_rate + 0.10,
            "Expected heat heatmap rate ({heat_rate:.3}) > fog ({fog_rate:.3})"
        );

        let share_hi_rate = couple_or_ref_shared as f64 / couple_or_ref_total as f64;
        let share_lo_rate = solo_paid_shared as f64 / solo_paid_total as f64;
        assert!(
            share_hi_rate > share_lo_rate + 0.05,
            "Expected couple/referral share ({share_hi_rate:.3}) > solo ({share_lo_rate:.3})"
        );
    }
}
