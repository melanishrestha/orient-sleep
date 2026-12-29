//! Pure-Rust WebAssembly engine exporting Orient Sleep quiz FSM, bandit policy, BH-FDR/DR analytics, and synthetic cohorts to Cloudflare Workers.

use orion_core::{
    all_branch_keys, branch_key_for_q1, deterministic_sleep_brief, is_safe_brief,
    is_valid_discount_tier, q2_for_branch, question_for_step, quiz_schema, QuizQuestion,
    SleepBrief, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, QUIZ_VERSION, RANDOM_HOLDOUT_PROB,
    TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use orion_stats::{
    append_synthetic_batch, assign_discount_for_context, compute_team_report,
    generate_synthetic_dataset, policy_allocation_summary, refit_from_observations,
    AssignmentDecision, BanditPolicy, OfferObservation, PolicyPoint, RecordEvent, RecordExposure,
    RecordOffer, RecordOrder, RecordVisit, SegmentKey, SyntheticDataset, TeamReport,
};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::{BTreeMap, HashMap};

const SYNTHETIC_INITIAL_VISITORS: usize = 3600;
const SYNTHETIC_SEED: u64 = 2026_1229;
const MAX_SYNTHETIC_EXTRA_BATCHES: u32 = 22;
const CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

#[no_mangle]
pub extern "C" fn wasm_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr` must have been allocated by `wasm_alloc` or returned by `wasm_dispatch` with capacity `len`.
#[no_mangle]
pub unsafe extern "C" fn wasm_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        let _ = Vec::from_raw_parts(ptr, 0, len.max(1));
    }
}

/// # Safety
/// `req_ptr..req_ptr+req_len` must point to valid UTF-8 JSON bytes in linear memory.
#[no_mangle]
pub unsafe extern "C" fn wasm_dispatch(req_ptr: *const u8, req_len: usize) -> u64 {
    let input = if req_ptr.is_null() || req_len == 0 {
        ""
    } else {
        let bytes = std::slice::from_raw_parts(req_ptr, req_len);
        std::str::from_utf8(bytes).unwrap_or("")
    };
    let output = dispatch_json(input);
    let boxed = output.into_bytes().into_boxed_slice();
    let len = boxed.len();
    let ptr = Box::into_raw(boxed) as *mut u8;
    ((ptr as u64) << 32) | (len as u64)
}

#[derive(Deserialize)]
struct Envelope {
    op: String,
    #[serde(default)]
    payload: Value,
}

#[derive(Serialize)]
struct DispatchError {
    ok: bool,
    status: u16,
    error: String,
}

fn ok_json<T: Serialize>(data: &T) -> String {
    serde_json::to_string(&json!({ "ok": true, "data": data }))
        .unwrap_or_else(|e| err_json(500, &format!("Serialization error: {e}")))
}

fn err_json(status: u16, msg: &str) -> String {
    serde_json::to_string(&DispatchError {
        ok: false,
        status,
        error: msg.to_string(),
    })
    .unwrap_or_else(|_| "{\"ok\":false,\"status\":500,\"error\":\"Internal error\"}".to_string())
}

pub fn dispatch_json(raw: &str) -> String {
    let env: Envelope = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid WASM request JSON: {e}")),
    };
    match env.op.as_str() {
        "constants" => ok_json(&json!({
            "quiz_version": QUIZ_VERSION,
            "total_steps": TOTAL_QUIZ_STEPS,
            "list_price_cents": TEST_PRICE_CENTS,
            "cogs_cents": ESTIMATED_COGS_CENTS,
            "discount_tiers_cents": DISCOUNT_TIERS_CENTS,
        })),
        "quiz_schema" => ok_json(&quiz_schema()),
        "validate_answer" => op_validate_answer(env.payload),
        "deterministic_brief" => op_deterministic_brief(env.payload),
        "check_safe_brief" => op_check_safe_brief(env.payload),
        "policy_prior" => op_policy_prior(env.payload),
        "assign_discount" => op_assign_discount(env.payload),
        "refit_policy" => op_refit_policy(env.payload),
        "build_real_report" => op_build_real_report(env.payload),
        "synthetic_report" => op_synthetic_report(env.payload),
        "synthetic_visitors" => op_synthetic_visitors(env.payload),
        "synthetic_xray" => op_synthetic_xray(env.payload),
        "generate_code" => op_generate_code(env.payload),
        "canonical_email" => op_canonical_email(env.payload),
        other => err_json(400, &format!("Unknown WASM op: {other}")),
    }
}

#[derive(Deserialize)]
struct ValidateAnswerInput {
    current_answers: BTreeMap<usize, usize>,
    step_index: usize,
    answer_index: usize,
}

#[derive(Serialize)]
struct ValidateAnswerOutput {
    answers: BTreeMap<usize, usize>,
    step_index: usize,
    question_key: String,
    branch_key: String,
    answer_index: usize,
    answered_count: usize,
    total_steps: usize,
    completed: bool,
    branch_changed: bool,
    pruned_q2_key: Option<String>,
    bypassed_q2_keys: Vec<String>,
    next_question: Option<QuizQuestion>,
}

fn op_validate_answer(payload: Value) -> String {
    let input: ValidateAnswerInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid validate_answer payload: {e}")),
    };
    if input.step_index >= TOTAL_QUIZ_STEPS {
        return err_json(400, "step_index out of range (must be 0..=6).");
    }
    let mut answers = input.current_answers;
    if input.step_index == 1 && !answers.contains_key(&0) {
        return err_json(400, "Question 1 must be answered before Question 2.");
    }
    let prev_branch = answers.get(&0).map(|&q1| branch_key_for_q1(q1).to_string());
    let q1_for_lookup = if input.step_index == 0 {
        Some(input.answer_index)
    } else {
        answers.get(&0).copied()
    };
    let Some(question) = question_for_step(input.step_index, q1_for_lookup) else {
        return err_json(400, "Invalid quiz step.");
    };
    if input.answer_index >= question.options.len() {
        return err_json(400, "answer_index out of bounds for this question.");
    }

    answers.insert(input.step_index, input.answer_index);

    let mut branch_changed = false;
    let mut pruned_q2_key = None;
    let mut bypassed_q2_keys = Vec::new();
    let new_branch = answers
        .get(&0)
        .map(|&q1| branch_key_for_q1(q1).to_string())
        .unwrap_or_else(|| "heat_trap".to_string());

    if input.step_index == 0 {
        if let Some(ref old_b) = prev_branch {
            if old_b != &new_branch {
                branch_changed = true;
                answers.remove(&1);
                pruned_q2_key = Some(q2_for_branch(old_b).key);
            }
        }
        for b in all_branch_keys() {
            if b != new_branch {
                bypassed_q2_keys.push(q2_for_branch(b).key);
            }
        }
    }

    let answered_count = answers.len();
    let completed = (0..TOTAL_QUIZ_STEPS).all(|s| answers.contains_key(&s));
    let next_step = (0..TOTAL_QUIZ_STEPS).find(|s| !answers.contains_key(s));
    let next_question = next_step.and_then(|s| question_for_step(s, answers.get(&0).copied()));

    ok_json(&ValidateAnswerOutput {
        answers,
        step_index: input.step_index,
        question_key: question.key,
        branch_key: new_branch,
        answer_index: input.answer_index,
        answered_count,
        total_steps: TOTAL_QUIZ_STEPS,
        completed,
        branch_changed,
        pruned_q2_key,
        bypassed_q2_keys,
        next_question,
    })
}

#[derive(Deserialize)]
struct AnswersInput {
    answers: BTreeMap<usize, usize>,
}

fn op_deterministic_brief(payload: Value) -> String {
    let input: AnswersInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid answers payload: {e}")),
    };
    let branch_key = input
        .answers
        .get(&0)
        .map(|&q1| branch_key_for_q1(q1))
        .unwrap_or("heat_trap");
    let brief = deterministic_sleep_brief(&input.answers);
    ok_json(&json!({ "branch_key": branch_key, "brief": brief }))
}

#[derive(Deserialize)]
struct BriefCheckInput {
    brief: SleepBrief,
}

fn op_check_safe_brief(payload: Value) -> String {
    let input: BriefCheckInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid brief payload: {e}")),
    };
    ok_json(&json!({ "safe": is_safe_brief(&input.brief) }))
}

#[derive(Deserialize)]
struct PolicyPriorInput {
    version: String,
}

fn op_policy_prior(payload: Value) -> String {
    let input: PolicyPriorInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid policy_prior payload: {e}")),
    };
    let policy = BanditPolicy::default_prior(&input.version);
    ok_json(&policy)
}

#[derive(Deserialize)]
struct AssignDiscountInput {
    policy: BanditPolicy,
    answers: BTreeMap<usize, usize>,
    seed_lo: u32,
    seed_hi: u32,
}

fn op_assign_discount(payload: Value) -> String {
    let input: AssignDiscountInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid assign_discount payload: {e}")),
    };
    let seed = ((input.seed_hi as u64) << 32) | (input.seed_lo as u64);
    let mut rng = StdRng::seed_from_u64(seed);
    let decision: AssignmentDecision =
        assign_discount_for_context(&mut rng, &input.policy, &input.answers);
    if !is_valid_discount_tier(decision.discount_cents) {
        return err_json(500, "Discount policy violated pricing floor invariant.");
    }
    ok_json(&decision)
}

#[derive(Deserialize)]
struct RefitPolicyInput {
    observations: Vec<RawObservation>,
    policy_version: String,
    existing_snapshot_count: usize,
    now_ms: i64,
    bandit_net_contribution_cents: f64,
    random_net_contribution_cents: f64,
    #[serde(default)]
    arm_counts: Option<[usize; 2]>,
    #[serde(default)]
    holdout_discount_counts: Option<[usize; 3]>,
    #[serde(default)]
    current_policy: Option<BanditPolicy>,
}

#[derive(Deserialize)]
struct RawObservation {
    answers: BTreeMap<usize, usize>,
    discount_cents: i64,
    converted_7d: bool,
}

fn op_refit_policy(payload: Value) -> String {
    let input: RefitPolicyInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid refit_policy payload: {e}")),
    };
    let arm_counts = input.arm_counts.unwrap_or([0, 0]);
    let holdout_counts = input.holdout_discount_counts.unwrap_or([0, 0, 0]);
    let gate = orion_stats::SrmPromotionGate::evaluate(
        &arm_counts,
        &[RANDOM_HOLDOUT_PROB, 1.0 - RANDOM_HOLDOUT_PROB],
        &holdout_counts,
        &[1.0, 1.0, 1.0],
        orion_stats::PROMOTION_MIN_N,
    );

    let obs: Vec<OfferObservation> = input
        .observations
        .into_iter()
        .map(|o| OfferObservation {
            segment: SegmentKey::from_answers(&o.answers),
            discount_cents: o.discount_cents,
            converted_7d: o.converted_7d,
        })
        .collect();
    let mature_observations = obs.len();
    let srm_blocked = !gate.allowed;
    let policy = if srm_blocked {
        input
            .current_policy
            .unwrap_or_else(|| BanditPolicy::default_prior("v1-srm-frozen"))
    } else if obs.is_empty() {
        BanditPolicy::default_prior(&input.policy_version)
    } else {
        refit_from_observations(&obs, &input.policy_version)
    };
    let allocs = policy_allocation_summary(&policy);
    let denom = allocs.len().max(1) as f64;
    let mut s300 = 0.0;
    let mut s600 = 0.0;
    let mut s1000 = 0.0;
    let mut segment_winners = BTreeMap::new();
    for a in &allocs {
        s300 += *a.arm_win_probabilities.get(&300).unwrap_or(&0.0);
        s600 += *a.arm_win_probabilities.get(&600).unwrap_or(&0.0);
        s1000 += *a.arm_win_probabilities.get(&1000).unwrap_or(&0.0);
        segment_winners.insert(a.segment.as_str().to_string(), a.winning_discount_cents);
    }
    let snapshot = PolicyPoint {
        policy_version: policy.policy_version.clone(),
        day_index: input.existing_snapshot_count + 1,
        timestamp_ms: input.now_ms,
        mature_observations,
        share_300: s300 / denom,
        share_600: s600 / denom,
        share_1000: s1000 / denom,
        bandit_net_contribution_cents: input.bandit_net_contribution_cents,
        random_net_contribution_cents: input.random_net_contribution_cents,
        segment_winners,
    };
    ok_json(&json!({
        "policy": policy,
        "snapshot": snapshot,
        "promoted": !srm_blocked,
        "srm_blocked": srm_blocked,
        "srm_reason": gate.reason,
        "arm_srm": gate.arm_srm,
        "holdout_srm": gate.holdout_srm,
    }))
}

#[derive(Deserialize)]
struct BuildRealReportInput {
    now_ms: i64,
    visits: Vec<RecordVisit>,
    exposures: Vec<RecordExposure>,
    offers: Vec<RawRealOffer>,
    orders: Vec<RecordOrder>,
    events: Vec<RecordEvent>,
    policy_history: Vec<PolicyPoint>,
}

#[derive(Deserialize)]
struct RawRealOffer {
    offer_id: String,
    attempt_id: String,
    visit_id: String,
    person_id: String,
    email: String,
    offer_code: String,
    arm: String,
    discount_cents: i64,
    list_price_cents: i64,
    final_price_cents: i64,
    propensity_score: f64,
    policy_version: String,
    answers: BTreeMap<usize, usize>,
    offered_at: i64,
    reminder_opt_in: bool,
    unsubscribed: bool,
    reminder_status: String,
    is_retake_return: bool,
}

fn op_build_real_report(payload: Value) -> String {
    let input: BuildRealReportInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid build_real_report payload: {e}")),
    };
    let offers: Vec<RecordOffer> = input
        .offers
        .into_iter()
        .map(|o| {
            let segment_key = SegmentKey::from_answers(&o.answers);
            RecordOffer {
                offer_id: o.offer_id,
                attempt_id: o.attempt_id,
                visit_id: o.visit_id,
                person_id: o.person_id,
                email: o.email,
                offer_code: o.offer_code,
                arm: o.arm,
                discount_cents: o.discount_cents,
                list_price_cents: o.list_price_cents,
                final_price_cents: o.final_price_cents,
                propensity_score: o.propensity_score,
                policy_version: o.policy_version,
                segment_key,
                answers: o.answers,
                offered_at: o.offered_at,
                reminder_opt_in: o.reminder_opt_in,
                unsubscribed: o.unsubscribed,
                reminder_status: o.reminder_status,
                is_retake_return: o.is_retake_return,
                is_synthetic: false,
            }
        })
        .collect();
    let report: TeamReport = compute_team_report(
        "real",
        input.now_ms,
        &input.visits,
        &input.exposures,
        &offers,
        &input.orders,
        &input.events,
        &input.policy_history,
    );
    ok_json(&report)
}

thread_local! {
    static SYNTHETIC_DS_CACHE: RefCell<Option<(i64, u32, SyntheticDataset)>> = const { RefCell::new(None) };
}

fn with_synthetic_dataset<T>(
    now_ms: i64,
    extra_batches: u32,
    f: impl FnOnce(&SyntheticDataset) -> T,
) -> T {
    let clamped = extra_batches.min(MAX_SYNTHETIC_EXTRA_BATCHES);
    SYNTHETIC_DS_CACHE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let needs_rebuild = match guard.as_ref() {
            Some((cached_now, cached_batches, _)) => {
                *cached_now != now_ms || clamped < *cached_batches
            }
            None => true,
        };
        if needs_rebuild {
            let mut ds =
                generate_synthetic_dataset(now_ms, SYNTHETIC_INITIAL_VISITORS, SYNTHETIC_SEED);
            for _ in 0..clamped {
                append_synthetic_batch(&mut ds, now_ms, 500);
            }
            *guard = Some((now_ms, clamped, ds));
        } else if let Some((_, cached_batches, ds)) = guard.as_mut() {
            while *cached_batches < clamped {
                append_synthetic_batch(ds, now_ms, 500);
                *cached_batches += 1;
            }
        }
        if let Some((_, _, ds)) = guard.as_ref() {
            f(ds)
        } else {
            let fallback =
                generate_synthetic_dataset(now_ms, SYNTHETIC_INITIAL_VISITORS, SYNTHETIC_SEED);
            f(&fallback)
        }
    })
}

#[derive(Deserialize)]
struct SyntheticInput {
    now_ms: i64,
    #[serde(default)]
    extra_batches: u32,
}

fn op_synthetic_report(payload: Value) -> String {
    let input: SyntheticInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_report payload: {e}")),
    };
    with_synthetic_dataset(input.now_ms, input.extra_batches, |ds| {
        let report = compute_team_report(
            "synthetic",
            input.now_ms,
            &ds.visits,
            &ds.exposures,
            &ds.offers,
            &ds.orders,
            &ds.events,
            &ds.policy_history,
        );
        ok_json(&report)
    })
}

#[derive(Deserialize)]
struct SyntheticVisitorsInput {
    now_ms: i64,
    #[serde(default)]
    extra_batches: u32,
    #[serde(default)]
    query: String,
    #[serde(default)]
    all: bool,
}

#[derive(Serialize)]
struct VisitorSearchMatch {
    email: String,
    person_id: String,
    offer_code: String,
    discount_cents: i64,
    arm: String,
    purchased: bool,
    unsubscribed: bool,
    offered_at: i64,
    source: String,
    campaign: String,
    ad_id: String,
    is_synthetic: bool,
}

const MAX_SYNTHETIC_VISITOR_MATCHES: usize = 50;

fn contains_ascii_case_insensitive(haystack: &str, needle: &str) -> bool {
    let h = haystack.as_bytes();
    let n = needle.as_bytes();
    if n.is_empty() {
        return true;
    }
    h.windows(n.len()).any(|w| w.eq_ignore_ascii_case(n))
}

fn op_synthetic_visitors(payload: Value) -> String {
    let input: SyntheticVisitorsInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_visitors payload: {e}")),
    };
    with_synthetic_dataset(input.now_ms, input.extra_batches, |ds| {
        let q = input.query.trim().to_ascii_lowercase();
        let visit_by_id: HashMap<&str, &RecordVisit> =
            ds.visits.iter().map(|v| (v.visit_id.as_str(), v)).collect();

        let mut matched: Vec<&RecordOffer> = ds
            .offers
            .iter()
            .filter(|o| {
                if q.is_empty() {
                    return true;
                }
                let src = visit_by_id
                    .get(o.visit_id.as_str())
                    .and_then(|v| v.utm_source.as_deref())
                    .unwrap_or("direct");
                contains_ascii_case_insensitive(&o.email, &q)
                    || contains_ascii_case_insensitive(&o.offer_code, &q)
                    || contains_ascii_case_insensitive(src, &q)
            })
            .collect();
        let total = matched.len();
        let top = if !input.all && matched.len() > MAX_SYNTHETIC_VISITOR_MATCHES {
            matched
                .select_nth_unstable_by_key(MAX_SYNTHETIC_VISITOR_MATCHES, |o| {
                    std::cmp::Reverse(o.offered_at)
                })
                .0
        } else {
            matched.as_mut_slice()
        };
        top.sort_by_key(|o| std::cmp::Reverse(o.offered_at));

        let ordered_offers: HashMap<&str, bool> = if top.is_empty() {
            HashMap::new()
        } else {
            ds.orders
                .iter()
                .map(|o| (o.offer_id.as_str(), true))
                .collect()
        };
        let matches: Vec<VisitorSearchMatch> = top
            .iter()
            .copied()
            .map(|o| {
                let v = visit_by_id.get(o.visit_id.as_str());
                VisitorSearchMatch {
                    email: o.email.clone(),
                    person_id: o.person_id.clone(),
                    offer_code: o.offer_code.clone(),
                    discount_cents: o.discount_cents,
                    arm: o.arm.clone(),
                    purchased: ordered_offers.contains_key(o.offer_id.as_str()),
                    unsubscribed: o.unsubscribed,
                    offered_at: o.offered_at,
                    source: v
                        .and_then(|x| x.utm_source.clone())
                        .unwrap_or_else(|| "direct".to_string()),
                    campaign: v.and_then(|x| x.utm_campaign.clone()).unwrap_or_default(),
                    ad_id: v.and_then(|x| x.ad_id.clone()).unwrap_or_default(),
                    is_synthetic: true,
                }
            })
            .collect();
        ok_json(&json!({ "scope": "synthetic", "total": total, "matches": matches }))
    })
}

#[derive(Deserialize)]
struct SyntheticXRayInput {
    now_ms: i64,
    #[serde(default)]
    extra_batches: u32,
    email: String,
}

fn op_synthetic_xray(payload: Value) -> String {
    let input: SyntheticXRayInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_xray payload: {e}")),
    };
    with_synthetic_dataset(input.now_ms, input.extra_batches, |ds| {
        let target = input.email.trim();
        let Some(offer) = ds
            .offers
            .iter()
            .find(|o| o.email.eq_ignore_ascii_case(target))
        else {
            return err_json(404, "Synthetic visitor not found.");
        };
        let visit = ds.visits.iter().find(|v| v.visit_id == offer.visit_id);
        let order = ds.orders.iter().find(|o| o.offer_id == offer.offer_id);
        let mut unsub_event_ts: Option<i64> = None;
        let mut events: Vec<Value> = Vec::new();
        for e in &ds.events {
            if e.person_id.as_deref() == Some(offer.person_id.as_str())
                || e.visit_id.as_deref() == Some(offer.visit_id.as_str())
            {
                if e.event_type == "unsubscribe" && unsub_event_ts.is_none() {
                    unsub_event_ts = Some(e.occurred_at);
                }
                events.push(json!({
                    "id": e.event_id,
                    "event_type": e.event_type,
                    "detail": { "synthetic": true },
                    "occurred_at": e.occurred_at,
                }));
            }
        }
        events.sort_by_key(|e| e["occurred_at"].as_i64().unwrap_or(0));

        let mut exposures: Vec<Value> = ds
            .exposures
            .iter()
            .filter(|e| e.attempt_id == offer.attempt_id)
            .map(|e| {
                json!({
                    "step_index": e.step_index,
                    "question_key": e.question_key,
                    "branch_key": e.branch_key,
                    "answer_index": e.answer_index,
                    "latency_ms": e.latency_ms,
                })
            })
            .collect();
        exposures.sort_by_key(|e| e["step_index"].as_u64().unwrap_or(0));

        let brief = deterministic_sleep_brief(&offer.answers);
        let branch_key = offer
            .answers
            .get(&0)
            .map(|&q1| branch_key_for_q1(q1).to_string());

        let welcome_created_at = offer.offered_at.min(input.now_ms);
        let welcome_sent_at = welcome_created_at.saturating_add(1_200).min(input.now_ms);
        let welcome_delivered_at = welcome_created_at.saturating_add(4_500).min(input.now_ms);
        let welcome_opened_at = welcome_created_at.saturating_add(120_000).min(input.now_ms);
        let welcome_clicked_at =
            order.map(|_| welcome_created_at.saturating_add(180_000).min(input.now_ms));
        let unsubscribed_at = if offer.unsubscribed {
            Some(
                unsub_event_ts
                    .unwrap_or_else(|| offer.offered_at.saturating_add(3_600_000))
                    .clamp(welcome_created_at, input.now_ms),
            )
        } else {
            None
        };

        let mut email_jobs = vec![json!({
            "id": format!("sim-welcome-{}", offer.offer_id),
            "job_type": "welcome_code",
            "status": "sent",
            "provider_message_id": format!("sim_msg_{}", offer.offer_id),
            "created_at": welcome_created_at,
            "sent_at": welcome_sent_at,
            "delivered_at": welcome_delivered_at,
            "opened_at": welcome_opened_at,
            "clicked_at": welcome_clicked_at,
        })];
        if offer.reminder_status.starts_with("sent") {
            let rem_floor = offer.offered_at.min(input.now_ms);
            let rem_cap = input.now_ms.saturating_sub(4_000).max(rem_floor);
            let rem_created_at = offer
                .offered_at
                .saturating_add(48 * 3_600_000)
                .clamp(rem_floor, rem_cap);
            let rem_sent_at = rem_created_at.saturating_add(1_000).min(input.now_ms);
            let rem_delivered_at = rem_created_at.saturating_add(4_000).min(input.now_ms);
            email_jobs.push(json!({
                "id": format!("sim-rem-{}", offer.offer_id),
                "job_type": "reminder_48h",
                "status": "sent",
                "provider_message_id": format!("sim_rem_{}", offer.offer_id),
                "created_at": rem_created_at,
                "sent_at": rem_sent_at,
                "delivered_at": rem_delivered_at,
                "opened_at": Value::Null,
                "clicked_at": Value::Null,
            }));
        }

        ok_json(&json!({
            "scope": "synthetic",
            "is_synthetic": true,
            "visitor_id": visit.map(|v| v.visitor_id.as_str()).unwrap_or(""),
            "person_id": offer.person_id,
            "email": offer.email,
            "created_at": visit.map(|v| v.started_at).unwrap_or(offer.offered_at),
            "reminder_opt_in": offer.reminder_opt_in,
            "unsubscribed_at": unsubscribed_at,
            "attribution": {
                "utm_source": visit.and_then(|v| v.utm_source.clone()).unwrap_or_else(|| "direct".to_string()),
                "utm_medium": visit.and_then(|v| v.utm_medium.clone()).unwrap_or_default(),
                "utm_campaign": visit.and_then(|v| v.utm_campaign.clone()).unwrap_or_default(),
                "utm_content": visit.and_then(|v| v.utm_content.clone()).unwrap_or_default(),
                "ad_id": visit.and_then(|v| v.ad_id.clone()).unwrap_or_default(),
                "referrer": visit.and_then(|v| v.referrer.clone()).unwrap_or_default(),
            },
            "branch_key": branch_key,
            "answers": offer.answers,
            "exposures": exposures,
            "ai_result": brief,
            "offer": {
                "offer_id": offer.offer_id,
                "code": offer.offer_code,
                "list_price_cents": offer.list_price_cents,
                "discount_cents": offer.discount_cents,
                "final_price_cents": offer.final_price_cents,
                "arm": offer.arm,
                "policy_version": offer.policy_version,
                "propensity_score": offer.propensity_score,
                "is_exploration": offer.arm == "random_holdout",
                "retake_count": i64::from(offer.is_retake_return),
                "unsubscribe_token": format!("synthetic-{}", offer.offer_id),
                "issued_at": offer.offered_at,
            },
            "order": order.map(|o| json!({
                "order_id": o.order_id,
                "gross_cents": o.list_price_cents,
                "discount_cents": o.discount_cents,
                "net_cents": o.net_paid_cents,
                "payment_mode": "synthetic_seed",
                "payment_ref": format!("synth_{}", o.order_id),
                "purchased_at": o.ordered_at,
            })),
            "email_jobs": email_jobs,
            "events": events,
        }))
    })
}

#[derive(Deserialize)]
struct SeedInput {
    seed_lo: u32,
    seed_hi: u32,
}

fn op_generate_code(payload: Value) -> String {
    let input: SeedInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid generate_code payload: {e}")),
    };
    let seed = ((input.seed_hi as u64) << 32) | (input.seed_lo as u64);
    let mut rng = StdRng::seed_from_u64(seed);
    let mut suffix = String::with_capacity(6);
    for _ in 0..6 {
        let idx = rng.gen_range(0..CODE_ALPHABET.len());
        suffix.push(CODE_ALPHABET[idx] as char);
    }
    ok_json(&json!({ "code": format!("ORION-{suffix}") }))
}

#[derive(Deserialize)]
struct EmailInput {
    email: String,
}

fn is_mailable_domain(domain: &str) -> bool {
    let Some((_, tld)) = domain.rsplit_once('.') else {
        return false;
    };
    !tld.chars().all(|c| c.is_ascii_digit())
        && domain.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| {
                    if c.is_ascii() {
                        c.is_ascii_alphanumeric() || c == '-'
                    } else {
                        !matches!(c, '\u{ad}' | '\u{200b}' | '\u{2060}' | '\u{feff}')
                    }
                })
        })
}

fn op_canonical_email(payload: Value) -> String {
    let input: EmailInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid email payload: {e}")),
    };
    let normalized = input.email.trim().to_lowercase();
    let valid = normalized.len() >= 5
        && normalized.len() <= 254
        && !normalized
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
        && normalized.matches('@').count() == 1
        && normalized
            .split_once('@')
            .map(|(local, domain)| {
                !local.is_empty()
                    && !local.starts_with('.')
                    && !local.ends_with('.')
                    && !local.contains("..")
                    && !local.contains(['<', '>', '"', '\'', ',', '\\'])
                    && is_mailable_domain(domain)
            })
            .unwrap_or(false);
    if !valid {
        return err_json(400, "Please enter a valid email address.");
    }
    ok_json(&json!({ "email_normalized": normalized }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canonical_email(email: &str) -> Value {
        serde_json::from_str(&dispatch_json(
            &json!({ "op": "canonical_email", "payload": { "email": email } }).to_string(),
        ))
        .unwrap()
    }

    #[test]
    fn canonical_email_rejects_undeliverable_domains() {
        for bad in [
            "z@ex.com,",
            "z@ex.com;",
            "z@ex.com.",
            "z@.ex.com",
            "z@ex..com",
            "z@ex",
            "z@excom",
            "z@ex.123",
            "z@127.0.0.1",
            "z@-ex.com",
            "z@ex-.com",
            "z@mail.-ex.com",
            "z@ex.-com",
            "z@ex.com-",
            "z@ex com.com",
            "z@ex\u{a0}x.com",
            "z@ex.com\u{200b}",
            "z@",
        ] {
            let r = canonical_email(bad);
            assert_eq!(r["ok"], false, "must reject {bad:?}");
            assert_eq!(r["status"], 400, "{bad:?}");
        }
        for c in "<>\"',\\; \t\n()[]:/!#$%&*+=?^`{|}~_".chars() {
            for bad in [
                format!("z@{c}ex.com"),
                format!("z@e{c}x.com"),
                format!("z@ex{c}.com"),
                format!("z@ex.{c}com"),
                format!("z@ex.c{c}om"),
            ] {
                assert_eq!(canonical_email(&bad)["ok"], false, "must reject {bad:?}");
            }
        }
    }

    #[test]
    fn canonical_email_keeps_valid_addresses_byte_for_byte() {
        let locals = [
            "z",
            "first.last",
            "first.last+tag",
            "a+b+c",
            "under_score",
            "dash-ed",
            "123",
            "j\u{f6}rg",
        ];
        let domains = [
            "ex.com",
            "gmail.com",
            "mail.ex.co.uk",
            "a-b.example",
            "x--y.org",
            "123.com",
            "1.2.example",
            "ex.c0m",
            "xn--bcher-kva.example",
            "b\u{fc}cher.example",
            "ex.xn--p1ai",
        ];
        for local in locals {
            for domain in domains {
                let email = format!("{local}@{domain}");
                for input in [
                    email.clone(),
                    email.to_uppercase(),
                    format!(" \t{email}\r\n"),
                ] {
                    let r = canonical_email(&input);
                    assert_eq!(r["ok"], true, "must accept {input:?}");
                    assert_eq!(r["data"]["email_normalized"], email, "{input:?}");
                }
            }
        }
    }

    #[test]
    fn wasm_dispatch_runs_quiz_bandit_and_synthetic_report() {
        let schema_raw = dispatch_json(r#"{"op":"quiz_schema"}"#);
        let schema_v: Value = serde_json::from_str(&schema_raw).unwrap();
        assert_eq!(schema_v["ok"], true);
        assert_eq!(schema_v["data"]["total_steps"], 7);

        let v1 = dispatch_json(
            r#"{"op":"validate_answer","payload":{"current_answers":{},"step_index":0,"answer_index":1}}"#,
        );
        let v1_val: Value = serde_json::from_str(&v1).unwrap();
        assert_eq!(v1_val["ok"], true);
        assert_eq!(v1_val["data"]["branch_key"], "wake_3am");

        let v2_bad = dispatch_json(
            r#"{"op":"validate_answer","payload":{"current_answers":{},"step_index":1,"answer_index":0}}"#,
        );
        let v2_bad_val: Value = serde_json::from_str(&v2_bad).unwrap();
        assert_eq!(v2_bad_val["ok"], false);
        assert_eq!(v2_bad_val["status"], 400);

        let prior_raw = dispatch_json(r#"{"op":"policy_prior","payload":{"version":"v1-cf"}}"#);
        let prior_val: Value = serde_json::from_str(&prior_raw).unwrap();
        let assign_raw = dispatch_json(
            &json!({
                "op": "assign_discount",
                "payload": {
                    "policy": prior_val["data"],
                    "answers": { "0": 1, "1": 1, "2": 0, "3": 2, "4": 1, "5": 0, "6": 0 },
                    "seed_lo": 42,
                    "seed_hi": 99
                }
            })
            .to_string(),
        );
        let assign_val: Value = serde_json::from_str(&assign_raw).unwrap();
        assert_eq!(assign_val["ok"], true);
        let d = assign_val["data"]["discount_cents"].as_i64().unwrap();
        assert!(DISCOUNT_TIERS_CENTS.contains(&d));

        let synth_raw = dispatch_json(
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#,
        );
        let synth_val: Value = serde_json::from_str(&synth_raw).unwrap();
        assert_eq!(synth_val["ok"], true);
        assert_eq!(synth_val["data"]["kpis"]["total_visits"], 3600);
        assert_eq!(
            synth_val["data"]["intent_leaderboard"]
                .as_array()
                .unwrap()
                .len(),
            40
        );
        assert!(synth_val["data"]["kpis"]["total_orders"].as_u64().unwrap() > 0);
        assert!(!synth_val["data"]["policy_summary"]
            .as_array()
            .unwrap()
            .is_empty());

        let srm = &synth_val["data"]["srm"];
        for (check, min_n) in [
            ("arm_split", 20),
            ("random_price_split", 20),
            ("promotion_gate", 30),
        ] {
            assert_eq!(srm[check]["min_n"], min_n, "{check}");
            assert_eq!(srm[check]["status"], "passed", "{check}");
            assert!(srm[check]["total_n"].as_u64().unwrap() >= min_n, "{check}");
        }

        // CAC-to-Zero attribution fields & zero-CAC partner referral channel
        let ad_rows = synth_val["data"]["ad_attribution"].as_array().unwrap();
        assert!(!ad_rows.is_empty());
        let mut saw_zero_cac_referral = false;
        let mut saw_paid_channel = false;
        for row in ad_rows {
            let max_cac = row["max_cac_cents"].as_i64().unwrap();
            assert!(max_cac >= 0, "max_cac_cents must be non-negative");
            let is_zero_cac = row["is_zero_cac"].as_bool().unwrap();
            let action = row["channel_action"].as_str().unwrap();
            assert!(
                ["organic", "scale", "hold", "pause"].contains(&action),
                "unexpected channel_action: {action}"
            );
            if is_zero_cac {
                assert_eq!(action, "organic");
            } else {
                assert_ne!(action, "organic");
                saw_paid_channel = true;
            }
            if row["source"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("referral"))
            {
                assert!(
                    is_zero_cac,
                    "referral channel must have is_zero_cac == true"
                );
                assert_eq!(action, "organic");
                assert!(row["visits"].as_u64().unwrap() > 0);
                saw_zero_cac_referral = true;
            }
        }
        assert!(
            saw_zero_cac_referral,
            "synthetic_report ad_attribution must include a zero-CAC referral channel"
        );
        assert!(
            saw_paid_channel,
            "synthetic_report ad_attribution must also include paid channels"
        );

        // Email validation rejects malformed/injection inputs
        for bad in [
            "a@b@c.com",
            "a..b@c.com",
            "a@b..com",
            "a\nb@c.com",
            ".a@b.com",
            "a<b@c.com",
            "a>b@c.com",
            "a\"b@c.com",
            "a'b@c.com",
            "a,b@c.com",
            "a\\b@c.com",
        ] {
            let r: Value = serde_json::from_str(&dispatch_json(
                &json!({ "op": "canonical_email", "payload": { "email": bad } }).to_string(),
            ))
            .unwrap();
            assert_eq!(r["ok"], false, "Must reject malformed email: {bad}");
        }

        // Synthetic search matches utm_source and X-Ray returns non-empty visitor_id
        let vis_val: Value = serde_json::from_str(&dispatch_json(
            r#"{"op":"synthetic_visitors","payload":{"now_ms":1798500000000,"extra_batches":0,"query":"google"}}"#,
        ))
        .unwrap();
        let matches = vis_val["data"]["matches"].as_array().unwrap();
        assert!(!matches.is_empty());
        let first_email = matches[0]["email"].as_str().unwrap();
        let xray_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_xray",
                "payload": { "now_ms": 1798500000000_i64, "extra_batches": 0, "email": first_email }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(xray_val["ok"], true);
        assert!(!xray_val["data"]["visitor_id"].as_str().unwrap().is_empty());

        // Synthetic reminder_48h timestamps never exceed now_ms (including 24-48h offers)
        let now_ms = 1_798_500_000_000_i64;
        let recent_sent_offer = with_synthetic_dataset(now_ms, 0, |ds| {
            ds.offers
                .iter()
                .find(|o| {
                    o.reminder_status.starts_with("sent")
                        && (now_ms - o.offered_at) < 48 * 3_600_000
                        && ds
                            .offers
                            .iter()
                            .find(|first| first.email.eq_ignore_ascii_case(&o.email))
                            .is_some_and(|first| first.offer_id == o.offer_id)
                })
                .map(|o| (o.email.clone(), o.offered_at))
        });
        let (recent_email, recent_offered_at) = recent_sent_offer.unwrap();
        let recent_xray: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_xray",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "email": recent_email }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(recent_xray["ok"], true);
        let rem_job = recent_xray["data"]["email_jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|j| j["job_type"] == "reminder_48h")
            .unwrap();
        let rem_created = rem_job["created_at"].as_i64().unwrap();
        let rem_sent = rem_job["sent_at"].as_i64().unwrap();
        let rem_delivered = rem_job["delivered_at"].as_i64().unwrap();
        assert!(rem_created >= recent_offered_at);
        assert!(rem_created <= rem_sent);
        assert!(rem_sent <= rem_delivered);
        assert!(rem_delivered <= now_ms);

        // Synthetic report exposes 5-fold cross-validated L2 logistic model calibration metrics
        assert!(
            synth_val["data"]["model_calibration"]["roc_auc"]
                .as_f64()
                .unwrap()
                > 0.55
        );
        assert_eq!(
            synth_val["data"]["model_calibration"]["method"]
                .as_str()
                .unwrap(),
            "l2_logistic_cv5"
        );

        // SRM promotion gate blocks skewed arm splits and promotes balanced splits
        let blocked: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "refit_policy",
                "payload": {
                    "observations": [],
                    "policy_version": "v2-test",
                    "existing_snapshot_count": 0,
                    "now_ms": 1798500000000_i64,
                    "bandit_net_contribution_cents": 200.0,
                    "random_net_contribution_cents": 180.0,
                    "arm_counts": [5, 95],
                    "holdout_discount_counts": [2, 2, 1],
                    "current_policy": prior_val["data"]
                }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(blocked["ok"], true);
        assert_eq!(blocked["data"]["srm_blocked"], true);
        assert_eq!(blocked["data"]["promoted"], false);
        assert_eq!(blocked["data"]["policy"]["policy_version"], "v1-cf");

        let allowed: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "refit_policy",
                "payload": {
                    "observations": [],
                    "policy_version": "v2-test",
                    "existing_snapshot_count": 0,
                    "now_ms": 1798500000000_i64,
                    "bandit_net_contribution_cents": 200.0,
                    "random_net_contribution_cents": 180.0,
                    "arm_counts": [31, 69],
                    "holdout_discount_counts": [10, 11, 10],
                    "current_policy": prior_val["data"]
                }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(allowed["ok"], true);
        assert_eq!(allowed["data"]["srm_blocked"], false);
        assert_eq!(allowed["data"]["promoted"], true);
        assert_eq!(allowed["data"]["policy"]["policy_version"], "v2-test");
        let expected_ratios = allowed["data"]["arm_srm"]["expected_ratios"]
            .as_array()
            .unwrap();
        assert_eq!(expected_ratios.len(), 2);
        assert!((expected_ratios[0].as_f64().unwrap() - RANDOM_HOLDOUT_PROB).abs() < 1e-12);
        assert!((expected_ratios[1].as_f64().unwrap() - (1.0 - RANDOM_HOLDOUT_PROB)).abs() < 1e-12);
    }

    #[test]
    fn boxed_slice_ffi_allocation_matches_wasm_dealloc_layout() {
        let output = dispatch_json(r#"{"op":"constants"}"#);
        let expected = output.clone();
        let boxed = output.into_bytes().into_boxed_slice();
        assert!(!boxed.is_empty());
        let len = boxed.len();
        let ptr = Box::into_raw(boxed) as *mut u8;
        // SAFETY: `ptr` comes from `Box::into_raw` on a non-empty `Box<[u8]>` of length `len`,
        // so `ptr..ptr+len` is valid initialized UTF-8 with exact allocation capacity `len`.
        let roundtrip = unsafe {
            let slice = std::slice::from_raw_parts(ptr, len);
            let s = std::str::from_utf8(slice).unwrap().to_string();
            wasm_dealloc(ptr, len);
            s
        };
        assert_eq!(roundtrip, expected);
    }

    #[test]
    fn synthetic_visitors_returns_top_50_sorted_desc_and_matches_ascii_case_insensitively() {
        let now_ms = 1_798_500_000_000_i64;
        let all_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "" }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(all_val["ok"], true);
        let total = all_val["data"]["total"].as_u64().unwrap();
        let matches = all_val["data"]["matches"].as_array().unwrap();
        assert!(total > 50);
        assert_eq!(matches.len(), 50);

        let export_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "", "all": true }
            })
            .to_string(),
        ))
        .unwrap();
        let export_rows = export_val["data"]["matches"].as_array().unwrap();
        assert_eq!(export_val["data"]["total"].as_u64().unwrap(), total);
        assert_eq!(export_rows.len() as u64, total);
        assert!(export_rows.iter().all(|r| r["is_synthetic"] == true));
        assert!(export_rows
            .windows(2)
            .all(|p| p[0]["offered_at"].as_i64() >= p[1]["offered_at"].as_i64()));
        for pair in matches.windows(2) {
            let a = pair[0]["offered_at"].as_i64().unwrap();
            let b = pair[1]["offered_at"].as_i64().unwrap();
            assert!(a >= b);
        }

        let max_offered_at = with_synthetic_dataset(now_ms, 0, |ds| {
            ds.offers.iter().map(|o| o.offered_at).max().unwrap()
        });
        assert_eq!(matches[0]["offered_at"].as_i64().unwrap(), max_offered_at);

        let upper_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "  GoOgLe  " }
            })
            .to_string(),
        ))
        .unwrap();
        let lower_val: Value = serde_json::from_str(&dispatch_json(
            &json!({
                "op": "synthetic_visitors",
                "payload": { "now_ms": now_ms, "extra_batches": 0, "query": "google" }
            })
            .to_string(),
        ))
        .unwrap();
        assert_eq!(upper_val["data"]["total"], lower_val["data"]["total"]);
        assert!(upper_val["data"]["total"].as_u64().unwrap() > 0);
        assert!(contains_ascii_case_insensitive("ORION-AB12CD", "ab12"));
        assert!(!contains_ascii_case_insensitive("ab", "abc"));
        assert!(contains_ascii_case_insensitive("", ""));
    }

    #[test]
    fn synthetic_xray_clamps_welcome_and_unsubscribe_timestamps_to_now_ms() {
        let now_ms = 1_798_500_000_000_i64;
        let target_emails: Vec<String> = with_synthetic_dataset(now_ms, 0, |ds| {
            let mut sorted: Vec<&RecordOffer> = ds.offers.iter().collect();
            sorted.sort_by_key(|o| std::cmp::Reverse(o.offered_at));
            let mut emails: Vec<String> = sorted.iter().take(15).map(|o| o.email.clone()).collect();
            for o in &ds.offers {
                if o.unsubscribed && (now_ms - o.offered_at) < 3_600_000 {
                    emails.push(o.email.clone());
                }
            }
            if let Some(unsub) = ds.offers.iter().find(|o| o.unsubscribed) {
                emails.push(unsub.email.clone());
            }
            if let Some(off) = ds
                .orders
                .first()
                .and_then(|ord| ds.offers.iter().find(|o| o.offer_id == ord.offer_id))
            {
                emails.push(off.email.clone());
            }
            emails
        });
        assert!(!target_emails.is_empty());

        for email in target_emails {
            let xray_val: Value = serde_json::from_str(&dispatch_json(
                &json!({
                    "op": "synthetic_xray",
                    "payload": { "now_ms": now_ms, "extra_batches": 0, "email": email }
                })
                .to_string(),
            ))
            .unwrap();
            assert_eq!(xray_val["ok"], true);
            if let Some(unsub_at) = xray_val["data"]["unsubscribed_at"].as_i64() {
                assert!(unsub_at <= now_ms);
            }
            let jobs = xray_val["data"]["email_jobs"].as_array().unwrap();
            for job in jobs {
                for field in [
                    "created_at",
                    "sent_at",
                    "delivered_at",
                    "opened_at",
                    "clicked_at",
                ] {
                    if let Some(ts) = job[field].as_i64() {
                        assert!(ts <= now_ms);
                    }
                }
                if job["job_type"] == "welcome_code" {
                    let created = job["created_at"].as_i64().unwrap();
                    let sent = job["sent_at"].as_i64().unwrap();
                    let delivered = job["delivered_at"].as_i64().unwrap();
                    let opened = job["opened_at"].as_i64().unwrap();
                    assert!(created <= sent);
                    assert!(sent <= delivered);
                    assert!(delivered <= opened);
                    assert!(opened <= now_ms);
                    if let Some(clicked) = job["clicked_at"].as_i64() {
                        assert!(opened <= clicked);
                        assert!(clicked <= now_ms);
                    }
                }
            }
        }
    }
}
