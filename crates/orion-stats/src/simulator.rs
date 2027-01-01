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
    #[serde(default)]
    pub batch_sizes: Vec<usize>,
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
        offer_claim_mult: 1.00,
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
const EMAIL_DOMAIN: &str = "example.invalid";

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
        (SegmentKey::HighIntentLowFriction, 300) => 0.320,
        (SegmentKey::HighIntentLowFriction, 600) => 0.340,
        (SegmentKey::HighIntentLowFriction, _) => 0.360,

        (SegmentKey::PriceSensitiveReady, 300) => 0.038,
        (SegmentKey::PriceSensitiveReady, 600) => 0.085,
        (SegmentKey::PriceSensitiveReady, _) => 0.360,

        (SegmentKey::ModerateIntentInvested, 300) => 0.095,
        (SegmentKey::ModerateIntentInvested, 600) => 0.235,
        (SegmentKey::ModerateIntentInvested, _) => 0.270,

        (SegmentKey::SkepticalComparing, 300) => 0.065,
        (SegmentKey::SkepticalComparing, 600) => 0.165,
        (SegmentKey::SkepticalComparing, _) => 0.190,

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

    // Only half of otherwise willing buyers follow through. Scaling all
    // tiers equally halves absolute effects without changing which tier
    // maximizes expected net contribution for any answer profile.
    0.5 * sigmoid(z).clamp(0.01, 0.72)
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

#[inline]
fn push_u64_digits(buf: &mut String, mut n: u64) {
    if n == 0 {
        buf.push('0');
        return;
    }
    let mut digits = [0_u8; 20];
    let mut idx = digits.len();
    while n > 0 {
        idx -= 1;
        if let Some(slot) = digits.get_mut(idx) {
            *slot = b'0' + (n % 10) as u8;
        }
        n /= 10;
    }
    if let Some(slice) = digits.get(idx..) {
        for &b in slice {
            buf.push(b as char);
        }
    }
}

#[inline]
fn push_prefixed_u64(prefix: &str, n: u64) -> String {
    let mut out = String::with_capacity(prefix.len() + 20);
    out.push_str(prefix);
    push_u64_digits(&mut out, n);
    out
}

#[inline]
fn push_padded5_u64(prefix: &str, n: u64) -> String {
    let mut out = String::with_capacity(prefix.len() + 10);
    out.push_str(prefix);
    if n < 100_000 {
        let mut rem = n;
        let mut buf = [b'0'; 5];
        for slot in buf.iter_mut().rev() {
            *slot = b'0' + (rem % 10) as u8;
            rem /= 10;
        }
        for b in buf {
            out.push(b as char);
        }
    } else {
        push_u64_digits(&mut out, n);
    }
    out
}

#[inline]
fn push_event_seq_id(seq: u64, counter: u64) -> String {
    let mut out = String::with_capacity(24);
    out.push_str("syn-ev-");
    push_u64_digits(&mut out, seq);
    out.push('-');
    push_u64_digits(&mut out, counter);
    out
}

#[inline]
fn build_referrer(source: &str, campaign: &str) -> String {
    let mut out = String::with_capacity(13 + source.len() + campaign.len());
    out.push_str("https://");
    out.push_str(source);
    out.push_str(".com/");
    out.push_str(campaign);
    out
}

#[inline]
fn build_syn_email(first: &str, last: &str, num: usize, domain: &str) -> String {
    let mut out = String::with_capacity(first.len() + last.len() + domain.len() + 12);
    out.push_str(first);
    out.push('.');
    out.push_str(last);
    push_u64_digits(&mut out, num as u64);
    out.push('@');
    out.push_str(domain);
    out
}

fn make_offer_code(visitor_seq: usize, discount_cents: i64) -> String {
    let tier = discount_cents / 100;
    // Deterministic readable code like ORION6-4K92
    let hash = (visitor_seq as u64)
        .wrapping_mul(2_654_435_761)
        .wrapping_add(0x9E37_79B9);
    let alphabet = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let mut out = String::with_capacity(14);
    out.push_str("ORION");
    if tier < 0 {
        out.push('-');
    }
    push_u64_digits(&mut out, tier.unsigned_abs());
    out.push('-');
    let mut x = hash;
    for _ in 0..4 {
        out.push(alphabet[(x as usize) % alphabet.len()] as char);
        x >>= 5;
    }
    out
}

struct ResultEngagementCtx<'a> {
    seq: usize,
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
/// independent deterministic SplitMix64 mixer derived from `seq` so the primary
/// visitor/offer/order RNG stream remains bit-for-bit unchanged.
fn emit_result_engagement_events(ctx: &ResultEngagementCtx<'_>, events: &mut Vec<RecordEvent>) {
    let mut ev_state =
        0x51A0_EA17_2026_0001_u64 ^ (ctx.seq as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);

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
            event_id: push_prefixed_u64("syn-ev-hm-", ctx.seq as u64),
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
            event_id: push_prefixed_u64("syn-ev-share-", ctx.seq as u64),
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
    let visit_id = push_padded5_u64("syn-v-", seq as u64);
    let visitor_id = push_padded5_u64("syn-u-", seq as u64);

    visits.push(RecordVisit {
        visit_id: visit_id.clone(),
        visitor_id: visitor_id.clone(),
        started_at: visit_ts,
        utm_source: Some(ad.source.to_string()),
        utm_medium: Some(ad.medium.to_string()),
        utm_campaign: Some(ad.campaign.to_string()),
        utm_content: Some(ad.content.to_string()),
        ad_id: Some(ad.ad_id.to_string()),
        referrer: Some(build_referrer(ad.source, ad.campaign)),
        is_synthetic: true,
    });

    if rng.gen::<f64>() > ad.quiz_start_prob {
        return;
    }

    let attempt_id = push_padded5_u64("syn-a-", seq as u64);
    // Walk through the 7-step adaptive Night Audit
    let mut answers: BTreeMap<usize, usize> = BTreeMap::new();
    let mut cursor_ts = visit_ts + rng.gen_range(1_500..6_000);
    let mut q1_answer = 0_usize;

    for step in 0..TOTAL_QUIZ_STEPS {
        let (question_key, branch_key) = step_keys(step, q1_answer);

        let shown_at = cursor_ts;
        let cont_p = step_continue_prob(step, branch_key, ad);

        if rng.gen::<f64>() > cont_p {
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

    // Keep the original claim draw in the assignment stream. All additional
    // timing variation comes from a separate per-visitor stream.
    let mut timing = 0xB14E_903F_9A57_2408 ^ (seq as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let reading_ms = rng.gen_range(8_000_i64..45_000);
    let claim_delay = if splitmix64_unit_f64(&mut timing) < 0.27 {
        reading_ms + splitmix64_range_i64(&mut timing, 30_000, 240_000)
    } else {
        reading_ms + splitmix64_range_i64(&mut timing, 1_000, 25_000)
    };
    let offered_at = cursor_ts + claim_delay;
    let decision = assign_discount_for_context(rng, policy, &answers);
    let person_id = push_padded5_u64("syn-p-", seq as u64);
    let offer_id = push_padded5_u64("syn-off-", seq as u64);
    let offer_code = make_offer_code(seq, decision.discount_cents);

    let first = FIRST_NAMES[seq % FIRST_NAMES.len()];
    let last = LAST_NAMES[(seq / FIRST_NAMES.len() + seq * 3) % LAST_NAMES.len()];
    let email = build_syn_email(first, last, seq, EMAIL_DOMAIN);

    let reminder_opt_in = rng.gen::<f64>() < 0.84;
    let will_unsubscribe = !reminder_opt_in && rng.gen::<f64>() < 0.25 || rng.gen::<f64>() < 0.035;
    let will_retake = rng.gen::<f64>() < 0.09;
    let unsubscribe_at = will_unsubscribe.then(|| offered_at + rng.gen_range(600_000..7_200_000));
    let unsubscribed = unsubscribe_at.is_some_and(|at| at <= now_ms);

    let p_buy_7d = true_conversion_prob(&answers, ad, decision.discount_cents);
    let will_buy_7d = rng.gen::<f64>() < p_buy_7d;
    // Keep the two existing purchase draws, splitting early purchases
    // between same-session checkouts and visitors returning within 48h.
    let purchase_delay_ms = if rng.gen::<f64>() < 0.78 {
        let delay = rng.gen_range(120_000..2 * ONE_DAY_MS);
        if splitmix64_unit_f64(&mut timing) < 0.60 {
            120_000 + delay % (28 * 60_000)
        } else {
            (30 * 60_000) + delay % (2 * ONE_DAY_MS - 30 * 60_000)
        }
    } else {
        rng.gen_range((2 * ONE_DAY_MS)..SEVEN_DAYS_MS)
    };
    let ordered_at = offered_at + purchase_delay_ms;
    let realized_buy = will_buy_7d && ordered_at <= now_ms;
    let retake_at = offered_at + splitmix64_range_i64(&mut timing, 45 * 60_000, 2 * ONE_DAY_MS);
    let is_retake_return =
        will_retake && retake_at <= now_ms && (!will_buy_7d || retake_at < ordered_at);
    let reminder_status = if unsubscribed {
        "unsubscribed"
    } else if !reminder_opt_in {
        "no_opt_in"
    } else if reminder_sent_at(offered_at, now_ms, realized_buy.then_some(ordered_at)).is_some() {
        "sent"
    } else {
        "opted_in"
    };

    // Consume &answers before moving it directly into RecordOffer (zero BTreeMap clone).
    emit_result_engagement_events(
        &ResultEngagementCtx {
            seq,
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

    offers.push(RecordOffer {
        offer_id: offer_id.clone(),
        attempt_id,
        visit_id: visit_id.clone(),
        person_id: person_id.clone(),
        email,
        offer_code: offer_code.clone(),
        arm: decision.arm,
        discount_cents: decision.discount_cents,
        list_price_cents: TEST_PRICE_CENTS,
        final_price_cents: TEST_PRICE_CENTS - decision.discount_cents,
        propensity_score: decision.propensity_score,
        policy_version: decision.policy_version,
        segment_key: decision.segment,
        answers,
        offered_at,
        reminder_opt_in,
        unsubscribed,
        reminder_status: reminder_status.into(),
        is_exploration: decision.is_exploration,
        is_retake_return,
        is_synthetic: true,
    });

    // Emit realistic engagement events (email_opened, email_clicked, code_applied, checkout_started, retake_detected)
    let mut ev_counter = 0_usize;
    let mut push_ev = |ev_type: &str, ts: i64| {
        if ts > now_ms {
            return;
        }
        ev_counter += 1;
        events.push(RecordEvent {
            event_id: push_event_seq_id(seq as u64, ev_counter as u64),
            person_id: Some(person_id.clone()),
            visit_id: Some(visit_id.clone()),
            offer_id: Some(offer_id.clone()),
            event_type: ev_type.to_string(),
            occurred_at: ts,
            is_synthetic: true,
        });
    };

    if let Some(at) = unsubscribe_at {
        push_ev("unsubscribe", at);
    }
    if is_retake_return {
        push_ev("retake_detected", retake_at);
    }

    // Draw outcomes before censoring by time so advancing the clock does
    // not change subsequent visitors' assignments or purchase decisions.
    let open_prob = if will_buy_7d {
        0.82
    } else {
        (0.28 + p_buy_7d * 1.15).min(0.75)
    };
    if rng.gen::<f64>() < open_prob {
        let open_ts = offered_at + rng.gen_range(60_000..1_800_000);
        push_ev("email_opened", open_ts);
        let click_prob = if will_buy_7d {
            0.68
        } else {
            (0.20 + p_buy_7d * 0.95).min(0.62)
        };
        if rng.gen::<f64>() < click_prob {
            let click_ts = open_ts + rng.gen_range(30_000..600_000);
            if !will_buy_7d || click_ts < ordered_at {
                push_ev("email_clicked", click_ts);
            }
        }
    }

    if will_buy_7d {
        let checkout_ms =
            splitmix64_range_i64(&mut timing, 25_000, (purchase_delay_ms / 2).min(360_000));
        let apply_ms =
            splitmix64_range_i64(&mut timing, 4_000, (purchase_delay_ms / 4).min(90_000));
        let checkout_at = ordered_at - checkout_ms;
        push_ev("code_applied", checkout_at - apply_ms);
        push_ev("checkout_started", checkout_at);

        let books = rng.gen::<f64>() < ad.advisor_call_prob;
        let upgrades = books && rng.gen::<f64>() < ad.system_upgrade_prob;
        if !realized_buy {
            return;
        }
        let call_at = ordered_at + splitmix64_range_i64(&mut timing, ONE_DAY_MS, 5 * ONE_DAY_MS);
        let upgrade_at = call_at + splitmix64_range_i64(&mut timing, ONE_DAY_MS, 8 * ONE_DAY_MS);
        let advisor_call_booked = books && call_at <= now_ms;
        let system_ordered = upgrades && upgrade_at <= now_ms;
        let system_revenue_cents = if system_ordered {
            SYSTEM_PRICE_CENTS
        } else {
            0
        };

        orders.push(RecordOrder {
            order_id: push_padded5_u64("syn-ord-", seq as u64),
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
    } else if !will_unsubscribe && rng.gen::<f64>() < (p_buy_7d * 0.72).min(0.55) {
        let apply_ts = offered_at + rng.gen_range(120_000..3_600_000);
        push_ev("code_applied", apply_ts);
        if rng.gen::<f64>() < 0.62 {
            push_ev(
                "checkout_started",
                apply_ts + rng.gen_range(20_000..300_000),
            );
        }
    }
}

/// The Worker checks for an unused code 48 hours after issue.
pub fn reminder_sent_at(offered_at: i64, now_ms: i64, purchase: Option<i64>) -> Option<i64> {
    let due = offered_at.saturating_add(2 * ONE_DAY_MS);
    (due <= now_ms && purchase.is_none_or(|paid| paid > due)).then_some(due)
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
        if o.offered_at > timestamp_ms {
            continue;
        }
        *seg_counts.entry(o.segment_key).or_insert(0) += 1;

        let is_mature = timestamp_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS;
        let conv = order_ts
            .get(o.offer_id.as_str())
            .is_some_and(|&ts| converted_within_7d(ts, o.offered_at, timestamp_ms));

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
) -> Vec<OfferObservation>
where
    K: Borrow<str> + Eq + Hash,
{
    offers
        .iter()
        .filter(|o| {
            o.offered_at <= as_of_ms && as_of_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS
        })
        .map(|o| {
            let conv = order_ts
                .get(o.offer_id.as_str())
                .is_some_and(|&ts| converted_within_7d(ts, o.offered_at, as_of_ms));
            OfferObservation {
                segment: o.segment_key,
                discount_cents: o.discount_cents,
                converted_7d: conv,
                age_days: None,
                commercial_answers: None,
            }
        })
        .collect()
}

const SEED_STEP: u64 = 10_007;
const BATCH_DAYS: usize = 4;

/// Start with 30 days of traffic and weekly policy snapshots.
pub fn generate_synthetic_dataset(now_ms: i64, n_visitors: usize, seed: u64) -> SyntheticDataset {
    generate_synthetic_dataset_with_batches(now_ms, n_visitors, seed, &[])
}

/// Replay the same visitors against a moving cutoff. Each extra 500 adds
/// four days at 125 visits/day, close to the initial 3,600 / 30. Advancing
/// the cutoff also lets earlier visitors finish checkout and receive mail.
pub fn generate_synthetic_dataset_with_batches(
    now_ms: i64,
    initial_visitors: usize,
    seed: u64,
    batch_sizes: &[usize],
) -> SyntheticDataset {
    let n_visitors = initial_visitors + batch_sizes.iter().sum::<usize>();
    let mut visits = Vec::with_capacity(n_visitors);
    let mut exposures = Vec::with_capacity(n_visitors * 6);
    let mut offers = Vec::with_capacity(n_visitors / 2);
    let mut orders = Vec::with_capacity(n_visitors / 8);
    let mut events = Vec::with_capacity(n_visitors.saturating_mul(4));
    let mut policy_history = Vec::with_capacity(5 + batch_sizes.len());
    let days = 30 + BATCH_DAYS * batch_sizes.len();
    let start_ms = now_ms.saturating_sub(days as i64 * ONE_DAY_MS);
    let mut current_policy = BanditPolicy::default_prior("v1-day1");
    let mut next_seed = seed;
    let mut elapsed = 0;
    for (batch, count) in std::iter::once(initial_visitors)
        .chain(batch_sizes.iter().copied())
        .enumerate()
    {
        let mut rng = StdRng::seed_from_u64(next_seed);
        next_seed = next_seed.wrapping_add(SEED_STEP);
        // Each period ends with a day under the newly refitted policy.
        let boundaries: &[usize] = if batch == 0 {
            &[0, 7, 14, 21, 29, 30]
        } else {
            &[0, BATCH_DAYS - 1, BATCH_DAYS]
        };
        let duration = boundaries[boundaries.len() - 1];
        for window in boundaries.windows(2) {
            let from = window[0];
            let to = window[1];
            let day = elapsed + from;
            let win_start = start_ms + day as i64 * ONE_DAY_MS;
            let win_end = start_ms + (elapsed + to) as i64 * ONE_DAY_MS;
            if batch == 0 || from > 0 {
                let order_ts = build_order_ts_index(&orders);
                if day > 0 {
                    let obs = collect_mature_observations(&offers, &order_ts, win_start);
                    let version = format!("v{}-day{}", policy_history.len() + 1, day + 1);
                    current_policy = refit_from_observations(&obs, &version);
                }
                policy_history.push(build_policy_point(
                    &current_policy,
                    day + 1,
                    win_start,
                    &offers,
                    &order_ts,
                ));
            }

            // Leave room for the longest quiz, claim and welcome delivery
            // before the next policy or the simulation cutoff.
            for _ in count * from / duration..count * to / duration {
                let ts = rng.gen_range(win_start..win_end - 8 * 60_000);
                simulate_visitor(
                    &mut rng,
                    visits.len() + 1,
                    ts,
                    now_ms,
                    &current_policy,
                    &mut visits,
                    &mut exposures,
                    &mut offers,
                    &mut orders,
                    &mut events,
                );
            }
        }
        elapsed += duration;
    }

    SyntheticDataset {
        visits,
        exposures,
        offers,
        orders,
        events,
        policy_history,
        current_policy,
        next_seed,
        batch_sizes: batch_sizes.to_vec(),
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

/// Advance the simulation and mature pending outcomes from earlier batches.
pub fn append_synthetic_batch(
    dataset: &mut SyntheticDataset,
    now_ms: i64,
    additional_visitors: usize,
) -> PolicyPoint {
    let initial = dataset.total_generated_visitors - dataset.batch_sizes.iter().sum::<usize>();
    let seed = dataset
        .next_seed
        .wrapping_sub(SEED_STEP.wrapping_mul(dataset.batch_sizes.len() as u64 + 1));
    dataset.batch_sizes.push(additional_visitors);
    *dataset = generate_synthetic_dataset_with_batches(now_ms, initial, seed, &dataset.batch_sizes);
    dataset.policy_history[dataset.policy_history.len() - 1].clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calibrated_outcomes_keep_each_segments_profit_maximizing_tier() {
        for path in 0..4_usize.pow(TOTAL_QUIZ_STEPS as u32) {
            let answers = (0..TOTAL_QUIZ_STEPS)
                .map(|step| (step, (path >> (2 * step)) & 3))
                .collect();
            let expected = match SegmentKey::from_answers(&answers) {
                SegmentKey::HighIntentLowFriction | SegmentKey::CuriousBrowser => 300,
                SegmentKey::ModerateIntentInvested | SegmentKey::SkepticalComparing => 600,
                SegmentKey::PriceSensitiveReady => 1000,
            };
            for ad in &AD_PROFILES {
                let profit = |discount| {
                    true_conversion_prob(&answers, ad, discount)
                        * (TEST_PRICE_CENTS - discount - ESTIMATED_COGS_CENTS) as f64
                };
                for tier in DISCOUNT_TIERS_CENTS {
                    if tier != expected {
                        assert!(
                            profit(expected) > profit(tier),
                            "{path} {} {tier}",
                            ad.ad_id
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn simulated_emails_are_unique_and_use_the_reserved_domain() {
        let ds = generate_synthetic_dataset(1_767_000_000_000, 15_000, 2026);
        let emails: std::collections::HashSet<&str> =
            ds.offers.iter().map(|o| o.email.as_str()).collect();
        assert!(ds.offers.len() > 5_000);
        assert_eq!(emails.len(), ds.offers.len());
        assert!(emails.iter().all(|e| e.ends_with("@example.invalid")));
    }

    #[test]
    fn extra_batches_advance_the_clock_without_backfilling_or_reassigning() {
        let now = 1_798_500_000_000;
        let base = generate_synthetic_dataset(now, 3600, 2026_1229);
        let ds = generate_synthetic_dataset_with_batches(now, 3600, 2026_1229, &[500; 22]);
        assert_eq!(ds.visits.len(), 14_600);
        assert_eq!(ds.policy_history.len(), 27);
        assert_eq!(ds.policy_history[1].mature_observations, 0);
        assert!(ds.policy_history[2].mature_observations > 0);
        let start = ds.policy_history[0].timestamp_ms;
        let mut traffic = [0; 118];
        for visit in &ds.visits {
            assert!(visit.is_synthetic && visit.started_at <= now);
            traffic[((visit.started_at - start) / ONE_DAY_MS) as usize] += 1;
        }
        assert!(traffic.iter().all(|&count| (60..200).contains(&count)));
        assert!(ds.exposures.iter().all(|e| e.is_synthetic
            && e.shown_at <= now
            && e.answered_at.is_none_or(|at| at > e.shown_at && at <= now)));
        assert!(ds
            .events
            .iter()
            .all(|e| e.is_synthetic && e.occurred_at <= now));
        assert!(ds
            .orders
            .iter()
            .all(|o| o.is_synthetic && o.ordered_at <= now));
        for (idx, point) in ds.policy_history.iter().enumerate() {
            assert_eq!(
                point.timestamp_ms,
                start + (point.day_index as i64 - 1) * ONE_DAY_MS
            );
            assert!(point.timestamp_ms <= now);
            if idx > 0 {
                assert!(ds.policy_history[idx - 1].timestamp_ms < point.timestamp_ms);
            }
            let mature = ds
                .offers
                .iter()
                .filter(|o| o.offered_at + SEVEN_DAYS_MS <= point.timestamp_ms)
                .count();
            assert_eq!(point.mature_observations, mature);
        }
        for offer in &ds.offers {
            assert!(offer.is_synthetic && offer.offered_at <= now);
            let active = ds
                .policy_history
                .iter()
                .rev()
                .find(|p| p.timestamp_ms <= offer.offered_at)
                .unwrap();
            assert_eq!(offer.policy_version, active.policy_version);
        }
        for (old, new) in base.offers.iter().zip(&ds.offers) {
            assert_eq!(old.offer_id, new.offer_id);
            assert_eq!(old.offered_at - new.offered_at, 88 * ONE_DAY_MS);
            assert_eq!(old.offer_code, new.offer_code);
            assert_eq!(old.propensity_score, new.propensity_score);
        }
    }

    #[test]
    fn simulated_timelines_run_in_a_believable_order() {
        let now_ms = 1_767_000_000_000_i64;
        let ds = generate_synthetic_dataset(now_ms, 3_600, 2026);
        let mut retakes = 0_usize;
        let mut fast = 0;
        let mut checkout_delays = std::collections::HashSet::new();
        let mut retake_delays = std::collections::HashSet::new();
        let mut long_claims = 0;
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

            assert!(timeline
                .iter()
                .all(|e| e.is_synthetic && e.occurred_at <= now_ms));
            let time = |kind: &str| timeline[at(kind).unwrap()].occurred_at;
            let mut path = vec![
                time("landing_viewed"),
                time("quiz_started"),
                time("question_answered"),
                time("quiz_completed"),
                time("result_viewed"),
                offer.offered_at,
            ];
            long_claims += usize::from(offer.offered_at - time("result_viewed") > 60_000);
            if at("code_applied").is_some() {
                path.push(time("code_applied"));
            }
            if at("checkout_started").is_some() {
                assert!(at("code_applied").is_some());
                path.push(time("checkout_started"));
            }
            if let Some(ord) = order {
                path.push(ord.ordered_at);
                fast += usize::from(ord.ordered_at - offer.offered_at <= 30 * 60_000);
                checkout_delays.insert(ord.ordered_at - time("checkout_started"));
                assert!(!ord.advisor_call_booked || ord.ordered_at + ONE_DAY_MS <= now_ms);
                assert!(
                    !ord.system_ordered
                        || (ord.advisor_call_booked && ord.ordered_at + 2 * ONE_DAY_MS <= now_ms)
                );
            }
            if offer.is_retake_return {
                let delay = time("retake_detected") - offer.offered_at;
                assert!(delay > 0);
                retake_delays.insert(delay);
            }
            assert!(path.windows(2).all(|pair| pair[0] < pair[1]), "{path:?}");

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
        assert!(retake_delays.len() * 10 > retakes * 9);
        assert!(checkout_delays.len() * 10 > ds.orders.len() * 9);
        assert!(long_claims > 100);
        assert!(fast > ds.orders.len() / 4 && fast < ds.orders.len() * 3 / 4);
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

    #[test]
    fn zero_fmt_id_helpers_match_format_bit_for_bit() {
        for n in [0_u64, 1, 9, 42, 3_600, 99_999, 100_000, u64::MAX] {
            assert_eq!(push_prefixed_u64("syn-ev-hm-", n), format!("syn-ev-hm-{n}"));
            assert_eq!(push_padded5_u64("syn-v-", n), format!("syn-v-{n:05}"));
        }
        assert_eq!(push_event_seq_id(42, 3), "syn-ev-42-3");
        let referrer = build_referrer("referral", "partner_share");
        assert_eq!(referrer, "https://referral.com/partner_share");
        let email = build_syn_email("maya", "chen", 19, "example.invalid");
        assert_eq!(email, "maya.chen19@example.invalid");
        let code3 = make_offer_code(7, 300);
        let code10 = make_offer_code(7, 1000);
        assert!(code3.starts_with("ORION3-") && code3.len() == 11);
        assert!(code10.starts_with("ORION10-") && code10.len() == 12);
    }
}
