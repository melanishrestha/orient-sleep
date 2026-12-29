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
use std::collections::{BTreeMap, HashMap, HashSet};

const SHRINKAGE_M: f64 = 16.0;
const DOWNSTREAM_SHRINKAGE_M: f64 = 10.0;
const QUIZ_LOGIT_DAMPENING: f64 = 0.36;
const AD_LOGIT_DAMPENING: f64 = 0.32;
const DISCOUNT_LOGIT_DAMPENING: f64 = 0.55;

/// Conservative prior expected advisory pipeline value per booked 1:1 Sleep Advisor call ($15.00).
pub const ADVISOR_CALL_VALUE_CENTS: f64 = 1_500.0;
/// Estimated gross margin fraction on the $2,495 Orion Sleep System (45% -> $1,122.75).
pub const SYSTEM_MARGIN_RATE: f64 = 0.45;
/// Expected brand/reachability penalty per unsubscribed lead ($2.50).
pub const UNSUB_PENALTY_CENTS: f64 = 250.0;

const PRIOR_ADVISOR_CALL_RATE: f64 = 0.66;
const PRIOR_SYSTEM_UPGRADE_RATE_GIVEN_CALL: f64 = 0.26;
const PRIOR_UNSUB_RATE: f64 = 0.05;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HotLeadModel {
    pub trained_sample_n: usize,
    pub base_rate: f64,
    pub calibrated_intercept: f64,
    /// `(step_index, branch_key, answer_index) -> (delta_logit, human_label)`
    pub quiz_weights: BTreeMap<(usize, String, usize), (f64, String)>,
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

pub fn sigmoid(x: f64) -> f64 {
    if x >= 0.0 {
        let z = (-x).exp();
        1.0 / (1.0 + z)
    } else {
        let z = x.exp();
        z / (1.0 + z)
    }
}

pub fn logit(p: f64) -> f64 {
    let pc = p.clamp(1e-5, 1.0 - 1e-5);
    (pc / (1.0 - pc)).ln()
}

fn friendly_source_label(source: &str) -> String {
    match source.to_lowercase().as_str() {
        "google" => "Google high-intent search".to_string(),
        "youtube" => "YouTube deep-dive viewer".to_string(),
        "instagram" => "Instagram thermal campaign".to_string(),
        "tiktok" => "TikTok discovery visitor".to_string(),
        other => format!("{} referral", other),
    }
}

impl HotLeadModel {
    /// Fallback prior model used only when the randomized mature cohort has < 30 observations.
    pub fn prior_fallback() -> Self {
        let mut quiz_weights = BTreeMap::new();
        // High-intent commercial priors
        quiz_weights.insert((6, "core".into(), 0), (0.55, "Ready this week".into()));
        quiz_weights.insert((6, "core".into(), 1), (0.15, "This month".into()));
        quiz_weights.insert((6, "core".into(), 3), (-0.65, "Just curious".into()));
        quiz_weights.insert((5, "core".into(), 3), (0.45, "Zero friction".into()));
        quiz_weights.insert((4, "core".into(), 1), (0.35, "Sleep wearable owner".into()));
        quiz_weights.insert((2, "core".into(), 1), (0.30, "Opposite-temp couple".into()));
        quiz_weights.insert((3, "core".into(), 3), (0.20, "6–7 nights/wk".into()));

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
            .map(|&a| branch_key_for_q1(a))
            .unwrap_or("heat_trap");

        for (&step, &ans) in answers {
            let branch = if step == 1 { q1_branch } else { "core" };
            if let Some((w, _)) = self.quiz_weights.get(&(step, branch.to_string(), ans)) {
                z += w;
            }
        }
        sigmoid(z)
    }

    fn raw_linear_score(
        &self,
        answers: &BTreeMap<usize, usize>,
        utm_source: Option<&str>,
        discount_cents: i64,
    ) -> f64 {
        let mut z = 0.0;
        let q1_branch = answers
            .get(&0)
            .map(|&a| branch_key_for_q1(a))
            .unwrap_or("heat_trap");

        for (&step, &ans) in answers {
            let branch = if step == 1 { q1_branch } else { "core" };
            if let Some((w, _)) = self.quiz_weights.get(&(step, branch.to_string(), ans)) {
                z += w;
            }
        }
        if let Some(src) = utm_source {
            if let Some((w, _)) = self.ad_source_weights.get(src) {
                z += w;
            }
        }
        if let Some(&dw) = self.discount_weights.get(&discount_cents) {
            z += dw;
        }
        z
    }
}

/// Train a calibrated empirical log-odds propensity model strictly from the mature
/// `random_holdout` cohort so bandit discount allocation cannot confound feature weights.
pub fn train_hot_lead_model(
    now_ms: i64,
    visits: &[RecordVisit],
    offers: &[RecordOffer],
    orders: &[RecordOrder],
) -> HotLeadModel {
    // Map offer_id -> earliest order timestamp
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

    // Filter strictly to mature randomized holdout offers
    let training: Vec<(&RecordOffer, bool, Option<&str>)> = offers
        .iter()
        .filter(|o| o.arm == "random_holdout" && (now_ms - o.offered_at) >= SEVEN_DAYS_MS)
        .map(|o| {
            let conv = order_ts_by_offer
                .get(o.offer_id.as_str())
                .map(|&ts| ts >= o.offered_at && (ts - o.offered_at) <= SEVEN_DAYS_MS)
                .unwrap_or(false);
            let src = visit_source.get(o.visit_id.as_str()).copied();
            (o, conv, src)
        })
        .collect();

    if training.len() < 30 {
        return HotLeadModel::prior_fallback();
    }

    let n_total = training.len();
    let k_total = training.iter().filter(|&&(_, c, _)| c).count();
    let base_rate = ((k_total as f64) + 2.0) / ((n_total as f64) + 20.0);
    let base_logit = logit(base_rate);

    // Build lookup of question option short tags from orion-core
    let mut tag_map: BTreeMap<(usize, String, usize), String> = BTreeMap::new();
    if let Some(q1) = question_for_step(0, None) {
        for opt in q1.options {
            tag_map.insert((0, "core".into(), opt.index), opt.short_tag);
        }
    }
    for b in all_branch_keys() {
        let q2 = q2_for_branch(b);
        for opt in q2.options {
            tag_map.insert((1, b.to_string(), opt.index), opt.short_tag);
        }
    }
    for step in 2..TOTAL_QUIZ_STEPS {
        if let Some(q) = question_for_step(step, None) {
            for opt in q.options {
                tag_map.insert((step, "core".into(), opt.index), opt.short_tag);
            }
        }
    }

    // 1. Quiz feature shrunk empirical log-odds
    let mut quiz_counts: BTreeMap<(usize, String, usize), (usize, usize)> = BTreeMap::new();
    for &(o, conv, _) in &training {
        let q1_branch = o
            .answers
            .get(&0)
            .map(|&a| branch_key_for_q1(a))
            .unwrap_or("heat_trap");
        for (&step, &ans) in &o.answers {
            let branch = if step == 1 {
                q1_branch.to_string()
            } else {
                "core".to_string()
            };
            let entry = quiz_counts.entry((step, branch, ans)).or_insert((0, 0));
            entry.1 += 1;
            if conv {
                entry.0 += 1;
            }
        }
    }

    let mut quiz_weights = BTreeMap::new();
    for (key, (k, n)) in quiz_counts {
        let p_shrunk = ((k as f64) + SHRINKAGE_M * base_rate) / ((n as f64) + SHRINKAGE_M);
        let delta = (logit(p_shrunk) - base_logit) * QUIZ_LOGIT_DAMPENING;
        let label = tag_map
            .get(&key)
            .cloned()
            .unwrap_or_else(|| format!("Step {} option {}", key.0 + 1, key.2));
        quiz_weights.insert(key, (delta, label));
    }

    // 2. Ad source shrunk empirical log-odds (case-normalized)
    let mut src_counts: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for &(_, conv, src_opt) in &training {
        if let Some(src) = src_opt {
            let entry = src_counts.entry(src.to_lowercase()).or_insert((0, 0));
            entry.1 += 1;
            if conv {
                entry.0 += 1;
            }
        }
    }
    let mut ad_source_weights = BTreeMap::new();
    for (src, (k, n)) in src_counts {
        let p_shrunk = ((k as f64) + SHRINKAGE_M * base_rate) / ((n as f64) + SHRINKAGE_M);
        let delta = (logit(p_shrunk) - base_logit) * AD_LOGIT_DAMPENING;
        let label = friendly_source_label(&src);
        ad_source_weights.insert(src, (delta, label));
    }

    // 3. Discount tier empirical log-odds
    let mut disc_counts: BTreeMap<i64, (usize, usize)> = BTreeMap::new();
    for &d in &DISCOUNT_TIERS_CENTS {
        disc_counts.insert(d, (0, 0));
    }
    for &(o, conv, _) in &training {
        let entry = disc_counts.entry(o.discount_cents).or_insert((0, 0));
        entry.1 += 1;
        if conv {
            entry.0 += 1;
        }
    }
    let mut discount_weights = BTreeMap::new();
    for (d, (k, n)) in disc_counts {
        let p_shrunk = ((k as f64) + SHRINKAGE_M * base_rate) / ((n as f64) + SHRINKAGE_M);
        let delta = (logit(p_shrunk) - base_logit) * DISCOUNT_LOGIT_DAMPENING;
        discount_weights.insert(d, delta);
    }

    // 4. Empirical multi-action downstream rates (Beta-Binomial shrinkage toward conservative priors).
    // If no advisor calls are observed yet (e.g., real DB before CRM hookup), keep documented priors.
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
        let mut src_orders: BTreeMap<String, (usize, usize, usize)> = BTreeMap::new(); // (orders, calls, sys)
        for ord in orders {
            if let Some(&src) = visit_source.get(ord.visit_id.as_str()) {
                let entry = src_orders.entry(src.to_lowercase()).or_insert((0, 0, 0));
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
            advisor_rate_by_source.insert(src.clone(), p_call.clamp(0.0, 1.0));
            system_rate_by_source.insert(src, p_sys.clamp(0.0, 1.0));
        }
    }

    let mut model = HotLeadModel {
        trained_sample_n: n_total,
        base_rate,
        calibrated_intercept: base_logit,
        quiz_weights,
        ad_source_weights,
        discount_weights,
        advisor_call_rate,
        system_upgrade_rate_given_call,
        advisor_rate_by_source,
        system_rate_by_source,
        unsub_rate,
    };

    // 5. Calibrate intercept via bisection so mean predicted probability matches empirical base_rate
    let raw_scores: Vec<f64> = training
        .iter()
        .map(|&(o, _, src)| model.raw_linear_score(&o.answers, src, o.discount_cents))
        .collect();
    let target_mean = k_total as f64 / n_total as f64;
    let mut lo = -8.0_f64;
    let mut hi = 4.0_f64;
    for _ in 0..40 {
        let mid = 0.5 * (lo + hi);
        let mean_p: f64 =
            raw_scores.iter().map(|&s| sigmoid(mid + s)).sum::<f64>() / (raw_scores.len() as f64);
        if mean_p < target_mean {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    model.calibrated_intercept = 0.5 * (lo + hi);
    model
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
    let mut events_by_person: HashMap<(&str, bool), HashSet<&str>> = HashMap::new();
    let mut events_by_offer: HashMap<(&str, bool), HashSet<&str>> = HashMap::new();

    for ev in events {
        let is_unsub_ev = matches!(
            ev.event_type.as_str(),
            "unsubscribe" | "unsubscribed" | "email_complained"
        );
        if is_unsub_ev {
            if let Some(ref pid) = ev.person_id {
                unsubscribed_people.insert((pid.as_str(), ev.is_synthetic));
            }
            if let Some(ref oid) = ev.offer_id {
                unsubscribed_offers.insert((oid.as_str(), ev.is_synthetic));
            }
        }
        if let Some(ref pid) = ev.person_id {
            events_by_person
                .entry((pid.as_str(), ev.is_synthetic))
                .or_default()
                .insert(ev.event_type.as_str());
        }
        if let Some(ref oid) = ev.offer_id {
            events_by_offer
                .entry((oid.as_str(), ev.is_synthetic))
                .or_default()
                .insert(ev.event_type.as_str());
        }
    }

    let visit_source: HashMap<(&str, bool), String> = visits
        .iter()
        .filter_map(|v| {
            v.utm_source
                .as_deref()
                .map(|s| ((v.visit_id.as_str(), v.is_synthetic), s.to_lowercase()))
        })
        .collect();

    // Keep latest eligible offer per (person_id, is_synthetic) from TODAY (last 24 hours)
    let mut latest_today_by_person: HashMap<(&str, bool), &RecordOffer> = HashMap::new();
    for offer in offers {
        if offer.offered_at > now_ms || (now_ms - offer.offered_at) > ONE_DAY_MS {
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
        let mut contributors: Vec<(String, f64)> = Vec::new();

        // 1. Quiz feature log-odds
        let q1_branch = offer
            .answers
            .get(&0)
            .map(|&a| branch_key_for_q1(a))
            .unwrap_or("heat_trap");
        for (&step, &ans) in &offer.answers {
            let branch = if step == 1 { q1_branch } else { "core" };
            if let Some((w, label)) = model.quiz_weights.get(&(step, branch.to_string(), ans)) {
                total_logit += *w;
                contributors.push((label.clone(), *w));
            }
        }

        // 2. Ad source log-odds (case-normalized, scope-isolated)
        let src_opt = visit_source
            .get(&(offer.visit_id.as_str(), synth))
            .map(String::as_str);
        if let Some(src) = src_opt {
            if let Some((w, label)) = model.ad_source_weights.get(src) {
                total_logit += *w;
                contributors.push((label.clone(), *w));
            }
        }

        // 3. Assigned discount tier log-odds
        if let Some(&dw) = model.discount_weights.get(&offer.discount_cents) {
            total_logit += dw;
            if dw.abs() >= 0.08 {
                let d_dollars = offer.discount_cents / 100;
                contributors.push((format!("${} off offer tier", d_dollars), dw));
            }
        }

        // 4. Live behavioral boosts (scope-isolated)
        let has_event = |ev_name: &str| -> bool {
            events_by_offer
                .get(&(offer.offer_id.as_str(), synth))
                .map(|s| s.contains(ev_name))
                .unwrap_or(false)
                || events_by_person
                    .get(&(offer.person_id.as_str(), synth))
                    .map(|s| s.contains(ev_name))
                    .unwrap_or(false)
        };

        let behavioral_signals: [(&str, &str, f64); 5] = [
            ("checkout_started", "Started checkout", 1.15),
            ("code_applied", "Applied offer code", 0.85),
            ("email_clicked", "Clicked Sleep Brief email", 0.65),
            ("email_opened", "Opened Sleep Brief email", 0.35),
            ("retake_detected", "Returned & retook quiz", 0.45),
        ];

        for (ev_key, label, boost) in behavioral_signals {
            let active =
                has_event(ev_key) || (ev_key == "retake_detected" && offer.is_retake_return);
            if active {
                total_logit += boost;
                contributors.push((label.to_string(), boost));
            }
        }

        let buy_probability = sigmoid(total_logit).clamp(0.01, 0.99);

        // X-style Multi-Action Expected Value (cents):
        // P(buy_test) * net_test_margin + P(advisor_call) * advisor_value
        // + P(system_upgrade) * system_margin - P(unsub) * unsub_penalty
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
            (model.unsub_rate * 1.6).clamp(0.0, 1.0)
        } else if has_event("email_clicked") || has_event("checkout_started") {
            (model.unsub_rate * 0.5).clamp(0.0, 1.0)
        } else {
            model.unsub_rate.clamp(0.0, 1.0)
        };
        let net_test_margin_cents = (offer.final_price_cents - ESTIMATED_COGS_CENTS).max(0) as f64;
        let system_margin_cents = (SYSTEM_PRICE_CENTS as f64) * SYSTEM_MARGIN_RATE;
        let expected_ltv_cents = (buy_probability * net_test_margin_cents
            + p_advisor * ADVISOR_CALL_VALUE_CENTS
            + p_system * system_margin_cents
            - p_unsub * UNSUB_PENALTY_CENTS)
            .max(0.0);

        // Compute leave-one-out marginal percentage-point contribution for each reason chip,
        // clamping p_without identically to buy_probability so saturated leads never invert signs.
        let mut chips: Vec<LeadReasonChip> = contributors
            .into_iter()
            .map(|(label, w)| {
                let p_without = sigmoid(total_logit - w).clamp(0.01, 0.99);
                let delta_pp = (buy_probability - p_without) * 100.0;
                LeadReasonChip { label, delta_pp }
            })
            .filter(|c| c.delta_pp >= 1.0)
            .collect();

        // Sort highest positive drivers first and keep top 4 concise plain-English chips
        chips.sort_by(|a, b| {
            b.delta_pp
                .partial_cmp(&a.delta_pp)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        chips.truncate(4);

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
            discount_cents: offer.discount_cents,
            buy_probability,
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
            .partial_cmp(&a.buy_probability)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                b.expected_ltv_cents
                    .partial_cmp(&a.expected_ltv_cents)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.offered_at.cmp(&a.offered_at))
    });

    leads
}
