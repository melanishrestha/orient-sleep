use crate::analysis::{
    HotLeadRow, LeadReasonChip, RecordEvent, RecordOffer, RecordOrder, RecordVisit, ONE_DAY_MS,
    SEVEN_DAYS_MS,
};
use crate::simulator::SYSTEM_PRICE_CENTS;
use orion_core::{
    all_branch_keys, branch_key_for_q1, q2_for_branch, question_for_step, DISCOUNT_TIERS_CENTS,
    ESTIMATED_COGS_CENTS, TOTAL_QUIZ_STEPS,
};
use serde::Serialize;
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

use causal_engine::{
    freshness_multiplier, stable_sort, ActionProbs, ActionWeights, CalibrationMetrics,
    HeavyRankerScorer, LaplaceLogisticModel, SparseExample,
};
pub use causal_engine::{logit, sigmoid};

const DOWNSTREAM_SHRINKAGE_M: f64 = 10.0;
const MAX_LAPLACE_FEATURES: usize = 128;
const CROSS_FEATURE_COUNT: usize = 40;
const BEHAVIORAL_SHRINKAGE_M: f64 = 20.0;
const FRESHNESS_HALF_LIFE_HOURS: f64 = 18.0;
const FRESHNESS_FLOOR: f64 = 0.55;
const RISK_AVERSION: f64 = 0.25;
const SEGMENT_DIVERSITY_DECAY: f64 = 0.88;
const SEGMENT_DIVERSITY_FLOOR: f64 = 0.60;
const Z95: f64 = 1.959_963_984_540_054;
const FALLBACK_UNCERTAINTY_PP: f64 = 12.0;

#[allow(clippy::identity_op)]
const EV_CHECKOUT: u8 = 1 << 0;
const EV_CODE_APPLIED: u8 = 1 << 1;
const EV_CLICKED: u8 = 1 << 2;
const EV_OPENED: u8 = 1 << 3;
const EV_RETAKE: u8 = 1 << 4;
const EV_PARTNER_SHARE: u8 = 1 << 5;

const BEHAVIORAL_SIGNALS: [(u8, &str, f64); 5] = [
    (EV_CHECKOUT, "Started checkout", 1.15),
    (EV_CODE_APPLIED, "Applied offer code", 0.85),
    (EV_CLICKED, "Clicked Sleep Brief email", 0.65),
    (EV_OPENED, "Opened Sleep Brief email", 0.35),
    (EV_RETAKE, "Returned & retook quiz", 0.45),
];

fn default_behavioral_lifts() -> [f64; 5] {
    [
        BEHAVIORAL_SIGNALS[0].2,
        BEHAVIORAL_SIGNALS[1].2,
        BEHAVIORAL_SIGNALS[2].2,
        BEHAVIORAL_SIGNALS[3].2,
        BEHAVIORAL_SIGNALS[4].2,
    ]
}

/// Conservative prior expected advisory pipeline value per booked 1:1 Sleep Advisor call ($15.00).
pub const ADVISOR_CALL_VALUE_CENTS: f64 = 1_500.0;
/// Estimated downstream upgrade margin rate (synthetic simulation reference only).
pub const SYSTEM_MARGIN_RATE: f64 = 0.45;
/// Expected brand/reachability penalty per unsubscribed lead ($2.50).
pub const UNSUB_PENALTY_CENTS: f64 = 250.0;
/// Conservative expected zero-CAC organic referral bonus per partner share ($3.00).
pub const PARTNER_REFERRAL_BONUS_CENTS: f64 = 300.0;
/// Expected multi-action engagement value for opening/clicking Sleep Brief email ($1.20).
pub const EMAIL_ENGAGE_VALUE_CENTS: f64 = 120.0;
/// Expected drop-off penalty weight for repeated unredeemed retake fatigue ($0.80).
pub const FATIGUE_DROP_PENALTY_CENTS: f64 = 80.0;

const PRIOR_ADVISOR_CALL_RATE: f64 = 0.66;
const PRIOR_SYSTEM_UPGRADE_RATE_GIVEN_CALL: f64 = 0.26;
const PRIOR_UNSUB_RATE: f64 = 0.05;
const RETAKE_DIVERSITY_FLOOR: f64 = 0.55;
const RETAKE_DIVERSITY_DECAY: f64 = 0.80;
const SOURCE_DIVERSITY_FLOOR: f64 = 0.65;
const SOURCE_DIVERSITY_DECAY: f64 = 0.80;

fn source_diversity_scorer() -> HeavyRankerScorer {
    HeavyRankerScorer::new(ActionWeights {
        w_purchase: 1.0,
        w_advisor_book: 0.0,
        w_partner_share: 0.0,
        w_email_engage: 0.0,
        w_unsubscribe: 0.0,
        w_fatigue_drop: 0.0,
        diversity_floor: SOURCE_DIVERSITY_FLOOR,
        diversity_decay: SOURCE_DIVERSITY_DECAY,
    })
}

fn event_bit(event_type: &str) -> u8 {
    match event_type {
        "checkout_started" => EV_CHECKOUT,
        "code_applied" => EV_CODE_APPLIED,
        "email_clicked" => EV_CLICKED,
        "email_opened" => EV_OPENED,
        "retake_detected" => EV_RETAKE,
        "partner_link_shared" => EV_PARTNER_SHARE,
        _ => 0,
    }
}

fn ascii_lowercase_cow(s: &str) -> Cow<'_, str> {
    if s.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(s.to_ascii_lowercase())
    } else {
        Cow::Borrowed(s)
    }
}

fn quiz_feature_index(step: usize, branch: &str, ans: usize) -> Option<usize> {
    if ans >= 4 {
        return None;
    }
    if step == 0 && branch == "core" {
        Some(ans)
    } else if step == 1 {
        let b_idx = match branch {
            "heat_trap" => 0,
            "wake_3am" => 1,
            "sleep_onset" => 2,
            "morning_fog" => 3,
            _ => return None,
        };
        Some(4 + b_idx * 4 + ans)
    } else if (2..TOTAL_QUIZ_STEPS).contains(&step) && branch == "core" {
        Some(20 + (step - 2) * 4 + ans)
    } else {
        None
    }
}

fn discount_feature_pos(discount_cents: i64) -> Option<usize> {
    DISCOUNT_TIERS_CENTS
        .iter()
        .position(|&d| d == discount_cents)
}

fn encode_offer_features(
    answers: &BTreeMap<usize, usize>,
    discount_cents: i64,
    src_opt: Option<&str>,
    src_feat_idx: &BTreeMap<String, usize>,
    cross_feature_offset: usize,
    include_discount_crosses: bool,
) -> Vec<usize> {
    let mut feats = Vec::with_capacity(12);
    let q1_branch = answers
        .get(&0)
        .copied()
        .map_or("heat_trap", branch_key_for_q1);
    for (&step, &ans) in answers {
        let branch = if step == 1 { q1_branch } else { "core" };
        if let Some(idx) = quiz_feature_index(step, branch, ans) {
            feats.push(idx);
        }
    }
    let d_pos = discount_feature_pos(discount_cents);
    if let Some(pos) = d_pos {
        feats.push(40 + pos);
    }
    if cross_feature_offset > 0 {
        let q6 = answers.get(&5).copied().filter(|&v| v < 4);
        let q7 = answers.get(&6).copied().filter(|&v| v < 4);
        if include_discount_crosses {
            if let (Some(q6_val), Some(dp)) = (q6, d_pos) {
                feats.push(cross_feature_offset + q6_val * 3 + dp);
            }
            if let (Some(q7_val), Some(dp)) = (q7, d_pos) {
                feats.push(cross_feature_offset + 12 + q7_val * 3 + dp);
            }
        }
        if let (Some(q7_val), Some(q6_val)) = (q7, q6) {
            feats.push(cross_feature_offset + 24 + q7_val * 4 + q6_val);
        }
    }
    if let Some(src) = src_opt {
        let lower = ascii_lowercase_cow(src);
        if let Some(&idx) = src_feat_idx.get(lower.as_ref()) {
            feats.push(idx);
        }
    }
    feats
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct LeadUncertaintyMeta {
    pub buy_prob_ci_low: f64,
    pub buy_prob_ci_high: f64,
    pub uncertainty_pp: f64,
    pub freshness_multiplier: f64,
    pub risk_adjusted_ev_cents: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct HotLeadModel {
    pub trained_sample_n: usize,
    pub base_rate: f64,
    pub calibrated_intercept: f64,
    pub calibration: CalibrationMetrics,
    /// `(step_index, branch_key, answer_index) -> (delta_logit, human_label)`
    pub quiz_weights: BTreeMap<(usize, Cow<'static, str>, usize), (f64, String)>,
    /// `utm_source -> (delta_logit, human_label)`
    pub ad_source_weights: BTreeMap<String, (f64, String)>,
    /// `discount_cents -> delta_logit`
    pub discount_weights: BTreeMap<i64, f64>,
    /// Empirical or prior-backed `P(advisor_call | buy_test)`
    pub advisor_call_rate: f64,
    /// Empirical or prior-backed `P(system_upgrade | advisor_call)`
    pub system_upgrade_rate_given_call: f64,
    /// Channel-specific shrunk `P(advisor_call | buy_test, utm_source)`
    pub advisor_rate_by_source: BTreeMap<String, f64>,
    /// Channel-specific shrunk `P(system_upgrade | advisor_call, utm_source)`
    pub system_rate_by_source: BTreeMap<String, f64>,
    /// Empirical or prior-backed `P(unsubscribe)`
    pub unsub_rate: f64,
    pub laplace_model: Option<LaplaceLogisticModel>,
    pub cross_feature_offset: usize,
    pub has_discount_crosses: bool,
    pub uses_ips_aux: bool,
    pub n_features: usize,
    pub behavioral_lifts: [f64; 5],
    pub src_feat_idx: BTreeMap<String, usize>,
}

fn friendly_source_label(source: &str) -> String {
    if source.eq_ignore_ascii_case("google") {
        "Google high-intent search".to_string()
    } else if source.eq_ignore_ascii_case("youtube") {
        "YouTube deep-dive viewer".to_string()
    } else if source.eq_ignore_ascii_case("instagram") {
        "Instagram thermal campaign".to_string()
    } else if source.eq_ignore_ascii_case("tiktok") {
        "TikTok discovery visitor".to_string()
    } else {
        format!("{} referral", source.to_ascii_lowercase())
    }
}

impl HotLeadModel {
    /// Fallback prior model used when the randomized mature cohort has < 30 observations or < 3 positives/negatives.
    pub fn prior_fallback() -> Self {
        let mut quiz_weights = BTreeMap::new();
        quiz_weights.insert((6, Cow::Borrowed("core"), 0), (0.55, "This week".into()));
        quiz_weights.insert((6, Cow::Borrowed("core"), 1), (0.15, "This month".into()));
        quiz_weights.insert((6, Cow::Borrowed("core"), 3), (-0.65, "Researching".into()));
        quiz_weights.insert((5, Cow::Borrowed("core"), 3), (0.45, "No barrier".into()));
        quiz_weights.insert(
            (4, Cow::Borrowed("core"), 1),
            (0.35, "Wearable owner".into()),
        );
        quiz_weights.insert(
            (2, Cow::Borrowed("core"), 1),
            (0.30, "Opposite-temp couple".into()),
        );
        quiz_weights.insert(
            (3, Cow::Borrowed("core"), 3),
            (0.20, "6–7 nights/wk".into()),
        );

        let mut ad_source_weights = BTreeMap::new();
        ad_source_weights.insert("google".into(), (0.25, friendly_source_label("google")));
        ad_source_weights.insert("youtube".into(), (0.22, friendly_source_label("youtube")));
        ad_source_weights.insert("tiktok".into(), (-0.25, friendly_source_label("tiktok")));

        let mut discount_weights = BTreeMap::new();
        discount_weights.insert(300, -0.15);
        discount_weights.insert(600, 0.05);
        discount_weights.insert(1000, 0.25);

        Self {
            trained_sample_n: 0,
            base_rate: 0.14,
            calibrated_intercept: logit(0.14),
            calibration: CalibrationMetrics::cold_start(0, 0, 0.14),
            quiz_weights,
            ad_source_weights,
            discount_weights,
            advisor_call_rate: PRIOR_ADVISOR_CALL_RATE,
            system_upgrade_rate_given_call: PRIOR_SYSTEM_UPGRADE_RATE_GIVEN_CALL,
            advisor_rate_by_source: BTreeMap::new(),
            system_rate_by_source: BTreeMap::new(),
            unsub_rate: PRIOR_UNSUB_RATE,
            laplace_model: None,
            cross_feature_offset: 43,
            has_discount_crosses: false,
            uses_ips_aux: false,
            n_features: 0,
            behavioral_lifts: default_behavioral_lifts(),
            src_feat_idx: BTreeMap::new(),
        }
    }

    /// Compute de-confounded underlying quiz-only purchase propensity (used for ad `intent_index`).
    pub fn quiz_only_propensity(&self, answers: &BTreeMap<usize, usize>) -> f64 {
        let mut z = self.calibrated_intercept;
        let q1_branch = answers
            .get(&0)
            .copied()
            .map_or("heat_trap", branch_key_for_q1);

        for (&step, &ans) in answers {
            let branch = if step == 1 { q1_branch } else { "core" };
            if let Some((w, _)) = self.quiz_weights.get(&(step, Cow::Borrowed(branch), ans)) {
                z += w;
            }
        }

        if let Some(laplace) = self
            .laplace_model
            .as_ref()
            .filter(|_| self.cross_feature_offset > 0)
        {
            let temperature = laplace.safe_temperature();
            let weights = &laplace.calibrated.model.weights;
            let cross_w =
                |idx: usize| -> f64 { weights.get(idx).copied().unwrap_or(0.0) / temperature };
            let q6 = answers.get(&5).copied().filter(|&v| v < 4);
            let q7 = answers.get(&6).copied().filter(|&v| v < 4);
            if let (Some(q7_val), Some(q6_val)) = (q7, q6) {
                z += cross_w(self.cross_feature_offset + 24 + q7_val * 4 + q6_val);
            }
            if self.has_discount_crosses && !DISCOUNT_TIERS_CENTS.is_empty() {
                let n_tiers = DISCOUNT_TIERS_CENTS.len() as f64;
                let mut tier_cross_sum = 0.0_f64;
                for dp in 0..DISCOUNT_TIERS_CENTS.len() {
                    if let Some(q6_val) = q6 {
                        tier_cross_sum += cross_w(self.cross_feature_offset + q6_val * 3 + dp);
                    }
                    if let Some(q7_val) = q7 {
                        tier_cross_sum += cross_w(self.cross_feature_offset + 12 + q7_val * 3 + dp);
                    }
                }
                z += tier_cross_sum / n_tiers;
            }
        }

        sigmoid(z)
    }
}

#[allow(clippy::type_complexity)]
fn index_behavioral_events(
    events: &[RecordEvent],
) -> (
    HashSet<(&str, bool)>,
    HashSet<(&str, bool)>,
    HashMap<(&str, bool), u8>,
    HashMap<(&str, bool), u8>,
    HashMap<(&str, bool), u32>,
    HashMap<(&str, bool), u32>,
) {
    let mut unsubscribed_people: HashSet<(&str, bool)> = HashSet::new();
    let mut unsubscribed_offers: HashSet<(&str, bool)> = HashSet::new();
    let mut events_by_person: HashMap<(&str, bool), u8> = HashMap::new();
    let mut events_by_offer: HashMap<(&str, bool), u8> = HashMap::new();
    let mut retakes_by_person: HashMap<(&str, bool), u32> = HashMap::new();
    let mut retakes_by_offer: HashMap<(&str, bool), u32> = HashMap::new();

    for ev in events {
        let ev_type = ev.event_type.as_str();
        let is_unsub_ev = matches!(
            ev_type,
            "unsubscribe" | "unsubscribed" | "email_complained" | "email_bounced"
        );
        if is_unsub_ev {
            if let Some(ref pid) = ev.person_id {
                unsubscribed_people.insert((pid.as_str(), ev.is_synthetic));
            }
            if let Some(ref oid) = ev.offer_id {
                unsubscribed_offers.insert((oid.as_str(), ev.is_synthetic));
            }
        }
        let bit = event_bit(ev_type);
        if bit != 0 {
            if let Some(ref pid) = ev.person_id {
                *events_by_person
                    .entry((pid.as_str(), ev.is_synthetic))
                    .or_insert(0) |= bit;
                if bit == EV_RETAKE {
                    let count = retakes_by_person
                        .entry((pid.as_str(), ev.is_synthetic))
                        .or_insert(0);
                    *count = count.saturating_add(1);
                }
            }
            if let Some(ref oid) = ev.offer_id {
                *events_by_offer
                    .entry((oid.as_str(), ev.is_synthetic))
                    .or_insert(0) |= bit;
                if bit == EV_RETAKE {
                    let count = retakes_by_offer
                        .entry((oid.as_str(), ev.is_synthetic))
                        .or_insert(0);
                    *count = count.saturating_add(1);
                }
            }
        }
    }

    (
        unsubscribed_people,
        unsubscribed_offers,
        events_by_person,
        events_by_offer,
        retakes_by_person,
        retakes_by_offer,
    )
}

fn offer_event_bits_and_retakes(
    offer: &RecordOffer,
    events_by_offer: &HashMap<(&str, bool), u8>,
    events_by_person: &HashMap<(&str, bool), u8>,
    retakes_by_offer: &HashMap<(&str, bool), u32>,
    retakes_by_person: &HashMap<(&str, bool), u32>,
) -> (u8, u32) {
    let synth = offer.is_synthetic;
    let offer_bits = events_by_offer
        .get(&(offer.offer_id.as_str(), synth))
        .copied()
        .unwrap_or(0);
    let person_bits = events_by_person
        .get(&(offer.person_id.as_str(), synth))
        .copied()
        .unwrap_or(0);
    let offer_retakes = retakes_by_offer
        .get(&(offer.offer_id.as_str(), synth))
        .copied()
        .unwrap_or(0);
    let person_retakes = retakes_by_person
        .get(&(offer.person_id.as_str(), synth))
        .copied()
        .unwrap_or(0);
    let retake_count = offer_retakes
        .max(person_retakes)
        .max(u32::from(offer.is_retake_return));

    let mut ev_bits = offer_bits | person_bits;
    if retake_count == 1 {
        ev_bits |= EV_RETAKE;
    } else {
        ev_bits &= !EV_RETAKE;
    }
    (ev_bits, retake_count)
}

fn compute_behavioral_lifts(
    mature_offers: &[(&RecordOffer, bool)],
    events: &[RecordEvent],
) -> [f64; 5] {
    let mut lifts = default_behavioral_lifts();
    if mature_offers.is_empty() || events.is_empty() {
        return lifts;
    }
    let (_, _, events_by_person, events_by_offer, retakes_by_person, retakes_by_offer) =
        index_behavioral_events(events);

    let m_total = mature_offers.len();
    let m_conv = mature_offers.iter().filter(|&&(_, conv)| conv).count();
    let p_base = ((m_conv as f64) + 1.0) / ((m_total as f64) + 2.0);
    let base_logit = logit(p_base);

    let mut sig_n = [0_usize; 5];
    let mut sig_k = [0_usize; 5];
    for &(offer, conv) in mature_offers {
        let (ev_bits, _) = offer_event_bits_and_retakes(
            offer,
            &events_by_offer,
            &events_by_person,
            &retakes_by_offer,
            &retakes_by_person,
        );
        for (idx, &(bit, _, _)) in BEHAVIORAL_SIGNALS.iter().enumerate() {
            if (ev_bits & bit) != 0 {
                if let (Some(n_slot), Some(k_slot)) = (sig_n.get_mut(idx), sig_k.get_mut(idx)) {
                    *n_slot += 1;
                    if conv {
                        *k_slot += 1;
                    }
                }
            }
        }
    }

    for (idx, &(_, _, default_boost)) in BEHAVIORAL_SIGNALS.iter().enumerate() {
        let n_with = sig_n.get(idx).copied().unwrap_or(0);
        if n_with < 5 {
            continue;
        }
        let k_with = sig_k.get(idx).copied().unwrap_or(0);
        let p_with = ((k_with as f64) + 2.0 * p_base) / ((n_with as f64) + 2.0);
        let emp_delta = logit(p_with) - base_logit;
        let n_f = n_with as f64;
        let shrunk = (n_f * emp_delta + BEHAVIORAL_SHRINKAGE_M * default_boost)
            / (n_f + BEHAVIORAL_SHRINKAGE_M);
        if let Some(slot) = lifts.get_mut(idx) {
            *slot = if shrunk.is_finite() {
                shrunk.clamp(0.0, 2.5)
            } else {
                default_boost
            };
        }
    }
    lifts
}

/// Train an auto-calibrated L2-regularized Newton-Raphson Laplace logistic propensity model
/// from the mature `random_holdout` cohort (via `causal-engine`, 5-fold CV lambda grid + 1D Newton
/// temperature scaling).
pub fn train_hot_lead_model(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
) -> HotLeadModel {
    train_hot_lead_model_with_events(now_ms, visits, offers, orders, &[])
}

/// Train a Laplace logistic propensity model with pairwise commercial interaction crosses,
/// holdout-validated auxiliary IPS transfer from mature bandit observations, and empirical
/// behavioral lift shrinkage.
pub fn train_hot_lead_model_with_events(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
) -> HotLeadModel {
    let mut order_ts_by_offer: HashMap<&str, i64> = HashMap::new();
    for ord in orders {
        order_ts_by_offer
            .entry(ord.offer_id.as_str())
            .and_modify(|ts| {
                if ord.ordered_at < *ts {
                    *ts = ord.ordered_at;
                }
            })
            .or_insert(ord.ordered_at);
    }

    let visit_source: HashMap<&str, &str> = visits
        .iter()
        .filter_map(|v| v.utm_source.as_deref().map(|s| (v.visit_id.as_str(), s)))
        .collect();

    let converted_7d = |o: &RecordOffer| -> bool {
        order_ts_by_offer
            .get(o.offer_id.as_str())
            .is_some_and(|&ts| {
                ts >= o.offered_at && ts.saturating_sub(o.offered_at) <= SEVEN_DAYS_MS
            })
    };

    let training: Vec<(&RecordOffer, bool, Option<&str>)> = offers
        .iter()
        .filter(|o| {
            o.arm == "random_holdout" && now_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS
        })
        .map(|o| {
            (
                o,
                converted_7d(o),
                visit_source.get(o.visit_id.as_str()).copied(),
            )
        })
        .collect();

    let n_total = training.len();
    let positives = training.iter().filter(|&&(_, c, _)| c).count();
    if n_total < 30 || positives < 3 || (n_total - positives) < 3 {
        let mut fallback = HotLeadModel::prior_fallback();
        let rate = if n_total == 0 {
            0.14
        } else {
            positives as f64 / n_total as f64
        };
        fallback.calibration = CalibrationMetrics::cold_start(n_total, positives, rate);
        return fallback;
    }

    let base_rate = ((positives as f64) + 2.0) / ((n_total as f64) + 20.0);

    // Deterministic feature dictionary: quiz options (0..40) + discounts (40..43) + pairwise crosses (43..83) + capped ad sources (83..=128).
    let mut quiz_feat_labels: BTreeMap<(usize, &'static str, usize), (usize, String)> =
        BTreeMap::new();
    if let Some(q1) = question_for_step(0, None) {
        for opt in q1.options {
            if let Some(idx) = quiz_feature_index(0, "core", opt.index) {
                quiz_feat_labels.insert((0, "core", opt.index), (idx, opt.short_tag));
            }
        }
    }
    for b in all_branch_keys() {
        let q2 = q2_for_branch(b);
        for opt in q2.options {
            if let Some(idx) = quiz_feature_index(1, b, opt.index) {
                quiz_feat_labels.insert((1, b, opt.index), (idx, opt.short_tag));
            }
        }
    }
    for step in 2..TOTAL_QUIZ_STEPS {
        if let Some(q) = question_for_step(step, None) {
            for opt in q.options {
                if let Some(idx) = quiz_feature_index(step, "core", opt.index) {
                    quiz_feat_labels.insert((step, "core", opt.index), (idx, opt.short_tag));
                }
            }
        }
    }

    let cross_feature_offset = 40 + DISCOUNT_TIERS_CENTS.len();
    let mut next_idx = cross_feature_offset + CROSS_FEATURE_COUNT;

    let bandit_training: Vec<(&RecordOffer, bool, Option<&str>)> = offers
        .iter()
        .filter(|o| {
            o.arm == "bandit"
                && now_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS
                && o.propensity_score.is_finite()
                && o.propensity_score >= 0.05
        })
        .map(|o| {
            (
                o,
                converted_7d(o),
                visit_source.get(o.visit_id.as_str()).copied(),
            )
        })
        .collect();

    let mut src_feat_idx: BTreeMap<String, usize> = BTreeMap::new();
    for &(_, _, src_opt) in training.iter().chain(bandit_training.iter()) {
        if next_idx >= MAX_LAPLACE_FEATURES {
            break;
        }
        if let Some(src) = src_opt {
            let lower = ascii_lowercase_cow(src);
            if !src_feat_idx.contains_key(lower.as_ref()) {
                src_feat_idx.insert(lower.into_owned(), next_idx);
                next_idx += 1;
            }
        }
    }

    let mut tier_seen = [false; DISCOUNT_TIERS_CENTS.len()];
    for &(o, _, _) in &training {
        if let Some(pos) = discount_feature_pos(o.discount_cents) {
            if let Some(slot) = tier_seen.get_mut(pos) {
                *slot = true;
            }
        }
    }
    let active_tiers = tier_seen.into_iter().filter(|&seen| seen).count();
    let has_discount_crosses = active_tiers >= 2;

    let n_features = next_idx;
    let holdout_examples: Vec<SparseExample> = training
        .iter()
        .map(|&(o, conv, src_opt)| SparseExample {
            features: encode_offer_features(
                &o.answers,
                o.discount_cents,
                src_opt,
                &src_feat_idx,
                cross_feature_offset,
                has_discount_crosses,
            ),
            label: conv,
            weight: 1.0,
        })
        .collect();

    let bandit_examples: Vec<SparseExample> = if bandit_training.len() >= 30 {
        bandit_training
            .iter()
            .map(|&(o, conv, src_opt)| {
                let ips_w = 0.5 * ((1.0 / 3.0) / o.propensity_score).clamp(0.25, 3.0);
                SparseExample {
                    features: encode_offer_features(
                        &o.answers,
                        o.discount_cents,
                        src_opt,
                        &src_feat_idx,
                        cross_feature_offset,
                        has_discount_crosses,
                    ),
                    label: conv,
                    weight: ips_w,
                }
            })
            .collect()
    } else {
        Vec::new()
    };

    let (final_laplace, uses_ips_aux) = LaplaceLogisticModel::train_laplace_with_aux_transfer(
        n_features,
        &holdout_examples,
        &bandit_examples,
        60,
    );
    let final_sample_n = if uses_ips_aux {
        holdout_examples.len() + bandit_examples.len()
    } else {
        n_total
    };

    let temperature = final_laplace.safe_temperature();
    let trained = &final_laplace.calibrated.model;
    let calibration = final_laplace.calibrated.calibration.clone();
    let calibrated_intercept = trained.intercept / temperature + final_laplace.safe_bias();

    let mut quiz_weights = BTreeMap::new();
    for ((step, branch, opt_idx), (idx, label)) in quiz_feat_labels {
        let w = trained.weights.get(idx).copied().unwrap_or(0.0) / temperature;
        quiz_weights.insert((step, Cow::Borrowed(branch), opt_idx), (w, label));
    }

    let mut ad_source_weights = BTreeMap::new();
    for (src, &idx) in &src_feat_idx {
        let w = trained.weights.get(idx).copied().unwrap_or(0.0) / temperature;
        let label = friendly_source_label(src.as_str());
        ad_source_weights.insert(src.clone(), (w, label));
    }

    let mut discount_weights = BTreeMap::new();
    for (pos, &d) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
        let w = trained.weights.get(40 + pos).copied().unwrap_or(0.0) / temperature;
        discount_weights.insert(d, w);
    }

    let mut mature_all: Vec<(&RecordOffer, bool)> =
        Vec::with_capacity(training.len() + bandit_training.len());
    for &(o, conv, _) in &training {
        mature_all.push((o, conv));
    }
    for &(o, conv, _) in &bandit_training {
        mature_all.push((o, conv));
    }
    let behavioral_lifts = compute_behavioral_lifts(&mature_all, events);

    let unsub_k = offers.iter().filter(|o| o.unsubscribed).count();
    let unsub_rate = (((unsub_k as f64) + 1.0) / ((offers.len() as f64) + 20.0)).clamp(0.0, 1.0);

    let total_calls = orders.iter().filter(|o| o.advisor_call_booked).count();
    let total_sys = orders
        .iter()
        .filter(|o| o.advisor_call_booked && o.system_ordered)
        .count();
    let (advisor_call_rate, system_upgrade_rate_given_call) = if total_calls > 0 {
        let p_call = (((total_calls as f64) + DOWNSTREAM_SHRINKAGE_M * PRIOR_ADVISOR_CALL_RATE)
            / ((orders.len() as f64) + DOWNSTREAM_SHRINKAGE_M))
            .clamp(0.0, 1.0);
        let p_sys = (((total_sys as f64)
            + DOWNSTREAM_SHRINKAGE_M * PRIOR_SYSTEM_UPGRADE_RATE_GIVEN_CALL)
            / ((total_calls as f64) + DOWNSTREAM_SHRINKAGE_M))
            .clamp(0.0, 1.0);
        (p_call, p_sys)
    } else {
        (
            PRIOR_ADVISOR_CALL_RATE,
            PRIOR_SYSTEM_UPGRADE_RATE_GIVEN_CALL,
        )
    };

    let mut advisor_rate_by_source = BTreeMap::new();
    let mut system_rate_by_source = BTreeMap::new();
    if total_calls > 0 {
        let mut src_orders: BTreeMap<Cow<'_, str>, (usize, usize, usize)> = BTreeMap::new();
        for ord in orders {
            if let Some(&src) = visit_source.get(ord.visit_id.as_str()) {
                let entry = src_orders
                    .entry(ascii_lowercase_cow(src))
                    .or_insert((0, 0, 0));
                entry.0 += 1;
                if ord.advisor_call_booked {
                    entry.1 += 1;
                    if ord.system_ordered {
                        entry.2 += 1;
                    }
                }
            }
        }
        for (src, (n_ord, n_call, n_sys)) in src_orders {
            let p_call = ((n_call as f64) + DOWNSTREAM_SHRINKAGE_M * advisor_call_rate)
                / ((n_ord as f64) + DOWNSTREAM_SHRINKAGE_M);
            let p_sys = ((n_sys as f64) + DOWNSTREAM_SHRINKAGE_M * system_upgrade_rate_given_call)
                / ((n_call as f64) + DOWNSTREAM_SHRINKAGE_M);
            let src_owned = src.into_owned();
            advisor_rate_by_source.insert(src_owned.clone(), p_call.clamp(0.0, 1.0));
            system_rate_by_source.insert(src_owned, p_sys.clamp(0.0, 1.0));
        }
    }

    HotLeadModel {
        trained_sample_n: final_sample_n,
        base_rate,
        calibrated_intercept,
        calibration,
        quiz_weights,
        ad_source_weights,
        discount_weights,
        advisor_call_rate,
        system_upgrade_rate_given_call,
        advisor_rate_by_source,
        system_rate_by_source,
        unsub_rate,
        laplace_model: Some(final_laplace),
        cross_feature_offset,
        has_discount_crosses,
        uses_ips_aux,
        n_features,
        behavioral_lifts,
        src_feat_idx,
    }
}

/// Score and rank today's unpurchased, non-unsubscribed leads using the calibrated
/// Laplace log-odds model plus live behavioral event boosts.
/// All joins are scoped by `is_synthetic` so real and synthetic records never mix.
pub fn score_hot_leads(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    model: &HotLeadModel,
) -> Vec<HotLeadRow> {
    score_hot_leads_with_meta(now_ms, visits, offers, orders, events, model).0
}

struct ScoredLeadCandidate {
    row: HotLeadRow,
    segment_key: &'static str,
    risk_adjusted_ev_cents: f64,
}

/// Score and rank today's unpurchased, non-unsubscribed leads, returning both ranked `HotLeadRow`s
/// and aligned `LeadUncertaintyMeta` entries (Laplace credible intervals, freshness multipliers, and risk-adjusted EVs).
pub fn score_hot_leads_with_meta(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    model: &HotLeadModel,
) -> (Vec<HotLeadRow>, Vec<LeadUncertaintyMeta>) {
    let purchased_offers: HashSet<(&str, bool)> = orders
        .iter()
        .map(|o| (o.offer_id.as_str(), o.is_synthetic))
        .collect();
    let purchased_people: HashSet<(&str, bool)> = orders
        .iter()
        .map(|o| (o.person_id.as_str(), o.is_synthetic))
        .collect();

    let (
        unsubscribed_people,
        unsubscribed_offers,
        events_by_person,
        events_by_offer,
        retakes_by_person,
        retakes_by_offer,
    ) = index_behavioral_events(events);

    let visit_source: HashMap<(&str, bool), &str> = visits
        .iter()
        .filter_map(|v| {
            v.utm_source
                .as_deref()
                .map(|s| ((v.visit_id.as_str(), v.is_synthetic), s))
        })
        .collect();

    // Keep latest eligible offer per (person_id, is_synthetic) from TODAY (last 24 hours)
    let mut latest_today_by_person: HashMap<(&str, bool), &RecordOffer> = HashMap::new();
    for offer in offers {
        if offer.offered_at > now_ms || now_ms.saturating_sub(offer.offered_at) > ONE_DAY_MS {
            continue;
        }
        let synth = offer.is_synthetic;
        if offer.unsubscribed
            || offer.reminder_status == "unsubscribed"
            || unsubscribed_people.contains(&(offer.person_id.as_str(), synth))
            || unsubscribed_offers.contains(&(offer.offer_id.as_str(), synth))
        {
            continue;
        }
        if purchased_offers.contains(&(offer.offer_id.as_str(), synth))
            || purchased_people.contains(&(offer.person_id.as_str(), synth))
        {
            continue;
        }
        latest_today_by_person
            .entry((offer.person_id.as_str(), synth))
            .and_modify(|existing| {
                if offer.offered_at > existing.offered_at {
                    *existing = offer;
                }
            })
            .or_insert(offer);
    }

    let mut scored_leads = Vec::with_capacity(latest_today_by_person.len());

    for offer in latest_today_by_person.into_values() {
        let synth = offer.is_synthetic;
        let mut base_logit = model.calibrated_intercept;
        let mut contributors: Vec<(Cow<'_, str>, f64)> = Vec::with_capacity(14);

        // 1. Quiz feature log-odds
        let q1_branch = offer
            .answers
            .get(&0)
            .copied()
            .map_or("heat_trap", branch_key_for_q1);
        for (&step, &ans) in &offer.answers {
            let branch = if step == 1 { q1_branch } else { "core" };
            if let Some((w, label)) = model.quiz_weights.get(&(step, Cow::Borrowed(branch), ans)) {
                base_logit += *w;
                contributors.push((Cow::Borrowed(label.as_str()), *w));
            }
        }

        // 2. Ad source log-odds (case-normalized, scope-isolated)
        let src_cow = visit_source
            .get(&(offer.visit_id.as_str(), synth))
            .copied()
            .map(ascii_lowercase_cow);
        let src_opt = src_cow.as_deref();
        if let Some(src) = src_opt {
            if let Some((w, label)) = model.ad_source_weights.get(src) {
                base_logit += *w;
                contributors.push((Cow::Borrowed(label.as_str()), *w));
            }
        }

        // 3. Assigned discount tier log-odds
        if let Some(&dw) = model.discount_weights.get(&offer.discount_cents) {
            base_logit += dw;
            if dw.abs() >= 0.08 {
                let d_dollars = offer.discount_cents / 100;
                contributors.push((Cow::Owned(format!("${d_dollars} off offer tier")), dw));
            }
        }

        // 4. Live behavioral boosts (scope-isolated)
        let (ev_bits, retake_count) = offer_event_bits_and_retakes(
            offer,
            &events_by_offer,
            &events_by_person,
            &retakes_by_offer,
            &retakes_by_person,
        );

        let mut behav_delta = 0.0_f64;
        for (idx, (bit, label, default_boost)) in BEHAVIORAL_SIGNALS.iter().enumerate() {
            if (ev_bits & bit) != 0 {
                let boost = model
                    .behavioral_lifts
                    .get(idx)
                    .copied()
                    .unwrap_or(*default_boost);
                behav_delta += boost;
                contributors.push((Cow::Borrowed(*label), boost));
            }
        }

        let (
            total_logit,
            mackay_denom,
            buy_probability,
            buy_prob_ci_low,
            buy_prob_ci_high,
            uncertainty_pp,
            prob_std,
        ) = if let Some(ref laplace) = model.laplace_model {
            let feats = encode_offer_features(
                &offer.answers,
                offer.discount_cents,
                src_opt,
                &model.src_feat_idx,
                model.cross_feature_offset,
                model.has_discount_crosses,
            );
            let interval = laplace.predict_with_interval(&feats);
            let logit_mean = if interval.logit_mean.is_finite() {
                interval.logit_mean
            } else {
                base_logit
            };
            let logit_std = if interval.logit_std.is_finite() && interval.logit_std >= 0.0 {
                interval.logit_std
            } else {
                0.0
            };
            let total_z = logit_mean + behav_delta;
            let logit_var = logit_std * logit_std;
            let denom = (1.0 + std::f64::consts::FRAC_PI_8 * logit_var).sqrt();
            let buy_p = sigmoid(total_z / denom).clamp(0.01, 0.99);
            let raw_low = sigmoid(total_z - Z95 * logit_std);
            let raw_high = sigmoid(total_z + Z95 * logit_std);
            let ci_low = raw_low.min(buy_p).clamp(0.0, 1.0);
            let ci_high = raw_high.max(buy_p).clamp(0.0, 1.0);
            let unc_pp = ((ci_high - ci_low) * 50.0).max(0.0);
            let p_std = ((ci_high - ci_low) / (2.0 * Z95)).max(0.0);
            (total_z, denom, buy_p, ci_low, ci_high, unc_pp, p_std)
        } else {
            let total_z = base_logit + behav_delta;
            let buy_p = sigmoid(total_z).clamp(0.01, 0.99);
            let unc_pp = FALLBACK_UNCERTAINTY_PP;
            let half = unc_pp / 100.0;
            let ci_low = (buy_p - half).clamp(0.0, buy_p);
            let ci_high = (buy_p + half).clamp(buy_p, 1.0);
            let p_std = half / Z95;
            (total_z, 1.0, buy_p, ci_low, ci_high, unc_pp, p_std)
        };

        let p_call_given_order = src_opt
            .and_then(|s| model.advisor_rate_by_source.get(s).copied())
            .unwrap_or(model.advisor_call_rate)
            .clamp(0.0, 1.0);
        let p_sys_given_call = src_opt
            .and_then(|s| model.system_rate_by_source.get(s).copied())
            .unwrap_or(model.system_upgrade_rate_given_call)
            .clamp(0.0, 1.0);
        let p_advisor = buy_probability * p_call_given_order;
        let p_unsub = if !offer.reminder_opt_in {
            0.0
        } else if (ev_bits & (EV_CLICKED | EV_CHECKOUT)) != 0 {
            (model.unsub_rate * 0.5).clamp(0.0, 1.0)
        } else {
            model.unsub_rate.clamp(0.0, 1.0)
        };
        let p_partner_share = if (ev_bits & EV_PARTNER_SHARE) != 0 {
            0.35
        } else if let Some(q3) = offer.answers.get(&2).copied() {
            match q3 {
                1 => (0.18 * buy_probability).clamp(0.0, 1.0),
                2 => (0.12 * buy_probability).clamp(0.0, 1.0),
                _ => 0.0,
            }
        } else {
            0.0
        };
        let p_email_engage = if (ev_bits & EV_CLICKED) != 0 {
            1.0
        } else if (ev_bits & EV_OPENED) != 0 {
            0.5
        } else {
            0.0
        };
        let p_fatigue_drop = if retake_count >= 2 {
            (f64::from(retake_count - 1) * 0.15).clamp(0.0, 0.75)
        } else {
            0.0
        };
        let diversity_floor = if retake_count == 0 {
            1.0
        } else {
            RETAKE_DIVERSITY_FLOOR
        };

        let action_probs = ActionProbs {
            p_purchase: buy_probability,
            p_advisor_book: p_advisor,
            p_partner_share,
            p_email_engage,
            p_unsubscribe: p_unsub,
            p_fatigue_drop,
        };
        let net_test_margin_cents = offer
            .final_price_cents
            .saturating_sub(ESTIMATED_COGS_CENTS)
            .max(0) as f64;
        let margin_scorer = HeavyRankerScorer::new(ActionWeights {
            w_purchase: net_test_margin_cents,
            w_advisor_book: 0.0,
            w_partner_share: 0.0,
            w_email_engage: 0.0,
            w_unsubscribe: UNSUB_PENALTY_CENTS,
            w_fatigue_drop: FATIGUE_DROP_PENALTY_CENTS,
            diversity_floor,
            diversity_decay: RETAKE_DIVERSITY_DECAY,
        });
        let expected_test_margin_cents = margin_scorer
            .score(&action_probs, retake_count)
            .final_score
            .max(0.0);

        let system_margin_cents = (SYSTEM_PRICE_CENTS as f64) * SYSTEM_MARGIN_RATE;
        let advisor_upgrade_value_cents =
            ADVISOR_CALL_VALUE_CENTS + p_sys_given_call * system_margin_cents;
        let ltv_scorer = HeavyRankerScorer::new(ActionWeights {
            w_purchase: net_test_margin_cents,
            w_advisor_book: advisor_upgrade_value_cents,
            w_partner_share: PARTNER_REFERRAL_BONUS_CENTS,
            w_email_engage: EMAIL_ENGAGE_VALUE_CENTS,
            w_unsubscribe: UNSUB_PENALTY_CENTS,
            w_fatigue_drop: FATIGUE_DROP_PENALTY_CENTS,
            diversity_floor,
            diversity_decay: RETAKE_DIVERSITY_DECAY,
        });

        let age_hours = (now_ms.saturating_sub(offer.offered_at) as f64 / 3_600_000.0).max(0.0);
        let freshness = freshness_multiplier(age_hours, FRESHNESS_HALF_LIFE_HOURS, FRESHNESS_FLOOR);
        let context_score = ltv_scorer.score_with_context(
            &action_probs,
            retake_count,
            age_hours,
            FRESHNESS_HALF_LIFE_HOURS,
            prob_std,
            RISK_AVERSION,
        );
        let expected_ltv_cents = context_score.base.final_score.max(0.0);
        let risk_adjusted_ev_cents = context_score.risk_adjusted_score.max(0.0);

        let mut ranked_chips: Vec<(Cow<'_, str>, f64)> = contributors
            .into_iter()
            .map(|(label, w)| {
                let p_without = sigmoid((total_logit - w) / mackay_denom).clamp(0.01, 0.99);
                let delta_pp = (buy_probability - p_without) * 100.0;
                (label, delta_pp)
            })
            .filter(|(_, delta_pp)| *delta_pp >= 1.0)
            .collect();

        stable_sort(&mut ranked_chips, &|a, b| b.1.total_cmp(&a.1));
        ranked_chips.truncate(4);

        let chips: Vec<LeadReasonChip> = ranked_chips
            .into_iter()
            .map(|(label, delta_pp)| LeadReasonChip {
                label: label.into_owned(),
                delta_pp,
            })
            .collect();

        scored_leads.push(ScoredLeadCandidate {
            row: HotLeadRow {
                person_id: offer.person_id.clone(),
                email: offer.email.clone(),
                offer_code: offer.offer_code.clone(),
                arm: offer.arm.clone(),
                source: src_cow.map_or_else(|| "direct".to_string(), Cow::into_owned),
                reminder_opt_in: offer.reminder_opt_in,
                discount_cents: offer.discount_cents,
                buy_probability,
                expected_test_margin_cents,
                expected_ltv_cents,
                reasons: chips,
                offered_at: offer.offered_at,
                reminder_status: offer.reminder_status.clone(),
                is_synthetic: offer.is_synthetic,
                buy_prob_ci_low,
                buy_prob_ci_high,
                uncertainty_pp,
                freshness_multiplier: freshness,
                risk_adjusted_ev_cents,
            },
            segment_key: offer.segment_key.as_str(),
            risk_adjusted_ev_cents,
        });
    }

    // Rank highest buy probability first, breaking ties by risk-adjusted EV, net multi-action LTV,
    // then recency, and apply X-Algorithm `HeavyRankerScorer::rerank_multi_axis` across
    // `(utm_source, segment_key)` within equal-`buy_probability` runs so neither a single channel
    // nor a single buyer archetype monopolizes the queue without breaking monotonicity.
    stable_sort(&mut scored_leads, &|a, b| {
        b.row
            .buy_probability
            .total_cmp(&a.row.buy_probability)
            .then_with(|| {
                b.risk_adjusted_ev_cents
                    .total_cmp(&a.risk_adjusted_ev_cents)
            })
            .then_with(|| {
                b.row
                    .expected_ltv_cents
                    .total_cmp(&a.row.expected_ltv_cents)
            })
            .then_with(|| b.row.offered_at.cmp(&a.row.offered_at))
    });

    let group_scorer = source_diversity_scorer();
    let mut slots: Vec<Option<ScoredLeadCandidate>> = scored_leads.into_iter().map(Some).collect();
    let mut reranked: Vec<HotLeadRow> = Vec::with_capacity(slots.len());
    let mut idx = 0_usize;
    while idx < slots.len() {
        let mut end = idx + 1;
        while let (Some(Some(head)), Some(Some(next))) = (slots.get(idx), slots.get(end)) {
            let p_head = head.row.buy_probability;
            let p_next = next.row.buy_probability;
            if p_head.total_cmp(&p_next).is_eq() {
                end += 1;
            } else {
                break;
            }
        }
        if end - idx == 1 {
            if let Some(cand) = slots.get_mut(idx).and_then(Option::take) {
                reranked.push(cand.row);
            }
        } else {
            let order = {
                let mut items: Vec<(usize, f64, &str, &str)> = Vec::with_capacity(end - idx);
                if let Some(run) = slots.get(idx..end) {
                    for (offset, slot) in run.iter().enumerate() {
                        if let Some(cand) = slot {
                            items.push((
                                offset,
                                cand.risk_adjusted_ev_cents,
                                cand.row.source.as_str(),
                                cand.segment_key,
                            ));
                        }
                    }
                }
                group_scorer.rerank_multi_axis(
                    &items,
                    SEGMENT_DIVERSITY_DECAY,
                    SEGMENT_DIVERSITY_FLOOR,
                )
            };
            for pos in order {
                if let Some(cand) = slots.get_mut(idx + pos).and_then(Option::take) {
                    reranked.push(cand.row);
                }
            }
        }
        idx = end;
    }

    let meta: Vec<LeadUncertaintyMeta> = reranked
        .iter()
        .map(|row| LeadUncertaintyMeta {
            buy_prob_ci_low: row.buy_prob_ci_low,
            buy_prob_ci_high: row.buy_prob_ci_high,
            uncertainty_pp: row.uncertainty_pp,
            freshness_multiplier: row.freshness_multiplier,
            risk_adjusted_ev_cents: row.risk_adjusted_ev_cents,
        })
        .collect();

    (reranked, meta)
}

/// Re-ranks scored leads directly by net multi-action `expected_ltv_cents` with X-Algorithm
/// `HeavyRankerScorer::rerank_by_group` diversity decay across `utm_source`.
pub fn rerank_hot_leads_by_source(leads: &[HotLeadRow]) -> Vec<HotLeadRow> {
    if leads.len() <= 1 {
        return leads.to_vec();
    }
    let scorer = source_diversity_scorer();
    let mut indexed: Vec<(usize, &HotLeadRow)> = leads.iter().enumerate().collect();
    stable_sort(&mut indexed, &|(_, a), (_, b)| {
        b.expected_ltv_cents
            .total_cmp(&a.expected_ltv_cents)
            .then_with(|| b.buy_probability.total_cmp(&a.buy_probability))
            .then_with(|| b.offered_at.cmp(&a.offered_at))
    });
    let items: Vec<(usize, f64, &str)> = indexed
        .iter()
        .enumerate()
        .map(|(pos, (_, lead))| (pos, lead.expected_ltv_cents, lead.source.as_str()))
        .collect();
    let order = scorer.rerank_by_group(&items);
    let mut out = Vec::with_capacity(leads.len());
    for pos in order {
        if let Some(&(_, lead)) = indexed.get(pos) {
            out.push(lead.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bandit::SegmentKey;

    const TEST_NOW_MS: i64 = 1_767_000_000_000;

    fn mk_test_offer(
        id: &str,
        person_id: &str,
        discount_cents: i64,
        reminder_opt_in: bool,
        is_retake_return: bool,
    ) -> RecordOffer {
        RecordOffer {
            offer_id: id.into(),
            attempt_id: format!("att-{id}"),
            visit_id: format!("vis-{id}"),
            person_id: person_id.into(),
            email: format!("{person_id}@example.com"),
            offer_code: format!("CODE-{id}"),
            arm: "random_holdout".into(),
            discount_cents,
            list_price_cents: 2500,
            final_price_cents: 2500 - discount_cents,
            propensity_score: 1.0 / 3.0,
            policy_version: "v1".into(),
            segment_key: SegmentKey::ModerateIntentInvested,
            answers: BTreeMap::new(),
            offered_at: TEST_NOW_MS - 3_600_000,
            reminder_opt_in,
            unsubscribed: false,
            reminder_status: if reminder_opt_in {
                "opted_in".into()
            } else {
                "none".into()
            },
            is_exploration: false,
            is_retake_return,
            is_synthetic: false,
        }
    }

    fn mk_test_visit(offer_id: &str, utm_source: &str) -> RecordVisit {
        RecordVisit {
            visit_id: format!("vis-{offer_id}"),
            visitor_id: format!("v-{offer_id}"),
            started_at: TEST_NOW_MS - 4_000_000,
            utm_source: Some(utm_source.into()),
            utm_medium: None,
            utm_campaign: None,
            utm_content: None,
            ad_id: None,
            referrer: None,
            is_synthetic: false,
        }
    }

    fn mk_test_event(id: &str, person_id: &str, offer_id: &str, event_type: &str) -> RecordEvent {
        RecordEvent {
            event_id: id.into(),
            person_id: Some(person_id.into()),
            visit_id: Some(format!("vis-{offer_id}")),
            offer_id: Some(offer_id.into()),
            event_type: event_type.into(),
            occurred_at: TEST_NOW_MS - 1_800_000,
            is_synthetic: false,
        }
    }

    #[test]
    fn heavy_ranker_attenuates_repeated_retakes_and_adds_partner_share_bonus() {
        let model = HotLeadModel::prior_fallback();
        let offers = [
            mk_test_offer("o-base", "p-base", 600, true, false),
            mk_test_offer("o-share", "p-share", 600, true, false),
            mk_test_offer("o-open", "p-open", 600, true, false),
            mk_test_offer("o-ret1", "p-ret1", 600, true, true),
            mk_test_offer("o-ret3", "p-ret3", 600, true, true),
        ];
        let events = [
            mk_test_event("ev-s1", "p-share", "o-share", "partner_link_shared"),
            mk_test_event("ev-o1", "p-open", "o-open", "email_opened"),
            mk_test_event("ev-r1", "p-ret1", "o-ret1", "retake_detected"),
            mk_test_event("ev-r3a", "p-ret3", "o-ret3", "retake_detected"),
            mk_test_event("ev-r3b", "p-ret3", "o-ret3", "retake_detected"),
            mk_test_event("ev-r3c", "p-ret3", "o-ret3", "retake_detected"),
        ];

        let leads = score_hot_leads(TEST_NOW_MS, &[], &offers, &[], &events, &model);
        assert_eq!(leads.len(), 5);

        let base = leads.iter().find(|l| l.person_id == "p-base");
        let shared = leads.iter().find(|l| l.person_id == "p-share");
        let opened = leads.iter().find(|l| l.person_id == "p-open");
        let ret1 = leads.iter().find(|l| l.person_id == "p-ret1");
        let ret3 = leads.iter().find(|l| l.person_id == "p-ret3");

        assert!(base.is_some() && shared.is_some());
        if let (Some(base), Some(shared)) = (base, shared) {
            assert!((base.buy_probability - shared.buy_probability).abs() < 1e-12);
            assert!(
                (base.expected_test_margin_cents - shared.expected_test_margin_cents).abs() < 1e-9
            );
            let bonus = 0.35 * PARTNER_REFERRAL_BONUS_CENTS;
            assert!((shared.expected_ltv_cents - base.expected_ltv_cents - bonus).abs() < 1e-9);
        }

        assert!(opened.is_some());
        if let Some(opened) = opened {
            let net_margin_cents = (1900 - ESTIMATED_COGS_CENTS) as f64;
            let system_margin_cents = (SYSTEM_PRICE_CENTS as f64) * SYSTEM_MARGIN_RATE;
            let p_adv = opened.buy_probability * model.advisor_call_rate;
            let adv_val = ADVISOR_CALL_VALUE_CENTS
                + model.system_upgrade_rate_given_call * system_margin_cents;
            let expected_open_ltv = opened.buy_probability * net_margin_cents
                + p_adv * adv_val
                + 0.5 * EMAIL_ENGAGE_VALUE_CENTS
                - model.unsub_rate * UNSUB_PENALTY_CENTS;
            assert!((opened.expected_ltv_cents - expected_open_ltv).abs() < 1e-9);
        }

        assert!(base.is_some() && ret1.is_some() && ret3.is_some());
        if let (Some(base), Some(ret1), Some(ret3)) = (base, ret1, ret3) {
            // Single retake gets the +0.45 EV_RETAKE boost; repeated retakes (>= 2) drop it.
            assert!(ret1.buy_probability > base.buy_probability);
            assert!((ret3.buy_probability - base.buy_probability).abs() < 1e-12);
            assert!(ret3.expected_test_margin_cents < base.expected_test_margin_cents);
            assert!(ret3.expected_ltv_cents < base.expected_ltv_cents);
            assert!(ret3.expected_ltv_cents < ret1.expected_ltv_cents);

            let ref_scorer = HeavyRankerScorer::new(ActionWeights {
                w_purchase: 1.0,
                w_advisor_book: 0.0,
                w_partner_share: 0.0,
                w_email_engage: 0.0,
                w_unsubscribe: 0.0,
                w_fatigue_drop: 0.0,
                diversity_floor: RETAKE_DIVERSITY_FLOOR,
                diversity_decay: RETAKE_DIVERSITY_DECAY,
            });
            let fatigue_penalty = 0.30 * FATIGUE_DROP_PENALTY_CENTS;
            let expected_ret3_ltv =
                (base.expected_ltv_cents - fatigue_penalty) * ref_scorer.diversity_multiplier(3);
            assert!((ret3.expected_ltv_cents - expected_ret3_ltv).abs() < 1e-9);
        }
    }

    #[test]
    fn heavy_ranker_reranks_by_source_and_prioritizes_higher_ltv_over_fatigued_or_unsub_risk() {
        let model = HotLeadModel::prior_fallback();

        // 1. Live `score_hot_leads` interleaves `utm_source` via `rerank_by_group` and pushes
        // fatigued/unsub-risk leads behind fresher, higher-LTV leads with equal buy probability.
        let visits = [
            mk_test_visit("o-top", "instagram"),
            mk_test_visit("o-ig2", "instagram"),
            mk_test_visit("o-ref", "referral"),
            mk_test_visit("o-fat", "referral"),
        ];
        let offers = [
            mk_test_offer("o-top", "p-top", 600, false, false),
            mk_test_offer("o-ig2", "p-ig2", 600, false, false),
            mk_test_offer("o-ref", "p-ref", 600, true, false),
            mk_test_offer("o-fat", "p-fat", 600, true, true),
        ];
        let events = [
            mk_test_event("ev-share", "p-top", "o-top", "partner_link_shared"),
            mk_test_event("ev-f1", "p-fat", "o-fat", "retake_detected"),
            mk_test_event("ev-f2", "p-fat", "o-fat", "retake_detected"),
        ];
        let leads = score_hot_leads(TEST_NOW_MS, &visits, &offers, &[], &events, &model);
        let ids: Vec<&str> = leads.iter().map(|l| l.person_id.as_str()).collect();
        assert_eq!(ids, vec!["p-top", "p-ref", "p-ig2", "p-fat"]);

        // 2. Full-list `rerank_hot_leads_by_source` moves a higher-LTV clean lead strictly ahead
        // of a higher-`buy_probability` fatigued + unsub-risk lead.
        let cross_visits = [
            mk_test_visit("o-clean", "referral"),
            mk_test_visit("o-tired", "instagram"),
        ];
        let cross_offers = [
            mk_test_offer("o-clean", "p-clean", 300, false, false),
            mk_test_offer("o-tired", "p-tired", 600, true, true),
        ];
        let cross_events = [
            mk_test_event("ev-cs", "p-clean", "o-clean", "partner_link_shared"),
            mk_test_event("ev-t1", "p-tired", "o-tired", "retake_detected"),
            mk_test_event("ev-t2", "p-tired", "o-tired", "retake_detected"),
            mk_test_event("ev-t3", "p-tired", "o-tired", "retake_detected"),
        ];
        let scored = score_hot_leads(
            TEST_NOW_MS,
            &cross_visits,
            &cross_offers,
            &[],
            &cross_events,
            &model,
        );
        let reranked = rerank_hot_leads_by_source(&scored);
        let reranked_ids: Vec<&str> = reranked.iter().map(|l| l.person_id.as_str()).collect();
        assert_eq!(reranked_ids, vec!["p-clean", "p-tired"]);
        if let (Some(first), Some(second)) = (reranked.first(), reranked.get(1)) {
            assert!(first.buy_probability < second.buy_probability);
            assert!(first.expected_ltv_cents > second.expected_ltv_cents);
        }
    }

    #[test]
    fn train_hot_lead_model_applies_auto_calibrated_temperature_scaling() {
        let mature_ts = TEST_NOW_MS - SEVEN_DAYS_MS - 3_600_000;
        let mut visits = Vec::with_capacity(60);
        let mut offers = Vec::with_capacity(60);
        let mut orders = Vec::new();

        for i in 0..60_usize {
            let id = format!("cal-{i}");
            let pid = format!("p-cal-{i}");
            let is_high_intent = i % 2 == 0;
            let src = if is_high_intent { "google" } else { "tiktok" };
            visits.push(mk_test_visit(&id, src));

            let mut offer = mk_test_offer(&id, &pid, 600, true, false);
            offer.offered_at = mature_ts;
            offer.answers.insert(0, 0);
            offer.answers.insert(6, if is_high_intent { 0 } else { 3 });
            offers.push(offer);

            let converted = if is_high_intent {
                i % 10 != 0
            } else {
                i % 20 == 1
            };
            if converted {
                orders.push(RecordOrder {
                    order_id: format!("ord-{id}"),
                    offer_id: id.clone(),
                    person_id: pid,
                    visit_id: format!("vis-{id}"),
                    offer_code: format!("CODE-{id}"),
                    list_price_cents: 2500,
                    discount_cents: 600,
                    net_paid_cents: 1900,
                    cogs_cents: ESTIMATED_COGS_CENTS,
                    ordered_at: mature_ts + 1_800_000,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }

        let model = train_hot_lead_model(TEST_NOW_MS, &visits, &offers, &orders);
        assert_eq!(model.trained_sample_n, 60);
        assert_eq!(model.calibration.method, "l2_logistic_cv5_temp");
        assert!(model.calibrated_intercept.is_finite());
        assert!(model.calibration.roc_auc > 0.75);
        assert!(model.calibration.brier_score.is_finite() && model.calibration.ece.is_finite());

        let mut high_ans = BTreeMap::new();
        high_ans.insert(0, 0);
        high_ans.insert(6, 0);
        let mut low_ans = BTreeMap::new();
        low_ans.insert(0, 0);
        low_ans.insert(6, 3);
        let p_high = model.quiz_only_propensity(&high_ans);
        let p_low = model.quiz_only_propensity(&low_ans);
        assert!(p_high.is_finite() && p_low.is_finite() && p_high > p_low + 0.30);
    }

    #[test]
    fn laplace_features_stay_within_128_and_intervals_bound_probabilities() {
        let mature_ts = TEST_NOW_MS - SEVEN_DAYS_MS - 3_600_000;
        let mut visits = Vec::with_capacity(64);
        let mut offers = Vec::with_capacity(64);
        let mut orders = Vec::new();

        // Inject >50 distinct UTM sources to ensure dynamic source cap keeps n_features <= 128.
        for i in 0..64_usize {
            let id = format!("cap-{i}");
            let pid = format!("p-cap-{i}");
            let src = format!("partner_src_{i}");
            visits.push(mk_test_visit(&id, &src));

            let mut offer = mk_test_offer(&id, &pid, 600, true, false);
            offer.offered_at = mature_ts;
            offer.answers.insert(0, i % 4);
            offer.answers.insert(5, if i % 2 == 0 { 3 } else { 0 });
            offer.answers.insert(6, if i % 2 == 0 { 0 } else { 3 });
            offers.push(offer);

            if (i % 2 == 0 && i % 8 != 0) || (i % 16 == 1) {
                orders.push(RecordOrder {
                    order_id: format!("ord-{id}"),
                    offer_id: id.clone(),
                    person_id: pid,
                    visit_id: format!("vis-{id}"),
                    offer_code: format!("CODE-{id}"),
                    list_price_cents: 2500,
                    discount_cents: 600,
                    net_paid_cents: 1900,
                    cogs_cents: ESTIMATED_COGS_CENTS,
                    ordered_at: mature_ts + 1_800_000,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }

        // Add today's leads for Laplace interval scoring.
        let mut lead_hi = mk_test_offer("live-hi", "p-live-hi", 600, true, false);
        lead_hi.answers.insert(0, 0);
        lead_hi.answers.insert(5, 3);
        lead_hi.answers.insert(6, 0);
        let mut lead_lo = mk_test_offer("live-lo", "p-live-lo", 600, true, false);
        lead_lo.answers.insert(0, 1);
        lead_lo.answers.insert(5, 0);
        lead_lo.answers.insert(6, 3);
        offers.push(lead_hi);
        offers.push(lead_lo);
        visits.push(mk_test_visit("live-hi", "partner_src_0"));
        visits.push(mk_test_visit("live-lo", "unseen_src"));

        let model = train_hot_lead_model_with_events(TEST_NOW_MS, &visits, &offers, &orders, &[]);
        assert!(model.n_features <= MAX_LAPLACE_FEATURES);
        assert!(model.laplace_model.is_some());
        if let Some(ref lap) = model.laplace_model {
            assert!(!lap.is_diagonal);
        }

        let (leads, meta) =
            score_hot_leads_with_meta(TEST_NOW_MS, &visits, &offers, &orders, &[], &model);
        assert_eq!(leads.len(), 2);
        assert_eq!(meta.len(), 2);
        assert!(leads.iter().any(|l| l.person_id == "p-live-hi"));
        assert!(leads.iter().any(|l| l.person_id == "p-live-lo"));
        for (lead, m) in leads.iter().zip(meta.iter()) {
            assert!(m.buy_prob_ci_low.is_finite() && m.buy_prob_ci_high.is_finite());
            assert!(m.buy_prob_ci_low <= lead.buy_probability);
            assert!(lead.buy_probability <= m.buy_prob_ci_high);
            assert!(m.uncertainty_pp.is_finite() && m.uncertainty_pp > 0.0);
            assert!(m.freshness_multiplier > 0.55 && m.freshness_multiplier <= 1.0);
            assert!(m.risk_adjusted_ev_cents.is_finite() && m.risk_adjusted_ev_cents >= 0.0);
        }
    }

    #[test]
    fn freshness_decay_and_multi_axis_diversity_order_hot_leads() {
        let model = HotLeadModel::prior_fallback();

        // 1. Newer lead beats older identical lead via freshness decay & risk-adjusted EV.
        let mut fresh = mk_test_offer("o-new", "p-new", 600, false, false);
        fresh.offered_at = TEST_NOW_MS - 3_600_000; // 1h old
        let mut stale = mk_test_offer("o-old", "p-old", 600, false, false);
        stale.offered_at = TEST_NOW_MS - 20 * 3_600_000; // 20h old

        let (fresh_leads, fresh_meta) =
            score_hot_leads_with_meta(TEST_NOW_MS, &[], &[stale, fresh], &[], &[], &model);
        let fresh_ids: Vec<&str> = fresh_leads.iter().map(|l| l.person_id.as_str()).collect();
        assert_eq!(fresh_ids, vec!["p-new", "p-old"]);
        assert_eq!(fresh_meta.len(), 2);
        if let (Some(m_new), Some(m_old)) = (fresh_meta.first(), fresh_meta.get(1)) {
            assert!((m_new.uncertainty_pp - FALLBACK_UNCERTAINTY_PP).abs() < 1e-12);
            assert!(m_new.freshness_multiplier > m_old.freshness_multiplier);
            assert!(m_new.risk_adjusted_ev_cents > m_old.risk_adjusted_ev_cents);
        }

        // 2. Multi-axis diversity prevents a single segment from monopolizing the same channel.
        let visits = [
            mk_test_visit("o-s1a", "instagram"),
            mk_test_visit("o-s1b", "instagram"),
            mk_test_visit("o-s2", "instagram"),
        ];
        let mut o_s1a = mk_test_offer("o-s1a", "p-s1a", 600, false, false);
        o_s1a.segment_key = SegmentKey::PriceSensitiveReady;
        let mut o_s1b = mk_test_offer("o-s1b", "p-s1b", 600, false, false);
        o_s1b.segment_key = SegmentKey::PriceSensitiveReady;
        let mut o_s2 = mk_test_offer("o-s2", "p-s2", 600, true, false);
        o_s2.segment_key = SegmentKey::SkepticalComparing;

        let events = [mk_test_event(
            "ev-s1a",
            "p-s1a",
            "o-s1a",
            "partner_link_shared",
        )];
        let leads = score_hot_leads(
            TEST_NOW_MS,
            &visits,
            &[o_s1a, o_s1b, o_s2],
            &[],
            &events,
            &model,
        );
        let seg_ids: Vec<&str> = leads.iter().map(|l| l.person_id.as_str()).collect();
        assert_eq!(seg_ids, vec!["p-s1a", "p-s2", "p-s1b"]);
    }

    #[test]
    fn train_hot_lead_model_with_events_cold_start_and_behavioral_shrinkage() {
        let cold = train_hot_lead_model_with_events(TEST_NOW_MS, &[], &[], &[], &[]);
        assert_eq!(cold.trained_sample_n, 0);
        assert!(cold.laplace_model.is_none());
        assert!(!cold.uses_ips_aux);
        assert_eq!(cold.behavioral_lifts, default_behavioral_lifts());

        let mature_ts = TEST_NOW_MS - SEVEN_DAYS_MS - 3_600_000;
        let mut visits = Vec::with_capacity(80);
        let mut offers = Vec::with_capacity(80);
        let mut orders = Vec::new();
        let mut events = Vec::new();

        for i in 0..80_usize {
            let id = format!("ev-{i}");
            let pid = format!("p-ev-{i}");
            let is_bandit = i >= 40;
            visits.push(mk_test_visit(
                &id,
                if i % 2 == 0 { "google" } else { "youtube" },
            ));

            let mut offer =
                mk_test_offer(&id, &pid, if i % 3 == 0 { 300 } else { 600 }, true, false);
            offer.offered_at = mature_ts;
            offer.arm = if is_bandit {
                "bandit".into()
            } else {
                "random_holdout".into()
            };
            offer.propensity_score = if is_bandit { 0.5 } else { 1.0 / 3.0 };
            offer.answers.insert(0, 0);
            offer.answers.insert(5, if i % 2 == 0 { 3 } else { 0 });
            offer.answers.insert(6, if i % 2 == 0 { 0 } else { 3 });
            offers.push(offer);

            let has_checkout = i < 12;
            if has_checkout {
                events.push(RecordEvent {
                    event_id: format!("chk-{i}"),
                    person_id: Some(pid.clone()),
                    visit_id: Some(format!("vis-{id}")),
                    offer_id: Some(id.clone()),
                    event_type: "checkout_started".into(),
                    occurred_at: mature_ts + 600_000,
                    is_synthetic: false,
                });
            }
            if has_checkout || i % 4 == 0 {
                orders.push(RecordOrder {
                    order_id: format!("ord-{id}"),
                    offer_id: id.clone(),
                    person_id: pid,
                    visit_id: format!("vis-{id}"),
                    offer_code: format!("CODE-{id}"),
                    list_price_cents: 2500,
                    discount_cents: 600,
                    net_paid_cents: 1900,
                    cogs_cents: ESTIMATED_COGS_CENTS,
                    ordered_at: mature_ts + 1_800_000,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }

        let trained =
            train_hot_lead_model_with_events(TEST_NOW_MS, &visits, &offers, &orders, &events);
        assert!(trained.laplace_model.is_some());
        assert!(trained.n_features <= MAX_LAPLACE_FEATURES);
        for &lift in &trained.behavioral_lifts {
            assert!(lift.is_finite() && (0.0..=2.5).contains(&lift));
        }
        assert!(trained.behavioral_lifts[0] > default_behavioral_lifts()[0]);
    }

    #[test]
    fn hot_leads_calibrated_bias_parity_with_laplace_and_multi_group_rerank() {
        let mature_ts = TEST_NOW_MS - SEVEN_DAYS_MS - 3_600_000;
        let mut visits = Vec::with_capacity(64);
        let mut offers = Vec::with_capacity(64);
        let mut orders = Vec::new();

        // Imbalanced ~20% conversion cohort so 2D Platt learns a non-zero calibration_bias.
        for i in 0..60_usize {
            let id = format!("bias-{i}");
            let pid = format!("p-bias-{i}");
            let src = if i % 2 == 0 { "instagram" } else { "google" };
            visits.push(mk_test_visit(&id, src));

            let mut offer =
                mk_test_offer(&id, &pid, if i % 3 == 0 { 300 } else { 600 }, true, false);
            offer.offered_at = mature_ts;
            offer.arm = "random_holdout".into();
            offer.propensity_score = 1.0 / 3.0;
            offer.answers.insert(0, 0);
            offer.answers.insert(5, if i % 3 == 0 { 3 } else { 0 });
            offer.answers.insert(6, if i % 3 == 0 { 0 } else { 3 });
            offers.push(offer);

            if i % 5 == 0 {
                orders.push(RecordOrder {
                    order_id: format!("ord-{id}"),
                    offer_id: id.clone(),
                    person_id: pid,
                    visit_id: format!("vis-{id}"),
                    offer_code: format!("CODE-{id}"),
                    list_price_cents: 2500,
                    discount_cents: 600,
                    net_paid_cents: 1900,
                    cogs_cents: ESTIMATED_COGS_CENTS,
                    ordered_at: mature_ts + 1_800_000,
                    advisor_call_booked: false,
                    system_ordered: false,
                    system_revenue_cents: 0,
                    is_synthetic: false,
                });
            }
        }

        let mut model =
            train_hot_lead_model_with_events(TEST_NOW_MS, &visits, &offers, &orders, &[]);
        assert!(model.laplace_model.is_some());

        // Verify exact intercept parity with trained Laplace model + Platt safe_bias().
        if let Some(ref lap) = model.laplace_model {
            let expected_intercept =
                lap.model().intercept / lap.safe_temperature() + lap.safe_bias();
            assert!((model.calibrated_intercept - expected_intercept).abs() < 1e-12);
        }

        // Explicitly set non-unit temperature (1.6) and non-zero calibration_bias (-0.35)
        // and sync scaled weights to lock exact parity under non-zero bias.
        if let Some(ref mut lap) = model.laplace_model {
            lap.calibrated.temperature = 1.6;
            lap.calibrated.calibration_bias = -0.35;
            let t = lap.safe_temperature();
            let b = lap.safe_bias();
            let m = lap.model();
            model.calibrated_intercept = m.intercept / t + b;
            for ((step, branch, ans), (w_slot, _)) in &mut model.quiz_weights {
                if let Some(idx) = quiz_feature_index(*step, branch.as_ref(), *ans) {
                    *w_slot = m.weights.get(idx).copied().unwrap_or(0.0) / t;
                }
            }
            for (src, (w_slot, _)) in &mut model.ad_source_weights {
                if let Some(&idx) = model.src_feat_idx.get(src.as_str()) {
                    *w_slot = m.weights.get(idx).copied().unwrap_or(0.0) / t;
                }
            }
            for (pos, &d) in DISCOUNT_TIERS_CENTS.iter().enumerate() {
                if let Some(w_slot) = model.discount_weights.get_mut(&d) {
                    *w_slot = m.weights.get(40 + pos).copied().unwrap_or(0.0) / t;
                }
            }
        }

        // Score a fresh lead with zero behavioral events: verify exact Laplace interval parity.
        let mut live_offer = mk_test_offer("live-par", "p-live-par", 600, false, false);
        live_offer.answers.insert(0, 0);
        live_offer.answers.insert(5, 3);
        live_offer.answers.insert(6, 0);
        let live_visit = mk_test_visit("live-par", "instagram");

        let (rows, metas) = score_hot_leads_with_meta(
            TEST_NOW_MS,
            std::slice::from_ref(&live_visit),
            std::slice::from_ref(&live_offer),
            &[],
            &[],
            &model,
        );
        assert_eq!(rows.len(), 1);
        assert_eq!(metas.len(), 1);
        if let (Some(lap), Some(row), Some(meta)) =
            (model.laplace_model.as_ref(), rows.first(), metas.first())
        {
            let feats = encode_offer_features(
                &live_offer.answers,
                live_offer.discount_cents,
                Some("instagram"),
                &model.src_feat_idx,
                model.cross_feature_offset,
                model.has_discount_crosses,
            );
            let pi = lap.predict_with_interval(&feats);
            let expected_p = pi.marginal_mean.clamp(0.01, 0.99);
            assert!(
                (row.buy_probability - expected_p).abs() < 1e-12,
                "row.buy_probability={} vs Laplace marginal_mean={expected_p}",
                row.buy_probability
            );
            assert!(
                (meta.buy_prob_ci_low - pi.ci_low.min(expected_p).clamp(0.0, 1.0)).abs() < 1e-12
            );
            assert!(
                (meta.buy_prob_ci_high - pi.ci_high.max(expected_p).clamp(0.0, 1.0)).abs() < 1e-12
            );

            // Also verify linear fallback (when laplace_model is absent and no crosses) matches
            // Laplace MAP mean `pi.mean` with calibration_bias folded into calibrated_intercept.
            if !model.has_discount_crosses {
                let mut linear_only = model.clone();
                linear_only.laplace_model = None;
                let linear_rows = score_hot_leads(
                    TEST_NOW_MS,
                    std::slice::from_ref(&live_visit),
                    std::slice::from_ref(&live_offer),
                    &[],
                    &[],
                    &linear_only,
                );
                if let Some(lin) = linear_rows.first() {
                    let expected_map = pi.mean.clamp(0.01, 0.99);
                    assert!(
                        (lin.buy_probability - expected_map).abs() < 1e-12,
                        "linear fallback={} vs Laplace MAP mean={expected_map}",
                        lin.buy_probability
                    );
                }
            }
        }

        // Multi-group diversity reranking across (utm_source, segment_key) under the calibrated
        // non-zero-bias Laplace model keeps the dominant #1 lead first while interleaving a
        // distinct channel/segment ahead of repeated leads with equal buy_probability.
        let mut o_a1 = mk_test_offer("o-a1", "p-a1", 600, false, false);
        o_a1.answers.insert(0, 0);
        o_a1.answers.insert(5, 3);
        o_a1.answers.insert(6, 0);
        o_a1.segment_key = SegmentKey::PriceSensitiveReady;

        let mut o_a2 = o_a1.clone();
        o_a2.offer_id = "o-a2".into();
        o_a2.person_id = "p-a2".into();
        o_a2.visit_id = "vis-o-a2".into();

        let mut o_b1 = o_a1.clone();
        o_b1.offer_id = "o-b1".into();
        o_b1.person_id = "p-b1".into();
        o_b1.visit_id = "vis-o-b1".into();
        o_b1.reminder_opt_in = true;
        o_b1.segment_key = SegmentKey::SkepticalComparing;

        let div_visits = [
            mk_test_visit("o-a1", "podcast"),
            mk_test_visit("o-a2", "podcast"),
            mk_test_visit("o-b1", "newsletter"),
        ];
        // partner_link_shared boosts p-a1's LTV/risk-adjusted EV while keeping equal buy_probability.
        let div_events = [mk_test_event(
            "ev-a1-share",
            "p-a1",
            "o-a1",
            "partner_link_shared",
        )];
        let ranked = score_hot_leads(
            TEST_NOW_MS,
            &div_visits,
            &[o_a1, o_a2, o_b1],
            &[],
            &div_events,
            &model,
        );
        let ids: Vec<&str> = ranked.iter().map(|r| r.person_id.as_str()).collect();
        assert_eq!(ids, vec!["p-a1", "p-b1", "p-a2"]);
    }
}
