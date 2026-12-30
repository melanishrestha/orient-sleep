//! Pure-Rust WebAssembly engine exporting Orient Sleep quiz FSM, bandit policy, BH-FDR/DR analytics, and synthetic cohorts to Cloudflare Workers.

use orion_core::{
    all_branch_keys, branch_key_for_q1, deterministic_sleep_brief, is_safe_brief,
    is_valid_discount_tier, q2_for_branch, question_for_step, quiz_schema, QuizQuestion,
    SleepBrief, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS, QUIZ_VERSION, RANDOM_HOLDOUT_PROB,
    TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use orion_stats::simulator::{generate_synthetic_dataset_with_batches, reminder_sent_at};
use orion_stats::{
    assign_discount_with_answers, compute_onboarding, compute_team_report,
    onboarding::LandingCount, policy_allocation_summary, refit_from_observations,
    sequential_srm_evalue, simulate_answer_changes, stable_sort, visitor_timeline, AnswerChange,
    AssignmentDecision, BanditPolicy, BetaArm, CheckoutStart, ContextualPricingModel,
    LandingSource, LandingViews, OfferObservation, OnboardingInput, OnboardingReport, PolicyPoint,
    RecordEvent, RecordExposure, RecordOffer, RecordOrder, RecordVisit, SegmentKey, SrmCheck,
    SyntheticDataset, TeamReport,
};
use rand::{rngs::StdRng, Rng, SeedableRng};
use serde::Serialize;
use serde_json::{Map, Value};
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

mod val_de {
    use super::{
        AnswerChange, BTreeMap, BanditPolicy, BetaArm, CheckoutStart, ContextualPricingModel,
        LandingCount, LandingViews, Map, OfferObservation, PolicyPoint, RecordEvent,
        RecordExposure, RecordOffer, RecordOrder, RecordVisit, SegmentKey, SleepBrief, Value,
    };

    pub fn as_obj<'a>(v: &'a Value, label: &str) -> Result<&'a Map<String, Value>, String> {
        v.as_object()
            .ok_or_else(|| format!("expected object for {label}"))
    }

    fn val_str(v: &Value, key: &str) -> Result<String, String> {
        v.as_str()
            .map(str::to_string)
            .ok_or_else(|| format!("expected string for `{key}`"))
    }

    fn val_i64(v: &Value, key: &str) -> Result<i64, String> {
        v.as_i64()
            .ok_or_else(|| format!("expected integer for `{key}`"))
    }

    fn val_u32(v: &Value, key: &str) -> Result<u32, String> {
        let n = v
            .as_u64()
            .ok_or_else(|| format!("expected integer for `{key}`"))?;
        u32::try_from(n).map_err(|_| format!("integer out of range for `{key}`"))
    }

    fn val_usize(v: &Value, key: &str) -> Result<usize, String> {
        let n = v
            .as_u64()
            .ok_or_else(|| format!("expected integer for `{key}`"))?;
        usize::try_from(n).map_err(|_| format!("integer out of range for `{key}`"))
    }

    fn val_f64(v: &Value, key: &str) -> Result<f64, String> {
        v.as_f64()
            .ok_or_else(|| format!("expected number for `{key}`"))
    }

    fn val_bool(v: &Value, key: &str) -> Result<bool, String> {
        v.as_bool()
            .ok_or_else(|| format!("expected boolean for `{key}`"))
    }

    fn req_field<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a Value, String> {
        obj.get(key).ok_or_else(|| format!("missing field `{key}`"))
    }

    pub fn req_str(obj: &Map<String, Value>, key: &str) -> Result<String, String> {
        val_str(req_field(obj, key)?, key)
    }

    pub fn opt_str(obj: &Map<String, Value>, key: &str) -> Result<Option<String>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => val_str(v, key).map(Some),
        }
    }

    pub fn def_str(obj: &Map<String, Value>, key: &str) -> Result<String, String> {
        match obj.get(key) {
            None => Ok(String::new()),
            Some(v) => val_str(v, key),
        }
    }

    pub fn req_i64(obj: &Map<String, Value>, key: &str) -> Result<i64, String> {
        val_i64(req_field(obj, key)?, key)
    }

    pub fn opt_i64(obj: &Map<String, Value>, key: &str) -> Result<Option<i64>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => val_i64(v, key).map(Some),
        }
    }

    pub fn req_u32(obj: &Map<String, Value>, key: &str) -> Result<u32, String> {
        val_u32(req_field(obj, key)?, key)
    }

    pub fn def_u32(obj: &Map<String, Value>, key: &str) -> Result<u32, String> {
        match obj.get(key) {
            None => Ok(0),
            Some(v) => val_u32(v, key),
        }
    }

    pub fn req_usize(obj: &Map<String, Value>, key: &str) -> Result<usize, String> {
        val_usize(req_field(obj, key)?, key)
    }

    pub fn opt_usize(obj: &Map<String, Value>, key: &str) -> Result<Option<usize>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => val_usize(v, key).map(Some),
        }
    }

    pub fn req_f64(obj: &Map<String, Value>, key: &str) -> Result<f64, String> {
        val_f64(req_field(obj, key)?, key)
    }

    pub fn opt_f64(obj: &Map<String, Value>, key: &str) -> Result<Option<f64>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => val_f64(v, key).map(Some),
        }
    }

    pub fn req_bool(obj: &Map<String, Value>, key: &str) -> Result<bool, String> {
        val_bool(req_field(obj, key)?, key)
    }

    pub fn def_bool(obj: &Map<String, Value>, key: &str) -> Result<bool, String> {
        match obj.get(key) {
            None => Ok(false),
            Some(v) => val_bool(v, key),
        }
    }

    pub fn req_arr<'a>(obj: &'a Map<String, Value>, key: &str) -> Result<&'a Vec<Value>, String> {
        req_field(obj, key)?
            .as_array()
            .ok_or_else(|| format!("expected array for `{key}`"))
    }

    pub fn req_obj<'a>(
        obj: &'a Map<String, Value>,
        key: &str,
    ) -> Result<&'a Map<String, Value>, String> {
        as_obj(req_field(obj, key)?, key)
    }

    pub fn opt_obj_with<T>(
        obj: &Map<String, Value>,
        key: &str,
        f: fn(&Map<String, Value>) -> Result<T, String>,
    ) -> Result<Option<T>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => f(as_obj(v, key)?).map(Some),
        }
    }

    pub fn parse_arr<T>(
        obj: &Map<String, Value>,
        key: &str,
        f: fn(&Value) -> Result<T, String>,
    ) -> Result<Vec<T>, String> {
        let arr = req_arr(obj, key)?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            out.push(f(item)?);
        }
        Ok(out)
    }

    pub fn parse_string_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<String>, String> {
        let arr = req_arr(obj, key)?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            out.push(val_str(item, key)?);
        }
        Ok(out)
    }

    fn parse_f64_slice(arr: &[Value], key: &str) -> Result<Vec<f64>, String> {
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            out.push(val_f64(item, key)?);
        }
        Ok(out)
    }

    pub fn parse_f64_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<f64>, String> {
        parse_f64_slice(req_arr(obj, key)?, key)
    }

    pub fn def_f64_vec(obj: &Map<String, Value>, key: &str) -> Result<Vec<f64>, String> {
        match obj.get(key) {
            None => Ok(Vec::new()),
            Some(v) => {
                let arr = v
                    .as_array()
                    .ok_or_else(|| format!("expected array for `{key}`"))?;
                parse_f64_slice(arr, key)
            }
        }
    }

    pub fn opt_usize_arr<const N: usize>(
        obj: &Map<String, Value>,
        key: &str,
    ) -> Result<Option<[usize; N]>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => {
                let arr = v
                    .as_array()
                    .ok_or_else(|| format!("expected array for `{key}`"))?;
                if arr.len() != N {
                    return Err(format!("expected {N} elements for `{key}`"));
                }
                let mut out = [0_usize; N];
                for (slot, item) in out.iter_mut().zip(arr.iter()) {
                    *slot = val_usize(item, key)?;
                }
                Ok(Some(out))
            }
        }
    }

    pub fn opt_f64_arr6(obj: &Map<String, Value>, key: &str) -> Result<Option<[f64; 6]>, String> {
        match obj.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(v) => {
                let arr = v
                    .as_array()
                    .ok_or_else(|| format!("expected array for `{key}`"))?;
                if arr.len() != 6 {
                    return Err(format!("expected 6 elements for `{key}`"));
                }
                let mut out = [0.0_f64; 6];
                for (slot, item) in out.iter_mut().zip(arr.iter()) {
                    *slot = val_f64(item, key)?;
                }
                Ok(Some(out))
            }
        }
    }

    pub fn parse_answers_map(
        obj: &Map<String, Value>,
        key: &str,
    ) -> Result<BTreeMap<usize, usize>, String> {
        let map_obj = req_obj(obj, key)?;
        let mut out = BTreeMap::new();
        for (k, v) in map_obj {
            let step = k
                .parse::<usize>()
                .map_err(|_| format!("invalid answer step key `{k}`"))?;
            let ans = val_usize(v, key)?;
            out.insert(step, ans);
        }
        Ok(out)
    }

    fn parse_string_i64_map(
        obj: &Map<String, Value>,
        key: &str,
    ) -> Result<BTreeMap<String, i64>, String> {
        let map_obj = req_obj(obj, key)?;
        let mut out = BTreeMap::new();
        for (k, v) in map_obj {
            out.insert(k.clone(), val_i64(v, key)?);
        }
        Ok(out)
    }

    pub fn parse_sleep_brief(obj: &Map<String, Value>) -> Result<SleepBrief, String> {
        Ok(SleepBrief {
            headline: req_str(obj, "headline")?,
            pattern_summary: req_str(obj, "pattern_summary")?,
            physiology_insight: req_str(obj, "physiology_insight")?,
            patch_value: req_str(obj, "patch_value")?,
            tonight_experiment: req_str(obj, "tonight_experiment")?,
            advisor_question: req_str(obj, "advisor_question")?,
            curve_profile: req_str(obj, "curve_profile")?,
            result_source: req_str(obj, "result_source")?,
            model_id: req_str(obj, "model_id")?,
        })
    }

    fn parse_beta_arm(v: &Value) -> Result<BetaArm, String> {
        let obj = as_obj(v, "BetaArm")?;
        Ok(BetaArm {
            discount_cents: req_i64(obj, "discount_cents")?,
            alpha: req_f64(obj, "alpha")?,
            beta: req_f64(obj, "beta")?,
        })
    }

    fn parse_contextual_model(obj: &Map<String, Value>) -> Result<ContextualPricingModel, String> {
        Ok(ContextualPricingModel {
            intercept: req_f64(obj, "intercept")?,
            weights: parse_f64_vec(obj, "weights")?,
            temperature: req_f64(obj, "temperature")?,
            chol_l: def_f64_vec(obj, "chol_l")?,
            trained_n: req_usize(obj, "trained_n")?,
            cv_roc_auc: req_f64(obj, "cv_roc_auc")?,
            cv_brier: req_f64(obj, "cv_brier")?,
        })
    }

    pub fn parse_bandit_policy(obj: &Map<String, Value>) -> Result<BanditPolicy, String> {
        let arms_obj = req_obj(obj, "arms")?;
        let mut arms = BTreeMap::new();
        for (k, v) in arms_obj {
            let seg =
                SegmentKey::from_str_key(k).ok_or_else(|| format!("unknown segment key `{k}`"))?;
            let arr = v
                .as_array()
                .ok_or_else(|| format!("expected array for arm `{k}`"))?;
            let mut tier_arms = Vec::with_capacity(arr.len());
            for item in arr {
                tier_arms.push(parse_beta_arm(item)?);
            }
            arms.insert(seg, tier_arms);
        }
        Ok(BanditPolicy::from_parts(
            req_str(obj, "policy_version")?,
            req_f64(obj, "prior_alpha")?,
            req_f64(obj, "prior_beta")?,
            arms,
            opt_obj_with(obj, "contextual_model", parse_contextual_model)?,
            opt_f64_arr6(obj, "hierarchical_priors")?,
        ))
    }

    pub fn parse_raw_observation(v: &Value) -> Result<OfferObservation, String> {
        let obj = as_obj(v, "observation")?;
        let answers = parse_answers_map(obj, "answers")?;
        let discount_cents = req_i64(obj, "discount_cents")?;
        let converted_7d = req_bool(obj, "converted_7d")?;
        let age_days = opt_f64(obj, "age_days")?;
        Ok(OfferObservation::from_answers_with_age(
            &answers,
            discount_cents,
            converted_7d,
            age_days,
        ))
    }

    pub fn parse_real_visit(v: &Value) -> Result<RecordVisit, String> {
        let obj = as_obj(v, "visit")?;
        Ok(RecordVisit {
            visit_id: req_str(obj, "visit_id")?,
            visitor_id: req_str(obj, "visitor_id")?,
            started_at: req_i64(obj, "started_at")?,
            utm_source: opt_str(obj, "utm_source")?,
            utm_medium: opt_str(obj, "utm_medium")?,
            utm_campaign: opt_str(obj, "utm_campaign")?,
            utm_content: opt_str(obj, "utm_content")?,
            ad_id: opt_str(obj, "ad_id")?,
            referrer: opt_str(obj, "referrer")?,
            is_synthetic: req_bool(obj, "is_synthetic")?,
        })
    }

    pub fn parse_real_exposure(v: &Value) -> Result<RecordExposure, String> {
        let obj = as_obj(v, "exposure")?;
        Ok(RecordExposure {
            attempt_id: req_str(obj, "attempt_id")?,
            visit_id: req_str(obj, "visit_id")?,
            visitor_id: req_str(obj, "visitor_id")?,
            step_index: req_usize(obj, "step_index")?,
            question_key: req_str(obj, "question_key")?,
            branch_key: req_str(obj, "branch_key")?,
            shown_at: req_i64(obj, "shown_at")?,
            answered_at: opt_i64(obj, "answered_at")?,
            answer_index: opt_usize(obj, "answer_index")?,
            latency_ms: opt_i64(obj, "latency_ms")?,
            is_synthetic: req_bool(obj, "is_synthetic")?,
        })
    }

    pub fn parse_real_offer(v: &Value) -> Result<RecordOffer, String> {
        let obj = as_obj(v, "offer")?;
        let answers = parse_answers_map(obj, "answers")?;
        let segment_key = SegmentKey::from_answers(&answers);
        Ok(RecordOffer {
            offer_id: req_str(obj, "offer_id")?,
            attempt_id: req_str(obj, "attempt_id")?,
            visit_id: req_str(obj, "visit_id")?,
            person_id: req_str(obj, "person_id")?,
            email: req_str(obj, "email")?,
            offer_code: req_str(obj, "offer_code")?,
            arm: req_str(obj, "arm")?,
            discount_cents: req_i64(obj, "discount_cents")?,
            list_price_cents: req_i64(obj, "list_price_cents")?,
            final_price_cents: req_i64(obj, "final_price_cents")?,
            propensity_score: req_f64(obj, "propensity_score")?,
            policy_version: req_str(obj, "policy_version")?,
            segment_key,
            answers,
            offered_at: req_i64(obj, "offered_at")?,
            reminder_opt_in: req_bool(obj, "reminder_opt_in")?,
            unsubscribed: req_bool(obj, "unsubscribed")?,
            reminder_status: req_str(obj, "reminder_status")?,
            is_exploration: def_bool(obj, "is_exploration")?,
            is_retake_return: req_bool(obj, "is_retake_return")?,
            is_synthetic: def_bool(obj, "is_synthetic")?,
        })
    }

    pub fn parse_real_order(v: &Value) -> Result<RecordOrder, String> {
        let obj = as_obj(v, "order")?;
        Ok(RecordOrder {
            order_id: req_str(obj, "order_id")?,
            offer_id: req_str(obj, "offer_id")?,
            person_id: req_str(obj, "person_id")?,
            visit_id: req_str(obj, "visit_id")?,
            offer_code: req_str(obj, "offer_code")?,
            list_price_cents: req_i64(obj, "list_price_cents")?,
            discount_cents: req_i64(obj, "discount_cents")?,
            net_paid_cents: req_i64(obj, "net_paid_cents")?,
            cogs_cents: req_i64(obj, "cogs_cents")?,
            ordered_at: req_i64(obj, "ordered_at")?,
            advisor_call_booked: req_bool(obj, "advisor_call_booked")?,
            system_ordered: req_bool(obj, "system_ordered")?,
            system_revenue_cents: req_i64(obj, "system_revenue_cents")?,
            is_synthetic: req_bool(obj, "is_synthetic")?,
        })
    }

    pub fn parse_real_event(v: &Value) -> Result<RecordEvent, String> {
        let obj = as_obj(v, "event")?;
        Ok(RecordEvent {
            event_id: req_str(obj, "event_id")?,
            person_id: opt_str(obj, "person_id")?,
            visit_id: opt_str(obj, "visit_id")?,
            offer_id: opt_str(obj, "offer_id")?,
            event_type: req_str(obj, "event_type")?,
            occurred_at: req_i64(obj, "occurred_at")?,
            is_synthetic: req_bool(obj, "is_synthetic")?,
        })
    }

    pub fn parse_policy_point(v: &Value) -> Result<PolicyPoint, String> {
        let obj = as_obj(v, "policy_point")?;
        Ok(PolicyPoint {
            policy_version: req_str(obj, "policy_version")?,
            day_index: req_usize(obj, "day_index")?,
            timestamp_ms: req_i64(obj, "timestamp_ms")?,
            mature_observations: req_usize(obj, "mature_observations")?,
            share_300: req_f64(obj, "share_300")?,
            share_600: req_f64(obj, "share_600")?,
            share_1000: req_f64(obj, "share_1000")?,
            bandit_net_contribution_cents: req_f64(obj, "bandit_net_contribution_cents")?,
            random_net_contribution_cents: req_f64(obj, "random_net_contribution_cents")?,
            segment_winners: parse_string_i64_map(obj, "segment_winners")?,
        })
    }

    fn parse_answer_change(v: &Value) -> Result<AnswerChange, String> {
        let obj = as_obj(v, "answer_change")?;
        Ok(AnswerChange {
            attempt_id: req_str(obj, "attempt_id")?,
            question_key: req_str(obj, "question_key")?,
            from_answer: req_usize(obj, "from_answer")?,
            to_answer: req_usize(obj, "to_answer")?,
        })
    }

    fn parse_checkout_start(v: &Value) -> Result<CheckoutStart, String> {
        let obj = as_obj(v, "checkout_start")?;
        Ok(CheckoutStart {
            offer_id: req_str(obj, "offer_id")?,
            started_at: req_i64(obj, "started_at")?,
        })
    }

    fn parse_landing_count(v: &Value) -> Result<LandingCount, String> {
        let obj = as_obj(v, "landing_count")?;
        Ok(LandingCount {
            source: req_str(obj, "source")?,
            views: req_usize(obj, "views")?,
            settled_views: opt_usize(obj, "settled_views")?.unwrap_or(0),
        })
    }

    fn parse_landing_views(obj: &Map<String, Value>) -> Result<LandingViews, String> {
        Ok(LandingViews {
            recorded_since: req_i64(obj, "recorded_since")?,
            settled_before: opt_i64(obj, "settled_before")?.unwrap_or(0),
            by_source: parse_arr(obj, "by_source", parse_landing_count)?,
        })
    }

    pub struct OnboardingSignals {
        pub answer_changes: Vec<AnswerChange>,
        pub checkout_starts: Vec<CheckoutStart>,
        pub repeat_attempt_ids: Vec<String>,
        pub landing: Option<LandingViews>,
    }

    pub fn parse_onboarding_signals(obj: &Map<String, Value>) -> Result<OnboardingSignals, String> {
        Ok(OnboardingSignals {
            answer_changes: parse_arr(obj, "answer_changes", parse_answer_change)?,
            checkout_starts: parse_arr(obj, "checkout_starts", parse_checkout_start)?,
            repeat_attempt_ids: parse_string_vec(obj, "repeat_attempt_ids")?,
            landing: opt_obj_with(obj, "landing", parse_landing_views)?,
        })
    }
}

#[derive(Serialize)]
struct OkEnvelope<'a, T: Serialize> {
    ok: bool,
    data: &'a T,
}

#[derive(Serialize)]
struct ConstantsOutput {
    quiz_version: &'static str,
    total_steps: usize,
    list_price_cents: i64,
    cogs_cents: i64,
    discount_tiers_cents: [i64; 3],
}

#[derive(Serialize)]
struct DiagnosticsOutput {
    engine_version: &'static str,
    capabilities: [&'static str; 7],
    excluded_pricing_steps: [usize; 3],
    commercial_pricing_steps: [usize; 4],
}

#[derive(Serialize)]
struct DispatchError {
    ok: bool,
    status: u16,
    error: String,
}

fn ok_json<T: Serialize>(data: &T) -> String {
    serde_json::to_string(&OkEnvelope { ok: true, data })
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
    let root: Value = match serde_json::from_str(raw) {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid WASM request JSON: {e}")),
    };
    let Some(root_obj) = root.as_object() else {
        return err_json(400, "Invalid WASM request JSON: expected object");
    };
    let Some(op) = root_obj.get("op").and_then(Value::as_str) else {
        return err_json(400, "Invalid WASM request JSON: missing field `op`");
    };
    let payload = root_obj.get("payload").unwrap_or(&Value::Null);
    match op {
        "constants" => ok_json(&ConstantsOutput {
            quiz_version: QUIZ_VERSION,
            total_steps: TOTAL_QUIZ_STEPS,
            list_price_cents: TEST_PRICE_CENTS,
            cogs_cents: ESTIMATED_COGS_CENTS,
            discount_tiers_cents: DISCOUNT_TIERS_CENTS,
        }),
        "diagnostics" => ok_json(&DiagnosticsOutput {
            engine_version: "orient-causal-v2",
            capabilities: [
                "laplace_ts",
                "hierarchical_eb",
                "cadr_ope",
                "msprt_srm",
                "multi_axis_heavy_ranker",
                "voi_onboarding",
                "media_intelligence",
            ],
            excluded_pricing_steps: [0, 1, 3],
            commercial_pricing_steps: [2, 4, 5, 6],
        }),
        "quiz_schema" => ok_json(&quiz_schema()),
        "validate_answer" => op_validate_answer(payload),
        "deterministic_brief" => op_deterministic_brief(payload),
        "check_safe_brief" => op_check_safe_brief(payload),
        "policy_prior" => op_policy_prior(payload),
        "assign_discount" => op_assign_discount(payload),
        "refit_policy" => op_refit_policy(payload),
        "build_real_report" => op_build_real_report(payload),
        "synthetic_report" => op_synthetic_report(payload),
        "synthetic_visitors" => op_synthetic_visitors(payload),
        "synthetic_xray" => op_synthetic_xray(payload),
        "generate_code" => op_generate_code(payload),
        "canonical_email" => op_canonical_email(payload),
        other => err_json(400, &format!("Unknown WASM op: {other}")),
    }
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

fn op_validate_answer(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "validate_answer payload")?;
        Ok((
            val_de::parse_answers_map(obj, "current_answers")?,
            val_de::req_usize(obj, "step_index")?,
            val_de::req_usize(obj, "answer_index")?,
        ))
    })();
    let (mut answers, step_index, answer_index) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid validate_answer payload: {e}")),
    };
    if step_index >= TOTAL_QUIZ_STEPS {
        return err_json(400, "step_index out of range (must be 0..=6).");
    }
    if step_index == 1 && !answers.contains_key(&0) {
        return err_json(400, "Question 1 must be answered before Question 2.");
    }
    let prev_branch = answers.get(&0).map(|&q1| branch_key_for_q1(q1).to_string());
    let q1_for_lookup = if step_index == 0 {
        Some(answer_index)
    } else {
        answers.get(&0).copied()
    };
    let Some(question) = question_for_step(step_index, q1_for_lookup) else {
        return err_json(400, "Invalid quiz step.");
    };
    if answer_index >= question.options.len() {
        return err_json(400, "answer_index out of bounds for this question.");
    }

    answers.insert(step_index, answer_index);

    let mut branch_changed = false;
    let mut pruned_q2_key = None;
    let mut bypassed_q2_keys = Vec::new();
    let new_branch = answers
        .get(&0)
        .map(|&q1| branch_key_for_q1(q1).to_string())
        .unwrap_or_else(|| "heat_trap".to_string());

    if step_index == 0 {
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
        step_index,
        question_key: question.key,
        branch_key: new_branch,
        answer_index,
        answered_count,
        total_steps: TOTAL_QUIZ_STEPS,
        completed,
        branch_changed,
        pruned_q2_key,
        bypassed_q2_keys,
        next_question,
    })
}

#[derive(Serialize)]
struct DeterministicBriefOutput<'a> {
    branch_key: &'a str,
    brief: SleepBrief,
}

fn op_deterministic_brief(payload: &Value) -> String {
    let answers = match val_de::as_obj(payload, "answers payload")
        .and_then(|obj| val_de::parse_answers_map(obj, "answers"))
    {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid answers payload: {e}")),
    };
    let branch_key = answers
        .get(&0)
        .map(|&q1| branch_key_for_q1(q1))
        .unwrap_or("heat_trap");
    let brief = deterministic_sleep_brief(&answers);
    ok_json(&DeterministicBriefOutput { branch_key, brief })
}

#[derive(Serialize)]
struct SafeBriefOutput {
    safe: bool,
}

fn op_check_safe_brief(payload: &Value) -> String {
    let brief = match val_de::as_obj(payload, "brief payload")
        .and_then(|obj| val_de::req_obj(obj, "brief"))
        .and_then(val_de::parse_sleep_brief)
    {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid brief payload: {e}")),
    };
    let safe = is_safe_brief(&brief);
    ok_json(&SafeBriefOutput { safe })
}

fn op_policy_prior(payload: &Value) -> String {
    let version = match val_de::as_obj(payload, "policy_prior payload")
        .and_then(|obj| val_de::req_str(obj, "version"))
    {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid policy_prior payload: {e}")),
    };
    let policy = BanditPolicy::default_prior(&version);
    ok_json(&policy)
}

fn op_assign_discount(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "assign_discount payload")?;
        Ok((
            val_de::parse_bandit_policy(val_de::req_obj(obj, "policy")?)?,
            val_de::parse_answers_map(obj, "answers")?,
            val_de::req_u32(obj, "seed_lo")?,
            val_de::req_u32(obj, "seed_hi")?,
        ))
    })();
    let (policy, answers, seed_lo, seed_hi) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid assign_discount payload: {e}")),
    };
    let seed = ((seed_hi as u64) << 32) | (seed_lo as u64);
    let mut rng = StdRng::seed_from_u64(seed);
    let decision: AssignmentDecision = assign_discount_with_answers(&mut rng, &policy, &answers);
    if !is_valid_discount_tier(decision.discount_cents) {
        return err_json(500, "Discount policy violated pricing floor invariant.");
    }
    ok_json(&decision)
}

#[derive(Serialize)]
struct RefitPolicyOutput {
    policy: BanditPolicy,
    snapshot: PolicyPoint,
    promoted: bool,
    srm_blocked: bool,
    srm_reason: String,
    arm_srm: SrmCheck,
    holdout_srm: SrmCheck,
    sequential_srm_e_value: f64,
    sequential_srm_always_valid_p: f64,
    sequential_srm_alert: bool,
    pricing_mode: &'static str,
}

fn op_refit_policy(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "refit_policy payload")?;
        Ok((
            val_de::parse_arr(obj, "observations", val_de::parse_raw_observation)?,
            val_de::req_str(obj, "policy_version")?,
            val_de::req_usize(obj, "existing_snapshot_count")?,
            val_de::req_i64(obj, "now_ms")?,
            val_de::req_f64(obj, "bandit_net_contribution_cents")?,
            val_de::req_f64(obj, "random_net_contribution_cents")?,
            val_de::opt_usize_arr::<2>(obj, "arm_counts")?,
            val_de::opt_usize_arr::<3>(obj, "holdout_discount_counts")?,
            val_de::opt_obj_with(obj, "current_policy", val_de::parse_bandit_policy)?,
        ))
    })();
    let (
        obs,
        policy_version,
        existing_snapshot_count,
        now_ms,
        bandit_net_contribution_cents,
        random_net_contribution_cents,
        arm_counts_opt,
        holdout_counts_opt,
        current_policy,
    ) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid refit_policy payload: {e}")),
    };
    let arm_counts = arm_counts_opt.unwrap_or([0, 0]);
    let holdout_counts = holdout_counts_opt.unwrap_or([0, 0, 0]);
    let gate = orion_stats::SrmPromotionGate::evaluate(
        &arm_counts,
        &[RANDOM_HOLDOUT_PROB, 1.0 - RANDOM_HOLDOUT_PROB],
        &holdout_counts,
        &[1.0, 1.0, 1.0],
        orion_stats::PROMOTION_MIN_N,
    );
    let arm_seq = sequential_srm_evalue(&arm_counts, &[0.3, 0.7], 20.0);
    let holdout_seq = sequential_srm_evalue(&holdout_counts, &[1.0, 1.0, 1.0], 20.0);
    let sequential_srm_e_value = arm_seq.e_value.max(holdout_seq.e_value);
    let sequential_srm_always_valid_p = arm_seq.always_valid_p.min(holdout_seq.always_valid_p);

    let arm_n: usize = arm_counts.iter().sum();
    let holdout_n: usize = holdout_counts.iter().sum();
    let seq_arm_blocked = arm_n >= orion_stats::PROMOTION_MIN_N && arm_seq.alert;
    let seq_holdout_blocked = arm_n >= orion_stats::PROMOTION_MIN_N
        && holdout_n >= orion_stats::SRM_MIN_N
        && holdout_seq.alert;
    let seq_blocked = seq_arm_blocked || seq_holdout_blocked;

    let mature_observations = obs.len();
    let srm_blocked = !gate.allowed || seq_blocked;
    let srm_reason = if !gate.allowed {
        gate.reason
    } else if seq_arm_blocked {
        format!(
            "Blocked promotion: sequential arm split SRM alerted (e={:.2}, p_av={:.4}).",
            arm_seq.e_value, arm_seq.always_valid_p
        )
    } else if seq_holdout_blocked {
        format!(
            "Blocked promotion: sequential holdout split SRM alerted (e={:.2}, p_av={:.4}).",
            holdout_seq.e_value, holdout_seq.always_valid_p
        )
    } else {
        gate.reason
    };
    let policy = if srm_blocked {
        current_policy.unwrap_or_else(|| BanditPolicy::default_prior("v1-srm-frozen"))
    } else if obs.is_empty() {
        BanditPolicy::default_prior(&policy_version)
    } else {
        refit_from_observations(&obs, &policy_version)
    };
    let pricing_mode = policy.pricing_mode();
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
        day_index: existing_snapshot_count + 1,
        timestamp_ms: now_ms,
        mature_observations,
        share_300: s300 / denom,
        share_600: s600 / denom,
        share_1000: s1000 / denom,
        bandit_net_contribution_cents,
        random_net_contribution_cents,
        segment_winners,
    };
    ok_json(&RefitPolicyOutput {
        policy,
        snapshot,
        promoted: !srm_blocked,
        srm_blocked,
        srm_reason,
        arm_srm: gate.arm_srm,
        holdout_srm: gate.holdout_srm,
        sequential_srm_e_value,
        sequential_srm_always_valid_p,
        sequential_srm_alert: seq_blocked,
        pricing_mode,
    })
}

fn apply_onboarding_voi(report: &mut TeamReport, onboarding: &OnboardingReport) {
    let mut best: Option<(&str, f64)> = None;
    for q in &onboarding.question_value {
        if let Some(voi) = q.voi_cents_per_min {
            if voi.is_finite() && voi > 0.0 && best.is_none_or(|(_, b)| voi > b) {
                best = Some((q.question.question_key.as_str(), voi));
            }
        }
    }
    if let Some((key, voi)) = best {
        report.intelligence.top_voi_question_key = Some(key.to_string());
        report.intelligence.top_voi_cents_per_min = voi;
    }
}

/// The team report plus its `onboarding` section, serialized as one object.
#[derive(Serialize)]
struct FullReport {
    #[serde(flatten)]
    report: TeamReport,
    onboarding: OnboardingReport,
}

fn op_build_real_report(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "build_real_report payload")?;
        Ok((
            val_de::req_i64(obj, "now_ms")?,
            val_de::parse_arr(obj, "visits", val_de::parse_real_visit)?,
            val_de::parse_arr(obj, "exposures", val_de::parse_real_exposure)?,
            val_de::parse_arr(obj, "offers", val_de::parse_real_offer)?,
            val_de::parse_arr(obj, "orders", val_de::parse_real_order)?,
            val_de::parse_arr(obj, "events", val_de::parse_real_event)?,
            val_de::parse_arr(obj, "policy_history", val_de::parse_policy_point)?,
            val_de::parse_onboarding_signals(val_de::req_obj(obj, "onboarding")?)?,
        ))
    })();
    let (now_ms, visits, exposures, offers, orders, events, policy_history, onboarding_signals) =
        match parsed {
            Ok(v) => v,
            Err(e) => return err_json(400, &format!("Invalid build_real_report payload: {e}")),
        };
    if visits.iter().any(|v| v.is_synthetic)
        || exposures.iter().any(|e| e.is_synthetic)
        || offers.iter().any(|o| o.is_synthetic)
        || orders.iter().any(|o| o.is_synthetic)
        || events.iter().any(|e| e.is_synthetic)
    {
        return err_json(400, "Synthetic records in real report input.");
    }
    let onboarding = compute_onboarding(&OnboardingInput {
        now_ms,
        visits: &visits,
        exposures: &exposures,
        offers: &offers,
        orders: &orders,
        events: &events,
        answer_changes: &onboarding_signals.answer_changes,
        checkout_starts: &onboarding_signals.checkout_starts,
        repeat_attempt_ids: &onboarding_signals.repeat_attempt_ids,
        landing: LandingSource::Counter(onboarding_signals.landing.as_ref()),
    });
    let mut report: TeamReport = orion_stats::analysis::compute_team_report_with_landing(
        "real",
        now_ms,
        &visits,
        &exposures,
        &offers,
        &orders,
        &events,
        &policy_history,
        Some(&onboarding.landing),
    );
    apply_onboarding_voi(&mut report, &onboarding);
    ok_json(&FullReport { report, onboarding })
}

struct SyntheticSearchIndex {
    visit_idx_by_id: HashMap<String, usize>,
    order_idx_by_offer: HashMap<String, usize>,
    offer_idx_by_email: HashMap<String, usize>,
}

struct SyntheticXRayIndex {
    exposure_idxs_by_attempt: HashMap<String, Vec<usize>>,
    event_idxs_by_person: HashMap<String, Vec<usize>>,
    event_idxs_by_visit: HashMap<String, Vec<usize>>,
}

struct SyntheticCacheEntry {
    now_ms: i64,
    extra_batches: u32,
    dataset: SyntheticDataset,
    report_json: Option<String>,
    search_index: Option<SyntheticSearchIndex>,
    xray_index: Option<SyntheticXRayIndex>,
}

impl SyntheticCacheEntry {
    fn ensure_search_index(&mut self) {
        if self.search_index.is_some() {
            return;
        }
        let ds = &self.dataset;
        let mut visit_idx_by_id = HashMap::with_capacity(ds.visits.len());
        for (idx, visit) in ds.visits.iter().enumerate() {
            visit_idx_by_id.entry(visit.visit_id.clone()).or_insert(idx);
        }
        let mut order_idx_by_offer = HashMap::with_capacity(ds.orders.len());
        for (idx, order) in ds.orders.iter().enumerate() {
            order_idx_by_offer
                .entry(order.offer_id.clone())
                .or_insert(idx);
        }
        let mut offer_idx_by_email = HashMap::with_capacity(ds.offers.len());
        for (idx, offer) in ds.offers.iter().enumerate() {
            offer_idx_by_email
                .entry(offer.email.to_ascii_lowercase())
                .or_insert(idx);
        }
        self.search_index = Some(SyntheticSearchIndex {
            visit_idx_by_id,
            order_idx_by_offer,
            offer_idx_by_email,
        });
    }

    fn ensure_xray_index(&mut self) {
        if self.xray_index.is_some() {
            return;
        }
        let ds = &self.dataset;
        let mut exposure_idxs_by_attempt: HashMap<String, Vec<usize>> =
            HashMap::with_capacity(ds.visits.len());
        for (idx, exposure) in ds.exposures.iter().enumerate() {
            if let Some(bucket) = exposure_idxs_by_attempt.get_mut(exposure.attempt_id.as_str()) {
                bucket.push(idx);
            } else {
                let mut bucket = Vec::with_capacity(TOTAL_QUIZ_STEPS);
                bucket.push(idx);
                exposure_idxs_by_attempt.insert(exposure.attempt_id.clone(), bucket);
            }
        }
        let mut event_idxs_by_person: HashMap<String, Vec<usize>> =
            HashMap::with_capacity(ds.offers.len());
        let mut event_idxs_by_visit: HashMap<String, Vec<usize>> =
            HashMap::with_capacity(ds.visits.len());
        for (idx, event) in ds.events.iter().enumerate() {
            if let Some(pid) = event.person_id.as_deref() {
                if let Some(bucket) = event_idxs_by_person.get_mut(pid) {
                    bucket.push(idx);
                } else {
                    event_idxs_by_person.insert(pid.to_string(), vec![idx]);
                }
            }
            if let Some(vid) = event.visit_id.as_deref() {
                if let Some(bucket) = event_idxs_by_visit.get_mut(vid) {
                    bucket.push(idx);
                } else {
                    event_idxs_by_visit.insert(vid.to_string(), vec![idx]);
                }
            }
        }
        self.xray_index = Some(SyntheticXRayIndex {
            exposure_idxs_by_attempt,
            event_idxs_by_person,
            event_idxs_by_visit,
        });
    }
}

thread_local! {
    static SYNTHETIC_DS_CACHE: RefCell<Option<SyntheticCacheEntry>> = const { RefCell::new(None) };
}

fn with_synthetic_cache<T>(
    now_ms: i64,
    extra_batches: u32,
    f: impl FnOnce(&mut SyntheticCacheEntry) -> T,
) -> T {
    let clamped = extra_batches.min(MAX_SYNTHETIC_EXTRA_BATCHES);
    SYNTHETIC_DS_CACHE.with(|cell| {
        let mut guard = cell.borrow_mut();
        let needs_rebuild = match guard.as_ref() {
            Some(entry) => entry.now_ms != now_ms || clamped != entry.extra_batches,
            None => true,
        };
        if needs_rebuild {
            *guard = None;
        }
        let entry = guard.get_or_insert_with(|| {
            let ds = generate_synthetic_dataset_with_batches(
                now_ms,
                SYNTHETIC_INITIAL_VISITORS,
                SYNTHETIC_SEED,
                &vec![500; clamped as usize],
            );
            SyntheticCacheEntry {
                now_ms,
                extra_batches: clamped,
                dataset: ds,
                report_json: None,
                search_index: None,
                xray_index: None,
            }
        });
        f(entry)
    })
}

#[cfg(test)]
fn with_synthetic_dataset<T>(
    now_ms: i64,
    extra_batches: u32,
    f: impl FnOnce(&SyntheticDataset) -> T,
) -> T {
    with_synthetic_cache(now_ms, extra_batches, |entry| f(&entry.dataset))
}

fn op_synthetic_report(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "synthetic_report payload")?;
        Ok((
            val_de::req_i64(obj, "now_ms")?,
            val_de::def_u32(obj, "extra_batches")?,
        ))
    })();
    let (now_ms, extra_batches) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_report payload: {e}")),
    };
    with_synthetic_cache(now_ms, extra_batches, |entry| {
        if let Some(cached) = entry.report_json.as_ref() {
            return cached.clone();
        }
        let mut report = compute_team_report(
            "synthetic",
            now_ms,
            &entry.dataset.visits,
            &entry.dataset.exposures,
            &entry.dataset.offers,
            &entry.dataset.orders,
            &entry.dataset.events,
            &entry.dataset.policy_history,
        );
        let ds = &entry.dataset;
        let checkout_starts: Vec<CheckoutStart> = ds
            .events
            .iter()
            .filter(|e| e.event_type == "checkout_started")
            .filter_map(|e| {
                Some(CheckoutStart {
                    offer_id: e.offer_id.clone()?,
                    started_at: e.occurred_at,
                })
            })
            .collect();
        let onboarding = compute_onboarding(&OnboardingInput {
            now_ms,
            visits: &ds.visits,
            exposures: &ds.exposures,
            offers: &ds.offers,
            orders: &ds.orders,
            events: &ds.events,
            answer_changes: &simulate_answer_changes(&ds.exposures),
            checkout_starts: &checkout_starts,
            repeat_attempt_ids: &[],
            landing: LandingSource::Visits,
        });
        apply_onboarding_voi(&mut report, &onboarding);
        let serialized = ok_json(&FullReport { report, onboarding });
        entry.report_json = Some(serialized.clone());
        serialized
    })
}

#[derive(Serialize)]
struct VisitorSearchMatch<'a> {
    email: &'a str,
    person_id: &'a str,
    offer_code: &'a str,
    discount_cents: i64,
    arm: &'a str,
    purchased: bool,
    unsubscribed: bool,
    offered_at: i64,
    source: &'a str,
    campaign: &'a str,
    ad_id: &'a str,
    is_synthetic: bool,
}

#[derive(Serialize)]
struct SyntheticVisitorsOutput<'a> {
    scope: &'static str,
    total: usize,
    matches: Vec<VisitorSearchMatch<'a>>,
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

fn op_synthetic_visitors(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "synthetic_visitors payload")?;
        Ok((
            val_de::req_i64(obj, "now_ms")?,
            val_de::def_u32(obj, "extra_batches")?,
            val_de::def_str(obj, "query")?,
            val_de::def_bool(obj, "all")?,
        ))
    })();
    let (now_ms, extra_batches, query, all) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_visitors payload: {e}")),
    };
    with_synthetic_cache(now_ms, extra_batches, |entry| {
        entry.ensure_search_index();
        let ds = &entry.dataset;
        let Some(search_idx) = entry.search_index.as_ref() else {
            return err_json(500, "Synthetic search index unavailable.");
        };
        let q = query.trim().to_ascii_lowercase();

        let mut matched: Vec<&RecordOffer> = ds
            .offers
            .iter()
            .filter(|o| {
                if q.is_empty() {
                    return true;
                }
                let src = search_idx
                    .visit_idx_by_id
                    .get(o.visit_id.as_str())
                    .and_then(|&idx| ds.visits.get(idx))
                    .and_then(|v| v.utm_source.as_deref())
                    .unwrap_or("direct");
                contains_ascii_case_insensitive(&o.email, &q)
                    || contains_ascii_case_insensitive(&o.offer_code, &q)
                    || contains_ascii_case_insensitive(src, &q)
            })
            .collect();
        let total = matched.len();
        stable_sort(&mut matched, &|a, b| b.offered_at.cmp(&a.offered_at));
        if !all {
            matched.truncate(MAX_SYNTHETIC_VISITOR_MATCHES);
        }

        let matches: Vec<VisitorSearchMatch<'_>> = matched
            .iter()
            .copied()
            .map(|o| {
                let v = search_idx
                    .visit_idx_by_id
                    .get(o.visit_id.as_str())
                    .and_then(|&idx| ds.visits.get(idx));
                VisitorSearchMatch {
                    email: o.email.as_str(),
                    person_id: o.person_id.as_str(),
                    offer_code: o.offer_code.as_str(),
                    discount_cents: o.discount_cents,
                    arm: o.arm.as_str(),
                    purchased: search_idx
                        .order_idx_by_offer
                        .contains_key(o.offer_id.as_str()),
                    unsubscribed: o.unsubscribed,
                    offered_at: o.offered_at,
                    source: v.and_then(|x| x.utm_source.as_deref()).unwrap_or("direct"),
                    campaign: v.and_then(|x| x.utm_campaign.as_deref()).unwrap_or(""),
                    ad_id: v.and_then(|x| x.ad_id.as_deref()).unwrap_or(""),
                    is_synthetic: true,
                }
            })
            .collect();
        ok_json(&SyntheticVisitorsOutput {
            scope: "synthetic",
            total,
            matches,
        })
    })
}

#[derive(Serialize)]
struct SyntheticEventDetail {
    synthetic: bool,
}

#[derive(Serialize)]
struct XRayEvent<'a> {
    id: &'a str,
    event_type: &'a str,
    detail: SyntheticEventDetail,
    occurred_at: i64,
}

#[derive(Serialize)]
struct XRayExposure<'a> {
    step_index: usize,
    question_key: &'a str,
    branch_key: &'a str,
    answer_index: Option<usize>,
    latency_ms: Option<i64>,
}

#[derive(Serialize)]
struct XRayEmailJob {
    id: String,
    job_type: &'static str,
    status: &'static str,
    provider_message_id: String,
    created_at: i64,
    sent_at: i64,
    delivered_at: i64,
    opened_at: Option<i64>,
    clicked_at: Option<i64>,
}

#[derive(Serialize)]
struct XRayAttribution<'a> {
    utm_source: &'a str,
    utm_medium: &'a str,
    utm_campaign: &'a str,
    utm_content: &'a str,
    ad_id: &'a str,
    referrer: &'a str,
}

#[derive(Serialize)]
struct XRayOffer<'a> {
    offer_id: &'a str,
    code: &'a str,
    list_price_cents: i64,
    discount_cents: i64,
    final_price_cents: i64,
    arm: &'a str,
    policy_version: &'a str,
    propensity_score: f64,
    is_exploration: bool,
    retake_count: i64,
    unsubscribe_token: String,
    issued_at: i64,
}

#[derive(Serialize)]
struct XRayOrder<'a> {
    order_id: &'a str,
    gross_cents: i64,
    discount_cents: i64,
    net_cents: i64,
    payment_mode: &'static str,
    payment_ref: String,
    purchased_at: i64,
}

#[derive(Serialize)]
struct SyntheticXRayOutput<'a> {
    scope: &'static str,
    is_synthetic: bool,
    visitor_id: &'a str,
    person_id: &'a str,
    email: &'a str,
    created_at: i64,
    reminder_opt_in: bool,
    unsubscribed_at: Option<i64>,
    attribution: XRayAttribution<'a>,
    branch_key: Option<&'static str>,
    answers: &'a BTreeMap<usize, usize>,
    exposures: Vec<XRayExposure<'a>>,
    ai_result: SleepBrief,
    offer: XRayOffer<'a>,
    order: Option<XRayOrder<'a>>,
    email_jobs: Vec<XRayEmailJob>,
    events: Vec<XRayEvent<'a>>,
}

fn op_synthetic_xray(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "synthetic_xray payload")?;
        Ok((
            val_de::req_i64(obj, "now_ms")?,
            val_de::def_u32(obj, "extra_batches")?,
            val_de::req_str(obj, "email")?,
        ))
    })();
    let (now_ms, extra_batches, email) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid synthetic_xray payload: {e}")),
    };
    with_synthetic_cache(now_ms, extra_batches, |entry| {
        entry.ensure_search_index();
        entry.ensure_xray_index();
        let ds = &entry.dataset;
        let (Some(search_idx), Some(xray_idx)) =
            (entry.search_index.as_ref(), entry.xray_index.as_ref())
        else {
            return err_json(500, "Synthetic X-Ray index unavailable.");
        };

        let target_lower = email.trim().to_ascii_lowercase();
        let Some(&offer_idx) = search_idx.offer_idx_by_email.get(target_lower.as_str()) else {
            return err_json(404, "Synthetic visitor not found.");
        };
        let Some(offer) = ds.offers.get(offer_idx) else {
            return err_json(404, "Synthetic visitor not found.");
        };
        let visit = search_idx
            .visit_idx_by_id
            .get(offer.visit_id.as_str())
            .and_then(|&idx| ds.visits.get(idx));
        let order = search_idx
            .order_idx_by_offer
            .get(offer.offer_id.as_str())
            .and_then(|&idx| ds.orders.get(idx));

        let mut event_idxs: Vec<usize> = Vec::new();
        if let Some(list) = xray_idx.event_idxs_by_person.get(offer.person_id.as_str()) {
            event_idxs.extend_from_slice(list);
        }
        if let Some(list) = xray_idx.event_idxs_by_visit.get(offer.visit_id.as_str()) {
            event_idxs.extend_from_slice(list);
        }
        stable_sort(&mut event_idxs, &usize::cmp);
        event_idxs.dedup();

        let recorded: Vec<&RecordEvent> = event_idxs
            .iter()
            .filter_map(|&idx| ds.events.get(idx))
            .collect();
        let event_ts = |kind: &str| {
            recorded
                .iter()
                .filter(|e| e.event_type == kind)
                .map(|e| e.occurred_at)
                .min()
        };

        let mut attempt_exposures: Vec<&RecordExposure> = xray_idx
            .exposure_idxs_by_attempt
            .get(offer.attempt_id.as_str())
            .map(|idxs| {
                idxs.iter()
                    .filter_map(|&idx| ds.exposures.get(idx))
                    .collect()
            })
            .unwrap_or_default();
        stable_sort(&mut attempt_exposures, &|a, b| {
            a.step_index.cmp(&b.step_index)
        });
        let exposures: Vec<XRayExposure<'_>> = attempt_exposures
            .iter()
            .map(|e| XRayExposure {
                step_index: e.step_index,
                question_key: e.question_key.as_str(),
                branch_key: e.branch_key.as_str(),
                answer_index: e.answer_index,
                latency_ms: e.latency_ms,
            })
            .collect();

        let brief = deterministic_sleep_brief(&offer.answers);
        let branch_key = offer.answers.get(&0).map(|&q1| branch_key_for_q1(q1));

        let welcome_created_at = offer.offered_at.min(now_ms);
        let welcome_sent_at = welcome_created_at.saturating_add(1_200).min(now_ms);
        let welcome_delivered_at = welcome_created_at.saturating_add(4_500).min(now_ms);
        let unsubscribed_at = event_ts("unsubscribe");

        let mut email_jobs = vec![XRayEmailJob {
            id: format!("sim-welcome-{}", offer.offer_id),
            job_type: "welcome_code",
            status: "sent",
            provider_message_id: format!("sim_msg_{}", offer.offer_id),
            created_at: welcome_created_at,
            sent_at: welcome_sent_at,
            delivered_at: welcome_delivered_at,
            opened_at: event_ts("email_opened"),
            clicked_at: event_ts("email_clicked"),
        }];
        let reminder_at = reminder_sent_at(offer.offered_at, now_ms, order.map(|o| o.ordered_at));
        if let Some(at) = reminder_at.filter(|_| offer.reminder_opt_in && !offer.unsubscribed) {
            email_jobs.push(XRayEmailJob {
                id: format!("sim-rem-{}", offer.offer_id),
                job_type: "reminder_48h",
                status: "sent",
                provider_message_id: format!("sim_rem_{}", offer.offer_id),
                created_at: at,
                sent_at: at,
                delivered_at: at.saturating_add(4_000).min(now_ms),
                opened_at: None,
                clicked_at: None,
            });
        }

        let timeline = visitor_timeline(
            visit,
            &attempt_exposures,
            offer,
            order,
            email_jobs.get(1).map(|j| j.sent_at),
            &recorded,
        );
        let events = timeline
            .iter()
            .map(|e| XRayEvent {
                id: e.event_id.as_str(),
                event_type: e.event_type.as_str(),
                detail: SyntheticEventDetail { synthetic: true },
                occurred_at: e.occurred_at.min(now_ms),
            })
            .collect();

        ok_json(&SyntheticXRayOutput {
            scope: "synthetic",
            is_synthetic: true,
            visitor_id: visit.map(|v| v.visitor_id.as_str()).unwrap_or(""),
            person_id: offer.person_id.as_str(),
            email: offer.email.as_str(),
            created_at: visit.map(|v| v.started_at).unwrap_or(offer.offered_at),
            reminder_opt_in: offer.reminder_opt_in,
            unsubscribed_at,
            attribution: XRayAttribution {
                utm_source: visit
                    .and_then(|v| v.utm_source.as_deref())
                    .unwrap_or("direct"),
                utm_medium: visit.and_then(|v| v.utm_medium.as_deref()).unwrap_or(""),
                utm_campaign: visit.and_then(|v| v.utm_campaign.as_deref()).unwrap_or(""),
                utm_content: visit.and_then(|v| v.utm_content.as_deref()).unwrap_or(""),
                ad_id: visit.and_then(|v| v.ad_id.as_deref()).unwrap_or(""),
                referrer: visit.and_then(|v| v.referrer.as_deref()).unwrap_or(""),
            },
            branch_key,
            answers: &offer.answers,
            exposures,
            ai_result: brief,
            offer: XRayOffer {
                offer_id: offer.offer_id.as_str(),
                code: offer.offer_code.as_str(),
                list_price_cents: offer.list_price_cents,
                discount_cents: offer.discount_cents,
                final_price_cents: offer.final_price_cents,
                arm: offer.arm.as_str(),
                policy_version: offer.policy_version.as_str(),
                propensity_score: offer.propensity_score,
                is_exploration: offer.is_exploration,
                retake_count: i64::from(offer.is_retake_return),
                unsubscribe_token: format!("synthetic-{}", offer.offer_id),
                issued_at: offer.offered_at,
            },
            order: order.map(|o| XRayOrder {
                order_id: o.order_id.as_str(),
                gross_cents: o.list_price_cents,
                discount_cents: o.discount_cents,
                net_cents: o.net_paid_cents,
                payment_mode: "synthetic_seed",
                payment_ref: format!("synth_{}", o.order_id),
                purchased_at: o.ordered_at,
            }),
            email_jobs,
            events,
        })
    })
}

#[derive(Serialize)]
struct GeneratedCodeOutput {
    code: String,
}

fn op_generate_code(payload: &Value) -> String {
    let parsed = (|| -> Result<_, String> {
        let obj = val_de::as_obj(payload, "generate_code payload")?;
        Ok((
            val_de::req_u32(obj, "seed_lo")?,
            val_de::req_u32(obj, "seed_hi")?,
        ))
    })();
    let (seed_lo, seed_hi) = match parsed {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid generate_code payload: {e}")),
    };
    let seed = ((seed_hi as u64) << 32) | (seed_lo as u64);
    let mut rng = StdRng::seed_from_u64(seed);
    let mut suffix = String::with_capacity(6);
    for _ in 0..6 {
        let idx = rng.gen_range(0..CODE_ALPHABET.len());
        suffix.push(CODE_ALPHABET[idx] as char);
    }
    let code = format!("ORIENT-{suffix}");
    ok_json(&GeneratedCodeOutput { code })
}

#[derive(Serialize)]
struct CanonicalEmailOutput {
    email_normalized: String,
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

fn op_canonical_email(payload: &Value) -> String {
    let email = match val_de::as_obj(payload, "email payload")
        .and_then(|obj| val_de::req_str(obj, "email"))
    {
        Ok(v) => v,
        Err(e) => return err_json(400, &format!("Invalid email payload: {e}")),
    };
    let normalized = email.trim().to_lowercase();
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
    ok_json(&CanonicalEmailOutput {
        email_normalized: normalized,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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
            "l2_logistic_cv5_temp"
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
    fn both_report_scopes_carry_the_onboarding_section() {
        let real = |onboarding: &str| -> Value {
            let raw = dispatch_json(&format!(
                r#"{{"op":"build_real_report","payload":{{"now_ms":1790000000000,"visits":[],
                "exposures":[],"offers":[],"orders":[],"events":[],"policy_history":[]{onboarding}}}}}"#
            ));
            serde_json::from_str(&raw).unwrap()
        };
        let empty = real(
            r#","onboarding":{"answer_changes":[],"checkout_starts":[],"repeat_attempt_ids":[],"landing":null}"#,
        );
        let onb = &empty["data"]["onboarding"];
        assert_eq!(onb["basis"]["attempts"], 0);
        assert_eq!(onb["landing"]["recorded"], false);
        assert_eq!(onb["findings"].as_array().unwrap().len(), 5);
        assert!(onb["findings"][0]["value"].is_null());
        assert_eq!(
            real("")["ok"],
            false,
            "a missing section is an error, not zeros"
        );

        let raw = dispatch_json(r#"{"op":"synthetic_report","payload":{"now_ms":1790000000000}}"#);
        let sim: Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(sim["data"]["scope"], "synthetic");
        assert_eq!(sim["data"]["onboarding"]["landing"]["recorded"], true);
        assert_eq!(sim["data"]["onboarding"]["pace"]["status"], "ready");
        if let Some(findings) = sim["data"]["onboarding"]["findings"].as_array() {
            assert_eq!(findings.len(), 5);
            assert!(findings.iter().all(|f| f["status"] == "ready"));
        }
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
                    assert!(created <= sent);
                    assert!(sent <= delivered);
                    if let Some(opened) = job["opened_at"].as_i64() {
                        assert!(delivered <= opened);
                        assert!(opened <= now_ms);
                    }
                    if let Some(clicked) = job["clicked_at"].as_i64() {
                        assert!(job["opened_at"].as_i64().unwrap() <= clicked);
                        assert!(clicked <= now_ms);
                    }
                }
            }
        }
    }

    #[test]
    fn proof_is_in_both_scopes_and_live_stays_pending_when_empty() {
        let proof = |req: &str| -> Value {
            let res: Value = serde_json::from_str(&dispatch_json(req)).unwrap();
            assert_eq!(res["ok"], true, "{res}");
            res["data"]["proof"].clone()
        };
        let live = proof(
            r#"{"op":"build_real_report","payload":{"now_ms":1798500000000,"visits":[],"exposures":[],"offers":[],"orders":[],"events":[],"policy_history":[],"onboarding":{"answer_changes":[],"checkout_starts":[],"repeat_attempt_ids":[],"landing":null}}}"#,
        );
        assert_eq!(live["clock"]["status"], "pending");
        assert_eq!(live["clock"]["more_needed"], 20);
        assert_eq!(live["clock"]["result"], Value::Null);
        assert_eq!(live["answers"].as_array().unwrap().len(), 40);
        assert!(live["findings"].as_array().unwrap().is_empty());

        let simulated = proof(
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#,
        );
        assert_eq!(simulated["clock"]["status"], "ready");
        assert!(simulated["clock"]["result"]["percent"].as_f64().unwrap() > 0.0);
        assert!(!simulated["findings"].as_array().unwrap().is_empty());
    }

    #[test]
    fn synthetic_cache_reuses_report_json_and_indexes_xray_without_duplicates() {
        let now_ms = 1_798_500_000_000_i64;
        let req_b0 =
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#;
        let first = dispatch_json(req_b0);
        let second = dispatch_json(req_b0);
        assert_eq!(first, second);

        let req_b1 =
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":1}}"#;
        let expanded = dispatch_json(req_b1);
        assert_ne!(first, expanded);
        let parsed_expanded = serde_json::from_str::<Value>(&expanded);
        assert!(parsed_expanded.is_ok());
        if let Ok(val) = parsed_expanded {
            assert_eq!(val["ok"], true);
            assert_eq!(val["data"]["kpis"]["total_visits"], 4100);
        }

        let target_email = with_synthetic_dataset(now_ms, 1, |ds| {
            ds.offers
                .last()
                .map(|o| o.email.clone())
                .unwrap_or_default()
        });
        assert!(!target_email.is_empty());

        let xray_raw = dispatch_json(
            &json!({
                "op": "synthetic_xray",
                "payload": {
                    "now_ms": now_ms,
                    "extra_batches": 1,
                    "email": target_email.to_ascii_uppercase()
                }
            })
            .to_string(),
        );
        let parsed_xray = serde_json::from_str::<Value>(&xray_raw);
        assert!(parsed_xray.is_ok());
        if let Ok(xray) = parsed_xray {
            assert_eq!(xray["ok"], true);
            assert_eq!(
                xray["data"]["email"].as_str().map(str::to_ascii_lowercase),
                Some(target_email.to_ascii_lowercase())
            );
            let events_opt = xray["data"]["events"].as_array();
            assert!(events_opt.is_some());
            if let Some(events) = events_opt {
                let mut seen_ids = std::collections::HashSet::with_capacity(events.len());
                let mut prev_ts = i64::MIN;
                for ev in events {
                    let ts = ev["occurred_at"].as_i64().unwrap_or(i64::MIN);
                    assert!(ts >= prev_ts);
                    prev_ts = ts;
                    if let Some(id) = ev["id"].as_str() {
                        assert!(seen_ids.insert(id.to_string()));
                    }
                }
            }
            let exposures_opt = xray["data"]["exposures"].as_array();
            assert!(exposures_opt.is_some());
            if let Some(exposures) = exposures_opt {
                assert!(!exposures.is_empty());
                let mut prev_step = 0_u64;
                for ex in exposures {
                    let step = ex["step_index"].as_u64().unwrap_or(0);
                    assert!(step >= prev_step);
                    prev_step = step;
                }
            }
        }

        let missing_raw = dispatch_json(
            r#"{"op":"synthetic_xray","payload":{"now_ms":1798500000000,"extra_batches":1,"email":"nobody@invalid.test"}}"#,
        );
        let parsed_missing = serde_json::from_str::<Value>(&missing_raw);
        assert!(parsed_missing.is_ok());
        if let Ok(missing) = parsed_missing {
            assert_eq!(missing["ok"], false);
            assert_eq!(missing["status"], 404);
        }
    }

    #[test]
    fn helium_diagnostics_refit_contextual_assign_and_report_intelligence() {
        let diag_res = serde_json::from_str::<Value>(&dispatch_json(r#"{"op":"diagnostics"}"#));
        assert!(diag_res.is_ok());
        if let Ok(diag) = diag_res {
            assert_eq!(diag["ok"], true);
            assert_eq!(diag["data"]["engine_version"], "orient-causal-v2");
            assert_eq!(
                diag["data"]["capabilities"],
                json!([
                    "laplace_ts",
                    "hierarchical_eb",
                    "cadr_ope",
                    "msprt_srm",
                    "multi_axis_heavy_ranker",
                    "voi_onboarding",
                    "media_intelligence"
                ])
            );
            assert_eq!(diag["data"]["excluded_pricing_steps"], json!([0, 1, 3]));
            assert_eq!(
                diag["data"]["commercial_pricing_steps"],
                json!([2, 4, 5, 6])
            );
        }

        // Build >= 120 observations with age_days to trigger contextual_laplace_ts in refit_policy.
        let mut observations = Vec::with_capacity(150);
        for i in 0..150_usize {
            let q3 = i % 4;
            let q5 = (i / 4) % 4;
            let q6 = (i / 16) % 4;
            let q7 = (i / 64) % 4;
            let discount = DISCOUNT_TIERS_CENTS[i % 3];
            let conv = (q7 == 0 && (i % 3 != 0 || discount == 1000))
                || (q6 == 0 && discount == 1000)
                || (i % 7 == 0);
            observations.push(json!({
                "answers": {
                    "0": i % 4,
                    "1": (i * 3) % 4,
                    "2": q3,
                    "3": (i * 5) % 4,
                    "4": q5,
                    "5": q6,
                    "6": q7
                },
                "discount_cents": discount,
                "converted_7d": conv,
                "age_days": (i % 21) as f64
            }));
        }

        let refit_raw = dispatch_json(
            &json!({
                "op": "refit_policy",
                "payload": {
                    "observations": observations,
                    "policy_version": "v2-ctx",
                    "existing_snapshot_count": 2,
                    "now_ms": 1_798_500_000_000_i64,
                    "bandit_net_contribution_cents": 220.0,
                    "random_net_contribution_cents": 180.0,
                    "arm_counts": [30, 70],
                    "holdout_discount_counts": [10, 10, 10]
                }
            })
            .to_string(),
        );
        let refit_res = serde_json::from_str::<Value>(&refit_raw);
        assert!(refit_res.is_ok());
        if let Ok(refit) = refit_res {
            assert_eq!(refit["ok"], true);
            assert_eq!(refit["data"]["promoted"], true);
            assert_eq!(refit["data"]["pricing_mode"], "contextual_laplace_ts");
            let seq_e = refit["data"]["sequential_srm_e_value"]
                .as_f64()
                .unwrap_or(-1.0);
            let seq_p = refit["data"]["sequential_srm_always_valid_p"]
                .as_f64()
                .unwrap_or(-1.0);
            assert!(seq_e.is_finite() && seq_e > 0.0);
            assert!(seq_p.is_finite() && seq_p > 0.05 && seq_p <= 1.0);

            let assign_raw = dispatch_json(
                &json!({
                    "op": "assign_discount",
                    "payload": {
                        "policy": refit["data"]["policy"],
                        "answers": { "0": 1, "1": 2, "2": 1, "3": 0, "4": 1, "5": 0, "6": 0 },
                        "seed_lo": 7,
                        "seed_hi": 11
                    }
                })
                .to_string(),
            );
            let assign_res = serde_json::from_str::<Value>(&assign_raw);
            assert!(assign_res.is_ok());
            if let Ok(assign) = assign_res {
                assert_eq!(assign["ok"], true);
                let disc = assign["data"]["discount_cents"].as_i64().unwrap_or(0);
                assert!(DISCOUNT_TIERS_CENTS.contains(&disc));
            }
        }

        let synth_res = serde_json::from_str::<Value>(&dispatch_json(
            r#"{"op":"synthetic_report","payload":{"now_ms":1798500000000,"extra_batches":0}}"#,
        ));
        assert!(synth_res.is_ok());
        if let Ok(synth) = synth_res {
            assert_eq!(synth["ok"], true);
            let intel = &synth["data"]["intelligence"];
            assert_eq!(intel["engine_version"], "orient-causal-v2");
            assert_eq!(intel["pricing_mode"], "contextual_laplace_ts");
            assert_eq!(intel["contextual_pricing_active"], true);
            assert_eq!(intel["sequential_srm_safe"], true);
            assert!(intel["top_voi_question_key"]
                .as_str()
                .is_some_and(|s| !s.is_empty()));
            assert!(intel["top_voi_cents_per_min"]
                .as_f64()
                .is_some_and(|v| v > 0.0));
            assert!(synth["data"]["media_intelligence"]["channels"]
                .as_array()
                .is_some_and(|arr| !arr.is_empty()));
        }
    }

    #[test]
    fn refit_policy_blocks_sequential_srm_breaches_and_freezes_current_policy() {
        let frozen = BanditPolicy::default_prior("v1-frozen-check");
        let run_refit = |arms: [usize; 2], holdout: [usize; 3]| -> Value {
            let raw = dispatch_json(
                &json!({
                    "op": "refit_policy",
                    "payload": {
                        "observations": [],
                        "policy_version": "v2-candidate",
                        "existing_snapshot_count": 3,
                        "now_ms": 1_798_500_000_000_i64,
                        "bandit_net_contribution_cents": 190.0,
                        "random_net_contribution_cents": 175.0,
                        "arm_counts": arms,
                        "holdout_discount_counts": holdout,
                        "current_policy": frozen
                    }
                })
                .to_string(),
            );
            serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null)
        };

        let skewed_arm = run_refit([10, 90], [3, 4, 3]);
        assert_eq!(skewed_arm["ok"], true);
        assert_eq!(skewed_arm["data"]["srm_blocked"], true);
        assert_eq!(skewed_arm["data"]["promoted"], false);
        assert_eq!(skewed_arm["data"]["sequential_srm_alert"], true);
        assert_eq!(
            skewed_arm["data"]["policy"]["policy_version"],
            "v1-frozen-check"
        );

        let skewed_holdout = run_refit([30, 70], [28, 1, 1]);
        assert_eq!(skewed_holdout["ok"], true);
        assert_eq!(skewed_holdout["data"]["srm_blocked"], true);
        assert_eq!(skewed_holdout["data"]["promoted"], false);
        assert_eq!(skewed_holdout["data"]["sequential_srm_alert"], true);
        assert_eq!(
            skewed_holdout["data"]["policy"]["policy_version"],
            "v1-frozen-check"
        );

        let balanced = run_refit([30, 70], [10, 10, 10]);
        assert_eq!(balanced["ok"], true);
        assert_eq!(balanced["data"]["srm_blocked"], false);
        assert_eq!(balanced["data"]["promoted"], true);
        assert_eq!(balanced["data"]["sequential_srm_alert"], false);
        assert_eq!(balanced["data"]["policy"]["policy_version"], "v2-candidate");
    }

    #[test]
    fn arrival_cells_gate_rates_and_intervals_in_json_and_reject_mixed_input() {
        let mut payload = json!({
            "now_ms": 1790000000000_i64, "visits": [], "offers": [], "orders": [], "events": [],
            "policy_history": [], "onboarding": {"answer_changes": [], "checkout_starts": [],
                "repeat_attempt_ids": [], "landing": null},
            "exposures": (0..20).map(|i| json!({
                "attempt_id": i.to_string(), "visit_id": i.to_string(), "visitor_id": i.to_string(),
                "step_index": 0, "question_key": "q1_disruption", "branch_key": "core",
                "shown_at": 1789900000000_i64, "is_synthetic": false
            })).collect::<Vec<_>>()
        });
        let report = |p: &Value| -> Value {
            serde_json::from_str(&op_build_real_report(p)).unwrap_or(Value::Null)
        };
        let cell = |p: &Value| -> Value {
            let r = report(p);
            let a = &r["data"]["onboarding"]["arrivals"];
            assert_eq!(a["timezone_label"], "PT");
            a["cells"]
                .as_array()
                .and_then(|arr| arr.iter().find(|c| c["starts"] != 0))
                .cloned()
                .unwrap_or(Value::Null)
        };
        let ready = cell(&payload);
        assert_eq!(ready["finish_rate"], 0.0);
        assert_eq!(ready["ci_high"], 0.161125);
        payload["exposures"][19]["is_synthetic"] = json!(true);
        assert_eq!(report(&payload)["ok"], false);
        if let Some(arr) = payload["exposures"].as_array_mut() {
            arr.pop();
        }
        let pending = cell(&payload);
        assert_eq!(pending["n"], 19);
        for field in ["finish_rate", "ci_low", "ci_high"] {
            assert_eq!(pending.get(field), Some(&Value::Null));
        }
    }

    #[test]
    fn synthetic_xray_matches_recorded_mail_consent_payment_and_exploration() {
        let now = 1_798_500_000_000_i64;
        let offers = with_synthetic_dataset(now, 0, |ds| ds.offers.clone());
        let mut explored = 0;
        let mut reminders = 0;
        let mut unopened = 0;
        for offer in &offers {
            let raw = op_synthetic_xray(
                &json!({ "now_ms": now, "extra_batches": 0, "email": offer.email }),
            );
            let response: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let x = &response["data"];
            assert_eq!(x["is_synthetic"], true);
            assert_eq!(x["offer"]["is_exploration"], offer.is_exploration);
            if offer.arm == "bandit" && offer.is_exploration {
                explored += 1;
            }
            let event_at = |kind: &str| {
                x["events"]
                    .as_array()
                    .and_then(|arr| arr.iter().find(|e| e["event_type"] == kind))
                    .and_then(|e| e["occurred_at"].as_i64())
            };
            let Some(jobs) = x["email_jobs"].as_array() else {
                assert!(x["email_jobs"].is_array());
                return;
            };
            assert_eq!(jobs[0]["opened_at"].as_i64(), event_at("email_opened"));
            assert_eq!(jobs[0]["clicked_at"].as_i64(), event_at("email_clicked"));
            assert_eq!(x["unsubscribed_at"].as_i64(), event_at("unsubscribe"));
            unopened += usize::from(event_at("email_opened").is_none());
            let due = offer.offered_at + 48 * 3_600_000;
            let paid = x["order"]["purchased_at"].as_i64();
            let sent = offer.reminder_opt_in
                && !offer.unsubscribed
                && due <= now
                && paid.is_none_or(|ts| ts > due);
            let status = if offer.unsubscribed {
                "unsubscribed"
            } else if !offer.reminder_opt_in {
                "no_opt_in"
            } else if sent {
                "sent"
            } else {
                "opted_in"
            };
            assert_eq!(offer.reminder_status, status);
            assert_eq!(event_at("reminder_sent"), sent.then_some(due));
            assert_eq!(jobs.len(), 1 + usize::from(sent));
            if sent {
                reminders += 1;
                assert_eq!(jobs[1]["job_type"], "reminder_48h");
                assert_eq!(jobs[1]["created_at"], due);
                assert_eq!(jobs[1]["sent_at"], due);
                assert!(jobs[1]["delivered_at"].as_i64().is_some_and(|t| t <= now));
            }
        }
        assert!(explored > 0 && reminders > 0 && unopened > 0);
        let mut legacy = serde_json::to_value(&offers[0]).unwrap_or(Value::Null);
        if let Some(obj) = legacy.as_object_mut() {
            obj.remove("is_exploration");
        }
        let parsed_legacy = serde_json::from_value::<RecordOffer>(legacy);
        assert!(parsed_legacy.is_ok_and(|o| !o.is_exploration));
    }

    #[test]
    fn synthetic_cache_wraps_from_batch_22_to_worker_requested_batch_one() {
        let now = 1_798_500_000_000_i64;
        for batch in [0, 1, 22, 1] {
            with_synthetic_dataset(now, batch, |ds| {
                assert_eq!(ds.visits.len(), 3600 + batch as usize * 500);
                assert_eq!(ds.policy_history.len(), 5 + batch as usize);
            });
        }
    }
}
