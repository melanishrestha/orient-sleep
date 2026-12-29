use crate::traits::{
    BoxFuture, EmailDeliveryStatus, EmailProvider, OutboundEmail, PaymentGateway, PaymentOutcome,
    PaymentRequest, ResultWriter,
};
use hmac::{Hmac, Mac};
use orion_core::{
    deterministic_sleep_brief, question_for_step, SleepBrief, TEST_PRICE_CENTS, TOTAL_QUIZ_STEPS,
};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::BTreeMap;
use std::time::Duration;
use uuid::Uuid;

type HmacSha256 = Hmac<Sha256>;

const DEFAULT_RESEND_BASE_URL: &str = "https://api.resend.com";
const DEFAULT_ANTHROPIC_API_URL: &str = "https://api.anthropic.com/v1/messages";
const DEFAULT_ANTHROPIC_MODEL: &str = "claude-sonnet-4-6";
const RESEND_TIMEOUT: Duration = Duration::from_secs(5);
const RESEND_RETRY_BACKOFF: Duration = Duration::from_millis(350);
const CLAUDE_TIMEOUT: Duration = Duration::from_millis(4500);

const ORION_THERMOREGULATION_SYSTEM_PROMPT: &str = r#"You are the sleep science editor for Orient Sleep.
Write a calm, concise, deeply grounded Sleep Brief from 7 anonymous Night Audit quiz answers.

Scientific facts you may ground your response in (never fabricate statistics or claims):
- Sleep onset relies on an active ~1°C drop in core body temperature peaking ~40 minutes before sleep onset, driven by heat release through warm hands and feet (distal vasodilation).
- Deep restorative sleep depends on a narrow 87–95°F skin microclimate inside a cooler bedroom.
- Between roughly 2–4 AM, longer second-half REM cycles occur while the hypothalamus temporarily pauses active sweating and shivering; trapped duvet or mattress heat can trigger sudden wake-ups.
- Orient's $25 one-night wire-free underarm adhesive sensor patch measures a continuous core-proxy temperature curve overnight—unlike wrist or ring wearables that capture noisy peripheral hand temperature distorted by blanket position.
- Every Orient Sleep Test includes a 30-minute 1:1 Orient Sleep Advisor call to review the overnight curve line by line.

Strict guardrails:
- Strictly non-diagnostic: NEVER diagnose insomnia, sleep apnea, perimenopause, hormone disorders, or any medical condition. If persistent all-day fatigue is indicated, calmly mention sharing data with a clinician.
- Voice: calm, crisp, Red-Dot editorial warmth. ZERO AI clichés ("delve", "unlock", "game-changer", "journey", "tapestry", "dive in", "transform your life") and zero exclamation-mark hype.
- Respond with ONLY a valid JSON object (no markdown fences, no commentary) containing these exact string keys:
  "headline": 6-12 words, specific to their primary pattern
  "pattern_summary": 1-2 calm non-diagnostic sentences synthesizing their 7 answers
  "physiology_insight": 2-3 sentences linking their pattern to thermoregulation science
  "patch_value": 2 sentences explaining why Orient's core-proxy patch + 30-min Sleep Advisor review answers their specific uncertainty
  "tonight_experiment": 1 concrete, safe, zero-cost experiment to try tonight
  "advisor_question": 1 sharp question to ask their Orient Sleep Advisor during their 30-minute call
  "curve_profile": one of "heat_spike", "rem_3am", "delayed_onset", or "flat_recovery""#;

// ---------------------------------------------------------------------------
// Resend Email Provider
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ResendEmailProvider {
    api_key: Option<String>,
    mail_from: Option<String>,
    public_origin: String,
    api_base_url: String,
    client: reqwest::Client,
}

impl ResendEmailProvider {
    pub fn from_env(public_origin: String) -> Self {
        let api_key = non_empty_env("RESEND_API_KEY");
        let mail_from = non_empty_env("MAIL_FROM");
        Self::new(api_key, mail_from, public_origin)
    }

    pub fn new(api_key: Option<String>, mail_from: Option<String>, public_origin: String) -> Self {
        let client = reqwest::Client::builder()
            .timeout(RESEND_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            api_key: api_key.and_then(clean_non_empty),
            mail_from: mail_from.and_then(clean_non_empty),
            public_origin: public_origin.trim().trim_end_matches('/').to_string(),
            api_base_url: DEFAULT_RESEND_BASE_URL.to_string(),
            client,
        }
    }

    pub fn with_api_base_url(mut self, base_url: impl Into<String>) -> Self {
        self.api_base_url = base_url.into().trim().trim_end_matches('/').to_string();
        self
    }

    pub fn is_live(&self) -> bool {
        self.api_key.is_some() && self.mail_from.is_some()
    }

    pub fn public_origin(&self) -> &str {
        &self.public_origin
    }
}

#[derive(Serialize)]
struct ResendEmailPayload {
    from: String,
    to: Vec<String>,
    subject: String,
    html: String,
    text: String,
    headers: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct ResendEmailResponse {
    id: Option<String>,
}

impl EmailProvider for ResendEmailProvider {
    fn send(&self, email: OutboundEmail) -> BoxFuture<'_, EmailDeliveryStatus> {
        Box::pin(async move {
            let (Some(api_key), Some(mail_from)) = (&self.api_key, &self.mail_from) else {
                return EmailDeliveryStatus::Preview;
            };

            let origin = self.public_origin.trim_end_matches('/');
            let one_click_unsub = format!("{origin}/api/unsubscribe/{}", email.unsubscribe_token);
            let subject = email_subject(&email);
            let html = render_email_preview_html(&email, origin);
            let text = render_email_plain_text(&email, origin);

            let mut headers = BTreeMap::new();
            headers.insert(
                "List-Unsubscribe".to_string(),
                format!("<{one_click_unsub}>"),
            );
            headers.insert(
                "List-Unsubscribe-Post".to_string(),
                "List-Unsubscribe=One-Click".to_string(),
            );

            let payload = ResendEmailPayload {
                from: mail_from.clone(),
                to: vec![email.to.clone()],
                subject,
                html,
                text,
                headers,
            };

            let endpoint = format!("{}/emails", self.api_base_url);

            for attempt in 0..=1 {
                let res = self
                    .client
                    .post(&endpoint)
                    .timeout(RESEND_TIMEOUT)
                    .bearer_auth(api_key)
                    .header("Idempotency-Key", &email.idempotency_key)
                    .json(&payload)
                    .send()
                    .await;

                match res {
                    Ok(resp) => {
                        let status = resp.status();
                        if status.is_success() {
                            let parsed = resp.json::<ResendEmailResponse>().await.ok();
                            let provider_message_id = parsed
                                .and_then(|r| r.id)
                                .filter(|id| !id.trim().is_empty())
                                .unwrap_or_else(|| format!("resend_{}", Uuid::new_v4().simple()));
                            return EmailDeliveryStatus::Sent {
                                provider_message_id,
                            };
                        }

                        let should_retry =
                            attempt == 0 && (status.as_u16() == 429 || status.is_server_error());
                        let body = resp.text().await.unwrap_or_default();
                        if should_retry {
                            tracing::warn!(
                                status = status.as_u16(),
                                idempotency_key = %email.idempotency_key,
                                "Resend transient error; retrying once"
                            );
                            tokio::time::sleep(RESEND_RETRY_BACKOFF).await;
                            continue;
                        }

                        return EmailDeliveryStatus::Failed {
                            error: format!(
                                "Resend HTTP {}: {}",
                                status.as_u16(),
                                truncate_str(&body, 280)
                            ),
                        };
                    }
                    Err(err) => {
                        if attempt == 0 {
                            tracing::warn!(
                                error = %err,
                                idempotency_key = %email.idempotency_key,
                                "Resend network/timeout error; retrying once"
                            );
                            tokio::time::sleep(RESEND_RETRY_BACKOFF).await;
                            continue;
                        }
                        return EmailDeliveryStatus::Failed {
                            error: format!("Resend request failed: {err}"),
                        };
                    }
                }
            }

            EmailDeliveryStatus::Failed {
                error: "Resend retry loop exhausted".to_string(),
            }
        })
    }
}

fn email_subject(email: &OutboundEmail) -> String {
    let discount = format_usd(email.discount_cents);
    if email.is_reminder {
        format!(
            "Your {discount} Orient Sleep Test code ({}) is still ready",
            email.code
        )
    } else {
        format!("Your Orient Night Audit + {discount} off your Sleep Test")
    }
}

pub fn render_email_preview_html(email: &OutboundEmail, public_origin: &str) -> String {
    let origin = public_origin.trim().trim_end_matches('/');
    let checkout_url = format!("{origin}/checkout?code={}", email.code);
    let unsub_url = format!("{origin}/unsubscribe/{}", email.unsubscribe_token);

    let list_price = format_usd(TEST_PRICE_CENTS);
    let discount_str = format_usd(email.discount_cents);
    let final_price = format_usd(email.final_price_cents);

    let eyebrow = if email.is_reminder {
        "ORIENT SLEEP &middot; 48-HOUR REMINDER"
    } else {
        "ORIENT SLEEP &middot; YOUR NIGHT AUDIT"
    };

    let lead_copy = if email.is_reminder {
        "Your personal Orient Sleep Test code is still reserved for you. One wire-free night under the covers gives you a continuous core-proxy temperature curve plus a 30-minute 1:1 Sleep Advisor review."
    } else {
        "Thank you for completing your Orient Night Audit. Below is your single-use code for the one-night core-proxy temperature test and 30-minute 1:1 Orient Sleep Advisor call."
    };

    let cta_label = if email.is_reminder {
        format!("Claim My {final_price} Sleep Test")
    } else {
        format!("Resume Checkout &mdash; {final_price}")
    };

    let headline_esc = html_escape(&email.brief_headline);
    let code_esc = html_escape(&email.code);
    let checkout_esc = html_escape(&checkout_url);
    let unsub_esc = html_escape(&unsub_url);

    format!(
        r#"<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Orient Sleep — Your Night Audit</title>
</head>
<body style="margin:0;padding:0;background-color:#f6f4ef;color:#141518;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f6f4ef;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e5e1d8;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="padding:32px 32px 24px 32px;border-bottom:1px solid #efeae0;">
              <div style="font-size:11px;letter-spacing:0.14em;text-transform:uppercase;color:#6b675e;font-weight:600;">{eyebrow}</div>
              <h1 style="margin:12px 0 0 0;font-size:24px;line-height:1.3;font-weight:600;color:#141518;">{headline_esc}</h1>
              <p style="margin:14px 0 0 0;font-size:15px;line-height:1.6;color:#3d3b36;">{lead_copy}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 32px;">
              <div style="background-color:#faf8f4;border:1px solid #e5e1d8;border-radius:12px;padding:20px;text-align:center;">
                <div style="font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#6b675e;font-weight:600;">YOUR PERSONAL SINGLE-USE CODE</div>
                <div style="margin:10px 0 12px 0;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:26px;font-weight:700;letter-spacing:0.08em;color:#141518;">{code_esc}</div>
                <div style="font-size:14px;color:#3d3b36;">
                  <span style="text-decoration:line-through;color:#8a857b;">{list_price}</span>
                  &nbsp;&middot;&nbsp;
                  <strong style="color:#1b5e3c;">{discount_str} off</strong>
                  &nbsp;&middot;&nbsp;
                  <strong style="color:#141518;">{final_price} total</strong>
                </div>
              </div>
              <div style="margin-top:24px;text-align:center;">
                <a href="{checkout_esc}" style="display:inline-block;background-color:#141518;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:14px 28px;border-radius:999px;">{cta_label}</a>
              </div>
              <p style="margin:20px 0 0 0;font-size:13px;line-height:1.55;color:#6b675e;text-align:center;">
                Or copy this link into your browser:<br />
                <a href="{checkout_esc}" style="color:#3d3b36;word-break:break-all;">{checkout_esc}</a>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:20px 32px 28px 32px;background-color:#faf8f4;border-top:1px solid #efeae0;font-size:12px;line-height:1.6;color:#6b675e;">
              <p style="margin:0 0 8px 0;">Orient Sleep Night Audit insights are educational and non-diagnostic. Your code is tied to your email and valid for one Sleep Test checkout.</p>
              <p style="margin:0;">
                Prefer not to receive reminders?
                <a href="{unsub_esc}" style="color:#141518;text-decoration:underline;">Unsubscribe in one click</a>.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>"#
    )
}

pub fn render_email_plain_text(email: &OutboundEmail, public_origin: &str) -> String {
    let origin = public_origin.trim().trim_end_matches('/');
    let checkout_url = format!("{origin}/checkout?code={}", email.code);
    let unsub_url = format!("{origin}/unsubscribe/{}", email.unsubscribe_token);
    let list_price = format_usd(TEST_PRICE_CENTS);
    let discount_str = format_usd(email.discount_cents);
    let final_price = format_usd(email.final_price_cents);

    let intro = if email.is_reminder {
        "Friendly 48-hour reminder: your personal Orient Sleep Test code is still reserved for you."
    } else {
        "Thank you for completing your Orient Night Audit."
    };

    format!(
        "ORIENT SLEEP\n\
         {}\n\n\
         {}\n\n\
         Personal single-use code: {}\n\
         List price: {} | Your discount: -{} | Total today: {}\n\n\
         Resume checkout directly:\n\
         {}\n\n\
         Non-diagnostic notice: Orient Sleep insights are educational and not a medical diagnosis.\n\
         Unsubscribe from reminders: {}\n",
        email.brief_headline,
        intro,
        email.code,
        list_price,
        discount_str,
        final_price,
        checkout_url,
        unsub_url
    )
}

/// Maximum allowed Svix webhook timestamp skew (5 minutes) to prevent replay attacks.
const SVIX_REPLAY_WINDOW_SECS: i64 = 300;

/// Verifies Resend / Svix HMAC-SHA256 webhook signatures (`svix-id`, `svix-timestamp`, `svix-signature`)
/// against the current wall-clock timestamp with a ±300s replay window.
pub fn verify_resend_webhook_signature(
    secret: &str,
    svix_id: &str,
    svix_ts: &str,
    svix_sig: &str,
    body: &[u8],
) -> bool {
    verify_resend_webhook_signature_at(
        secret,
        svix_id,
        svix_ts,
        svix_sig,
        body,
        chrono::Utc::now().timestamp(),
    )
}

/// Deterministic timestamp-parameterized Svix verifier supporting `whsec_<base64>` and raw secrets,
/// ±300s replay protection, and constant-time HMAC-SHA256 verification.
pub fn verify_resend_webhook_signature_at(
    secret: &str,
    svix_id: &str,
    svix_ts: &str,
    svix_sig: &str,
    body: &[u8],
    now_secs: i64,
) -> bool {
    let secret = secret.trim();
    let svix_id = svix_id.trim();
    let svix_ts = svix_ts.trim();
    let svix_sig = svix_sig.trim();

    if secret.is_empty() || svix_id.is_empty() || svix_ts.is_empty() || svix_sig.is_empty() {
        return false;
    }
    let Ok(ts_secs) = svix_ts.parse::<i64>() else {
        return false;
    };
    if (now_secs - ts_secs).abs() > SVIX_REPLAY_WINDOW_SECS {
        return false;
    }

    let key_bytes = if let Some(b64_secret) = secret.strip_prefix("whsec_") {
        match base64_decode(b64_secret) {
            Some(bytes) if !bytes.is_empty() => bytes,
            _ => return false,
        }
    } else {
        secret.as_bytes().to_vec()
    };

    let Ok(mut base_mac) = HmacSha256::new_from_slice(&key_bytes) else {
        return false;
    };
    base_mac.update(svix_id.as_bytes());
    base_mac.update(b".");
    base_mac.update(svix_ts.as_bytes());
    base_mac.update(b".");
    base_mac.update(body);

    for candidate in svix_sig.split_whitespace() {
        let Some(encoded_sig) = candidate.strip_prefix("v1,") else {
            continue;
        };

        let decoded = base64_decode(encoded_sig).or_else(|| {
            if encoded_sig.len() == 64 {
                hex::decode(encoded_sig).ok()
            } else {
                None
            }
        });

        if let Some(sig_bytes) = decoded {
            let mac = base_mac.clone();
            if mac.verify_slice(&sig_bytes).is_ok() {
                return true;
            }
        }
    }

    false
}

// ---------------------------------------------------------------------------
// Claude Grounded Sleep Brief Writer
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct ClaudeResultWriter {
    api_key: Option<String>,
    model: String,
    api_url: String,
    timeout: Duration,
    client: reqwest::Client,
}

impl ClaudeResultWriter {
    pub fn from_env() -> Self {
        let api_key = non_empty_env("ANTHROPIC_API_KEY");
        let model = non_empty_env("ANTHROPIC_MODEL");
        Self::new(api_key, model)
    }

    pub fn new(api_key: Option<String>, model: Option<String>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(CLAUDE_TIMEOUT)
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());

        Self {
            api_key: api_key.and_then(clean_non_empty),
            model: model
                .and_then(clean_non_empty)
                .unwrap_or_else(|| DEFAULT_ANTHROPIC_MODEL.to_string()),
            api_url: DEFAULT_ANTHROPIC_API_URL.to_string(),
            timeout: CLAUDE_TIMEOUT,
            client,
        }
    }

    pub fn with_api_url(mut self, api_url: impl Into<String>) -> Self {
        self.api_url = api_url.into();
        self
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn is_live(&self) -> bool {
        self.api_key.is_some()
    }

    pub fn model(&self) -> &str {
        &self.model
    }
}

#[derive(Serialize)]
struct AnthropicMessageRequest<'a> {
    model: &'a str,
    max_tokens: u32,
    temperature: f32,
    system: &'a str,
    messages: Vec<AnthropicMessage<'a>>,
}

#[derive(Serialize)]
struct AnthropicMessage<'a> {
    role: &'a str,
    content: String,
}

#[derive(Deserialize)]
struct AnthropicMessageResponse {
    #[serde(default)]
    content: Vec<AnthropicContentBlock>,
}

#[derive(Deserialize)]
struct AnthropicContentBlock {
    #[serde(rename = "type")]
    block_type: String,
    text: Option<String>,
}

#[derive(Deserialize)]
struct ClaudeSleepBriefJson {
    headline: String,
    pattern_summary: String,
    physiology_insight: String,
    patch_value: String,
    tonight_experiment: String,
    advisor_question: String,
    curve_profile: String,
}

impl ResultWriter for ClaudeResultWriter {
    fn write_brief<'a>(&'a self, answers: &'a BTreeMap<usize, usize>) -> BoxFuture<'a, SleepBrief> {
        Box::pin(async move {
            let fallback = deterministic_sleep_brief(answers);
            let Some(api_key) = &self.api_key else {
                return fallback;
            };

            let anonymous_prompt = build_anonymous_quiz_prompt(answers);
            let req_body = AnthropicMessageRequest {
                model: &self.model,
                max_tokens: 700,
                temperature: 0.35,
                system: ORION_THERMOREGULATION_SYSTEM_PROMPT,
                messages: vec![AnthropicMessage {
                    role: "user",
                    content: anonymous_prompt,
                }],
            };

            let call = async {
                let resp = self
                    .client
                    .post(&self.api_url)
                    .timeout(self.timeout)
                    .header("x-api-key", api_key)
                    .header("anthropic-version", "2023-06-01")
                    .json(&req_body)
                    .send()
                    .await
                    .map_err(|e| format!("network error: {e}"))?;

                let status = resp.status();
                if !status.is_success() {
                    let body = resp.text().await.unwrap_or_default();
                    return Err(format!(
                        "HTTP {}: {}",
                        status.as_u16(),
                        truncate_str(&body, 240)
                    ));
                }

                let parsed = resp
                    .json::<AnthropicMessageResponse>()
                    .await
                    .map_err(|e| format!("response decode error: {e}"))?;

                let raw_text = parsed
                    .content
                    .into_iter()
                    .find(|b| b.block_type == "text")
                    .and_then(|b| b.text)
                    .ok_or_else(|| "no text block in Claude response".to_string())?;

                parse_claude_brief(&raw_text, &self.model, &fallback.curve_profile)
            };

            match tokio::time::timeout(self.timeout, call).await {
                Ok(Ok(brief)) => brief,
                Ok(Err(err)) => {
                    tracing::warn!(error = %err, "Claude Sleep Brief failed; using deterministic fallback");
                    fallback
                }
                Err(_) => {
                    tracing::warn!(
                        timeout_ms = self.timeout.as_millis() as u64,
                        "Claude Sleep Brief timed out; using deterministic fallback"
                    );
                    fallback
                }
            }
        })
    }
}

/// Builds a strictly anonymous quiz transcript containing ONLY the 7 question titles
/// and selected answer labels — ZERO emails, ZERO visitor IDs, ZERO PII.
fn build_anonymous_quiz_prompt(answers: &BTreeMap<usize, usize>) -> String {
    let q1_answer = answers.get(&0).copied();
    let mut lines = Vec::with_capacity(TOTAL_QUIZ_STEPS + 2);
    lines.push("Anonymous 7-step Orion Night Audit responses:".to_string());

    for step in 0..TOTAL_QUIZ_STEPS {
        if let Some(question) = question_for_step(step, q1_answer) {
            let answer_desc = answers
                .get(&step)
                .and_then(|&idx| question.options.iter().find(|o| o.index == idx))
                .map(|o| format!("{} [{}]", o.label, o.short_tag))
                .unwrap_or_else(|| "Not answered".to_string());
            lines.push(format!(
                "Q{}: {} -> {}",
                step + 1,
                question.title,
                answer_desc
            ));
        }
    }

    lines.push("Return only the strict JSON object.".to_string());
    lines.join("\n")
}

fn parse_claude_brief(
    raw_text: &str,
    model_id: &str,
    fallback_curve_profile: &str,
) -> Result<SleepBrief, String> {
    let json_slice =
        extract_json_object(raw_text).ok_or_else(|| "could not locate JSON object".to_string())?;
    let parsed: ClaudeSleepBriefJson =
        serde_json::from_str(json_slice).map_err(|e| format!("invalid brief JSON: {e}"))?;

    let headline = parsed.headline.trim().to_string();
    let pattern_summary = parsed.pattern_summary.trim().to_string();
    let physiology_insight = parsed.physiology_insight.trim().to_string();
    let patch_value = parsed.patch_value.trim().to_string();
    let tonight_experiment = parsed.tonight_experiment.trim().to_string();
    let advisor_question = parsed.advisor_question.trim().to_string();

    if headline.is_empty()
        || pattern_summary.is_empty()
        || physiology_insight.is_empty()
        || patch_value.is_empty()
        || tonight_experiment.is_empty()
        || advisor_question.is_empty()
    {
        return Err("Claude brief contained empty required fields".to_string());
    }

    let curve_profile = match parsed.curve_profile.trim() {
        "heat_spike" | "rem_3am" | "delayed_onset" | "flat_recovery" => {
            parsed.curve_profile.trim().to_string()
        }
        _ => fallback_curve_profile.to_string(),
    };

    let brief = SleepBrief {
        headline,
        pattern_summary,
        physiology_insight,
        patch_value,
        tonight_experiment,
        advisor_question,
        curve_profile,
        result_source: "claude".to_string(),
        model_id: model_id.to_string(),
    };
    if !orion_core::is_safe_brief(&brief) {
        return Err("Claude brief failed non-diagnostic safety guard".to_string());
    }
    Ok(brief)
}

fn extract_json_object(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(str::trim)
        .unwrap_or(trimmed);
    let stripped = stripped
        .strip_suffix("```")
        .map(str::trim)
        .unwrap_or(stripped);
    let start = stripped.find('{')?;
    let end = stripped.rfind('}')?;
    if end >= start {
        Some(&stripped[start..=end])
    } else {
        None
    }
}

// ---------------------------------------------------------------------------
// Built-in Test-Mode Payment Gateway
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
pub struct BuiltinTestPaymentGateway;

impl BuiltinTestPaymentGateway {
    pub fn new() -> Self {
        Self
    }
}

impl PaymentGateway for BuiltinTestPaymentGateway {
    fn charge(&self, req: PaymentRequest) -> BoxFuture<'_, PaymentOutcome> {
        Box::pin(async move {
            tracing::debug!(
                amount_cents = req.amount_cents,
                code = %req.code,
                email = %req.email,
                "processing test-mode payment"
            );
            let digits: String = req
                .test_card_last4
                .as_deref()
                .unwrap_or("")
                .chars()
                .filter(|c| c.is_ascii_digit())
                .collect();
            let last4 = if digits.len() >= 4 {
                Some(&digits[digits.len() - 4..])
            } else {
                req.test_card_last4.as_deref().map(str::trim)
            };
            match last4 {
                Some("4000") | Some("0002") => PaymentOutcome::Declined {
                    reason: "Test card declined — your discount code was NOT used.".to_string(),
                },
                _ => PaymentOutcome::Succeeded {
                    payment_ref: format!("test_ch_{}", Uuid::new_v4().simple()),
                    mode: "test_builtin".to_string(),
                },
            }
        })
    }
}

// ---------------------------------------------------------------------------
// Internal Utilities (Zero Extra Dependencies)
// ---------------------------------------------------------------------------

fn non_empty_env(key: &str) -> Option<String> {
    std::env::var(key).ok().and_then(clean_non_empty)
}

fn clean_non_empty(val: String) -> Option<String> {
    let t = val.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

fn format_usd(cents: i64) -> String {
    if cents % 100 == 0 {
        format!("${}", cents / 100)
    } else {
        format!("${:.2}", (cents as f64) / 100.0)
    }
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out.push_str("...");
    }
    out
}

fn html_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let s = input.trim();
    if s.is_empty() {
        return Some(Vec::new());
    }
    let bytes = s.as_bytes();
    let pad = if bytes.ends_with(b"==") {
        if !bytes.len().is_multiple_of(4) {
            return None;
        }
        2
    } else if bytes.ends_with(b"=") {
        if !bytes.len().is_multiple_of(4) {
            return None;
        }
        1
    } else {
        0
    };

    let data = &bytes[..bytes.len() - pad];
    if data.len() % 4 == 1 {
        return None;
    }

    let mut out = Vec::with_capacity((data.len() * 3) / 4);
    let mut i = 0;
    while i < data.len() {
        let rem = data.len() - i;
        let a = b64_val(data[i])?;
        let b = b64_val(data[i + 1])?;
        out.push((a << 2) | (b >> 4));

        if rem >= 3 {
            let c = b64_val(data[i + 2])?;
            out.push(((b & 0x0F) << 4) | (c >> 2));
            if rem >= 4 {
                let d = b64_val(data[i + 3])?;
                out.push(((c & 0x03) << 6) | d);
            }
        }
        i += 4;
    }
    Some(out)
}

#[cfg(test)]
fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0];
        let b1 = if chunk.len() > 1 { chunk[1] } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] } else { 0 };

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(((b1 & 0x0F) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(b2 & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resend_webhook_signature_verifies_svix_format() {
        let raw_key = b"orion-super-secret-webhook-key-32b";
        let secret = format!("whsec_{}", base64_encode(raw_key));
        let svix_id = "msg_2abc123";
        let ts_val: i64 = 1_735_432_100;
        let svix_ts = ts_val.to_string();
        let body = br#"{"type":"email.delivered","data":{"email_id":"re_123"}}"#;

        let mut mac = HmacSha256::new_from_slice(raw_key).unwrap();
        mac.update(svix_id.as_bytes());
        mac.update(b".");
        mac.update(svix_ts.as_bytes());
        mac.update(b".");
        mac.update(body);
        let sig = base64_encode(&mac.finalize().into_bytes());
        let header = format!("v1,invalidSig== v1,{sig}");

        assert!(verify_resend_webhook_signature_at(
            &secret,
            svix_id,
            &svix_ts,
            &header,
            body,
            ts_val + 45
        ));
        // Stale replay (>300s) MUST be rejected even with a valid HMAC.
        assert!(!verify_resend_webhook_signature_at(
            &secret,
            svix_id,
            &svix_ts,
            &header,
            body,
            ts_val + 301
        ));
        assert!(!verify_resend_webhook_signature_at(
            &secret,
            svix_id,
            &svix_ts,
            &header,
            b"tampered",
            ts_val + 10
        ));
        assert!(!verify_resend_webhook_signature_at(
            "whsec_wrong",
            svix_id,
            &svix_ts,
            &header,
            body,
            ts_val + 10
        ));
    }

    #[test]
    fn preview_html_escapes_user_content_and_includes_links() {
        let email = OutboundEmail {
            to: "sleeper@example.com".into(),
            code: "ORION-K7M9P2".into(),
            discount_cents: 600,
            final_price_cents: 1900,
            unsubscribe_token: "unsub_abc123".into(),
            idempotency_key: "welcome_code:off_1".into(),
            is_reminder: false,
            brief_headline: "3 AM wake-ups & <heat> drift".into(),
        };
        let html = render_email_preview_html(&email, "https://orion.example.com/");
        assert!(html.contains("ORION-K7M9P2"));
        assert!(html.contains("https://orion.example.com/checkout?code=ORION-K7M9P2"));
        assert!(html.contains("https://orion.example.com/unsubscribe/unsub_abc123"));
        assert!(html.contains("3 AM wake-ups &amp; &lt;heat&gt; drift"));
        assert!(!html.contains("<heat>"));
    }

    #[tokio::test]
    async fn builtin_gateway_declines_4000_and_0002_and_approves_4242() {
        let gw = BuiltinTestPaymentGateway::new();
        for bad in ["4000", "0002"] {
            let outcome = gw
                .charge(PaymentRequest {
                    amount_cents: 1900,
                    code: "ORION-AAAAAA".into(),
                    email: "a@example.com".into(),
                    test_card_last4: Some(bad.into()),
                })
                .await;
            assert!(matches!(outcome, PaymentOutcome::Declined { .. }));
        }
        let ok = gw
            .charge(PaymentRequest {
                amount_cents: 1900,
                code: "ORION-AAAAAA".into(),
                email: "a@example.com".into(),
                test_card_last4: Some("4242".into()),
            })
            .await;
        match ok {
            PaymentOutcome::Succeeded { payment_ref, mode } => {
                assert!(payment_ref.starts_with("test_ch_"));
                assert_eq!(mode, "test_builtin");
            }
            PaymentOutcome::Declined { .. } => panic!("expected success"),
        }
    }

    #[tokio::test]
    async fn claude_writer_falls_back_when_key_missing() {
        let writer = ClaudeResultWriter::new(None, None);
        let mut answers = BTreeMap::new();
        answers.insert(0, 1);
        let brief = writer.write_brief(&answers).await;
        assert_eq!(brief.result_source, "rules_fallback");
        assert_eq!(brief.curve_profile, "rem_3am");
    }
}
