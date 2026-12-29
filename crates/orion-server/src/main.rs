//! Orient Sleep Rust Axum server wiring consumer funnel, causal bandit engine, Resend, Claude, and /team APIs.

mod funnel;
mod integrations;
mod team;
mod traits;

use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    routing::{get, post},
    Json, Router,
};
use funnel::{
    apply_code, claim_offer, complete_checkout, generate_or_get_result, handle_resend_webhook,
    now_ms, record_answer, send_due_reminders, start_visit, unsubscribe, FunnelError,
};
use integrations::{
    verify_resend_webhook_signature, BuiltinTestPaymentGateway, ClaudeResultWriter,
    ResendEmailProvider,
};
use orion_core::{
    quiz_schema, AnswerRequest, AttributionInput, CheckoutRequest, ClaimOfferRequest,
    ConfigResponse, QuizSchemaResponse, StartVisitRequest, DISCOUNT_TIERS_CENTS, QUIZ_VERSION,
    TEST_PRICE_CENTS,
};
use orion_stats::{
    append_synthetic_batch, assign_discount_for_context, generate_synthetic_dataset,
    refit_from_observations, BanditPolicy, SyntheticDataset, TeamReport,
};
use rand::SeedableRng;
use serde::{Deserialize, Serialize};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
    SqlitePool,
};
use std::{
    net::SocketAddr,
    path::PathBuf,
    str::FromStr,
    sync::{Arc, RwLock},
    time::Duration,
};
use team::{
    build_real_report, build_synthetic_report, load_real_bandit_observations, real_visitor_xray,
    search_real_visitors, search_synthetic_visitors, synthetic_visitor_xray, VisitorSearchResponse,
    VisitorXRay,
};
use tower_http::{
    cors::CorsLayer,
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
    trace::TraceLayer,
};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

const SYNTHETIC_INITIAL_VISITORS: usize = 3600;
const SYNTHETIC_SEED: u64 = 2026_1229;

pub struct AppState {
    pub db: SqlitePool,
    pub email_provider: ResendEmailProvider,
    pub result_writer: ClaudeResultWriter,
    pub payment_gateway: BuiltinTestPaymentGateway,
    pub public_origin: String,
    pub resend_webhook_secret: Option<String>,
    pub team_key: Option<String>,
    pub real_policy: RwLock<BanditPolicy>,
    pub synthetic_dataset: RwLock<SyntheticDataset>,
    pub synthetic_report_cache: RwLock<Option<Arc<TeamReport>>>,
}

fn verify_team_access(state: &AppState, headers: &HeaderMap) -> Result<(), FunnelError> {
    let Some(expected) = state.team_key.as_deref() else {
        return Ok(());
    };
    let supplied = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .or_else(|| headers.get("x-team-key").and_then(|v| v.to_str().ok()))
        .map(str::trim)
        .unwrap_or("");
    if constant_time_eq(expected.as_bytes(), supplied.as_bytes()) {
        Ok(())
    } else {
        Err(FunnelError::Unauthorized(
            "Valid TEAM_KEY Bearer token required.".into(),
        ))
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Serialize)]
struct HealthResponse {
    ok: bool,
    service: &'static str,
    mode: &'static str,
    db_connected: bool,
}

async fn health(State(state): State<Arc<AppState>>) -> (StatusCode, Json<HealthResponse>) {
    let db_ok = sqlx::query_scalar::<_, i64>("SELECT 1")
        .fetch_one(&state.db)
        .await
        .is_ok();
    let code = if db_ok {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    (
        code,
        Json(HealthResponse {
            ok: db_ok,
            service: "orient-sleep-rust",
            mode: "test",
            db_connected: db_ok,
        }),
    )
}

async fn config(State(state): State<Arc<AppState>>) -> Json<ConfigResponse> {
    Json(ConfigResponse {
        quiz_version: QUIZ_VERSION.to_string(),
        list_price_cents: TEST_PRICE_CENTS,
        discount_tiers_cents: DISCOUNT_TIERS_CENTS.to_vec(),
        email_live: state.email_provider.is_live(),
        ai_live: state.result_writer.is_live(),
        checkout_mode: "test_builtin".to_string(),
    })
}

async fn get_quiz_schema() -> Json<QuizSchemaResponse> {
    Json(quiz_schema())
}

#[derive(Debug, Default, Deserialize)]
struct StartQueryParams {
    utm_source: Option<String>,
    utm_medium: Option<String>,
    utm_campaign: Option<String>,
    utm_content: Option<String>,
    ad_id: Option<String>,
    ad: Option<String>,
}

async fn api_start_visit(
    State(state): State<Arc<AppState>>,
    Query(qs): Query<StartQueryParams>,
    Json(mut req): Json<StartVisitRequest>,
) -> Result<Json<funnel::StartVisitResponse>, FunnelError> {
    let mut attr = req.attribution.unwrap_or(AttributionInput {
        utm_source: None,
        utm_medium: None,
        utm_campaign: None,
        utm_content: None,
        ad_id: None,
        referrer: None,
    });
    if attr.utm_source.as_deref().unwrap_or("").trim().is_empty() {
        attr.utm_source = qs.utm_source;
    }
    if attr.utm_medium.as_deref().unwrap_or("").trim().is_empty() {
        attr.utm_medium = qs.utm_medium;
    }
    if attr.utm_campaign.as_deref().unwrap_or("").trim().is_empty() {
        attr.utm_campaign = qs.utm_campaign;
    }
    if attr.utm_content.as_deref().unwrap_or("").trim().is_empty() {
        attr.utm_content = qs.utm_content;
    }
    if attr.ad_id.as_deref().unwrap_or("").trim().is_empty() {
        attr.ad_id = qs.ad_id.or(qs.ad);
    }
    req.attribution = Some(attr);
    let resp = start_visit(&state.db, req).await?;
    Ok(Json(resp))
}

async fn api_answer(
    State(state): State<Arc<AppState>>,
    Json(req): Json<AnswerRequest>,
) -> Result<Json<funnel::AnswerResponse>, FunnelError> {
    let resp = record_answer(&state.db, req).await?;
    Ok(Json(resp))
}

#[derive(Deserialize)]
struct ResultRequest {
    attempt_id: String,
}

async fn api_result(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ResultRequest>,
) -> Result<Json<funnel::ResultResponse>, FunnelError> {
    let resp = generate_or_get_result(&state.db, &state.result_writer, &req.attempt_id).await?;
    Ok(Json(resp))
}

async fn api_claim_offer(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ClaimOfferRequest>,
) -> Result<Json<funnel::ClaimOfferResponse>, FunnelError> {
    let policy_snapshot = state
        .real_policy
        .read()
        .map_err(|_| FunnelError::Internal("Policy lock poisoned.".into()))?
        .clone();

    let resp = claim_offer(
        &state.db,
        &state.email_provider,
        &state.public_origin,
        req,
        move |answers| {
            let mut rng = rand::rngs::StdRng::from_entropy();
            assign_discount_for_context(&mut rng, &policy_snapshot, answers)
        },
    )
    .await?;
    Ok(Json(resp))
}

#[derive(Deserialize)]
struct ApplyCodePayload {
    attempt_id: String,
    code: String,
}

async fn api_apply_code(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ApplyCodePayload>,
) -> Result<Json<funnel::ApplyCodeResponse>, FunnelError> {
    let resp = apply_code(&state.db, &req.attempt_id, &req.code).await?;
    Ok(Json(resp))
}

async fn api_complete_checkout(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CheckoutRequest>,
) -> Result<Json<funnel::CheckoutResponse>, FunnelError> {
    let resp = complete_checkout(&state.db, &state.payment_gateway, req).await?;
    Ok(Json(resp))
}

async fn api_unsubscribe_get(
    State(state): State<Arc<AppState>>,
    Path(token): Path<String>,
) -> Result<Json<funnel::UnsubscribeResponse>, FunnelError> {
    let resp = unsubscribe(&state.db, &token).await?;
    Ok(Json(resp))
}

async fn api_unsubscribe_post(
    State(state): State<Arc<AppState>>,
    Path(token): Path<String>,
    _body: Bytes,
) -> Result<Json<funnel::UnsubscribeResponse>, FunnelError> {
    let resp = unsubscribe(&state.db, &token).await?;
    Ok(Json(resp))
}

#[derive(Deserialize)]
struct ResendWebhookPayload {
    #[serde(rename = "type")]
    event_type: String,
    data: ResendWebhookData,
}

#[derive(Deserialize)]
struct ResendWebhookData {
    email_id: Option<String>,
    id: Option<String>,
}

async fn api_resend_webhook(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<funnel::WebhookHandleResult>, FunnelError> {
    match &state.resend_webhook_secret {
        Some(secret) => {
            let svix_id = headers
                .get("svix-id")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let svix_ts = headers
                .get("svix-timestamp")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let svix_sig = headers
                .get("svix-signature")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if !verify_resend_webhook_signature(secret, svix_id, svix_ts, svix_sig, &body) {
                return Err(FunnelError::Unauthorized(
                    "Invalid or expired Resend webhook signature.".into(),
                ));
            }
        }
        None if state.email_provider.is_live() => {
            return Err(FunnelError::Unauthorized(
                "RESEND_WEBHOOK_SECRET must be configured when live email delivery is enabled."
                    .into(),
            ));
        }
        None => {}
    }
    let payload: ResendWebhookPayload = serde_json::from_slice(&body)
        .map_err(|_| FunnelError::BadRequest("Invalid webhook JSON.".into()))?;
    let msg_id = payload
        .data
        .email_id
        .or(payload.data.id)
        .unwrap_or_default();
    let res = handle_resend_webhook(&state.db, &payload.event_type, &msg_id, now_ms()).await?;
    Ok(Json(res))
}

#[derive(Debug, Default, Deserialize)]
struct ScopeQuery {
    scope: Option<String>,
}

fn get_or_build_synthetic_report(state: &AppState) -> Result<Arc<TeamReport>, FunnelError> {
    if let Ok(guard) = state.synthetic_report_cache.read() {
        if let Some(cached) = guard.as_ref() {
            return Ok(Arc::clone(cached));
        }
    }
    let built = {
        let ds = state
            .synthetic_dataset
            .read()
            .map_err(|_| FunnelError::Internal("Synthetic store lock poisoned.".into()))?;
        Arc::new(build_synthetic_report(&ds))
    };
    if let Ok(mut guard) = state.synthetic_report_cache.write() {
        *guard = Some(Arc::clone(&built));
    }
    Ok(built)
}

async fn api_team_report(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(q): Query<ScopeQuery>,
) -> Result<Json<Arc<TeamReport>>, FunnelError> {
    verify_team_access(&state, &headers)?;
    let scope = q.scope.as_deref().unwrap_or("synthetic");
    if scope == "real" {
        let report = build_real_report(&state.db).await?;
        Ok(Json(Arc::new(report)))
    } else {
        Ok(Json(get_or_build_synthetic_report(&state)?))
    }
}

#[derive(Debug, Default, Deserialize)]
struct VisitorSearchQuery {
    scope: Option<String>,
    q: Option<String>,
}

async fn api_team_visitors(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(params): Query<VisitorSearchQuery>,
) -> Result<Json<VisitorSearchResponse>, FunnelError> {
    verify_team_access(&state, &headers)?;
    let scope = params.scope.as_deref().unwrap_or("synthetic");
    let query = params.q.as_deref().unwrap_or("");
    if scope == "real" {
        Ok(Json(search_real_visitors(&state.db, query).await?))
    } else {
        let ds = state
            .synthetic_dataset
            .read()
            .map_err(|_| FunnelError::Internal("Synthetic store lock poisoned.".into()))?;
        Ok(Json(search_synthetic_visitors(&ds, query)))
    }
}

async fn api_team_visitor_xray(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(email): Path<String>,
    Query(params): Query<ScopeQuery>,
) -> Result<Json<VisitorXRay>, FunnelError> {
    verify_team_access(&state, &headers)?;
    let scope = params.scope.as_deref().unwrap_or("real");
    if scope == "synthetic" {
        let ds = state
            .synthetic_dataset
            .read()
            .map_err(|_| FunnelError::Internal("Synthetic store lock poisoned.".into()))?;
        Ok(Json(synthetic_visitor_xray(&ds, &email)?))
    } else {
        Ok(Json(real_visitor_xray(&state.db, &email).await?))
    }
}

async fn api_team_simulate_step(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Result<Json<Arc<TeamReport>>, FunnelError> {
    verify_team_access(&state, &headers)?;
    let updated = {
        let mut ds = state
            .synthetic_dataset
            .write()
            .map_err(|_| FunnelError::Internal("Synthetic store lock poisoned.".into()))?;
        if ds.total_generated_visitors >= 15_000 {
            return Err(FunnelError::BadRequest(
                "Synthetic simulation cap (15,000 visitors) reached.".into(),
            ));
        }
        append_synthetic_batch(&mut ds, now_ms(), 500);
        Arc::new(build_synthetic_report(&ds))
    };
    if let Ok(mut cache) = state.synthetic_report_cache.write() {
        *cache = Some(Arc::clone(&updated));
    }
    Ok(Json(updated))
}

#[derive(Deserialize)]
struct TriggerReminderPayload {
    email: String,
}

async fn api_team_trigger_reminder(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<TriggerReminderPayload>,
) -> Result<Json<funnel::ReminderRunSummary>, FunnelError> {
    verify_team_access(&state, &headers)?;
    let summary = send_due_reminders(
        &state.db,
        &state.email_provider,
        &state.public_origin,
        Some(req.email.trim()),
    )
    .await?;
    Ok(Json(summary))
}

async fn persist_real_policy_snapshot(
    db: &SqlitePool,
    policy: &BanditPolicy,
    mature_observations: usize,
) -> Result<(), FunnelError> {
    let allocs = orion_stats::policy_allocation_summary(policy);
    let denom = allocs.len().max(1) as f64;
    let mut s300 = 0.0;
    let mut s600 = 0.0;
    let mut s1000 = 0.0;
    let mut segment_winners = std::collections::BTreeMap::new();
    for a in &allocs {
        s300 += *a.arm_win_probabilities.get(&300).unwrap_or(&0.0);
        s600 += *a.arm_win_probabilities.get(&600).unwrap_or(&0.0);
        s1000 += *a.arm_win_probabilities.get(&1000).unwrap_or(&0.0);
        segment_winners.insert(a.segment.as_str().to_string(), a.winning_discount_cents);
    }
    let existing_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM policy_snapshots WHERE is_synthetic = 0")
            .fetch_one(db)
            .await?;
    let report = build_real_report(db).await?;
    let now = now_ms();
    let point = orion_stats::PolicyPoint {
        policy_version: policy.policy_version.clone(),
        day_index: (existing_count.max(0) as usize) + 1,
        timestamp_ms: now,
        mature_observations,
        share_300: s300 / denom,
        share_600: s600 / denom,
        share_1000: s1000 / denom,
        bandit_net_contribution_cents: report
            .bandit_comparison
            .bandit
            .net_contribution_per_claimant_cents,
        random_net_contribution_cents: report
            .bandit_comparison
            .random_holdout
            .net_contribution_per_claimant_cents,
        segment_winners,
    };
    let weights_json = serde_json::to_string(&point)
        .map_err(|e| FunnelError::Internal(format!("Failed to serialize policy snapshot: {e}")))?;
    sqlx::query(
        "INSERT INTO policy_snapshots (policy_version, weights_json, mature_observations, created_at, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, 0)",
    )
    .bind(&policy.policy_version)
    .bind(weights_json)
    .bind(mature_observations as i64)
    .bind(now)
    .execute(db)
    .await?;
    Ok(())
}

async fn api_not_found() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({ "error": "API route not found.", "code": "not_found" })),
    )
}

pub fn build_router(state: Arc<AppState>, static_dir: Option<PathBuf>) -> Router {
    let api_router = Router::new()
        .route("/api/health", get(health))
        .route("/api/config", get(config))
        .route("/api/quiz/schema", get(get_quiz_schema))
        .route("/api/visit/start", post(api_start_visit))
        .route("/api/quiz/answer", post(api_answer))
        .route("/api/quiz/result", post(api_result))
        .route("/api/offer/claim", post(api_claim_offer))
        .route("/api/checkout/apply", post(api_apply_code))
        .route("/api/checkout/complete", post(api_complete_checkout))
        .route(
            "/api/unsubscribe/{token}",
            get(api_unsubscribe_get).post(api_unsubscribe_post),
        )
        .route("/api/webhooks/resend", post(api_resend_webhook))
        .route("/api/team/report", get(api_team_report))
        .route("/api/team/visitors", get(api_team_visitors))
        .route("/api/team/visitor/{email}", get(api_team_visitor_xray))
        .route("/api/team/simulate-step", post(api_team_simulate_step))
        .route(
            "/api/team/trigger-reminder",
            post(api_team_trigger_reminder),
        )
        .route("/api/{*rest}", get(api_not_found).post(api_not_found))
        .with_state(state);

    let router = if let Some(dir) = static_dir.filter(|p| p.join("index.html").is_file()) {
        let index = dir.join("index.html");
        api_router.fallback_service(ServeDir::new(dir).fallback(ServeFile::new(index)))
    } else {
        api_router
    };

    router
        .layer(SetResponseHeaderLayer::overriding(
            header::HeaderName::from_static("x-robots-tag"),
            HeaderValue::from_static("noindex, nofollow, noarchive"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_CONTENT_TYPE_OPTIONS,
            HeaderValue::from_static("nosniff"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("strict-origin-when-cross-origin"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::X_FRAME_OPTIONS,
            HeaderValue::from_static("DENY"),
        ))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
}

fn resolve_static_dir() -> Option<PathBuf> {
    if let Ok(raw) = std::env::var("STATIC_DIR") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let candidates = [
        PathBuf::from("static"),
        PathBuf::from("apps/web/dist"),
        PathBuf::from("../apps/web/dist"),
        PathBuf::from("../../apps/web/dist"),
    ];
    candidates
        .into_iter()
        .find(|p| p.join("index.html").is_file())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,sqlx=warn".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let database_url = std::env::var("DATABASE_URL")
        .unwrap_or_else(|_| "sqlite://orient_sleep.db?mode=rwc".into());
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8080);

    let connect_opts = SqliteConnectOptions::from_str(&database_url)?
        .create_if_missing(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .busy_timeout(Duration::from_secs(5))
        .foreign_keys(true);

    let db = SqlitePoolOptions::new()
        .max_connections(16)
        .connect_with(connect_opts)
        .await?;

    sqlx::migrate!("./migrations").run(&db).await?;

    let public_origin =
        std::env::var("PUBLIC_ORIGIN").unwrap_or_else(|_| format!("http://127.0.0.1:{port}"));
    let email_provider = ResendEmailProvider::from_env(public_origin.clone());
    let result_writer = ClaudeResultWriter::from_env();
    let payment_gateway = BuiltinTestPaymentGateway::new();
    let resend_webhook_secret = std::env::var("RESEND_WEBHOOK_SECRET")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let team_key = std::env::var("TEAM_KEY")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let real_obs = load_real_bandit_observations(&db).await.unwrap_or_default();
    let initial_real_policy = if real_obs.is_empty() {
        BanditPolicy::default_prior("v1-live")
    } else {
        refit_from_observations(&real_obs, "v1-live")
    };

    let synthetic_dataset =
        generate_synthetic_dataset(now_ms(), SYNTHETIC_INITIAL_VISITORS, SYNTHETIC_SEED);
    let _ = team::list_price_cents();

    let state = Arc::new(AppState {
        db,
        email_provider,
        result_writer,
        payment_gateway,
        public_origin,
        resend_webhook_secret,
        team_key,
        real_policy: RwLock::new(initial_real_policy),
        synthetic_dataset: RwLock::new(synthetic_dataset),
        synthetic_report_cache: RwLock::new(None),
    });

    // Hourly background maintenance: 48h unused-code reminders + real bandit refit & snapshot persistence.
    let bg_state = Arc::clone(&state);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(3600));
        interval.tick().await;
        loop {
            interval.tick().await;
            if let Err(err) = send_due_reminders(
                &bg_state.db,
                &bg_state.email_provider,
                &bg_state.public_origin,
                None,
            )
            .await
            {
                tracing::warn!(error = ?err, "background reminder pass failed");
            }
            if let Ok(obs) = load_real_bandit_observations(&bg_state.db).await {
                if !obs.is_empty() {
                    let version = format!("v-live-{}", now_ms() / 1000);
                    let next_policy = refit_from_observations(&obs, &version);
                    if let Err(err) =
                        persist_real_policy_snapshot(&bg_state.db, &next_policy, obs.len()).await
                    {
                        tracing::warn!(error = ?err, "failed to persist real policy snapshot");
                    }
                    if let Ok(mut guard) = bg_state.real_policy.write() {
                        *guard = next_policy;
                    }
                }
            }
        }
    });

    let static_dir = resolve_static_dir();
    tracing::info!(?static_dir, "resolved static frontend directory");

    let app = build_router(state, static_dir);
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    tracing::info!(%addr, "orient-sleep Rust backend listening");
    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}
