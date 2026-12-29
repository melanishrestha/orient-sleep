//! Team command center queries, real-vs-synthetic data loaders, and Visitor X-Ray assembly.

use crate::funnel::{now_ms, FunnelError};
use orion_core::{deterministic_sleep_brief, SleepBrief, TEST_PRICE_CENTS};
use orion_stats::{
    compute_team_report, PolicyPoint, RecordEvent, RecordExposure, RecordOffer, RecordOrder,
    RecordVisit, SegmentKey, SyntheticDataset, TeamReport,
};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisitorSearchMatch {
    pub email: String,
    pub person_id: String,
    pub offer_code: String,
    pub discount_cents: i64,
    pub arm: String,
    pub purchased: bool,
    pub unsubscribed: bool,
    pub offered_at: i64,
    pub source: String,
    pub campaign: String,
    pub ad_id: String,
    pub is_synthetic: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisitorSearchResponse {
    pub scope: String,
    pub total: usize,
    pub matches: Vec<VisitorSearchMatch>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct XRayAttribution {
    pub utm_source: String,
    pub utm_medium: String,
    pub utm_campaign: String,
    pub utm_content: String,
    pub ad_id: String,
    pub referrer: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct XRayOffer {
    pub offer_id: String,
    pub code: String,
    pub list_price_cents: i64,
    pub discount_cents: i64,
    pub final_price_cents: i64,
    pub arm: String,
    pub policy_version: String,
    pub propensity_score: f64,
    pub is_exploration: bool,
    pub retake_count: i64,
    pub unsubscribe_token: String,
    pub issued_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct XRayOrder {
    pub order_id: String,
    pub gross_cents: i64,
    pub discount_cents: i64,
    pub net_cents: i64,
    pub payment_mode: String,
    pub payment_ref: String,
    pub purchased_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct XRayEmailJob {
    pub id: String,
    pub job_type: String,
    pub status: String,
    pub provider_message_id: Option<String>,
    pub created_at: i64,
    pub sent_at: Option<i64>,
    pub delivered_at: Option<i64>,
    pub opened_at: Option<i64>,
    pub clicked_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct XRayEvent {
    pub id: String,
    pub event_type: String,
    pub detail: serde_json::Value,
    pub occurred_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VisitorXRay {
    pub scope: String,
    pub is_synthetic: bool,
    pub person_id: String,
    pub email: String,
    pub created_at: i64,
    pub reminder_opt_in: bool,
    pub unsubscribed_at: Option<i64>,
    pub attribution: XRayAttribution,
    pub branch_key: Option<String>,
    pub answers: BTreeMap<usize, usize>,
    pub ai_result: Option<SleepBrief>,
    pub offer: Option<XRayOffer>,
    pub order: Option<XRayOrder>,
    pub email_jobs: Vec<XRayEmailJob>,
    pub events: Vec<XRayEvent>,
}

pub fn build_synthetic_report(dataset: &SyntheticDataset) -> TeamReport {
    compute_team_report(
        "synthetic",
        now_ms(),
        &dataset.visits,
        &dataset.exposures,
        &dataset.offers,
        &dataset.orders,
        &dataset.events,
        &dataset.policy_history,
    )
}

pub async fn build_real_report(db: &SqlitePool) -> Result<TeamReport, FunnelError> {
    let visit_rows = sqlx::query(
        "SELECT a.id AS attempt_id, a.visitor_id, a.started_at,
                v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id, v.referrer
         FROM quiz_attempts a
         JOIN visitors v ON v.id = a.visitor_id
         WHERE a.is_synthetic = 0 AND v.is_synthetic = 0
         ORDER BY a.started_at ASC",
    )
    .fetch_all(db)
    .await?;

    let mut visits = Vec::with_capacity(visit_rows.len());
    let mut attempt_to_visitor: HashMap<String, String> = HashMap::new();
    for r in visit_rows {
        let attempt_id: String = r.get("attempt_id");
        let visitor_id: String = r.get("visitor_id");
        attempt_to_visitor.insert(attempt_id.clone(), visitor_id.clone());
        visits.push(RecordVisit {
            visit_id: attempt_id,
            visitor_id,
            started_at: r.get("started_at"),
            utm_source: non_empty(r.get("utm_source")),
            utm_medium: non_empty(r.get("utm_medium")),
            utm_campaign: non_empty(r.get("utm_campaign")),
            utm_content: non_empty(r.get("utm_content")),
            ad_id: non_empty(r.get("ad_id")),
            referrer: non_empty(r.get("referrer")),
            is_synthetic: false,
        });
    }

    let exp_rows = sqlx::query(
        "SELECT attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms
         FROM question_exposures
         WHERE is_synthetic = 0 AND state IN ('shown', 'answered')",
    )
    .fetch_all(db)
    .await?;

    let mut exposures = Vec::with_capacity(exp_rows.len());
    for r in exp_rows {
        let attempt_id: String = r.get("attempt_id");
        let visitor_id = attempt_to_visitor
            .get(&attempt_id)
            .cloned()
            .unwrap_or_default();
        let step_i64: i64 = r.get("step_index");
        let ans_opt: Option<i64> = r.get("answer_index");
        let shown_at: Option<i64> = r.get("shown_at");
        let answered_at: Option<i64> = r.get("answered_at");
        exposures.push(RecordExposure {
            attempt_id: attempt_id.clone(),
            visit_id: attempt_id,
            visitor_id,
            step_index: step_i64.max(0) as usize,
            question_key: r.get("question_key"),
            branch_key: r.get("branch_key"),
            shown_at: shown_at.or(answered_at).unwrap_or_else(now_ms),
            answered_at,
            answer_index: ans_opt.map(|v| v.max(0) as usize),
            latency_ms: r.get("latency_ms"),
            is_synthetic: false,
        });
    }

    let offer_rows = sqlx::query(
        "SELECT o.id AS offer_id, o.first_attempt_id, o.person_id, o.email_normalized,
                o.code, o.arm, o.discount_cents, o.list_price_cents, o.propensity_score,
                o.policy_version, o.issued_at, o.retake_count,
                p.reminder_opt_in, p.unsubscribed_at,
                a.answers_json,
                (SELECT status FROM email_jobs ej WHERE ej.offer_id = o.id AND ej.job_type = 'reminder_48h' ORDER BY ej.created_at DESC LIMIT 1) AS rem_status
         FROM offers o
         JOIN people p ON p.id = o.person_id
         JOIN quiz_attempts a ON a.id = o.first_attempt_id
         WHERE o.is_synthetic = 0
         ORDER BY o.issued_at ASC",
    )
    .fetch_all(db)
    .await?;

    let mut offers = Vec::with_capacity(offer_rows.len());
    for r in offer_rows {
        let answers_json: String = r.get("answers_json");
        let answers = parse_answers_map(&answers_json);
        let list_price: i64 = r.get("list_price_cents");
        let discount: i64 = r.get("discount_cents");
        let opt_in: i64 = r.get("reminder_opt_in");
        let unsub_at: Option<i64> = r.get("unsubscribed_at");
        let rem_status_db: Option<String> = r.get("rem_status");
        let reminder_status = if unsub_at.is_some() {
            "unsubscribed".to_string()
        } else if let Some(st) = rem_status_db {
            st
        } else if opt_in == 1 {
            "opted_in".to_string()
        } else {
            "no_opt_in".to_string()
        };
        let attempt_id: String = r.get("first_attempt_id");
        let retake_count: i64 = r.get("retake_count");
        offers.push(RecordOffer {
            offer_id: r.get("offer_id"),
            attempt_id: attempt_id.clone(),
            visit_id: attempt_id,
            person_id: r.get("person_id"),
            email: r.get("email_normalized"),
            offer_code: r.get("code"),
            arm: r.get("arm"),
            discount_cents: discount,
            list_price_cents: list_price,
            final_price_cents: (list_price - discount).max(0),
            propensity_score: r.get("propensity_score"),
            policy_version: r.get("policy_version"),
            segment_key: SegmentKey::from_answers(&answers),
            answers,
            offered_at: r.get("issued_at"),
            reminder_opt_in: opt_in == 1,
            unsubscribed: unsub_at.is_some(),
            reminder_status,
            is_retake_return: retake_count > 0,
            is_synthetic: false,
        });
    }

    let order_rows = sqlx::query(
        "SELECT ord.id AS order_id, ord.offer_id, ord.person_id, o.first_attempt_id, o.code,
                ord.gross_cents, ord.discount_cents, ord.net_cents, ord.cogs_cents, ord.purchased_at
         FROM orders ord
         JOIN offers o ON o.id = ord.offer_id
         WHERE ord.is_synthetic = 0
         ORDER BY ord.purchased_at ASC",
    )
    .fetch_all(db)
    .await?;

    let mut orders = Vec::with_capacity(order_rows.len());
    for r in order_rows {
        orders.push(RecordOrder {
            order_id: r.get("order_id"),
            offer_id: r.get("offer_id"),
            person_id: r.get("person_id"),
            visit_id: r.get("first_attempt_id"),
            offer_code: r.get("code"),
            list_price_cents: r.get("gross_cents"),
            discount_cents: r.get("discount_cents"),
            net_paid_cents: r.get("net_cents"),
            cogs_cents: r.get("cogs_cents"),
            ordered_at: r.get("purchased_at"),
            advisor_call_booked: false,
            system_ordered: false,
            system_revenue_cents: 0,
            is_synthetic: false,
        });
    }

    let event_rows = sqlx::query(
        "SELECT id, person_id, attempt_id, event_type, occurred_at
         FROM events
         WHERE is_synthetic = 0
         ORDER BY occurred_at ASC, id ASC",
    )
    .fetch_all(db)
    .await?;

    let mut events = Vec::with_capacity(event_rows.len());
    for r in event_rows {
        let id: i64 = r.get("id");
        events.push(RecordEvent {
            event_id: id.to_string(),
            person_id: r.get("person_id"),
            visit_id: r.get("attempt_id"),
            offer_id: None,
            event_type: r.get("event_type"),
            occurred_at: r.get("occurred_at"),
            is_synthetic: false,
        });
    }

    let snap_rows = sqlx::query(
        "SELECT weights_json FROM policy_snapshots WHERE is_synthetic = 0 ORDER BY created_at ASC",
    )
    .fetch_all(db)
    .await?;
    let mut policy_history: Vec<PolicyPoint> = Vec::new();
    for r in snap_rows {
        let raw: String = r.get("weights_json");
        if let Ok(pt) = serde_json::from_str::<PolicyPoint>(&raw) {
            policy_history.push(pt);
        }
    }

    Ok(compute_team_report(
        "real",
        now_ms(),
        &visits,
        &exposures,
        &offers,
        &orders,
        &events,
        &policy_history,
    ))
}

pub fn search_synthetic_visitors(dataset: &SyntheticDataset, query: &str) -> VisitorSearchResponse {
    let q = query.trim().to_lowercase();
    let visit_by_id: HashMap<&str, &RecordVisit> = dataset
        .visits
        .iter()
        .map(|v| (v.visit_id.as_str(), v))
        .collect();
    let ordered_offers: HashMap<&str, bool> = dataset
        .orders
        .iter()
        .map(|o| (o.offer_id.as_str(), true))
        .collect();

    let mut matches: Vec<VisitorSearchMatch> = dataset
        .offers
        .iter()
        .filter(|o| {
            q.is_empty()
                || o.email.to_lowercase().contains(&q)
                || o.offer_code.to_lowercase().contains(&q)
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
    VisitorSearchResponse {
        scope: "synthetic".to_string(),
        total,
        matches,
    }
}

pub async fn search_real_visitors(
    db: &SqlitePool,
    query: &str,
) -> Result<VisitorSearchResponse, FunnelError> {
    let q = format!("%{}%", query.trim().to_lowercase());
    let rows = sqlx::query(
        "SELECT o.email_normalized, o.person_id, o.code, o.discount_cents, o.arm, o.issued_at,
                p.unsubscribed_at,
                v.utm_source, v.utm_campaign, v.ad_id,
                EXISTS(SELECT 1 FROM orders ord WHERE ord.offer_id = o.id) AS purchased
         FROM offers o
         JOIN people p ON p.id = o.person_id
         JOIN visitors v ON v.id = o.first_visitor_id
         WHERE o.is_synthetic = 0
           AND (LOWER(o.email_normalized) LIKE ? OR LOWER(o.code) LIKE ?)
         ORDER BY o.issued_at DESC
         LIMIT 50",
    )
    .bind(&q)
    .bind(&q)
    .fetch_all(db)
    .await?;

    let matches: Vec<VisitorSearchMatch> = rows
        .into_iter()
        .map(|r| {
            let unsub: Option<i64> = r.get("unsubscribed_at");
            let purch: i64 = r.get("purchased");
            VisitorSearchMatch {
                email: r.get("email_normalized"),
                person_id: r.get("person_id"),
                offer_code: r.get("code"),
                discount_cents: r.get("discount_cents"),
                arm: r.get("arm"),
                purchased: purch == 1,
                unsubscribed: unsub.is_some(),
                offered_at: r.get("issued_at"),
                source: r.get("utm_source"),
                campaign: r.get("utm_campaign"),
                ad_id: r.get("ad_id"),
                is_synthetic: false,
            }
        })
        .collect();

    Ok(VisitorSearchResponse {
        scope: "real".to_string(),
        total: matches.len(),
        matches,
    })
}

pub fn synthetic_visitor_xray(
    dataset: &SyntheticDataset,
    email: &str,
) -> Result<VisitorXRay, FunnelError> {
    let target = email.trim().to_lowercase();
    let offer = dataset
        .offers
        .iter()
        .find(|o| o.email.to_lowercase() == target)
        .ok_or_else(|| FunnelError::NotFound("Synthetic visitor not found.".into()))?;

    let visit = dataset.visits.iter().find(|v| v.visit_id == offer.visit_id);
    let order = dataset.orders.iter().find(|o| o.offer_id == offer.offer_id);
    let mut events: Vec<XRayEvent> = dataset
        .events
        .iter()
        .filter(|e| {
            e.person_id.as_deref() == Some(offer.person_id.as_str())
                || e.visit_id.as_deref() == Some(offer.visit_id.as_str())
        })
        .map(|e| XRayEvent {
            id: e.event_id.clone(),
            event_type: e.event_type.clone(),
            detail: serde_json::json!({ "synthetic": true }),
            occurred_at: e.occurred_at,
        })
        .collect();
    events.sort_by_key(|e| e.occurred_at);

    let brief = deterministic_sleep_brief(&offer.answers);
    let branch_key = offer
        .answers
        .get(&0)
        .map(|&q1| orion_core::branch_key_for_q1(q1).to_string());

    Ok(VisitorXRay {
        scope: "synthetic".to_string(),
        is_synthetic: true,
        person_id: offer.person_id.clone(),
        email: offer.email.clone(),
        created_at: visit.map(|v| v.started_at).unwrap_or(offer.offered_at),
        reminder_opt_in: offer.reminder_opt_in,
        unsubscribed_at: if offer.unsubscribed {
            Some(offer.offered_at + 3_600_000)
        } else {
            None
        },
        attribution: XRayAttribution {
            utm_source: visit
                .and_then(|v| v.utm_source.clone())
                .unwrap_or_else(|| "direct".into()),
            utm_medium: visit.and_then(|v| v.utm_medium.clone()).unwrap_or_default(),
            utm_campaign: visit
                .and_then(|v| v.utm_campaign.clone())
                .unwrap_or_default(),
            utm_content: visit
                .and_then(|v| v.utm_content.clone())
                .unwrap_or_default(),
            ad_id: visit.and_then(|v| v.ad_id.clone()).unwrap_or_default(),
            referrer: visit.and_then(|v| v.referrer.clone()).unwrap_or_default(),
        },
        branch_key,
        answers: offer.answers.clone(),
        ai_result: Some(brief),
        offer: Some(XRayOffer {
            offer_id: offer.offer_id.clone(),
            code: offer.offer_code.clone(),
            list_price_cents: offer.list_price_cents,
            discount_cents: offer.discount_cents,
            final_price_cents: offer.final_price_cents,
            arm: offer.arm.clone(),
            policy_version: offer.policy_version.clone(),
            propensity_score: offer.propensity_score,
            is_exploration: offer.arm == "random_holdout",
            retake_count: i64::from(offer.is_retake_return),
            unsubscribe_token: format!("synthetic-{}", offer.offer_id),
            issued_at: offer.offered_at,
        }),
        order: order.map(|o| XRayOrder {
            order_id: o.order_id.clone(),
            gross_cents: o.list_price_cents,
            discount_cents: o.discount_cents,
            net_cents: o.net_paid_cents,
            payment_mode: "synthetic_seed".to_string(),
            payment_ref: format!("synth_{}", o.order_id),
            purchased_at: o.ordered_at,
        }),
        email_jobs: vec![],
        events,
    })
}

pub async fn real_visitor_xray(db: &SqlitePool, email: &str) -> Result<VisitorXRay, FunnelError> {
    let target = email.trim().to_lowercase();
    let person = sqlx::query(
        "SELECT p.id, p.email_normalized, p.first_visitor_id, p.created_at, p.reminder_opt_in, p.unsubscribed_at,
                v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id, v.referrer
         FROM people p
         JOIN visitors v ON v.id = p.first_visitor_id
         WHERE p.email_normalized = ? AND p.is_synthetic = 0",
    )
    .bind(&target)
    .fetch_optional(db)
    .await?
    .ok_or_else(|| FunnelError::NotFound("Visitor not found for that email.".into()))?;

    let person_id: String = person.get("id");
    let first_visitor_id: String = person.get("first_visitor_id");
    let opt_in: i64 = person.get("reminder_opt_in");

    let offer_row = sqlx::query(
        "SELECT id, first_attempt_id, code, discount_cents, list_price_cents, arm, policy_version,
                propensity_score, is_exploration, retake_count, unsubscribe_token, issued_at
         FROM offers
         WHERE person_id = ? AND is_synthetic = 0",
    )
    .bind(&person_id)
    .fetch_optional(db)
    .await?;

    let first_attempt_id: Option<String> = offer_row.as_ref().map(|r| r.get("first_attempt_id"));
    let offer = offer_row.map(|r| {
        let list_price: i64 = r.get("list_price_cents");
        let discount: i64 = r.get("discount_cents");
        let is_exp: i64 = r.get("is_exploration");
        XRayOffer {
            offer_id: r.get("id"),
            code: r.get("code"),
            list_price_cents: list_price,
            discount_cents: discount,
            final_price_cents: (list_price - discount).max(0),
            arm: r.get("arm"),
            policy_version: r.get("policy_version"),
            propensity_score: r.get("propensity_score"),
            is_exploration: is_exp == 1,
            retake_count: r.get("retake_count"),
            unsubscribe_token: r.get("unsubscribe_token"),
            issued_at: r.get("issued_at"),
        }
    });

    let attempt_row = if let Some(ref aid) = first_attempt_id {
        sqlx::query("SELECT id, answers_json, branch_key FROM quiz_attempts WHERE id = ?")
            .bind(aid)
            .fetch_optional(db)
            .await?
    } else {
        sqlx::query(
            "SELECT id, answers_json, branch_key FROM quiz_attempts WHERE person_id = ? ORDER BY started_at ASC LIMIT 1",
        )
        .bind(&person_id)
        .fetch_optional(db)
        .await?
    };

    let (attempt_id_opt, answers, branch_key) = match attempt_row {
        Some(r) => {
            let aid: String = r.get("id");
            let aj: String = r.get("answers_json");
            let bk: Option<String> = r.get("branch_key");
            (Some(aid), parse_answers_map(&aj), bk)
        }
        None => (None, BTreeMap::new(), None),
    };

    let ai_result = if let Some(ref aid) = attempt_id_opt {
        sqlx::query(
            "SELECT headline, pattern_summary, physiology_insight, patch_value,
                    tonight_experiment, advisor_question, curve_profile, result_source, model_id
             FROM ai_results WHERE attempt_id = ?",
        )
        .bind(aid)
        .fetch_optional(db)
        .await?
        .map(|r| SleepBrief {
            headline: r.get("headline"),
            pattern_summary: r.get("pattern_summary"),
            physiology_insight: r.get("physiology_insight"),
            patch_value: r.get("patch_value"),
            tonight_experiment: r.get("tonight_experiment"),
            advisor_question: r.get("advisor_question"),
            curve_profile: r.get("curve_profile"),
            result_source: r.get("result_source"),
            model_id: r.get("model_id"),
        })
    } else {
        None
    };

    let order = sqlx::query(
        "SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
         FROM orders WHERE person_id = ? AND is_synthetic = 0",
    )
    .bind(&person_id)
    .fetch_optional(db)
    .await?
    .map(|r| XRayOrder {
        order_id: r.get("id"),
        gross_cents: r.get("gross_cents"),
        discount_cents: r.get("discount_cents"),
        net_cents: r.get("net_cents"),
        payment_mode: r.get("payment_mode"),
        payment_ref: r.get("payment_ref"),
        purchased_at: r.get("purchased_at"),
    });

    let job_rows = sqlx::query(
        "SELECT id, job_type, status, provider_message_id, created_at, sent_at, delivered_at, opened_at, clicked_at
         FROM email_jobs WHERE person_id = ? ORDER BY created_at ASC",
    )
    .bind(&person_id)
    .fetch_all(db)
    .await?;

    let email_jobs: Vec<XRayEmailJob> = job_rows
        .into_iter()
        .map(|r| XRayEmailJob {
            id: r.get("id"),
            job_type: r.get("job_type"),
            status: r.get("status"),
            provider_message_id: r.get("provider_message_id"),
            created_at: r.get("created_at"),
            sent_at: r.get("sent_at"),
            delivered_at: r.get("delivered_at"),
            opened_at: r.get("opened_at"),
            clicked_at: r.get("clicked_at"),
        })
        .collect();

    let ev_rows = sqlx::query(
        "SELECT id, event_type, detail_json, occurred_at
         FROM events
         WHERE is_synthetic = 0 AND (person_id = ? OR visitor_id = ?)
         ORDER BY occurred_at ASC, id ASC",
    )
    .bind(&person_id)
    .bind(&first_visitor_id)
    .fetch_all(db)
    .await?;

    let events: Vec<XRayEvent> = ev_rows
        .into_iter()
        .map(|r| {
            let id: i64 = r.get("id");
            let detail_raw: String = r.get("detail_json");
            let detail =
                serde_json::from_str(&detail_raw).unwrap_or_else(|_| serde_json::json!({}));
            XRayEvent {
                id: id.to_string(),
                event_type: r.get("event_type"),
                detail,
                occurred_at: r.get("occurred_at"),
            }
        })
        .collect();

    Ok(VisitorXRay {
        scope: "real".to_string(),
        is_synthetic: false,
        person_id,
        email: person.get("email_normalized"),
        created_at: person.get("created_at"),
        reminder_opt_in: opt_in == 1,
        unsubscribed_at: person.get("unsubscribed_at"),
        attribution: XRayAttribution {
            utm_source: person.get("utm_source"),
            utm_medium: person.get("utm_medium"),
            utm_campaign: person.get("utm_campaign"),
            utm_content: person.get("utm_content"),
            ad_id: person.get("ad_id"),
            referrer: person.get("referrer"),
        },
        branch_key,
        answers,
        ai_result,
        offer,
        order,
        email_jobs,
        events,
    })
}

pub async fn load_real_bandit_observations(
    db: &SqlitePool,
) -> Result<Vec<orion_stats::OfferObservation>, FunnelError> {
    let cutoff = now_ms() - orion_stats::SEVEN_DAYS_MS;
    let rows = sqlx::query(
        "SELECT o.discount_cents, a.answers_json,
                EXISTS(
                    SELECT 1 FROM orders ord
                    WHERE ord.offer_id = o.id
                      AND ord.purchased_at >= o.issued_at
                      AND ord.purchased_at <= o.issued_at + ?
                ) AS converted
         FROM offers o
         JOIN quiz_attempts a ON a.id = o.first_attempt_id
         WHERE o.is_synthetic = 0 AND o.issued_at <= ?",
    )
    .bind(orion_stats::SEVEN_DAYS_MS)
    .bind(cutoff)
    .fetch_all(db)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let answers_json: String = r.get("answers_json");
        let answers = parse_answers_map(&answers_json);
        let conv: i64 = r.get("converted");
        out.push(orion_stats::OfferObservation {
            segment: SegmentKey::from_answers(&answers),
            discount_cents: r.get("discount_cents"),
            converted_7d: conv == 1,
        });
    }
    Ok(out)
}

fn non_empty(val: String) -> Option<String> {
    let trimmed = val.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn parse_answers_map(raw: &str) -> BTreeMap<usize, usize> {
    if let Ok(map) = serde_json::from_str::<BTreeMap<String, usize>>(raw) {
        return map
            .into_iter()
            .filter_map(|(k, v)| k.parse::<usize>().ok().map(|idx| (idx, v)))
            .collect();
    }
    BTreeMap::new()
}

pub fn list_price_cents() -> i64 {
    TEST_PRICE_CENTS
}
