use crate::analysis::{
    HotLeadRow, LeadReasonChip, RecordEvent, RecordOffer, RecordOrder, RecordVisit, ONE_DAY_MS,
    SEVEN_DAYS_MS,
};
use crate::simulator::SYSTEM_PRICE_CENTS;
use orion_core::{
    all_branch_keys, branch_key_for_q1, q2_for_branch, question_for_step, DISCOUNT_TIERS_CENTS,
    ESTIMATED_COGS_CENTS, TOTAL_QUIZ_STEPS,
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet};

use causal_engine::{cross_validate_logistic, CalibrationMetrics, LogisticModel, SparseExample};
pub use causal_engine::{logit, sigmoid};

const DOWNSTREAM_SHRINKAGE_M: f64 = 10.0;
const HOT_LEAD_L2_LAMBDA: f64 = 4.0;

#[allow(clippy::identity_op)]
const EV_CHECKOUT: u8 = 1 << 0;
const EV_CODE_APPLIED: u8 = 1 << 1;
const EV_CLICKED: u8 = 1 << 2;
const EV_OPENED: u8 = 1 << 3;
const EV_RETAKE: u8 = 1 << 4;

const BEHAVIORAL_SIGNALS: [(u8, &str, f64); 5] = [
    (EV_CHECKOUT, "Started checkout", 1.15),
    (EV_CODE_APPLIED, "Applied offer code", 0.85),
    (EV_CLICKED, "Clicked Sleep Brief email", 0.65),
    (EV_OPENED, "Opened Sleep Brief email", 0.35),
    (EV_RETAKE, "Returned & retook quiz", 0.45),
];

/// Conservative prior expected advisory pipeline value per booked 1:1 Sleep Advisor call ($15.00).
pub const ADVISOR_CALL_VALUE_CENTS: f64 = 1_500.0;
/// Estimated downstream upgrade margin rate (synthetic simulation reference only).
pub const SYSTEM_MARGIN_RATE: f64 = 0.45;
/// Expected brand/reachability penalty per unsubscribed lead ($2.50).
pub const UNSUB_PENALTY_CENTS: f64 = 250.0;

const PRIOR_ADVISOR_CALL_RATE: f64 = 0.66;
const PRIOR_SYSTEM_UPGRADE_RATE_GIVEN_CALL: f64 = 0.26;
const PRIOR_UNSUB_RATE: f64 = 0.05;

fn event_bit(event_type: &str) -> u8 {
    match event_type {
        "checkout_started" => EV_CHECKOUT,
        "code_applied" => EV_CODE_APPLIED,
        "email_clicked" => EV_CLICKED,
        "email_opened" => EV_OPENED,
        "retake_detected" => EV_RETAKE,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
        sigmoid(z)
    }
}

/// Train a jointly L2-regularized Newton-Raphson logistic propensity model strictly from the mature
/// `random_holdout` cohort (via `causal-engine`) with 5-fold cross-validated calibration metrics.
pub fn train_hot_lead_model(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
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

    let training: Vec<(&RecordOffer, bool, Option<&str>)> = offers
        .iter()
        .filter(|o| {
            o.arm == "random_holdout" && now_ms.saturating_sub(o.offered_at) >= SEVEN_DAYS_MS
        })
        .map(|o| {
            let conv = order_ts_by_offer
                .get(o.offer_id.as_str())
                .is_some_and(|&ts| {
                    ts >= o.offered_at && ts.saturating_sub(o.offered_at) <= SEVEN_DAYS_MS
                });
            let src = visit_source.get(o.visit_id.as_str()).copied();
            (o, conv, src)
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

    // Deterministic feature dictionary: quiz options + normalized ad sources + discount tiers.
    let mut quiz_feat_idx: BTreeMap<(usize, &'static str, usize), (usize, String)> =
        BTreeMap::new();
    let mut next_idx = 0_usize;

    if let Some(q1) = question_for_step(0, None) {
        for opt in q1.options {
            quiz_feat_idx.insert((0, "core", opt.index), (next_idx, opt.short_tag));
            next_idx += 1;
        }
    }
    for b in all_branch_keys() {
        let q2 = q2_for_branch(b);
        for opt in q2.options {
            quiz_feat_idx.insert((1, b, opt.index), (next_idx, opt.short_tag));
            next_idx += 1;
        }
    }
    for step in 2..TOTAL_QUIZ_STEPS {
        if let Some(q) = question_for_step(step, None) {
            for opt in q.options {
                quiz_feat_idx.insert((step, "core", opt.index), (next_idx, opt.short_tag));
                next_idx += 1;
            }
        }
    }

    let mut src_feat_idx: BTreeMap<Cow<'_, str>, usize> = BTreeMap::new();
    for &(_, _, src_opt) in &training {
        if let Some(src) = src_opt {
            if let std::collections::btree_map::Entry::Vacant(e) =
                src_feat_idx.entry(ascii_lowercase_cow(src))
            {
                e.insert(next_idx);
                next_idx += 1;
            }
        }
    }

    let mut disc_feat_idx: BTreeMap<i64, usize> = BTreeMap::new();
    for &d in &DISCOUNT_TIERS_CENTS {
        disc_feat_idx.insert(d, next_idx);
        next_idx += 1;
    }

    let n_features = next_idx;
    let mut sparse_examples = Vec::with_capacity(n_total);
    for &(o, conv, src_opt) in &training {
        let mut feats = Vec::with_capacity(9);
        let q1_branch = o
            .answers
            .get(&0)
            .copied()
            .map_or("heat_trap", branch_key_for_q1);
        for (&step, &ans) in &o.answers {
            let branch = if step == 1 { q1_branch } else { "core" };
            if let Some((idx, _)) = quiz_feat_idx.get(&(step, branch, ans)) {
                feats.push(*idx);
            }
        }
        if let Some(src) = src_opt {
            if let Some(&idx) = src_feat_idx.get(&ascii_lowercase_cow(src)) {
                feats.push(idx);
            }
        }
        if let Some(&idx) = disc_feat_idx.get(&o.discount_cents) {
            feats.push(idx);
        }
        sparse_examples.push(SparseExample {
            features: feats,
            label: conv,
            weight: 1.0,
        });
    }

    // Joint L2-regularized Newton-Raphson MLE + 5-fold out-of-sample calibration metrics.
    let trained = LogisticModel::train(n_features, &sparse_examples, HOT_LEAD_L2_LAMBDA, 80);
    let calibration = cross_validate_logistic(n_features, &sparse_examples, HOT_LEAD_L2_LAMBDA, 5);

    let mut quiz_weights = BTreeMap::new();
    for ((step, branch, opt_idx), (idx, label)) in quiz_feat_idx {
        let w = trained.weights.get(idx).copied().unwrap_or(0.0);
        quiz_weights.insert((step, Cow::Borrowed(branch), opt_idx), (w, label));
    }

    let mut ad_source_weights = BTreeMap::new();
    for (src, idx) in src_feat_idx {
        let w = trained.weights.get(idx).copied().unwrap_or(0.0);
        let label = friendly_source_label(src.as_ref());
        ad_source_weights.insert(src.into_owned(), (w, label));
    }

    let mut discount_weights = BTreeMap::new();
    for (d, idx) in disc_feat_idx {
        let w = trained.weights.get(idx).copied().unwrap_or(0.0);
        discount_weights.insert(d, w);
    }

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
        trained_sample_n: n_total,
        base_rate,
        calibrated_intercept: trained.intercept,
        calibration,
        quiz_weights,
        ad_source_weights,
        discount_weights,
        advisor_call_rate,
        system_upgrade_rate_given_call,
        advisor_rate_by_source,
        system_rate_by_source,
        unsub_rate,
    }
}

/// Score and rank today's unpurchased, non-unsubscribed leads using the calibrated
/// empirical log-odds model plus live behavioral event boosts.
/// All joins are scoped by `is_synthetic` so real and synthetic records never mix.
pub fn score_hot_leads(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
    events: &[RecordEvent],
    model: &HotLeadModel,
) -> Vec<HotLeadRow> {
    let purchased_offers: HashSet<(&str, bool)> = orders
        .iter()
        .map(|o| (o.offer_id.as_str(), o.is_synthetic))
        .collect();
    let purchased_people: HashSet<(&str, bool)> = orders
        .iter()
        .map(|o| (o.person_id.as_str(), o.is_synthetic))
        .collect();

    let mut unsubscribed_people: HashSet<(&str, bool)> = HashSet::new();
    let mut unsubscribed_offers: HashSet<(&str, bool)> = HashSet::new();
    let mut events_by_person: HashMap<(&str, bool), u8> = HashMap::new();
    let mut events_by_offer: HashMap<(&str, bool), u8> = HashMap::new();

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
            }
            if let Some(ref oid) = ev.offer_id {
                *events_by_offer
                    .entry((oid.as_str(), ev.is_synthetic))
                    .or_insert(0) |= bit;
            }
        }
    }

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

    let mut leads = Vec::with_capacity(latest_today_by_person.len());

    for offer in latest_today_by_person.into_values() {
        let synth = offer.is_synthetic;
        let mut total_logit = model.calibrated_intercept;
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
                total_logit += *w;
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
                total_logit += *w;
                contributors.push((Cow::Borrowed(label.as_str()), *w));
            }
        }

        // 3. Assigned discount tier log-odds
        if let Some(&dw) = model.discount_weights.get(&offer.discount_cents) {
            total_logit += dw;
            if dw.abs() >= 0.08 {
                let d_dollars = offer.discount_cents / 100;
                contributors.push((Cow::Owned(format!("${d_dollars} off offer tier")), dw));
            }
        }

        // 4. Live behavioral boosts (scope-isolated)
        let offer_bits = events_by_offer
            .get(&(offer.offer_id.as_str(), synth))
            .copied()
            .unwrap_or(0);
        let person_bits = events_by_person
            .get(&(offer.person_id.as_str(), synth))
            .copied()
            .unwrap_or(0);
        let mut ev_bits = offer_bits | person_bits;
        if offer.is_retake_return {
            ev_bits |= EV_RETAKE;
        }

        for (bit, label, boost) in BEHAVIORAL_SIGNALS {
            if (ev_bits & bit) != 0 {
                total_logit += boost;
                contributors.push((Cow::Borrowed(label), boost));
            }
        }

        let buy_probability = sigmoid(total_logit).clamp(0.01, 0.99);

        let p_call_given_order = src_opt
            .and_then(|s| model.advisor_rate_by_source.get(s).copied())
            .unwrap_or(model.advisor_call_rate)
            .clamp(0.0, 1.0);
        let p_sys_given_call = src_opt
            .and_then(|s| model.system_rate_by_source.get(s).copied())
            .unwrap_or(model.system_upgrade_rate_given_call)
            .clamp(0.0, 1.0);
        let p_advisor = buy_probability * p_call_given_order;
        let p_system = p_advisor * p_sys_given_call;
        let p_unsub = if !offer.reminder_opt_in {
            0.0
        } else if (ev_bits & (EV_CLICKED | EV_CHECKOUT)) != 0 {
            (model.unsub_rate * 0.5).clamp(0.0, 1.0)
        } else {
            model.unsub_rate.clamp(0.0, 1.0)
        };
        let net_test_margin_cents = offer
            .final_price_cents
            .saturating_sub(ESTIMATED_COGS_CENTS)
            .max(0) as f64;
        let expected_test_margin_cents =
            (buy_probability * net_test_margin_cents - p_unsub * UNSUB_PENALTY_CENTS).max(0.0);
        let system_margin_cents = (SYSTEM_PRICE_CENTS as f64) * SYSTEM_MARGIN_RATE;
        let expected_ltv_cents = (buy_probability * net_test_margin_cents
            + p_advisor * ADVISOR_CALL_VALUE_CENTS
            + p_system * system_margin_cents
            - p_unsub * UNSUB_PENALTY_CENTS)
            .max(0.0);

        let mut ranked_chips: Vec<(Cow<'_, str>, f64)> = contributors
            .into_iter()
            .map(|(label, w)| {
                let p_without = sigmoid(total_logit - w).clamp(0.01, 0.99);
                let delta_pp = (buy_probability - p_without) * 100.0;
                (label, delta_pp)
            })
            .filter(|(_, delta_pp)| *delta_pp >= 1.0)
            .collect();

        ranked_chips.sort_by(|a, b| b.1.total_cmp(&a.1));
        ranked_chips.truncate(4);

        let mut chips: Vec<LeadReasonChip> = ranked_chips
            .into_iter()
            .map(|(label, delta_pp)| LeadReasonChip {
                label: label.into_owned(),
                delta_pp,
            })
            .collect();

        if chips.is_empty() {
            chips.push(LeadReasonChip {
                label: "Completed 7-step Night Audit".to_string(),
                delta_pp: (buy_probability * 100.0).min(5.0),
            });
        }

        leads.push(HotLeadRow {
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
        });
    }

    // Rank highest buy probability first, breaking ties by expected LTV then most recent offer
    leads.sort_by(|a, b| {
        b.buy_probability
            .total_cmp(&a.buy_probability)
            .then_with(|| b.expected_ltv_cents.total_cmp(&a.expected_ltv_cents))
            .then_with(|| b.offered_at.cmp(&a.offered_at))
    });

    leads
}
