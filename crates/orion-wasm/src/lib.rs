//! Pure-Rust WebAssembly engine exporting Orient Sleep quiz FSM, bandit policy, BH-FDR/DR analytics, and synthetic cohorts to Cloudflare Workers.

use orion_core::{
    all_branch_keys, branch_key_for_q1, deterministic_sleep_brief, is_safe_brief,
    is_valid_discount_tier, q2_for_branch, question_for_step, quiz_schema, QuizQuestion,
    SleepBrief, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, QUIZ_VERSION, TEST_PRICE_CENTS,
    TOTAL_QUIZ_STEPS,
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
    let mut out_bytes = output.into_bytes();
    out_bytes.shrink_to_fit();
    let ptr = out_bytes.as_mut_ptr() as u64;
    let len = out_bytes.len() as u64;
    std::mem::forget(out_bytes);
    (ptr << 32) | len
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
        &[0.30, 0.70],
        &holdout_counts,
        &[1.0, 1.0, 1.0],
        30,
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

fn op_synthetic_visitors(payload: Value) -> String {
    let input: SyntheticVisitorsInput = match serde_json::from_value(payload) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_visitors payload: {e}")),
    };
    with_synthetic_dataset(input.now_ms, input.extra_batches, |ds| {
        let q = input.query.trim().to_lowercase();
        let ordered_offers: HashMap<&str, bool> = ds
            .orders
            .iter()
            .map(|o| (o.offer_id.as_str(), true))
            .collect();
        let visit_by_id: HashMap<&str, &RecordVisit> =
            ds.visits.iter().map(|v| (v.visit_id.as_str(), v)).collect();

        let mut matches: Vec<VisitorSearchMatch> = ds
            .offers
            .iter()
            .filter(|o| {
                if q.is_empty() {
                    return true;
                }
                let src = visit_by_id
                    .get(o.visit_id.as_str())
                    .and_then(|v| v.utm_source.as_deref())
                    .unwrap_or("direct")
                    .to_lowercase();
                o.email.to_lowercase().contains(&q)
                    || o.offer_code.to_lowercase().contains(&q)
                    || src.contains(&q)
            })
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
        matches.sort_by_key(|a| std::cmp::Reverse(a.offered_at));
        let total = matches.len();
        matches.truncate(50);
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
        let target = input.email.trim().to_lowercase();
        let Some(offer) = ds.offers.iter().find(|o| o.email.to_lowercase() == target) else {
            return err_json(404, "Synthetic visitor not found.");
        };
        let visit = ds.visits.iter().find(|v| v.visit_id == offer.visit_id);
        let order = ds.orders.iter().find(|o| o.offer_id == offer.offer_id);
        let mut events: Vec<Value> = ds
            .events
            .iter()
            .filter(|e| {
                e.person_id.as_deref() == Some(offer.person_id.as_str())
                    || e.visit_id.as_deref() == Some(offer.visit_id.as_str())
            })
            .map(|e| {
                json!({
                    "id": e.event_id,
                    "event_type": e.event_type,
                    "detail": { "synthetic": true },
                    "occurred_at": e.occurred_at,
                })
            })
            .collect();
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

        let mut email_jobs = vec![json!({
            "id": format!("sim-welcome-{}", offer.offer_id),
            "job_type": "welcome_code",
            "status": "sent",
            "provider_message_id": format!("sim_msg_{}", offer.offer_id),
            "created_at": offer.offered_at,
            "sent_at": offer.offered_at + 1_200,
            "delivered_at": offer.offered_at + 4_500,
            "opened_at": offer.offered_at + 120_000,
            "clicked_at": if order.is_some() { Some(offer.offered_at + 180_000) } else { None },
        })];
        if offer.reminder_status.starts_with("sent") {
            email_jobs.push(json!({
                "id": format!("sim-rem-{}", offer.offer_id),
                "job_type": "reminder_48h",
                "status": "sent",
                "provider_message_id": format!("sim_rem_{}", offer.offer_id),
                "created_at": offer.offered_at + 48 * 3_600_000,
                "sent_at": offer.offered_at + 48 * 3_600_000 + 1_000,
                "delivered_at": offer.offered_at + 48 * 3_600_000 + 4_000,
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
            "unsubscribed_at": if offer.unsubscribed { Some(offer.offered_at + 3_600_000) } else { None },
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
                    && domain.contains('.')
                    && !domain.starts_with('.')
                    && !domain.ends_with('.')
                    && !domain.contains("..")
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

        // Email validation rejects malformed/injection inputs
        for bad in [
            "a@b@c.com",
            "a..b@c.com",
            "a@b..com",
            "a\nb@c.com",
            ".a@b.com",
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
    }
}
