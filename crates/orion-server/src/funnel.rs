use crate::integrations::render_email_preview_html;
use crate::traits::{
    EmailDeliveryStatus, EmailProvider, OutboundEmail, PaymentGateway, PaymentOutcome,
    PaymentRequest, ResultWriter,
};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use orion_core::{
    all_branch_keys, branch_key_for_q1, deterministic_sleep_brief, q2_for_branch,
    question_for_step, AnswerRequest, CheckoutRequest, ClaimOfferRequest, OfferSummary,
    QuizQuestion, SleepBrief, StartVisitRequest, DISCOUNT_TIERS_CENTS, ESTIMATED_COGS_CENTS,
    QUIZ_VERSION, TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use orion_stats::AssignmentDecision;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{FromRow, Sqlite, SqlitePool, Transaction};
use std::collections::BTreeMap;
use thiserror::Error;
use uuid::Uuid;

const REMINDER_DELAY_MS: i64 = 48 * 60 * 60 * 1000;
const PROMPT_VERSION: &str = "v1";

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

/// Starts a SQLite `BEGIN IMMEDIATE` write transaction so concurrent read-to-write upgrades
/// wait on `busy_timeout` instead of failing immediately with `SQLITE_BUSY`.
async fn begin_immediate(db: &SqlitePool) -> Result<Transaction<'_, Sqlite>, sqlx::Error> {
    db.begin_with("BEGIN IMMEDIATE").await
}

// ---------------------------------------------------------------------------
// Error Type & HTTP Mapping
// ---------------------------------------------------------------------------

#[derive(Debug, Error)]
pub enum FunnelError {
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Unauthorized(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Conflict(String),
    #[error("database error: {0}")]
    Database(#[from] sqlx::Error),
    #[error("{0}")]
    Internal(String),
}

impl FunnelError {
    pub fn status_code(&self) -> StatusCode {
        match self {
            FunnelError::BadRequest(_) => StatusCode::BAD_REQUEST,
            FunnelError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            FunnelError::NotFound(_) => StatusCode::NOT_FOUND,
            FunnelError::Conflict(_) => StatusCode::CONFLICT,
            FunnelError::Database(_) | FunnelError::Internal(_) => {
                StatusCode::INTERNAL_SERVER_ERROR
            }
        }
    }
}

impl IntoResponse for FunnelError {
    fn into_response(self) -> Response {
        let status = self.status_code();
        let code = match &self {
            FunnelError::BadRequest(_) => "bad_request",
            FunnelError::Unauthorized(_) => "unauthorized",
            FunnelError::NotFound(_) => "not_found",
            FunnelError::Conflict(_) => "conflict",
            FunnelError::Database(_) => "database_error",
            FunnelError::Internal(_) => "internal_error",
        };
        let message = match &self {
            FunnelError::Database(err) => {
                tracing::error!(error = %err, "SQLite error in funnel service");
                "Internal storage error".to_string()
            }
            other => other.to_string(),
        };
        (status, Json(json!({ "error": message, "code": code }))).into_response()
    }
}

// ---------------------------------------------------------------------------
// Public Response DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartVisitResponse {
    pub visitor_id: String,
    pub attempt_id: String,
    pub quiz_version: String,
    pub is_returning_visitor: bool,
    pub first_question: QuizQuestion,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnswerResponse {
    pub attempt_id: String,
    pub step_index: usize,
    pub question_key: String,
    pub answer_index: usize,
    pub branch_key: Option<String>,
    pub completed: bool,
    pub answered_count: usize,
    pub total_steps: usize,
    pub next_question: Option<QuizQuestion>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResultResponse {
    pub attempt_id: String,
    pub branch_key: String,
    pub cached: bool,
    pub brief: SleepBrief,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ClaimOfferResponse {
    #[serde(flatten)]
    pub offer: OfferSummary,
    pub email: String,
    pub retake_count: i64,
    pub reminder_opt_in: bool,
    pub checkout_url: String,
    pub email_preview_html: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyCodeResponse {
    pub valid: bool,
    pub redeemed: bool,
    pub code: String,
    pub offer_id: Option<String>,
    pub list_price_cents: i64,
    pub discount_cents: i64,
    pub final_price_cents: i64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckoutResponse {
    pub ok: bool,
    pub status: String,
    pub order_id: Option<String>,
    pub offer_id: String,
    pub code: String,
    pub gross_cents: i64,
    pub discount_cents: i64,
    pub net_cents: i64,
    pub payment_mode: String,
    pub payment_ref: Option<String>,
    pub redeemed: bool,
    pub code_still_valid: bool,
    pub decline_reason: Option<String>,
    pub purchased_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UnsubscribeResponse {
    pub ok: bool,
    pub already_unsubscribed: bool,
    pub unsubscribed_at: i64,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReminderJobResult {
    pub offer_id: String,
    pub email: String,
    pub code: String,
    pub status: String,
    pub provider_message_id: Option<String>,
    pub preview_html: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReminderRunSummary {
    pub checked_eligible: usize,
    pub sent: usize,
    pub preview: usize,
    pub failed: usize,
    pub skipped_already_queued: usize,
    pub results: Vec<ReminderJobResult>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebhookHandleResult {
    pub matched: bool,
    pub job_id: Option<String>,
    pub event_type: String,
    pub recorded_event: Option<String>,
}

// ---------------------------------------------------------------------------
// Internal DB Row Projections
// ---------------------------------------------------------------------------

#[derive(FromRow)]
struct AttemptRow {
    id: String,
    visitor_id: String,
    person_id: Option<String>,
    answers_json: String,
    branch_key: Option<String>,
    completed_at: Option<i64>,
}

#[derive(FromRow)]
struct AiResultRow {
    headline: String,
    pattern_summary: String,
    physiology_insight: String,
    patch_value: String,
    tonight_experiment: String,
    advisor_question: String,
    curve_profile: String,
    result_source: String,
    model_id: String,
    created_at: i64,
}

impl AiResultRow {
    fn into_brief(self) -> (SleepBrief, i64) {
        let created_at = self.created_at;
        let brief = SleepBrief {
            headline: self.headline,
            pattern_summary: self.pattern_summary,
            physiology_insight: self.physiology_insight,
            patch_value: self.patch_value,
            tonight_experiment: self.tonight_experiment,
            advisor_question: self.advisor_question,
            curve_profile: self.curve_profile,
            result_source: self.result_source,
            model_id: self.model_id,
        };
        (brief, created_at)
    }
}

#[derive(FromRow)]
struct OfferRow {
    id: String,
    person_id: String,
    email_normalized: String,
    first_attempt_id: String,
    first_visitor_id: String,
    code: String,
    discount_cents: i64,
    list_price_cents: i64,
    arm: String,
    policy_version: String,
    propensity_score: f64,
    unsubscribe_token: String,
    retake_count: i64,
}

#[derive(FromRow)]
struct CheckoutOfferRow {
    id: String,
    person_id: String,
    email_normalized: String,
    first_attempt_id: String,
    first_visitor_id: String,
    code: String,
    discount_cents: i64,
    list_price_cents: i64,
    arm: String,
    policy_version: String,
    utm_source: String,
    utm_medium: String,
    utm_campaign: String,
    utm_content: String,
    ad_id: String,
}

#[derive(FromRow)]
struct UnsubRow {
    person_id: String,
    first_visitor_id: String,
    unsubscribed_at: Option<i64>,
    offer_id: String,
    first_attempt_id: String,
}

#[derive(FromRow)]
struct DueReminderRow {
    offer_id: String,
    person_id: String,
    email_normalized: String,
    first_visitor_id: String,
    first_attempt_id: String,
    code: String,
    discount_cents: i64,
    list_price_cents: i64,
    unsubscribe_token: String,
    brief_headline: Option<String>,
}

#[derive(FromRow)]
struct WebhookJobRow {
    job_id: String,
    offer_id: String,
    person_id: String,
    job_type: String,
    first_visitor_id: String,
    first_attempt_id: String,
}

// ---------------------------------------------------------------------------
// 1. start_visit
// ---------------------------------------------------------------------------

pub async fn start_visit(
    db: &SqlitePool,
    req: StartVisitRequest,
) -> Result<StartVisitResponse, FunnelError> {
    let now = now_ms();
    let mut tx = begin_immediate(db).await?;

    let mut is_returning_visitor = false;
    let visitor_id = if let Some(candidate) = req
        .visitor_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 128)
    {
        let exists =
            sqlx::query_scalar::<_, i64>("SELECT EXISTS(SELECT 1 FROM visitors WHERE id = ?1)")
                .bind(candidate)
                .fetch_one(&mut *tx)
                .await?
                != 0;
        if exists {
            is_returning_visitor = true;
            candidate.to_string()
        } else {
            format!("vis_{}", Uuid::new_v4().simple())
        }
    } else {
        format!("vis_{}", Uuid::new_v4().simple())
    };

    let attr = req.attribution.as_ref();
    let utm_source = clean_attr(attr.and_then(|a| a.utm_source.as_deref()), "direct");
    let utm_medium = clean_attr(attr.and_then(|a| a.utm_medium.as_deref()), "");
    let utm_campaign = clean_attr(attr.and_then(|a| a.utm_campaign.as_deref()), "");
    let utm_content = clean_attr(attr.and_then(|a| a.utm_content.as_deref()), "");
    let ad_id = clean_attr(attr.and_then(|a| a.ad_id.as_deref()), "");
    let referrer = clean_attr(attr.and_then(|a| a.referrer.as_deref()), "");

    if !is_returning_visitor {
        sqlx::query(
            "INSERT INTO visitors (
                id, first_seen_at, utm_source, utm_medium, utm_campaign,
                utm_content, ad_id, referrer, is_synthetic
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)
             ON CONFLICT(id) DO NOTHING",
        )
        .bind(&visitor_id)
        .bind(now)
        .bind(&utm_source)
        .bind(&utm_medium)
        .bind(&utm_campaign)
        .bind(&utm_content)
        .bind(&ad_id)
        .bind(&referrer)
        .execute(&mut *tx)
        .await?;
    }

    // If this returning visitor already belongs to a known person, link immediately.
    let existing_person_id: Option<String> = if is_returning_visitor {
        let from_people = sqlx::query_scalar::<_, String>(
            "SELECT id FROM people WHERE first_visitor_id = ?1 LIMIT 1",
        )
        .bind(&visitor_id)
        .fetch_optional(&mut *tx)
        .await?;

        if from_people.is_some() {
            from_people
        } else {
            sqlx::query_scalar::<_, String>(
                "SELECT person_id FROM quiz_attempts
                 WHERE visitor_id = ?1 AND person_id IS NOT NULL
                 ORDER BY started_at DESC LIMIT 1",
            )
            .bind(&visitor_id)
            .fetch_optional(&mut *tx)
            .await?
        }
    } else {
        None
    };

    let attempt_id = format!("att_{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO quiz_attempts (
            id, visitor_id, person_id, quiz_version, started_at,
            completed_at, last_active_at, answers_json, branch_key, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?5, '{}', NULL, 0)",
    )
    .bind(&attempt_id)
    .bind(&visitor_id)
    .bind(&existing_person_id)
    .bind(QUIZ_VERSION)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    let first_question = question_for_step(0, None)
        .ok_or_else(|| FunnelError::Internal("Q1 schema missing".to_string()))?;

    sqlx::query(
        "INSERT INTO question_exposures (
            attempt_id, step_index, question_key, branch_key, state, shown_at, is_synthetic
         ) VALUES (?1, 0, ?2, ?3, 'shown', ?4, 0)
         ON CONFLICT(attempt_id, question_key) DO NOTHING",
    )
    .bind(&attempt_id)
    .bind(&first_question.key)
    .bind(&first_question.branch_key)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    insert_event_tx(
        &mut tx,
        &visitor_id,
        existing_person_id.as_deref(),
        Some(&attempt_id),
        "landing_viewed",
        &json!({
            "utm_source": utm_source,
            "utm_medium": utm_medium,
            "utm_campaign": utm_campaign,
            "utm_content": utm_content,
            "ad_id": ad_id,
            "referrer": referrer,
            "returning_visitor": is_returning_visitor,
        }),
        now,
    )
    .await?;

    insert_event_tx(
        &mut tx,
        &visitor_id,
        existing_person_id.as_deref(),
        Some(&attempt_id),
        "quiz_started",
        &json!({
            "quiz_version": QUIZ_VERSION,
        }),
        now,
    )
    .await?;

    tx.commit().await?;

    Ok(StartVisitResponse {
        visitor_id,
        attempt_id,
        quiz_version: QUIZ_VERSION.to_string(),
        is_returning_visitor,
        first_question,
    })
}

// ---------------------------------------------------------------------------
// 2. record_answer
// ---------------------------------------------------------------------------

pub async fn record_answer(
    db: &SqlitePool,
    req: AnswerRequest,
) -> Result<AnswerResponse, FunnelError> {
    if req.step_index >= TOTAL_QUIZ_STEPS {
        return Err(FunnelError::BadRequest(format!(
            "Invalid step_index {}: expected 0..{}",
            req.step_index, TOTAL_QUIZ_STEPS
        )));
    }
    if req.answer_index >= 4 {
        return Err(FunnelError::BadRequest(format!(
            "Invalid answer_index {}: expected 0..4",
            req.answer_index
        )));
    }

    let now = now_ms();
    let mut tx = begin_immediate(db).await?;

    let attempt = sqlx::query_as::<_, AttemptRow>(
        "SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
         FROM quiz_attempts
         WHERE id = ?1",
    )
    .bind(&req.attempt_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| FunnelError::NotFound(format!("Quiz attempt '{}' not found", req.attempt_id)))?;

    // Lock answers immutably once an offer has been claimed from this attempt (prevents causal cohort tampering).
    let attempt_claimed = sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM offers WHERE first_attempt_id = ?1)",
    )
    .bind(&attempt.id)
    .fetch_one(&mut *tx)
    .await?
        != 0;
    if attempt_claimed {
        return Err(FunnelError::Conflict(
            "This quiz attempt is locked because an offer has already been claimed.".to_string(),
        ));
    }

    let mut answers: BTreeMap<usize, usize> =
        serde_json::from_str(&attempt.answers_json).unwrap_or_default();

    // Enforce adaptive DAG ordering: Q1 must be answered before Q2 so branch selection is well-defined.
    if req.step_index == 1 && !answers.contains_key(&0) {
        return Err(FunnelError::BadRequest(
            "Step 0 (Q1) must be answered before step 1 (adaptive Q2).".to_string(),
        ));
    }

    let prev_branch = attempt
        .branch_key
        .clone()
        .or_else(|| answers.get(&0).map(|&a| branch_key_for_q1(a).to_string()));

    let q1_answer = if req.step_index == 0 {
        Some(req.answer_index)
    } else {
        answers.get(&0).copied()
    };

    let question = question_for_step(req.step_index, q1_answer).ok_or_else(|| {
        FunnelError::BadRequest(format!("Unknown question for step {}", req.step_index))
    })?;
    if req.answer_index >= question.options.len() {
        return Err(FunnelError::BadRequest(format!(
            "Answer index {} out of range for {}",
            req.answer_index, question.key
        )));
    }

    answers.insert(req.step_index, req.answer_index);

    let branch_key = if req.step_index == 0 {
        let next_branch = branch_key_for_q1(req.answer_index).to_string();
        // If Q1 changed branch, discard any stale Q2 answer from the prior branch.
        if prev_branch.as_deref() != Some(next_branch.as_str()) {
            answers.remove(&1);
        }
        Some(next_branch)
    } else {
        attempt
            .branch_key
            .clone()
            .or_else(|| q1_answer.map(|a| branch_key_for_q1(a).to_string()))
    };

    let completed = (0..TOTAL_QUIZ_STEPS).all(|idx| answers.contains_key(&idx));
    let newly_completed = completed && attempt.completed_at.is_none();
    let completed_at = if completed {
        Some(attempt.completed_at.unwrap_or(now))
    } else {
        None
    };

    let answers_json = serde_json::to_string(&answers)
        .map_err(|e| FunnelError::Internal(format!("Failed to serialize answers: {e}")))?;

    sqlx::query(
        "UPDATE quiz_attempts
         SET answers_json = ?1, branch_key = ?2, last_active_at = ?3, completed_at = ?4
         WHERE id = ?5",
    )
    .bind(&answers_json)
    .bind(&branch_key)
    .bind(now)
    .bind(completed_at)
    .bind(&attempt.id)
    .execute(&mut *tx)
    .await?;

    let latency_ms = req.latency_ms.map(|v| v.max(0));

    // Upsert the answered question exposure.
    sqlx::query(
        "INSERT INTO question_exposures (
            attempt_id, step_index, question_key, branch_key, state,
            answer_index, shown_at, answered_at, latency_ms, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, 'answered', ?5, ?6, ?6, ?7, 0)
         ON CONFLICT(attempt_id, question_key) DO UPDATE SET
            state = 'answered',
            answer_index = excluded.answer_index,
            answered_at = excluded.answered_at,
            shown_at = COALESCE(question_exposures.shown_at, excluded.shown_at),
            latency_ms = COALESCE(excluded.latency_ms, question_exposures.latency_ms)",
    )
    .bind(&attempt.id)
    .bind(req.step_index as i64)
    .bind(&question.key)
    .bind(&question.branch_key)
    .bind(req.answer_index as i64)
    .bind(now)
    .bind(latency_ms)
    .execute(&mut *tx)
    .await?;

    // On Q1 (step 0), explicitly mark the 3 unchosen Q2 branches as bypassed_by_branch
    // so adaptive branching never corrupts drop-off denominators.
    if req.step_index == 0 {
        let chosen_branch = branch_key_for_q1(req.answer_index);
        for other_branch in all_branch_keys() {
            if other_branch != chosen_branch {
                let q2 = q2_for_branch(other_branch);
                sqlx::query(
                    "INSERT INTO question_exposures (
                        attempt_id, step_index, question_key, branch_key, state, is_synthetic
                     ) VALUES (?1, 1, ?2, ?3, 'bypassed_by_branch', 0)
                     ON CONFLICT(attempt_id, question_key) DO UPDATE SET
                        state = 'bypassed_by_branch',
                        answer_index = NULL,
                        answered_at = NULL",
                )
                .bind(&attempt.id)
                .bind(&q2.key)
                .bind(&q2.branch_key)
                .execute(&mut *tx)
                .await?;
            }
        }
    }

    // Mark the next step as shown (if there is one).
    let next_question = if req.step_index + 1 < TOTAL_QUIZ_STEPS {
        question_for_step(req.step_index + 1, q1_answer)
    } else {
        None
    };

    if let Some(ref nq) = next_question {
        sqlx::query(
            "INSERT INTO question_exposures (
                attempt_id, step_index, question_key, branch_key, state, shown_at, is_synthetic
             ) VALUES (?1, ?2, ?3, ?4, 'shown', ?5, 0)
             ON CONFLICT(attempt_id, question_key) DO UPDATE SET
                shown_at = COALESCE(question_exposures.shown_at, excluded.shown_at),
                state = CASE
                    WHEN question_exposures.state = 'bypassed_by_branch' THEN 'shown'
                    ELSE question_exposures.state
                END",
        )
        .bind(&attempt.id)
        .bind(nq.step_index as i64)
        .bind(&nq.key)
        .bind(&nq.branch_key)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    }

    let answer_tag = question
        .options
        .get(req.answer_index)
        .map(|o| o.short_tag.as_str())
        .unwrap_or("");

    insert_event_tx(
        &mut tx,
        &attempt.visitor_id,
        attempt.person_id.as_deref(),
        Some(&attempt.id),
        "question_answered",
        &json!({
            "step_index": req.step_index,
            "question_key": question.key,
            "branch_key": question.branch_key,
            "answer_index": req.answer_index,
            "answer_tag": answer_tag,
            "latency_ms": latency_ms,
        }),
        now,
    )
    .await?;

    if newly_completed {
        insert_event_tx(
            &mut tx,
            &attempt.visitor_id,
            attempt.person_id.as_deref(),
            Some(&attempt.id),
            "quiz_completed",
            &json!({
                "branch_key": branch_key,
                "answered_count": answers.len(),
            }),
            now,
        )
        .await?;
    }

    tx.commit().await?;

    Ok(AnswerResponse {
        attempt_id: attempt.id,
        step_index: req.step_index,
        question_key: question.key,
        answer_index: req.answer_index,
        branch_key,
        completed,
        answered_count: answers.len(),
        total_steps: TOTAL_QUIZ_STEPS,
        next_question,
    })
}

// ---------------------------------------------------------------------------
// 3. generate_or_get_result
// ---------------------------------------------------------------------------

pub async fn generate_or_get_result(
    db: &SqlitePool,
    writer: &dyn ResultWriter,
    attempt_id: &str,
) -> Result<ResultResponse, FunnelError> {
    let attempt = sqlx::query_as::<_, AttemptRow>(
        "SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
         FROM quiz_attempts
         WHERE id = ?1",
    )
    .bind(attempt_id)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| FunnelError::NotFound(format!("Quiz attempt '{}' not found", attempt_id)))?;

    let answers: BTreeMap<usize, usize> =
        serde_json::from_str(&attempt.answers_json).unwrap_or_default();
    let branch_key = attempt
        .branch_key
        .clone()
        .unwrap_or_else(|| branch_key_for_q1(*answers.get(&0).unwrap_or(&0)).to_string());

    // Fast idempotent path: return cached ai_results row without re-calling LLM.
    if let Some(existing) = fetch_ai_result(db, attempt_id).await? {
        let (brief, created_at) = existing.into_brief();
        let now = now_ms();
        let mut tx = begin_immediate(db).await?;
        insert_event_tx(
            &mut tx,
            &attempt.visitor_id,
            attempt.person_id.as_deref(),
            Some(&attempt.id),
            "result_viewed",
            &json!({
                "cached": true,
                "result_source": brief.result_source,
                "model_id": brief.model_id,
                "curve_profile": brief.curve_profile,
            }),
            now,
        )
        .await?;
        tx.commit().await?;

        return Ok(ResultResponse {
            attempt_id: attempt.id,
            branch_key,
            cached: true,
            brief,
            created_at,
        });
    }

    // Call ResultWriter outside any SQLite write lock so concurrent writers are never blocked.
    let mut generated = writer.write_brief(&answers).await;
    if generated.result_source != "claude" && generated.result_source != "rules_fallback" {
        generated.result_source = "rules_fallback".to_string();
    }

    let now = now_ms();
    let mut tx = begin_immediate(db).await?;
    let insert_res = sqlx::query(
        "INSERT INTO ai_results (
            attempt_id, headline, pattern_summary, physiology_insight, patch_value,
            tonight_experiment, advisor_question, curve_profile, result_source,
            model_id, prompt_version, created_at, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 0)
         ON CONFLICT(attempt_id) DO NOTHING",
    )
    .bind(&attempt.id)
    .bind(&generated.headline)
    .bind(&generated.pattern_summary)
    .bind(&generated.physiology_insight)
    .bind(&generated.patch_value)
    .bind(&generated.tonight_experiment)
    .bind(&generated.advisor_question)
    .bind(&generated.curve_profile)
    .bind(&generated.result_source)
    .bind(&generated.model_id)
    .bind(PROMPT_VERSION)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    let (brief, created_at, cached) = if insert_res.rows_affected() == 1 {
        (generated, now, false)
    } else {
        // Concurrent request inserted first — return canonical stored row.
        let winning = sqlx::query_as::<_, AiResultRow>(
            "SELECT headline, pattern_summary, physiology_insight, patch_value,
                    tonight_experiment, advisor_question, curve_profile, result_source,
                    model_id, created_at
             FROM ai_results
             WHERE attempt_id = ?1",
        )
        .bind(&attempt.id)
        .fetch_one(&mut *tx)
        .await?;
        let (b, ts) = winning.into_brief();
        (b, ts, true)
    };

    insert_event_tx(
        &mut tx,
        &attempt.visitor_id,
        attempt.person_id.as_deref(),
        Some(&attempt.id),
        "result_viewed",
        &json!({
            "cached": cached,
            "result_source": brief.result_source,
            "model_id": brief.model_id,
            "curve_profile": brief.curve_profile,
        }),
        now,
    )
    .await?;

    tx.commit().await?;

    Ok(ResultResponse {
        attempt_id: attempt.id,
        branch_key,
        cached,
        brief,
        created_at,
    })
}

// ---------------------------------------------------------------------------
// 4. claim_offer
// ---------------------------------------------------------------------------

pub async fn claim_offer<F>(
    db: &SqlitePool,
    email_provider: &dyn EmailProvider,
    public_origin: &str,
    req: ClaimOfferRequest,
    discount_fn: F,
) -> Result<ClaimOfferResponse, FunnelError>
where
    F: FnOnce(&BTreeMap<usize, usize>) -> AssignmentDecision,
{
    let email_normalized = normalize_and_validate_email(&req.email)?;
    let now = now_ms();

    let attempt = sqlx::query_as::<_, AttemptRow>(
        "SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
         FROM quiz_attempts
         WHERE id = ?1",
    )
    .bind(&req.attempt_id)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| FunnelError::NotFound(format!("Quiz attempt '{}' not found", req.attempt_id)))?;

    let answers: BTreeMap<usize, usize> =
        serde_json::from_str(&attempt.answers_json).unwrap_or_default();

    let brief_headline =
        sqlx::query_scalar::<_, String>("SELECT headline FROM ai_results WHERE attempt_id = ?1")
            .bind(&attempt.id)
            .fetch_optional(db)
            .await?
            .unwrap_or_else(|| deterministic_sleep_brief(&answers).headline);

    let mut tx = begin_immediate(db).await?;

    // Check if an immutable offer already exists for this email (repeat / retake path).
    if let Some(existing) = fetch_offer_by_email_tx(&mut tx, &email_normalized).await? {
        return handle_retake_return_tx(
            tx,
            existing,
            &attempt,
            &brief_headline,
            public_origin,
            now,
        )
        .await;
    }

    // First-time claim: run stochastic/bandit discount assignment.
    let decision = discount_fn(&answers);
    validate_assignment_decision(&decision)?;

    let candidate_person_id = format!("per_{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO people (
            id, email_normalized, first_visitor_id, created_at, reminder_opt_in, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, ?5, 0)
         ON CONFLICT(email_normalized) DO NOTHING",
    )
    .bind(&candidate_person_id)
    .bind(&email_normalized)
    .bind(&attempt.visitor_id)
    .bind(now)
    .bind(i64::from(req.reminder_opt_in))
    .execute(&mut *tx)
    .await?;

    let person_id: String = sqlx::query_scalar("SELECT id FROM people WHERE email_normalized = ?1")
        .bind(&email_normalized)
        .fetch_one(&mut *tx)
        .await?;

    let offer_id = format!("off_{}", Uuid::new_v4().simple());
    let mut code = generate_offer_code();
    let mut unsubscribe_token = format!("unsub_{}", Uuid::new_v4().simple());
    let mut inserted_offer = false;

    for _ in 0..8 {
        let res = sqlx::query(
            "INSERT INTO offers (
                id, person_id, email_normalized, first_attempt_id, first_visitor_id,
                code, discount_cents, list_price_cents, arm, policy_version,
                propensity_score, is_exploration, unsubscribe_token, issued_at,
                retake_count, is_synthetic
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5,
                ?6, ?7, ?8, ?9, ?10,
                ?11, ?12, ?13, ?14,
                0, 0
             )
             ON CONFLICT DO NOTHING",
        )
        .bind(&offer_id)
        .bind(&person_id)
        .bind(&email_normalized)
        .bind(&attempt.id)
        .bind(&attempt.visitor_id)
        .bind(&code)
        .bind(decision.discount_cents)
        .bind(TEST_PRICE_CENTS)
        .bind(&decision.arm)
        .bind(&decision.policy_version)
        .bind(decision.propensity_score)
        .bind(i64::from(decision.is_exploration))
        .bind(&unsubscribe_token)
        .bind(now)
        .execute(&mut *tx)
        .await?;

        if res.rows_affected() == 1 {
            inserted_offer = true;
            break;
        }

        // Concurrent request won the email_normalized race -> serve immutable original offer.
        if let Some(winning) = fetch_offer_by_email_tx(&mut tx, &email_normalized).await? {
            return handle_retake_return_tx(
                tx,
                winning,
                &attempt,
                &brief_headline,
                public_origin,
                now,
            )
            .await;
        }

        // Otherwise retry with fresh random code/token in the negligible chance of collision.
        code = generate_offer_code();
        unsubscribe_token = format!("unsub_{}", Uuid::new_v4().simple());
    }

    if !inserted_offer {
        return Err(FunnelError::Internal(
            "Failed to mint unique discount code after retries".to_string(),
        ));
    }

    // Identity stitching: backfill person_id atomically without overwriting already-linked attempts.
    sqlx::query("UPDATE quiz_attempts SET person_id = ?1 WHERE id = ?2 AND person_id IS NULL")
        .bind(&person_id)
        .bind(&attempt.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE quiz_attempts SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL",
    )
    .bind(&person_id)
    .bind(&attempt.visitor_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE events SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL")
        .bind(&person_id)
        .bind(&attempt.visitor_id)
        .execute(&mut *tx)
        .await?;

    let final_price_cents = (TEST_PRICE_CENTS - decision.discount_cents).max(0);

    insert_event_tx(
        &mut tx,
        &attempt.visitor_id,
        Some(&person_id),
        Some(&attempt.id),
        "email_submitted",
        &json!({
            "reminder_opt_in": req.reminder_opt_in,
        }),
        now,
    )
    .await?;

    insert_event_tx(
        &mut tx,
        &attempt.visitor_id,
        Some(&person_id),
        Some(&attempt.id),
        "discount_assigned",
        &json!({
            "offer_id": offer_id,
            "code": code,
            "list_price_cents": TEST_PRICE_CENTS,
            "discount_cents": decision.discount_cents,
            "final_price_cents": final_price_cents,
            "arm": decision.arm,
            "policy_version": decision.policy_version,
            "propensity_score": decision.propensity_score,
            "is_exploration": decision.is_exploration,
        }),
        now,
    )
    .await?;

    // Create idempotent transactional outbox job for the welcome code email.
    let job_id = format!("ej_{}", Uuid::new_v4().simple());
    let idempotency_key = format!("welcome_code:{offer_id}");
    sqlx::query(
        "INSERT INTO email_jobs (
            id, idempotency_key, offer_id, person_id, job_type, status,
            attempts, created_at, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, 'welcome_code', 'queued', 0, ?5, 0)
         ON CONFLICT(idempotency_key) DO NOTHING",
    )
    .bind(&job_id)
    .bind(&idempotency_key)
    .bind(&offer_id)
    .bind(&person_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    // Commit before calling external email provider so SQLite write locks are never held over HTTP.
    tx.commit().await?;

    let outbound = OutboundEmail {
        to: email_normalized.clone(),
        code: code.clone(),
        discount_cents: decision.discount_cents,
        final_price_cents,
        unsubscribe_token: unsubscribe_token.clone(),
        idempotency_key,
        is_reminder: false,
        brief_headline,
    };

    let delivery = email_provider.send(outbound.clone()).await;
    let delivery_now = now_ms();

    let (email_status, email_preview_html) = match delivery {
        EmailDeliveryStatus::Sent {
            provider_message_id,
        } => {
            sqlx::query(
                "UPDATE email_jobs
                 SET status = 'sent', provider_message_id = ?1, attempts = attempts + 1,
                     sent_at = ?2, last_error = NULL
                 WHERE id = ?3",
            )
            .bind(&provider_message_id)
            .bind(delivery_now)
            .bind(&job_id)
            .execute(db)
            .await?;

            insert_event_pool(
                db,
                &attempt.visitor_id,
                Some(&person_id),
                Some(&attempt.id),
                "email_sent",
                &json!({
                    "job_id": job_id,
                    "offer_id": offer_id,
                    "job_type": "welcome_code",
                    "provider_message_id": provider_message_id,
                }),
                delivery_now,
            )
            .await?;

            ("sent".to_string(), None)
        }
        EmailDeliveryStatus::Preview => {
            sqlx::query(
                "UPDATE email_jobs
                 SET status = 'preview', attempts = attempts + 1, sent_at = ?1, last_error = NULL
                 WHERE id = ?2",
            )
            .bind(delivery_now)
            .bind(&job_id)
            .execute(db)
            .await?;

            insert_event_pool(
                db,
                &attempt.visitor_id,
                Some(&person_id),
                Some(&attempt.id),
                "email_preview",
                &json!({
                    "job_id": job_id,
                    "offer_id": offer_id,
                    "job_type": "welcome_code",
                }),
                delivery_now,
            )
            .await?;

            (
                "preview".to_string(),
                Some(render_email_preview_html(&outbound, public_origin)),
            )
        }
        EmailDeliveryStatus::Failed { error } => {
            sqlx::query(
                "UPDATE email_jobs
                 SET status = 'failed', attempts = attempts + 1, last_error = ?1
                 WHERE id = ?2",
            )
            .bind(&error)
            .bind(&job_id)
            .execute(db)
            .await?;

            insert_event_pool(
                db,
                &attempt.visitor_id,
                Some(&person_id),
                Some(&attempt.id),
                "email_failed",
                &json!({
                    "job_id": job_id,
                    "offer_id": offer_id,
                    "job_type": "welcome_code",
                    "error": error,
                }),
                delivery_now,
            )
            .await?;

            (
                "failed".to_string(),
                Some(render_email_preview_html(&outbound, public_origin)),
            )
        }
    };

    let checkout_url = format!(
        "{}/checkout?code={}",
        public_origin.trim_end_matches('/'),
        code
    );

    Ok(ClaimOfferResponse {
        offer: OfferSummary {
            offer_id,
            code,
            list_price_cents: TEST_PRICE_CENTS,
            discount_cents: decision.discount_cents,
            final_price_cents,
            arm: decision.arm,
            policy_version: decision.policy_version,
            propensity_score: decision.propensity_score,
            is_retake_return: false,
            redeemed: false,
            email_status,
        },
        email: email_normalized,
        retake_count: 0,
        reminder_opt_in: req.reminder_opt_in,
        checkout_url,
        email_preview_html,
    })
}

async fn handle_retake_return_tx(
    mut tx: Transaction<'_, Sqlite>,
    existing: OfferRow,
    attempt: &AttemptRow,
    brief_headline: &str,
    public_origin: &str,
    now: i64,
) -> Result<ClaimOfferResponse, FunnelError> {
    sqlx::query("UPDATE offers SET retake_count = retake_count + 1 WHERE id = ?1")
        .bind(&existing.id)
        .execute(&mut *tx)
        .await?;
    let new_retake_count = existing.retake_count + 1;

    // Stitch current attempt + unlinked visitor attempts & events to the original person.
    sqlx::query("UPDATE quiz_attempts SET person_id = ?1 WHERE id = ?2 AND person_id IS NULL")
        .bind(&existing.person_id)
        .bind(&attempt.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "UPDATE quiz_attempts SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL",
    )
    .bind(&existing.person_id)
    .bind(&attempt.visitor_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE events SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL")
        .bind(&existing.person_id)
        .bind(&attempt.visitor_id)
        .execute(&mut *tx)
        .await?;

    let redeemed = sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM orders WHERE offer_id = ?1 OR email_normalized = ?2)",
    )
    .bind(&existing.id)
    .bind(&existing.email_normalized)
    .fetch_one(&mut *tx)
    .await?
        != 0;

    let reminder_opt_in =
        sqlx::query_scalar::<_, i64>("SELECT reminder_opt_in FROM people WHERE id = ?1")
            .bind(&existing.person_id)
            .fetch_optional(&mut *tx)
            .await?
            .unwrap_or(0)
            != 0;

    let email_status = sqlx::query_scalar::<_, String>(
        "SELECT status FROM email_jobs
         WHERE offer_id = ?1 AND job_type = 'welcome_code'
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(&existing.id)
    .fetch_optional(&mut *tx)
    .await?
    .unwrap_or_else(|| "preview".to_string());

    insert_event_tx(
        &mut tx,
        &attempt.visitor_id,
        Some(&existing.person_id),
        Some(&attempt.id),
        "retake_detected",
        &json!({
            "offer_id": existing.id,
            "code": existing.code,
            "original_discount_cents": existing.discount_cents,
            "arm": existing.arm,
            "retake_count": new_retake_count,
            "already_redeemed": redeemed,
        }),
        now,
    )
    .await?;

    tx.commit().await?;

    let final_price_cents = (existing.list_price_cents - existing.discount_cents).max(0);
    let email_preview_html = if email_status == "preview" {
        let preview_email = OutboundEmail {
            to: existing.email_normalized.clone(),
            code: existing.code.clone(),
            discount_cents: existing.discount_cents,
            final_price_cents,
            unsubscribe_token: existing.unsubscribe_token.clone(),
            idempotency_key: format!("welcome_code:{}", existing.id),
            is_reminder: false,
            brief_headline: brief_headline.to_string(),
        };
        Some(render_email_preview_html(&preview_email, public_origin))
    } else {
        None
    };

    let checkout_url = format!(
        "{}/checkout?code={}",
        public_origin.trim_end_matches('/'),
        existing.code
    );

    Ok(ClaimOfferResponse {
        offer: OfferSummary {
            offer_id: existing.id,
            code: existing.code,
            list_price_cents: existing.list_price_cents,
            discount_cents: existing.discount_cents,
            final_price_cents,
            arm: existing.arm,
            policy_version: existing.policy_version,
            propensity_score: existing.propensity_score,
            is_retake_return: true,
            redeemed,
            email_status,
        },
        email: existing.email_normalized,
        retake_count: new_retake_count,
        reminder_opt_in,
        checkout_url,
        email_preview_html,
    })
}

// ---------------------------------------------------------------------------
// 5. apply_code (validates cleanly WITHOUT burning the code)
// ---------------------------------------------------------------------------

pub async fn apply_code(
    db: &SqlitePool,
    attempt_id: &str,
    code: &str,
) -> Result<ApplyCodeResponse, FunnelError> {
    let normalized_code = code.trim().to_uppercase();
    let now = now_ms();

    let attempt = if !attempt_id.trim().is_empty() {
        sqlx::query_as::<_, AttemptRow>(
            "SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
             FROM quiz_attempts
             WHERE id = ?1",
        )
        .bind(attempt_id.trim())
        .fetch_optional(db)
        .await?
    } else {
        None
    };

    if normalized_code.is_empty() {
        if let Some(ref att) = attempt {
            insert_event_pool(
                db,
                &att.visitor_id,
                att.person_id.as_deref(),
                Some(&att.id),
                "code_rejected",
                &json!({ "code": "", "reason": "empty_code" }),
                now,
            )
            .await?;
        }
        return Ok(ApplyCodeResponse {
            valid: false,
            redeemed: false,
            code: normalized_code,
            offer_id: None,
            list_price_cents: TEST_PRICE_CENTS,
            discount_cents: 0,
            final_price_cents: TEST_PRICE_CENTS,
            message: "Please enter a discount code.".to_string(),
        });
    }

    let offer = sqlx::query_as::<_, OfferRow>(
        "SELECT id, person_id, email_normalized, first_attempt_id, first_visitor_id,
                code, discount_cents, list_price_cents, arm, policy_version,
                propensity_score, unsubscribe_token, retake_count
         FROM offers
         WHERE code = ?1",
    )
    .bind(&normalized_code)
    .fetch_optional(db)
    .await?;

    let Some(offer) = offer else {
        if let Some(ref att) = attempt {
            insert_event_pool(
                db,
                &att.visitor_id,
                att.person_id.as_deref(),
                Some(&att.id),
                "code_rejected",
                &json!({ "code": normalized_code, "reason": "not_found" }),
                now,
            )
            .await?;
        }
        return Ok(ApplyCodeResponse {
            valid: false,
            redeemed: false,
            code: normalized_code,
            offer_id: None,
            list_price_cents: TEST_PRICE_CENTS,
            discount_cents: 0,
            final_price_cents: TEST_PRICE_CENTS,
            message: "That discount code was not found.".to_string(),
        });
    };

    let redeemed = sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM orders WHERE offer_id = ?1 OR email_normalized = ?2)",
    )
    .bind(&offer.id)
    .bind(&offer.email_normalized)
    .fetch_one(db)
    .await?
        != 0;

    let final_price_cents = (offer.list_price_cents - offer.discount_cents).max(0);
    let event_visitor_id = attempt
        .as_ref()
        .map(|a| a.visitor_id.as_str())
        .unwrap_or(&offer.first_visitor_id);
    let event_attempt_id = attempt
        .as_ref()
        .map(|a| a.id.as_str())
        .unwrap_or(&offer.first_attempt_id);

    if redeemed {
        insert_event_pool(
            db,
            event_visitor_id,
            Some(&offer.person_id),
            Some(event_attempt_id),
            "code_rejected",
            &json!({
                "offer_id": offer.id,
                "code": offer.code,
                "reason": "already_redeemed",
            }),
            now,
        )
        .await?;

        return Ok(ApplyCodeResponse {
            valid: false,
            redeemed: true,
            code: offer.code,
            offer_id: Some(offer.id),
            list_price_cents: offer.list_price_cents,
            discount_cents: offer.discount_cents,
            final_price_cents,
            message: "This single-use discount code has already been redeemed.".to_string(),
        });
    }

    insert_event_pool(
        db,
        event_visitor_id,
        Some(&offer.person_id),
        Some(event_attempt_id),
        "code_applied",
        &json!({
            "offer_id": offer.id,
            "code": offer.code,
            "list_price_cents": offer.list_price_cents,
            "discount_cents": offer.discount_cents,
            "final_price_cents": final_price_cents,
        }),
        now,
    )
    .await?;

    Ok(ApplyCodeResponse {
        valid: true,
        redeemed: false,
        code: offer.code,
        offer_id: Some(offer.id),
        list_price_cents: offer.list_price_cents,
        discount_cents: offer.discount_cents,
        final_price_cents,
        message: format!(
            "${} off applied — code stays valid until checkout completes.",
            offer.discount_cents / 100
        ),
    })
}

// ---------------------------------------------------------------------------
// 6. complete_checkout (race-proof single-use ACID checkout)
// ---------------------------------------------------------------------------

pub async fn complete_checkout(
    db: &SqlitePool,
    gateway: &dyn PaymentGateway,
    req: CheckoutRequest,
) -> Result<CheckoutResponse, FunnelError> {
    let normalized_code = req.code.trim().to_uppercase();
    if normalized_code.is_empty() {
        return Err(FunnelError::BadRequest(
            "Discount code is required for checkout.".to_string(),
        ));
    }

    let offer = sqlx::query_as::<_, CheckoutOfferRow>(
        "SELECT o.id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id,
                o.code, o.discount_cents, o.list_price_cents, o.arm, o.policy_version,
                v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id
         FROM offers o
         JOIN visitors v ON v.id = o.first_visitor_id
         WHERE o.code = ?1",
    )
    .bind(&normalized_code)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| FunnelError::NotFound("Invalid discount code.".to_string()))?;

    // Resolve attempt_id safely (supports direct resume links from email where attempt_id may be empty).
    let resolved_attempt = if !req.attempt_id.trim().is_empty() {
        sqlx::query_as::<_, AttemptRow>(
            "SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
             FROM quiz_attempts
             WHERE id = ?1",
        )
        .bind(req.attempt_id.trim())
        .fetch_optional(db)
        .await?
    } else {
        None
    };

    let order_attempt_id = resolved_attempt
        .as_ref()
        .map(|a| a.id.clone())
        .unwrap_or_else(|| offer.first_attempt_id.clone());
    let event_visitor_id = resolved_attempt
        .as_ref()
        .map(|a| a.visitor_id.clone())
        .unwrap_or_else(|| offer.first_visitor_id.clone());

    // Pre-check redemption before calling payment gateway.
    let already_redeemed = sqlx::query_scalar::<_, i64>(
        "SELECT EXISTS(SELECT 1 FROM orders WHERE offer_id = ?1 OR email_normalized = ?2)",
    )
    .bind(&offer.id)
    .bind(&offer.email_normalized)
    .fetch_one(db)
    .await?
        != 0;

    if already_redeemed {
        return Err(FunnelError::Conflict(
            "This single-use discount code has already been redeemed.".to_string(),
        ));
    }

    let gross_cents = offer.list_price_cents;
    let discount_cents = offer.discount_cents;
    let net_cents = (gross_cents - discount_cents).max(0);

    // Execute payment gateway outside any SQLite transaction.
    let payment_outcome = gateway
        .charge(PaymentRequest {
            amount_cents: net_cents,
            code: offer.code.clone(),
            email: offer.email_normalized.clone(),
            test_card_last4: req.test_card_last4.clone(),
        })
        .await;

    let now = now_ms();

    match payment_outcome {
        PaymentOutcome::Declined { reason } => {
            insert_event_pool(
                db,
                &event_visitor_id,
                Some(&offer.person_id),
                Some(&order_attempt_id),
                "checkout_declined",
                &json!({
                    "offer_id": offer.id,
                    "code": offer.code,
                    "amount_cents": net_cents,
                    "reason": reason,
                    "test_card_last4": req.test_card_last4,
                }),
                now,
            )
            .await?;

            Ok(CheckoutResponse {
                ok: false,
                status: "declined".to_string(),
                order_id: None,
                offer_id: offer.id,
                code: offer.code,
                gross_cents,
                discount_cents,
                net_cents,
                payment_mode: "test_builtin".to_string(),
                payment_ref: None,
                redeemed: false,
                code_still_valid: true,
                decline_reason: Some(reason),
                purchased_at: None,
            })
        }
        PaymentOutcome::Succeeded { payment_ref, mode } => {
            let order_id = format!("ord_{}", Uuid::new_v4().simple());
            let mut tx = begin_immediate(db).await?;

            // Race-proof atomic single-use commit:
            // ON CONFLICT DO NOTHING catches BOTH UNIQUE(offer_id) AND UNIQUE(email_normalized).
            let insert_res = sqlx::query(
                "INSERT INTO orders (
                    id, offer_id, person_id, email_normalized, attempt_id,
                    first_visitor_id, gross_cents, discount_cents, net_cents,
                    cogs_cents, payment_mode, payment_ref, purchased_at, is_synthetic
                 ) VALUES (
                    ?1, ?2, ?3, ?4, ?5,
                    ?6, ?7, ?8, ?9,
                    ?10, ?11, ?12, ?13, 0
                 )
                 ON CONFLICT DO NOTHING",
            )
            .bind(&order_id)
            .bind(&offer.id)
            .bind(&offer.person_id)
            .bind(&offer.email_normalized)
            .bind(&order_attempt_id)
            .bind(&offer.first_visitor_id)
            .bind(gross_cents)
            .bind(discount_cents)
            .bind(net_cents)
            .bind(ESTIMATED_COGS_CENTS)
            .bind(&mode)
            .bind(&payment_ref)
            .bind(now)
            .execute(&mut *tx)
            .await?;

            if insert_res.rows_affected() == 0 {
                tx.rollback().await?;
                return Err(FunnelError::Conflict(
                    "Already redeemed: this discount code has already been used.".to_string(),
                ));
            }

            // Ensure attempt is stitched to the person.
            sqlx::query(
                "UPDATE quiz_attempts SET person_id = ?1 WHERE id = ?2 AND person_id IS NULL",
            )
            .bind(&offer.person_id)
            .bind(&order_attempt_id)
            .execute(&mut *tx)
            .await?;

            insert_event_tx(
                &mut tx,
                &event_visitor_id,
                Some(&offer.person_id),
                Some(&order_attempt_id),
                "purchase_completed",
                &json!({
                    "order_id": order_id,
                    "offer_id": offer.id,
                    "code": offer.code,
                    "gross_cents": gross_cents,
                    "discount_cents": discount_cents,
                    "net_cents": net_cents,
                    "cogs_cents": ESTIMATED_COGS_CENTS,
                    "net_contribution_cents": net_cents - ESTIMATED_COGS_CENTS,
                    "payment_mode": mode,
                    "payment_ref": payment_ref,
                    "arm": offer.arm,
                    "policy_version": offer.policy_version,
                    "utm_source": offer.utm_source,
                    "utm_medium": offer.utm_medium,
                    "utm_campaign": offer.utm_campaign,
                    "utm_content": offer.utm_content,
                    "ad_id": offer.ad_id,
                }),
                now,
            )
            .await?;

            tx.commit().await?;

            Ok(CheckoutResponse {
                ok: true,
                status: "succeeded".to_string(),
                order_id: Some(order_id),
                offer_id: offer.id,
                code: offer.code,
                gross_cents,
                discount_cents,
                net_cents,
                payment_mode: mode,
                payment_ref: Some(payment_ref),
                redeemed: true,
                code_still_valid: false,
                decline_reason: None,
                purchased_at: Some(now),
            })
        }
    }
}

// ---------------------------------------------------------------------------
// 7. unsubscribe (idempotent RFC 8058 + human link)
// ---------------------------------------------------------------------------

pub async fn unsubscribe(db: &SqlitePool, token: &str) -> Result<UnsubscribeResponse, FunnelError> {
    let token = token.trim();
    if token.is_empty() {
        return Err(FunnelError::BadRequest(
            "Unsubscribe token is required.".to_string(),
        ));
    }

    let now = now_ms();
    let mut tx = begin_immediate(db).await?;

    let row = sqlx::query_as::<_, UnsubRow>(
        "SELECT p.id AS person_id, p.first_visitor_id, p.unsubscribed_at,
                o.id AS offer_id, o.first_attempt_id
         FROM offers o
         JOIN people p ON p.id = o.person_id
         WHERE o.unsubscribe_token = ?1",
    )
    .bind(token)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| FunnelError::NotFound("Invalid unsubscribe link.".to_string()))?;

    if let Some(existing_ts) = row.unsubscribed_at {
        tx.commit().await?;
        return Ok(UnsubscribeResponse {
            ok: true,
            already_unsubscribed: true,
            unsubscribed_at: existing_ts,
            message: "You are already unsubscribed from Orient Sleep reminders.".to_string(),
        });
    }

    let upd = sqlx::query(
        "UPDATE people
         SET unsubscribed_at = ?1, reminder_opt_in = 0
         WHERE id = ?2 AND unsubscribed_at IS NULL",
    )
    .bind(now)
    .bind(&row.person_id)
    .execute(&mut *tx)
    .await?;

    if upd.rows_affected() == 0 {
        let existing_ts = sqlx::query_scalar::<_, Option<i64>>(
            "SELECT unsubscribed_at FROM people WHERE id = ?1",
        )
        .bind(&row.person_id)
        .fetch_one(&mut *tx)
        .await?
        .unwrap_or(now);
        tx.commit().await?;
        return Ok(UnsubscribeResponse {
            ok: true,
            already_unsubscribed: true,
            unsubscribed_at: existing_ts,
            message: "You are already unsubscribed from Orient Sleep reminders.".to_string(),
        });
    }

    insert_event_tx(
        &mut tx,
        &row.first_visitor_id,
        Some(&row.person_id),
        Some(&row.first_attempt_id),
        "unsubscribed",
        &json!({
            "offer_id": row.offer_id,
            "method": "one_click_token",
        }),
        now,
    )
    .await?;

    tx.commit().await?;

    Ok(UnsubscribeResponse {
        ok: true,
        already_unsubscribed: false,
        unsubscribed_at: now,
        message: "You have been unsubscribed from future Orient Sleep reminders.".to_string(),
    })
}

// ---------------------------------------------------------------------------
// 8. send_due_reminders (48h automated + force_email instant team trigger)
// ---------------------------------------------------------------------------

pub async fn send_due_reminders(
    db: &SqlitePool,
    email_provider: &dyn EmailProvider,
    public_origin: &str,
    force_email: Option<&str>,
) -> Result<ReminderRunSummary, FunnelError> {
    let now = now_ms();
    let candidates: Vec<DueReminderRow> = if let Some(raw_email) = force_email {
        let email_norm = normalize_and_validate_email(raw_email)?;
        sqlx::query_as::<_, DueReminderRow>(
            "SELECT o.id AS offer_id, o.person_id, o.email_normalized,
                    o.first_visitor_id, o.first_attempt_id, o.code,
                    o.discount_cents, o.list_price_cents, o.unsubscribe_token,
                    ar.headline AS brief_headline
             FROM offers o
             JOIN people p ON p.id = o.person_id
             LEFT JOIN ai_results ar ON ar.attempt_id = o.first_attempt_id
             WHERE o.is_synthetic = 0
               AND o.email_normalized = ?1
               AND p.reminder_opt_in = 1
               AND p.unsubscribed_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM orders ord
                   WHERE ord.offer_id = o.id OR ord.email_normalized = o.email_normalized
               )
               AND NOT EXISTS (
                   SELECT 1 FROM email_jobs ej
                   WHERE ej.idempotency_key = ('reminder_48h:' || o.id)
               )
             ORDER BY o.issued_at ASC",
        )
        .bind(email_norm)
        .fetch_all(db)
        .await?
    } else {
        let cutoff_ms = now - REMINDER_DELAY_MS;
        sqlx::query_as::<_, DueReminderRow>(
            "SELECT o.id AS offer_id, o.person_id, o.email_normalized,
                    o.first_visitor_id, o.first_attempt_id, o.code,
                    o.discount_cents, o.list_price_cents, o.unsubscribe_token,
                    ar.headline AS brief_headline
             FROM offers o
             JOIN people p ON p.id = o.person_id
             LEFT JOIN ai_results ar ON ar.attempt_id = o.first_attempt_id
             WHERE o.is_synthetic = 0
               AND o.issued_at <= ?1
               AND p.reminder_opt_in = 1
               AND p.unsubscribed_at IS NULL
               AND NOT EXISTS (
                   SELECT 1 FROM orders ord
                   WHERE ord.offer_id = o.id OR ord.email_normalized = o.email_normalized
               )
               AND NOT EXISTS (
                   SELECT 1 FROM email_jobs ej
                   WHERE ej.idempotency_key = ('reminder_48h:' || o.id)
               )
             ORDER BY o.issued_at ASC
             LIMIT 100",
        )
        .bind(cutoff_ms)
        .fetch_all(db)
        .await?
    };

    let mut summary = ReminderRunSummary {
        checked_eligible: candidates.len(),
        sent: 0,
        preview: 0,
        failed: 0,
        skipped_already_queued: 0,
        results: Vec::with_capacity(candidates.len()),
    };

    for candidate in candidates {
        let job_id = format!("ej_{}", Uuid::new_v4().simple());
        let idempotency_key = format!("reminder_48h:{}", candidate.offer_id);
        let claim_now = now_ms();

        // Atomically claim the idempotent outbox job before sending.
        let claim_res = sqlx::query(
            "INSERT INTO email_jobs (
                id, idempotency_key, offer_id, person_id, job_type, status,
                attempts, created_at, is_synthetic
             ) VALUES (?1, ?2, ?3, ?4, 'reminder_48h', 'queued', 0, ?5, 0)
             ON CONFLICT(idempotency_key) DO NOTHING",
        )
        .bind(&job_id)
        .bind(&idempotency_key)
        .bind(&candidate.offer_id)
        .bind(&candidate.person_id)
        .bind(claim_now)
        .execute(db)
        .await?;

        if claim_res.rows_affected() == 0 {
            summary.skipped_already_queued += 1;
            continue;
        }

        let final_price_cents = (candidate.list_price_cents - candidate.discount_cents).max(0);
        let outbound = OutboundEmail {
            to: candidate.email_normalized.clone(),
            code: candidate.code.clone(),
            discount_cents: candidate.discount_cents,
            final_price_cents,
            unsubscribe_token: candidate.unsubscribe_token.clone(),
            idempotency_key,
            is_reminder: true,
            brief_headline: candidate
                .brief_headline
                .unwrap_or_else(|| "Your overnight thermal blueprint is ready".to_string()),
        };

        let delivery = email_provider.send(outbound.clone()).await;
        let done_now = now_ms();

        match delivery {
            EmailDeliveryStatus::Sent {
                provider_message_id,
            } => {
                sqlx::query(
                    "UPDATE email_jobs
                     SET status = 'sent', provider_message_id = ?1, attempts = attempts + 1,
                         sent_at = ?2, last_error = NULL
                     WHERE id = ?3",
                )
                .bind(&provider_message_id)
                .bind(done_now)
                .bind(&job_id)
                .execute(db)
                .await?;

                insert_event_pool(
                    db,
                    &candidate.first_visitor_id,
                    Some(&candidate.person_id),
                    Some(&candidate.first_attempt_id),
                    "reminder_sent",
                    &json!({
                        "job_id": job_id,
                        "offer_id": candidate.offer_id,
                        "provider_message_id": provider_message_id,
                        "forced": force_email.is_some(),
                    }),
                    done_now,
                )
                .await?;

                summary.sent += 1;
                summary.results.push(ReminderJobResult {
                    offer_id: candidate.offer_id,
                    email: candidate.email_normalized,
                    code: candidate.code,
                    status: "sent".to_string(),
                    provider_message_id: Some(provider_message_id),
                    preview_html: None,
                    error: None,
                });
            }
            EmailDeliveryStatus::Preview => {
                sqlx::query(
                    "UPDATE email_jobs
                     SET status = 'preview', attempts = attempts + 1, sent_at = ?1, last_error = NULL
                     WHERE id = ?2",
                )
                .bind(done_now)
                .bind(&job_id)
                .execute(db)
                .await?;

                insert_event_pool(
                    db,
                    &candidate.first_visitor_id,
                    Some(&candidate.person_id),
                    Some(&candidate.first_attempt_id),
                    "reminder_preview",
                    &json!({
                        "job_id": job_id,
                        "offer_id": candidate.offer_id,
                        "forced": force_email.is_some(),
                    }),
                    done_now,
                )
                .await?;

                summary.preview += 1;
                summary.results.push(ReminderJobResult {
                    offer_id: candidate.offer_id,
                    email: candidate.email_normalized,
                    code: candidate.code,
                    status: "preview".to_string(),
                    provider_message_id: None,
                    preview_html: Some(render_email_preview_html(&outbound, public_origin)),
                    error: None,
                });
            }
            EmailDeliveryStatus::Failed { error } => {
                sqlx::query(
                    "UPDATE email_jobs
                     SET status = 'failed', attempts = attempts + 1, last_error = ?1
                     WHERE id = ?2",
                )
                .bind(&error)
                .bind(&job_id)
                .execute(db)
                .await?;

                insert_event_pool(
                    db,
                    &candidate.first_visitor_id,
                    Some(&candidate.person_id),
                    Some(&candidate.first_attempt_id),
                    "reminder_failed",
                    &json!({
                        "job_id": job_id,
                        "offer_id": candidate.offer_id,
                        "error": error,
                        "forced": force_email.is_some(),
                    }),
                    done_now,
                )
                .await?;

                summary.failed += 1;
                summary.results.push(ReminderJobResult {
                    offer_id: candidate.offer_id,
                    email: candidate.email_normalized,
                    code: candidate.code,
                    status: "failed".to_string(),
                    provider_message_id: None,
                    preview_html: Some(render_email_preview_html(&outbound, public_origin)),
                    error: Some(error),
                });
            }
        }
    }

    Ok(summary)
}

// ---------------------------------------------------------------------------
// 9. handle_resend_webhook
// ---------------------------------------------------------------------------

pub async fn handle_resend_webhook(
    db: &SqlitePool,
    event_type: &str,
    provider_message_id: &str,
    now_ms: i64,
) -> Result<WebhookHandleResult, FunnelError> {
    let provider_message_id = provider_message_id.trim();
    let event_type = event_type.trim();
    if provider_message_id.is_empty() || event_type.is_empty() {
        return Ok(WebhookHandleResult {
            matched: false,
            job_id: None,
            event_type: event_type.to_string(),
            recorded_event: None,
        });
    }

    let mut tx = begin_immediate(db).await?;
    let job = sqlx::query_as::<_, WebhookJobRow>(
        "SELECT ej.id AS job_id, ej.offer_id, ej.person_id, ej.job_type,
                o.first_visitor_id, o.first_attempt_id
         FROM email_jobs ej
         JOIN offers o ON o.id = ej.offer_id
         WHERE ej.provider_message_id = ?1
         LIMIT 1",
    )
    .bind(provider_message_id)
    .fetch_optional(&mut *tx)
    .await?;

    let Some(job) = job else {
        tx.commit().await?;
        return Ok(WebhookHandleResult {
            matched: false,
            job_id: None,
            event_type: event_type.to_string(),
            recorded_event: None,
        });
    };

    let recorded_event = match event_type {
        "email.delivered" | "delivered" => {
            sqlx::query(
                "UPDATE email_jobs
                 SET delivered_at = COALESCE(delivered_at, ?1)
                 WHERE id = ?2",
            )
            .bind(now_ms)
            .bind(&job.job_id)
            .execute(&mut *tx)
            .await?;
            "email_delivered"
        }
        "email.opened" | "opened" => {
            sqlx::query(
                "UPDATE email_jobs
                 SET opened_at = COALESCE(opened_at, ?1)
                 WHERE id = ?2",
            )
            .bind(now_ms)
            .bind(&job.job_id)
            .execute(&mut *tx)
            .await?;
            "email_opened"
        }
        "email.clicked" | "clicked" => {
            sqlx::query(
                "UPDATE email_jobs
                 SET clicked_at = COALESCE(clicked_at, ?1)
                 WHERE id = ?2",
            )
            .bind(now_ms)
            .bind(&job.job_id)
            .execute(&mut *tx)
            .await?;
            "email_clicked"
        }
        "email.bounced" | "bounced" => {
            sqlx::query(
                "UPDATE email_jobs
                 SET status = 'failed', last_error = COALESCE(last_error, 'email.bounced')
                 WHERE id = ?1 AND status != 'suppressed'",
            )
            .bind(&job.job_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE people
                 SET reminder_opt_in = 0
                 WHERE id = ?1",
            )
            .bind(&job.person_id)
            .execute(&mut *tx)
            .await?;
            "email_bounced"
        }
        "email.complained" | "complained" => {
            sqlx::query(
                "UPDATE email_jobs
                 SET status = 'suppressed', last_error = COALESCE(last_error, 'email.complained')
                 WHERE id = ?1",
            )
            .bind(&job.job_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE people
                 SET unsubscribed_at = COALESCE(unsubscribed_at, ?1), reminder_opt_in = 0
                 WHERE id = ?2",
            )
            .bind(now_ms)
            .bind(&job.person_id)
            .execute(&mut *tx)
            .await?;
            "email_complained"
        }
        _ => "email_webhook_event",
    };

    insert_event_tx(
        &mut tx,
        &job.first_visitor_id,
        Some(&job.person_id),
        Some(&job.first_attempt_id),
        recorded_event,
        &json!({
            "job_id": job.job_id,
            "offer_id": job.offer_id,
            "job_type": job.job_type,
            "provider_message_id": provider_message_id,
            "provider_event_type": event_type,
        }),
        now_ms,
    )
    .await?;

    tx.commit().await?;

    Ok(WebhookHandleResult {
        matched: true,
        job_id: Some(job.job_id),
        event_type: event_type.to_string(),
        recorded_event: Some(recorded_event.to_string()),
    })
}

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

async fn fetch_ai_result(
    db: &SqlitePool,
    attempt_id: &str,
) -> Result<Option<AiResultRow>, FunnelError> {
    let row = sqlx::query_as::<_, AiResultRow>(
        "SELECT headline, pattern_summary, physiology_insight, patch_value,
                tonight_experiment, advisor_question, curve_profile, result_source,
                model_id, created_at
         FROM ai_results
         WHERE attempt_id = ?1",
    )
    .bind(attempt_id)
    .fetch_optional(db)
    .await?;
    Ok(row)
}

async fn fetch_offer_by_email_tx(
    tx: &mut Transaction<'_, Sqlite>,
    email_normalized: &str,
) -> Result<Option<OfferRow>, FunnelError> {
    let row = sqlx::query_as::<_, OfferRow>(
        "SELECT id, person_id, email_normalized, first_attempt_id, first_visitor_id,
                code, discount_cents, list_price_cents, arm, policy_version,
                propensity_score, unsubscribe_token, retake_count
         FROM offers
         WHERE email_normalized = ?1",
    )
    .bind(email_normalized)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(row)
}

async fn insert_event_tx(
    tx: &mut Transaction<'_, Sqlite>,
    visitor_id: &str,
    person_id: Option<&str>,
    attempt_id: Option<&str>,
    event_type: &str,
    detail: &serde_json::Value,
    occurred_at: i64,
) -> Result<(), FunnelError> {
    let detail_json = detail.to_string();
    sqlx::query(
        "INSERT INTO events (
            visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
    )
    .bind(visitor_id)
    .bind(person_id)
    .bind(attempt_id)
    .bind(event_type)
    .bind(detail_json)
    .bind(occurred_at)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn insert_event_pool(
    db: &SqlitePool,
    visitor_id: &str,
    person_id: Option<&str>,
    attempt_id: Option<&str>,
    event_type: &str,
    detail: &serde_json::Value,
    occurred_at: i64,
) -> Result<(), FunnelError> {
    let detail_json = detail.to_string();
    sqlx::query(
        "INSERT INTO events (
            visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
    )
    .bind(visitor_id)
    .bind(person_id)
    .bind(attempt_id)
    .bind(event_type)
    .bind(detail_json)
    .bind(occurred_at)
    .execute(db)
    .await?;
    Ok(())
}

pub fn normalize_and_validate_email(raw: &str) -> Result<String, FunnelError> {
    let email = raw.trim().to_lowercase();
    if email.len() < 5 || email.len() > 254 {
        return Err(FunnelError::BadRequest(
            "Please enter a valid email address.".to_string(),
        ));
    }
    if email.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(FunnelError::BadRequest(
            "Email address cannot contain spaces.".to_string(),
        ));
    }

    let mut parts = email.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if parts.next().is_some() || local.is_empty() || domain.is_empty() || local.len() > 64 {
        return Err(FunnelError::BadRequest(
            "Please enter a valid email address.".to_string(),
        ));
    }
    if local.starts_with('.') || local.ends_with('.') || local.contains("..") {
        return Err(FunnelError::BadRequest(
            "Please enter a valid email address.".to_string(),
        ));
    }
    if !domain.contains('.')
        || domain.starts_with('.')
        || domain.ends_with('.')
        || domain.starts_with('-')
        || domain.ends_with('-')
        || domain.contains("..")
    {
        return Err(FunnelError::BadRequest(
            "Please enter a valid email domain.".to_string(),
        ));
    }
    if !domain
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-')
    {
        return Err(FunnelError::BadRequest(
            "Please enter a valid email domain.".to_string(),
        ));
    }
    let tld = domain.rsplit('.').next().unwrap_or("");
    if tld.len() < 2 || !tld.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err(FunnelError::BadRequest(
            "Please enter a valid email domain.".to_string(),
        ));
    }

    Ok(email)
}

fn validate_assignment_decision(decision: &AssignmentDecision) -> Result<(), FunnelError> {
    if !DISCOUNT_TIERS_CENTS.contains(&decision.discount_cents) {
        return Err(FunnelError::Internal(format!(
            "Unsupported discount tier: {}",
            decision.discount_cents
        )));
    }
    if decision.arm != "random_holdout" && decision.arm != "bandit" {
        return Err(FunnelError::Internal(format!(
            "Unsupported experiment arm: {}",
            decision.arm
        )));
    }
    if !(decision.propensity_score > 0.0 && decision.propensity_score <= 1.0) {
        return Err(FunnelError::Internal(format!(
            "Invalid propensity_score: {}",
            decision.propensity_score
        )));
    }
    Ok(())
}

/// Generates an unambiguous 6-character code (`ORION-XXXXXX`) with zero modulo bias.
fn generate_offer_code() -> String {
    const ALPHABET: &[u8; 32] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let raw = *Uuid::new_v4().as_bytes();
    let mut out = String::with_capacity(12);
    out.push_str("ORION-");
    for &b in &raw[..6] {
        out.push(ALPHABET[(b & 0x1F) as usize] as char);
    }
    out
}

fn clean_attr(val: Option<&str>, default: &str) -> String {
    val.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(160).collect())
        .unwrap_or_else(|| default.to_string())
}

// ---------------------------------------------------------------------------
// Comprehensive Invariant Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::integrations::{BuiltinTestPaymentGateway, ClaudeResultWriter, ResendEmailProvider};
    use orion_core::AttributionInput;
    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::str::FromStr;

    async fn test_db() -> SqlitePool {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")
            .unwrap()
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        pool
    }

    fn fixed_decision(discount_cents: i64) -> AssignmentDecision {
        AssignmentDecision {
            arm: "random_holdout".to_string(),
            discount_cents,
            propensity_score: 1.0 / 3.0,
            is_exploration: true,
            policy_version: "test-v1".to_string(),
            segment: orion_stats::SegmentKey::ModerateIntentInvested,
        }
    }

    #[tokio::test]
    async fn full_funnel_invariants_branching_retake_checkout_and_reminders() {
        let db = test_db().await;
        let email_provider = ResendEmailProvider::new(None, None, "https://orion.test".into());
        let writer = ClaudeResultWriter::new(None, None);
        let gateway = BuiltinTestPaymentGateway::new();

        // 1. Start visit with UTM attribution
        let visit = start_visit(
            &db,
            StartVisitRequest {
                visitor_id: None,
                attribution: Some(AttributionInput {
                    utm_source: Some("meta".into()),
                    utm_medium: Some("paid_social".into()),
                    utm_campaign: Some("q1_thermal".into()),
                    utm_content: Some("hook_3am".into()),
                    ad_id: Some("ad_991".into()),
                    referrer: Some("https://instagram.com".into()),
                }),
            },
        )
        .await
        .unwrap();
        assert!(!visit.is_returning_visitor);

        // 2. Answer all 7 steps (Q1 = 1 -> wake_3am branch)
        for step in 0..TOTAL_QUIZ_STEPS {
            let ans = if step == 0 { 1 } else { 0 };
            let resp = record_answer(
                &db,
                AnswerRequest {
                    attempt_id: visit.attempt_id.clone(),
                    step_index: step,
                    answer_index: ans,
                    latency_ms: Some(1200 + (step as i64) * 100),
                },
            )
            .await
            .unwrap();
            if step == 0 {
                assert_eq!(resp.branch_key.as_deref(), Some("wake_3am"));
                assert_eq!(resp.next_question.as_ref().unwrap().key, "q2_wake_3am");
            }
            if step == TOTAL_QUIZ_STEPS - 1 {
                assert!(resp.completed);
                assert!(resp.next_question.is_none());
            }
        }

        // Verify the 3 other Q2 branches were marked bypassed_by_branch
        let bypassed: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM question_exposures
             WHERE attempt_id = ?1 AND state = 'bypassed_by_branch'",
        )
        .bind(&visit.attempt_id)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(bypassed, 3);

        // 3. Result generation is idempotent
        let r1 = generate_or_get_result(&db, &writer, &visit.attempt_id)
            .await
            .unwrap();
        assert!(!r1.cached);
        assert_eq!(r1.brief.result_source, "rules_fallback");
        let r2 = generate_or_get_result(&db, &writer, &visit.attempt_id)
            .await
            .unwrap();
        assert!(r2.cached);
        assert_eq!(r1.brief.headline, r2.brief.headline);

        // 4. First offer claim + identity stitching
        let offer1 = claim_offer(
            &db,
            &email_provider,
            "https://orion.test",
            ClaimOfferRequest {
                attempt_id: visit.attempt_id.clone(),
                email: "  Alex.Sleeper@Example.COM ".into(),
                reminder_opt_in: true,
            },
            |_| fixed_decision(600),
        )
        .await
        .unwrap();
        assert!(!offer1.offer.is_retake_return);
        assert_eq!(offer1.offer.discount_cents, 600);
        assert_eq!(offer1.offer.final_price_cents, 1900);
        assert_eq!(offer1.offer.email_status, "preview");
        assert!(offer1.email_preview_html.is_some());

        // 5. Repeat / retake claim with different discount_fn MUST return exact original code/discount
        let visit2 = start_visit(
            &db,
            StartVisitRequest {
                visitor_id: Some(visit.visitor_id.clone()),
                attribution: None,
            },
        )
        .await
        .unwrap();
        assert!(visit2.is_returning_visitor);

        let offer2 = claim_offer(
            &db,
            &email_provider,
            "https://orion.test",
            ClaimOfferRequest {
                attempt_id: visit2.attempt_id.clone(),
                email: "alex.sleeper@example.com".into(),
                reminder_opt_in: true,
            },
            |_| fixed_decision(1000),
        )
        .await
        .unwrap();
        assert!(offer2.offer.is_retake_return);
        assert_eq!(offer2.offer.code, offer1.offer.code);
        assert_eq!(offer2.offer.discount_cents, 600);
        assert_eq!(offer2.retake_count, 1);

        // 6. Force reminder sends once and is idempotent on second run
        let rem1 = send_due_reminders(
            &db,
            &email_provider,
            "https://orion.test",
            Some("alex.sleeper@example.com"),
        )
        .await
        .unwrap();
        assert_eq!(rem1.preview, 1);
        let rem2 = send_due_reminders(
            &db,
            &email_provider,
            "https://orion.test",
            Some("alex.sleeper@example.com"),
        )
        .await
        .unwrap();
        assert_eq!(rem2.checked_eligible, 0);

        // 7. Apply code validates cleanly without burning
        let applied = apply_code(&db, &visit.attempt_id, &offer1.offer.code)
            .await
            .unwrap();
        assert!(applied.valid);
        assert!(!applied.redeemed);
        assert_eq!(applied.final_price_cents, 1900);

        // 8. Declined card (4000) does NOT burn the code
        let declined = complete_checkout(
            &db,
            &gateway,
            CheckoutRequest {
                attempt_id: visit.attempt_id.clone(),
                code: offer1.offer.code.clone(),
                test_card_last4: Some("4000".into()),
            },
        )
        .await
        .unwrap();
        assert!(!declined.ok);
        assert_eq!(declined.status, "declined");
        assert!(declined.code_still_valid);
        assert!(!declined.redeemed);

        // 9. Succeeding card (4242) commits order atomically
        let paid = complete_checkout(
            &db,
            &gateway,
            CheckoutRequest {
                attempt_id: visit.attempt_id.clone(),
                code: offer1.offer.code.clone(),
                test_card_last4: Some("4242".into()),
            },
        )
        .await
        .unwrap();
        assert!(paid.ok);
        assert!(paid.redeemed);
        assert!(!paid.code_still_valid);
        assert_eq!(paid.net_cents, 1900);

        // 10. Second checkout with same code returns 409 Conflict
        let dup = complete_checkout(
            &db,
            &gateway,
            CheckoutRequest {
                attempt_id: visit.attempt_id.clone(),
                code: offer1.offer.code.clone(),
                test_card_last4: Some("4242".into()),
            },
        )
        .await;
        assert!(matches!(dup, Err(FunnelError::Conflict(_))));

        // 11. Unsubscribe is idempotent
        let unsub_token: String =
            sqlx::query_scalar("SELECT unsubscribe_token FROM offers WHERE id = ?1")
                .bind(&offer1.offer.offer_id)
                .fetch_one(&db)
                .await
                .unwrap();
        let u1 = unsubscribe(&db, &unsub_token).await.unwrap();
        assert!(!u1.already_unsubscribed);
        let u2 = unsubscribe(&db, &unsub_token).await.unwrap();
        assert!(u2.already_unsubscribed);

        // 12. Resend webhook updates delivered_at / opened_at / clicked_at
        sqlx::query("UPDATE email_jobs SET provider_message_id = 're_test_1' WHERE offer_id = ?1 AND job_type = 'welcome_code'")
            .bind(&offer1.offer.offer_id)
            .execute(&db)
            .await
            .unwrap();
        let w1 = handle_resend_webhook(&db, "email.delivered", "re_test_1", 1_700_000_001)
            .await
            .unwrap();
        assert!(w1.matched);
        assert_eq!(w1.recorded_event.as_deref(), Some("email_delivered"));
        let w2 = handle_resend_webhook(&db, "email.opened", "re_test_1", 1_700_000_002)
            .await
            .unwrap();
        assert_eq!(w2.recorded_event.as_deref(), Some("email_opened"));
        let w3 = handle_resend_webhook(&db, "email.clicked", "re_test_1", 1_700_000_003)
            .await
            .unwrap();
        assert_eq!(w3.recorded_event.as_deref(), Some("email_clicked"));
    }

    #[tokio::test]
    async fn attempt_tamper_lock_q1_branch_prune_and_bounce_suppression() {
        let db = test_db().await;
        let email_provider =
            ResendEmailProvider::new(None, None, "https://orientsleep.test".into());

        let visit = start_visit(
            &db,
            StartVisitRequest {
                visitor_id: None,
                attribution: None,
            },
        )
        .await
        .unwrap();

        // 1. Answering Q2 before Q1 must be rejected cleanly.
        let early_q2 = record_answer(
            &db,
            AnswerRequest {
                attempt_id: visit.attempt_id.clone(),
                step_index: 1,
                answer_index: 0,
                latency_ms: Some(500),
            },
        )
        .await;
        assert!(matches!(early_q2, Err(FunnelError::BadRequest(_))));

        // 2. Answer Q1=0 (heat_trap) + Q2=2, then change Q1=1 (wake_3am) -> stale Q2 must be pruned!
        record_answer(
            &db,
            AnswerRequest {
                attempt_id: visit.attempt_id.clone(),
                step_index: 0,
                answer_index: 0,
                latency_ms: Some(500),
            },
        )
        .await
        .unwrap();
        record_answer(
            &db,
            AnswerRequest {
                attempt_id: visit.attempt_id.clone(),
                step_index: 1,
                answer_index: 2,
                latency_ms: Some(600),
            },
        )
        .await
        .unwrap();
        let switched = record_answer(
            &db,
            AnswerRequest {
                attempt_id: visit.attempt_id.clone(),
                step_index: 0,
                answer_index: 1,
                latency_ms: Some(400),
            },
        )
        .await
        .unwrap();
        assert_eq!(switched.branch_key.as_deref(), Some("wake_3am"));
        assert_eq!(switched.answered_count, 1);

        // Complete steps 1..7 and claim offer.
        for step in 1..TOTAL_QUIZ_STEPS {
            record_answer(
                &db,
                AnswerRequest {
                    attempt_id: visit.attempt_id.clone(),
                    step_index: step,
                    answer_index: 0,
                    latency_ms: Some(400),
                },
            )
            .await
            .unwrap();
        }
        let claimed = claim_offer(
            &db,
            &email_provider,
            "https://orientsleep.test",
            ClaimOfferRequest {
                attempt_id: visit.attempt_id.clone(),
                email: "bounce-guard@example.test".into(),
                reminder_opt_in: true,
            },
            |_| fixed_decision(300),
        )
        .await
        .unwrap();

        // 3. Post-claim answer tampering on the claimed attempt MUST fail with 409 Conflict.
        let tamper = record_answer(
            &db,
            AnswerRequest {
                attempt_id: visit.attempt_id.clone(),
                step_index: 6,
                answer_index: 3,
                latency_ms: Some(200),
            },
        )
        .await;
        assert!(matches!(tamper, Err(FunnelError::Conflict(_))));

        // 4. Bounced email sets reminder_opt_in = 0 so reminders cannot target bounced mailboxes.
        sqlx::query(
            "UPDATE email_jobs SET provider_message_id = 're_bounce_1' WHERE offer_id = ?1",
        )
        .bind(&claimed.offer.offer_id)
        .execute(&db)
        .await
        .unwrap();
        let b = handle_resend_webhook(&db, "email.bounced", "re_bounce_1", 1_700_000_010)
            .await
            .unwrap();
        assert_eq!(b.recorded_event.as_deref(), Some("email_bounced"));
        let opt_in: i64 = sqlx::query_scalar(
            "SELECT reminder_opt_in FROM people WHERE email_normalized = 'bounce-guard@example.test'",
        )
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(opt_in, 0);
    }
}
