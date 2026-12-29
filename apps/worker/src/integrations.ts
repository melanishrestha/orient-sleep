import { randomHex } from "./crypto";
import { callWasm } from "./wasm";

export interface SleepBrief {
  headline: string;
  pattern_summary: string;
  physiology_insight: string;
  patch_value: string;
  tonight_experiment: string;
  advisor_question: string;
  curve_profile: string;
  result_source: "claude" | "rules_fallback";
  model_id: string;
}

export interface OutboundEmail {
  to: string;
  code: string;
  list_price_cents?: number;
  discount_cents: number;
  final_price_cents: number;
  unsubscribe_token: string;
  brief_headline: string;
  brief_summary?: string | null;
  brief_insight?: string | null;
  brief_experiment?: string | null;
  brief_advisor_question?: string | null;
  is_reminder: boolean;
}

export interface EmailSendResult {
  status: "sent" | "preview" | "failed";
  provider_message_id: string | null;
  preview_html: string;
  preview_text: string;
  subject: string;
  error: string | null;
}

export interface PaymentChargeResult {
  approved: boolean;
  payment_mode: string;
  payment_ref: string | null;
  decline_reason: string | null;
}

export interface IntegrationSecrets {
  RESEND_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_MODEL?: string;
  MAIL_FROM?: string;
  MAIL_MODE?: string;
  RESULT_WRITER?: string;
  PUBLIC_ORIGIN?: string;
}

const DEFAULT_ANTHROPIC_MODEL = "claude-sonnet-4-6";
const CLAUDE_TIMEOUT_MS = 8500;
const TEST_PRICE_CENTS = 2500;

const ORIENT_SYSTEM_PROMPT = `You are the sleep science editor for Orient Sleep.
Write a calm, concise, deeply grounded Sleep Brief from 7 anonymous Night Audit quiz answers.

Scientific facts you may ground your response in (never fabricate statistics or claims):
- Sleep onset relies on an active ~1°C drop in core body temperature peaking ~40 minutes before sleep onset, driven by heat release through warm hands and feet (distal vasodilation).
- Deep restorative sleep depends on a narrow 87–95°F skin microclimate inside a cooler bedroom.
- Between roughly 2–4 AM, longer second-half REM cycles occur while the hypothalamus temporarily pauses active sweating and shivering; trapped duvet or mattress heat can trigger sudden wake-ups.
- Orient's $25 one-night wire-free underarm adhesive sensor patch measures a continuous core-proxy temperature curve overnight—unlike wrist or ring wearables that capture noisy peripheral hand temperature distorted by blanket position.
- Every Orient Sleep Test includes a 30-minute 1:1 Orient Sleep Advisor call to review the overnight curve line by line.

Strict guardrails:
- Strictly non-diagnostic: NEVER diagnose insomnia, sleep apnea, perimenopause, hormone disorders, or any medical condition. If persistent all-day fatigue is indicated, calmly mention sharing data with a clinician.
- Voice: calm, crisp, editorial restraint. ZERO AI clichés ("delve", "unlock", "game-changer", "journey", "tapestry", "dive in", "transform your life") and zero exclamation-mark hype.
- Respond with ONLY a valid JSON object (no markdown fences, no commentary) containing these exact string keys:
  "headline": 6-12 words, specific to their primary pattern
  "pattern_summary": 1-2 calm non-diagnostic sentences synthesizing their 7 answers
  "physiology_insight": 2-3 sentences linking their pattern to thermoregulation science
  "patch_value": 2 sentences explaining why Orient's core-proxy patch + 30-min Sleep Advisor review answers their specific uncertainty
  "tonight_experiment": 1 concrete, safe, zero-cost experiment to try tonight
  "advisor_question": 1 sharp question to ask their Orient Sleep Advisor during their 30-minute call
  "curve_profile": one of "heat_spike", "rem_3am", "delayed_onset", or "flat_recovery"`;

function formatUsd(cents: number): string {
  const dollars = Math.floor(Math.max(0, cents) / 100);
  const rem = Math.max(0, cents) % 100;
  return rem === 0 ? `$${dollars}` : `$${dollars}.${String(rem).padStart(2, "0")}`;
}

function htmlEscape(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function emailSubject(email: OutboundEmail): string {
  const discount = formatUsd(email.discount_cents);
  return email.is_reminder
    ? `Your ${discount} Orient Sleep Test code (${email.code}) is still ready`
    : `Your Orient Sleep Brief + ${discount} off your $25 Sleep Test`;
}

export function renderEmailPreviewHtml(email: OutboundEmail, publicOrigin: string): string {
  const origin = publicOrigin.trim().replace(/\/+$/, "");
  const checkoutUrl = `${origin}/checkout?code=${encodeURIComponent(email.code)}`;
  const unsubUrl = `${origin}/unsubscribe/${encodeURIComponent(email.unsubscribe_token)}`;
  const listPrice = formatUsd(email.list_price_cents ?? TEST_PRICE_CENTS);
  const discountStr = formatUsd(email.discount_cents);
  const finalPrice = formatUsd(email.final_price_cents);

  const eyebrow = email.is_reminder
    ? "ORIENT SLEEP &middot; REMINDER"
    : "ORIENT SLEEP &middot; SLEEP BRIEF";
  const leadCopy = email.is_reminder
    ? "Your single-use Orient Sleep Test credit is still reserved. One wire-free night gives you a minute-by-minute temperature curve plus a 30-minute 1:1 Sleep Advisor review."
    : email.brief_summary
      ? htmlEscape(email.brief_summary)
      : "Here is your personal single-use credit for the one-night core-proxy temperature test and 30-minute 1:1 Orient Sleep Advisor review.";
  const ctaLabel = email.is_reminder
    ? `Claim Your ${finalPrice} Sleep Test`
    : `Apply Credit at Checkout &mdash; ${finalPrice}`;

  const briefDetailsHtml =
    !email.is_reminder && (email.brief_insight || email.brief_experiment || email.brief_advisor_question)
      ? `<tr>
            <td style="padding:20px 32px;border-bottom:1px solid #e4e4e7;background-color:#fafafa;">
              ${email.brief_insight ? `<p style="margin:0 0 12px 0;font-size:13.5px;line-height:1.6;color:#2c2c2c;"><strong style="color:#0a0a0a;">Why it happens:</strong> ${htmlEscape(email.brief_insight)}</p>` : ""}
              ${email.brief_experiment ? `<p style="margin:0 0 12px 0;font-size:13.5px;line-height:1.6;color:#2c2c2c;"><strong style="color:#0a0a0a;">Try tonight:</strong> ${htmlEscape(email.brief_experiment)}</p>` : ""}
              ${email.brief_advisor_question ? `<p style="margin:0;font-size:13.5px;line-height:1.6;color:#2c2c2c;"><strong style="color:#0a0a0a;">Ask your advisor:</strong> &ldquo;${htmlEscape(email.brief_advisor_question)}&rdquo;</p>` : ""}
            </td>
          </tr>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${htmlEscape(emailSubject(email))}</title>
</head>
<body style="margin:0;padding:0;background-color:#f7f7f7;color:#0a0a0a;font-family:-apple-system,BlinkMacSystemFont,'Inter','Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${htmlEscape(email.code)} &mdash; ${discountStr} off your ${listPrice} Orient Sleep Test (${finalPrice} total).</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f7f7f7;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="padding:28px 32px 22px 32px;border-bottom:1px solid #e4e4e7;">
              <div style="font-size:11px;letter-spacing:0.1em;text-transform:uppercase;color:#818181;font-weight:600;">${eyebrow}</div>
              <h1 style="margin:10px 0 0 0;font-size:22px;line-height:1.3;font-weight:600;color:#0a0a0a;letter-spacing:-0.02em;">${htmlEscape(email.brief_headline)}</h1>
              <p style="margin:12px 0 0 0;font-size:14.5px;line-height:1.6;color:#2c2c2c;">${leadCopy}</p>
            </td>
          </tr>
          ${briefDetailsHtml}
          <tr>
            <td style="padding:26px 32px;">
              <div style="background-color:#fafafa;border:1px solid #e4e4e7;border-radius:10px;padding:18px;text-align:center;">
                <div style="font-size:10.5px;letter-spacing:0.1em;text-transform:uppercase;color:#818181;font-weight:600;">SINGLE-USE PERSONAL CODE</div>
                <div style="margin:8px 0 10px 0;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:24px;font-weight:700;letter-spacing:0.08em;color:#0a0a0a;">${htmlEscape(email.code)}</div>
                <div style="font-size:13.5px;color:#2c2c2c;">
                  <span style="text-decoration:line-through;color:#8a8a8a;">${listPrice}</span>
                  &nbsp;&middot;&nbsp;
                  <strong style="color:#00803b;">${discountStr} off</strong>
                  &nbsp;&middot;&nbsp;
                  <strong style="color:#0a0a0a;">${finalPrice} total</strong>
                </div>
              </div>
              <div style="margin-top:22px;text-align:center;">
                <a href="${htmlEscape(checkoutUrl)}" style="display:inline-block;background-color:#0a0a0a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 24px;border-radius:8px;">${ctaLabel}</a>
              </div>
              <p style="margin:16px 0 0 0;font-size:12px;line-height:1.5;color:#818181;text-align:center;">
                Direct checkout link:<br />
                <a href="${htmlEscape(checkoutUrl)}" style="color:#2c2c2c;word-break:break-all;">${htmlEscape(checkoutUrl)}</a>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px 24px 32px;background-color:#fafafa;border-top:1px solid #e4e4e7;font-size:11.5px;line-height:1.6;color:#818181;">
              <p style="margin:0 0 6px 0;">This is an automated no-reply address; replies are not monitored. Orient Sleep insights are educational and non-diagnostic.</p>
              <p style="margin:0;">
                Orient Sleep · San Francisco, CA &middot;
                <a href="${htmlEscape(unsubUrl)}" style="color:#0a0a0a;text-decoration:underline;">Unsubscribe from reminders</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function renderEmailPlainText(email: OutboundEmail, publicOrigin: string): string {
  const origin = publicOrigin.trim().replace(/\/+$/, "");
  const checkoutUrl = `${origin}/checkout?code=${encodeURIComponent(email.code)}`;
  const unsubUrl = `${origin}/unsubscribe/${encodeURIComponent(email.unsubscribe_token)}`;
  const listPrice = formatUsd(email.list_price_cents ?? TEST_PRICE_CENTS);
  const intro = email.is_reminder
    ? "Friendly reminder: your personal Orient Sleep Test code is still reserved for you."
    : email.brief_summary || "Thank you for completing your Orient Sleep Quiz.";
  const extras = !email.is_reminder
    ? [
        email.brief_insight ? `Why it happens: ${email.brief_insight}` : "",
        email.brief_experiment ? `Try tonight: ${email.brief_experiment}` : "",
        email.brief_advisor_question ? `Ask your advisor: "${email.brief_advisor_question}"` : "",
      ]
        .filter(Boolean)
        .join("\n\n")
    : "";
  return `ORIENT SLEEP
${email.brief_headline}

${intro}${extras ? `\n\n${extras}` : ""}

Personal single-use code: ${email.code}
List price: ${listPrice} | Your credit: -${formatUsd(email.discount_cents)} | Total: ${formatUsd(email.final_price_cents)}

Apply credit at checkout:
${checkoutUrl}

Automated no-reply address (replies are not monitored). Non-diagnostic educational insight.
Unsubscribe from reminders: ${unsubUrl}
`;
}

export function isEmailLive(env: IntegrationSecrets): boolean {
  const mode = (env.MAIL_MODE || "resend").trim().toLowerCase();
  if (mode === "preview" || mode === "disabled" || mode === "off") {
    return false;
  }
  return Boolean(env.RESEND_API_KEY?.trim() && env.MAIL_FROM?.trim());
}

export function isAiLive(env: IntegrationSecrets): boolean {
  const mode = (env.RESULT_WRITER || "claude").trim().toLowerCase();
  if (mode === "rules_fallback" || mode === "disabled" || mode === "off") {
    return false;
  }
  return Boolean(env.ANTHROPIC_API_KEY?.trim());
}

export async function sendOfferEmail(
  env: IntegrationSecrets,
  publicOrigin: string,
  email: OutboundEmail,
  idempotencyKey: string
): Promise<EmailSendResult> {
  const subject = emailSubject(email);
  const html = renderEmailPreviewHtml(email, publicOrigin);
  const text = renderEmailPlainText(email, publicOrigin);
  if (!isEmailLive(env)) {
    return {
      status: "preview",
      provider_message_id: null,
      preview_html: html,
      preview_text: text,
      subject,
      error: null,
    };
  }

  const origin = publicOrigin.trim().replace(/\/+$/, "");
  const unsubUrl = `${origin}/api/unsubscribe/${encodeURIComponent(email.unsubscribe_token)}`;
  // Preserve verified noreply@orientsleep.com visible From address with no Reply-To redirect.
  const from = env.MAIL_FROM!.trim();

  const body = JSON.stringify({
    from,
    to: [email.to],
    subject,
    html,
    text,
    headers: {
      "List-Unsubscribe": `<${unsubUrl}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  });

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`,
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body,
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      return {
        status: "sent",
        provider_message_id: data.id || null,
        preview_html: html,
        preview_text: text,
        subject,
        error: null,
      };
    }
    const errText = (await res.text().catch(() => "")).slice(0, 240);
    return {
      status: "failed",
      provider_message_id: null,
      preview_html: html,
      preview_text: text,
      subject,
      error: `Resend HTTP ${res.status}: ${errText}`,
    };
  } catch (err) {
    return {
      status: "failed",
      provider_message_id: null,
      preview_html: html,
      preview_text: text,
      subject,
      error: err instanceof Error ? err.message : "Resend request failed",
    };
  }
}

const VALID_CURVES = new Set(["heat_spike", "rem_3am", "delayed_onset", "flat_recovery"]);

export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, message: string, code = "upstream_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function writeSleepBrief(
  env: IntegrationSecrets,
  answers: Record<number, number>
): Promise<{ branch_key: string; brief: SleepBrief }> {
  const fallback = callWasm<{ branch_key: string; brief: SleepBrief }>(
    "deterministic_brief",
    { answers }
  );
  if (!isAiLive(env)) {
    return fallback;
  }

  const schema = callWasm<{
    q1: { title: string; options: { label: string }[] };
    q2_branches: Record<string, { title: string; options: { label: string }[] }>;
    shared_questions: { step_index: number; title: string; options: { label: string }[] }[];
  }>("quiz_schema");

  const lines: string[] = ["Anonymous 7-step Orient Night Audit responses:"];
  if (answers[0] !== undefined) {
    lines.push(`1. ${schema.q1.title}: ${schema.q1.options[answers[0]]?.label ?? answers[0]}`);
  }
  const q2 = schema.q2_branches[fallback.branch_key];
  if (q2 && answers[1] !== undefined) {
    lines.push(`2. ${q2.title}: ${q2.options[answers[1]]?.label ?? answers[1]}`);
  }
  for (const q of schema.shared_questions) {
    const idx = answers[q.step_index];
    if (idx !== undefined) {
      lines.push(`${q.step_index + 1}. ${q.title}: ${q.options[idx]?.label ?? idx}`);
    }
  }

  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY!.trim(),
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: 650,
        temperature: 0.3,
        system: ORIENT_SYSTEM_PROMPT,
        messages: [{ role: "user", content: lines.join("\n") }],
      }),
      signal: AbortSignal.timeout(CLAUDE_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: `http_${res.status}`, model }));
      return fallback;
    }
    const data = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const rawText = data.content?.find((c) => c.type === "text" && c.text)?.text ?? "";
    const trimmed = rawText.trim().replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/, "");
    const parsed = JSON.parse(trimmed) as Partial<SleepBrief>;
    const rawCurve = (parsed.curve_profile || "").trim();
    const candidate: SleepBrief = {
      headline: (parsed.headline || "").trim(),
      pattern_summary: (parsed.pattern_summary || "").trim(),
      physiology_insight: (parsed.physiology_insight || "").trim(),
      patch_value: (parsed.patch_value || "").trim(),
      tonight_experiment: (parsed.tonight_experiment || "").trim(),
      advisor_question: (parsed.advisor_question || "").trim(),
      curve_profile: VALID_CURVES.has(rawCurve) ? rawCurve : fallback.brief.curve_profile,
      result_source: "claude",
      model_id: model,
    };
    if (
      !candidate.headline ||
      !candidate.pattern_summary ||
      !candidate.physiology_insight ||
      !candidate.patch_value ||
      !candidate.tonight_experiment ||
      !candidate.advisor_question
    ) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: "incomplete_json", model }));
      return fallback;
    }
    const safety = callWasm<{ safe: boolean }>("check_safe_brief", { brief: candidate });
    if (!safety.safe) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: "safety_filter", model }));
      return fallback;
    }
    return { branch_key: fallback.branch_key, brief: candidate };
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "claude_brief_fallback",
        reason: err instanceof Error ? err.message.slice(0, 120) : "unknown",
        model,
      })
    );
    return fallback;
  }
}

/** Strictly test-mode-only checkout gateway. Never invokes live Stripe billing or physical fulfillment. */
export function processTestPayment(cardInput: string): PaymentChargeResult {
  const digits = cardInput.replace(/\D+/g, "");
  if (
    digits === "4000" ||
    digits === "0002" ||
    digits.startsWith("4000") ||
    digits.endsWith("0002") ||
    digits.endsWith("4000")
  ) {
    return {
      approved: false,
      payment_mode: "test_builtin",
      payment_ref: null,
      decline_reason: "Test card declined — your discount code was NOT used.",
    };
  }
  return {
    approved: true,
    payment_mode: "test_builtin",
    payment_ref: `test_ch_${randomHex(16)}`,
    decline_reason: null,
  };
}

export interface StripeTestSessionResult {
  id: string;
  url: string | null;
  payment_status: string;
  livemode: boolean;
  amount_total: number | null;
  currency: string | null;
  client_reference_id: string | null;
  customer_email: string | null;
  metadata: Record<string, string>;
}

/** Strictly requires a Stripe test-mode secret key (`sk_test_...`). Never accepts `sk_live_...`. */
export function assertStripeTestKey(rawKey: string | undefined): string {
  const key = (rawKey || "").trim();
  if (!key || !key.startsWith("sk_test_")) {
    throw new UpstreamHttpError(
      503,
      "Stripe test-mode key (sk_test_...) is required for stripe-test checkout.",
      "stripe_config_error"
    );
  }
  return key;
}

async function safeParseJson<T>(res: Response): Promise<T | null> {
  const text = await res.text().catch(() => "");
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export async function createStripeTestCheckoutSession(
  stripeTestKey: string,
  params: {
    publicOrigin: string;
    offerId: string;
    attemptId: string;
    code: string;
    email: string;
    netCents: number;
    discountCents: number;
  }
): Promise<StripeTestSessionResult> {
  const key = assertStripeTestKey(stripeTestKey);
  const origin = params.publicOrigin.trim().replace(/\/+$/, "");
  const form = new URLSearchParams();
  form.set("mode", "payment");
  form.set("customer_email", params.email);
  form.set("client_reference_id", params.offerId);
  form.set("success_url", `${origin}/receipt?session_id={CHECKOUT_SESSION_ID}`);
  form.set("cancel_url", `${origin}/checkout?code=${encodeURIComponent(params.code)}&canceled=1`);
  form.set("line_items[0][quantity]", "1");
  form.set("line_items[0][price_data][currency]", "usd");
  form.set("line_items[0][price_data][unit_amount]", String(Math.max(50, params.netCents)));
  form.set(
    "line_items[0][price_data][product_data][name]",
    `Orient Sleep Overnight Thermal Test (${params.code} applied)`
  );
  form.set(
    "line_items[0][price_data][product_data][description]",
    `One-night underarm thermal patch + 30-min Sleep Advisor call (Test Mode · -$${(params.discountCents / 100).toFixed(2)} credit applied)`
  );
  form.set("metadata[offer_id]", params.offerId);
  form.set("metadata[attempt_id]", params.attemptId);
  form.set("metadata[code]", params.code);
  form.set("metadata[checkout_mode]", "stripe-test");

  const idemBucket = Math.floor(Date.now() / 30_000);
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `orient-sess-${params.offerId}-${idemBucket}`,
    },
    body: form.toString(),
    signal: AbortSignal.timeout(8000),
  });
  const data = await safeParseJson<Partial<StripeTestSessionResult> & { error?: { message?: string } }>(res);
  if (!res.ok || !data?.id || !data.url) {
    const status = res.status >= 400 && res.status < 500 ? 400 : 502;
    throw new UpstreamHttpError(
      status,
      data?.error?.message || `Stripe test session failed (HTTP ${res.status})`,
      "stripe_session_failed"
    );
  }
  if (data.livemode !== false || !data.id.startsWith("cs_test_")) {
    throw new UpstreamHttpError(403, "Refusing non-test Stripe Checkout session.", "forbidden");
  }
  return {
    id: data.id,
    url: data.url,
    payment_status: data.payment_status || "unpaid",
    livemode: false,
    amount_total: data.amount_total ?? params.netCents,
    currency: data.currency ?? "usd",
    client_reference_id: data.client_reference_id ?? params.offerId,
    customer_email: data.customer_email ?? params.email,
    metadata: data.metadata ?? {},
  };
}

export async function fetchStripeTestCheckoutSession(
  stripeTestKey: string,
  sessionId: string
): Promise<StripeTestSessionResult> {
  const key = assertStripeTestKey(stripeTestKey);
  if (!sessionId.startsWith("cs_test_")) {
    throw new UpstreamHttpError(400, "Only Stripe test sessions (cs_test_...) are permitted.", "bad_request");
  }
  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    }
  );
  const data = await safeParseJson<Partial<StripeTestSessionResult> & { error?: { message?: string } }>(res);
  if (!res.ok || !data?.id) {
    const status = res.status === 404 ? 404 : res.status >= 400 && res.status < 500 ? 400 : 502;
    throw new UpstreamHttpError(
      status,
      data?.error?.message || `Stripe session lookup failed (HTTP ${res.status})`,
      status === 404 ? "not_found" : "stripe_lookup_failed"
    );
  }
  if (data.livemode !== false || !data.id.startsWith("cs_test_")) {
    throw new UpstreamHttpError(403, "Refusing non-test Stripe session.", "forbidden");
  }
  return {
    id: data.id,
    url: data.url ?? null,
    payment_status: data.payment_status || "unpaid",
    livemode: false,
    amount_total: data.amount_total ?? null,
    currency: data.currency ?? null,
    client_reference_id: data.client_reference_id ?? null,
    customer_email: data.customer_email ?? null,
    metadata: data.metadata ?? {},
  };
}
