import { MIN_SAMPLE, readableRate } from "./rates";
import { randomHex } from "./crypto";
import { callWasm, getCachedQuizSchema } from "./wasm";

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
  /** Set only at read time, when the saved brief failed today's safety check and this one stands in for it. */
  substituted?: true;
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

const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const FALLBACK_ANTHROPIC_MODEL = "claude-haiku-4-5";
/** One deadline for the whole exchange: connect, model retry and body. Someone is watching a spinner. */
const CLAUDE_TIMEOUT_MS = 7000;
const MAX_FIELD_CHARS = 320;
const TEST_PRICE_CENTS = 2500;
const DEFAULT_PUBLIC_ORIGIN = "https://orientsleep.com";

const ORIENT_SYSTEM_PROMPT = `Write an ultra-short, blunt, zero-fluff Sleep Brief for Orient Sleep (Cosene voice).
Ground every field directly in the sleep answers given: exact wake pattern, timing/trigger, bed/partner setup, weekly frequency, and wearable or prior fixes. Zero generic copy, zero filler.

Orient has recorded nothing about this person. Everything comes from quiz answers, so write "your answers suggest", never "your temperature did".

Facts (never invent stats; the only product is a $25 one-night sleep test, shown here as a demo; never mention other products, prices or subscriptions):
- Body temperature usually starts to drop before sleep; warm hands and feet help release heat.
- It usually reaches its low a few hours before morning, when sleep is often lighter.
- The test includes a wearable sensor patch that tracks body-temperature patterns for one night, a report that lines temperature changes up with wake-ups, and an advisor call to go through it. Lining up is not proof of cause.

Guardrails:
- Strictly non-diagnostic. If persistent all-day fatigue or sudden sweats appear, calmly suggest talking to a clinician.
- An automated screen rejects the whole brief if any field breaks one of these rules, even in a negation or a question:
  - No heat-as-cause claims: never say heat, warmth or temperature wakes, woke, causes, triggers, breaks, disrupts or ends anything; never write "wakes you", "wake you", "keeps you awake", "the cause", "due to heat" or "driven by heat".
  - No promises or invented details: you may name the patch, report and advisor call as what the test includes, but never say any of them will be sent, shipped or booked, and never give where the patch is worn, how long the call lasts, a minute-by-minute graph, credit toward another product, or any other company.
  - No diagnosis claims: never say anyone or anything diagnoses, detects, confirms, screens for or rules out a condition; never write "diagnosed with", "diagnosis:" or "medical advice".
  - Never name a medical condition as the reader's, even hedged ("you may have", "signs of", "consistent with"): apnea, insomnia, narcolepsy, restless legs, any sleep, anxiety, thyroid or circadian disorder, hyperhidrosis, perimenopause, menopause. Describe the pattern they reported instead.
  - No cure or treatment claims: nothing cures, treats, heals, fixes, reverses, eliminates or prevents a condition; never write "proven treatment".
  - No regulatory or clinical-endorsement claims: no FDA, CE or HIPAA; no "medical-grade", "clinical grade", "clinically proven", "clinically validated" or "doctor approved".
  - No medication, supplement or dosage advice: never name a drug, melatonin, magnesium, valerian or any sleep aid; never suggest starting, stopping or changing a dose; never write "prescribe".
- Plain English, zero exclamation marks, zero em dashes, zero AI clichés ("delve", "unlock", "game-changer", "journey", "tapestry", "dive in", "transform").

Output ONLY one valid JSON object (no markdown fences, no commentary) with exact string keys and strict caps:
- "headline": 4–7 words max, blunt and specific to their answers
- "pattern_summary": <=14 words, 1 sharp sentence tying their 7 answers together
- "physiology_insight": <=22 words, one general fact about overnight body temperature, not a claim about this person
- "patch_value": <=18 words, what the one-night patch, report and advisor call would show; never compare them with other wearables
- "tonight_experiment": <=14 words, 1 concrete zero-cost step tonight
- "advisor_question": <=13 words, 1 question a one-night recording could help look at
- "curve_profile": exactly one of "heat_spike", "rem_3am", "delayed_onset", "flat_recovery"`;

const TEAM_MEMO_SYSTEM_PROMPT = `Write a blunt, numbers-first, plain-English executive readout for Orient Sleep (Cosene voice).
Product: $25 one-night sleep temperature test (test-mode demo), smart pricing ($3/$6/$10 single-use codes) vs 30% fair random split.

Rules:
- Use ONLY numbers in the JSON snapshot, copied exactly as written. Never convert, round, add, subtract or abbreviate them. An automated screen rejects the readout if any other number appears.
- A null or missing field means there is not enough data yet. Never guess it, and never name a leak, signal or channel that is not in the snapshot.
- Quote a buying rate only from seven_day_conversion. If it is null, report counts only. Never divide all orders by all offers.
- smart_pricing.lift_per_claimant is null until it can be trusted. When it is null, give smart_pricing.status instead and never say or imply that smart pricing wins, loses or earns more.
- Call a buyer signal proven only when proven is true; otherwise call it directional.
- Channels appear only as the tokens BEST_AD and WORST_AD. Copy the token exactly; the real name is filled in later. Pause only WORST_AD. Scale only BEST_AD, or say expand when its action is "organic". If one is null, say there is no such call yet.
- Instant plain English: say "fair split check", "smart pricing" and "points". Zero statistical jargon, filler, exclamation marks, em dashes or AI cliches.

Output ONLY one valid JSON object (no markdown fences, no commentary) with exact keys:
- "headline": 4-8 words max, plain-English numbers-first verdict
- "bullets": JSON array of EXACTLY 3 strings (<=16 words each, numbers first): (1) visits, orders, conversion, net revenue and smart pricing, (2) top buyer signal + top onboarding leak, (3) WORST_AD and BEST_AD calls with max cost per visit, plus free traffic share and partner shares when above 0
- "next_action": <=16 words, 1 concrete highest-leverage growth move naming the exact channel token or onboarding leak`;

function formatUsd(cents: number): string {
  const dollars = Math.floor(Math.max(0, cents) / 100).toLocaleString("en-US");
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

/** Validates publicOrigin via WHATWG URL, permitting only http:/https: origins and stripping path/query/CRLF. */
export function sanitizePublicOrigin(publicOrigin: string): string {
  const trimmed = typeof publicOrigin === "string" ? publicOrigin.trim() : "";
  if (trimmed && !/[\u0000-\u001F\u007F]/.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        parsed.origin !== "null" &&
        Boolean(parsed.hostname)
      ) {
        return parsed.origin;
      }
    } catch {
      // Fall through to safe canonical origin.
    }
  }
  console.warn(JSON.stringify({ event: "invalid_public_origin_fallback" }));
  return DEFAULT_PUBLIC_ORIGIN;
}

export function emailSubject(email: OutboundEmail): string {
  const discount = formatUsd(email.discount_cents);
  return email.is_reminder
    ? `Demo · Your ${discount} Orient Sleep Test code (${email.code}) is still ready`
    : `Demo · Your Orient Sleep Brief + ${discount} off your $25 Sleep Test`;
}

/** Reminders skip the stored headline, which may predate the current wording rules. */
function emailHeadline(email: OutboundEmail): string {
  return email.is_reminder ? "Your code is still ready" : email.brief_headline;
}

export function renderEmailPreviewHtml(email: OutboundEmail, publicOrigin: string): string {
  const origin = sanitizePublicOrigin(publicOrigin);
  const checkoutUrl = `${origin}/checkout?code=${encodeURIComponent(email.code)}`;
  const unsubUrl = `${origin}/unsubscribe/${encodeURIComponent(email.unsubscribe_token)}`;
  const partnerShareUrl = `${origin}/?utm_source=referral&utm_medium=email_forward&utm_campaign=partner_invite&ad_id=email_share`;
  const listPrice = formatUsd(email.list_price_cents ?? TEST_PRICE_CENTS);
  const discountStr = formatUsd(email.discount_cents);
  const finalPrice = formatUsd(email.final_price_cents);

  const eyebrow = email.is_reminder
    ? "ORIENT SLEEP &middot; REMINDER"
    : "ORIENT SLEEP &middot; SLEEP BRIEF";
  const leadCopy = email.is_reminder
    ? `Code ${htmlEscape(email.code)} is still active for the one-night sleep test: sensor patch, report and advisor call (${finalPrice}). Demo: no charge, nothing ships.`
    : email.brief_summary
      ? htmlEscape(email.brief_summary)
      : "Single-use code for the $25 one-night sleep test: sensor patch, report and advisor call. Demo: no charge, nothing ships.";
  const ctaLabel = `Apply Code at Demo Checkout (${finalPrice})`;

  const briefDetailsHtml =
    !email.is_reminder && (email.brief_insight || email.brief_experiment || email.brief_advisor_question)
      ? `<tr>
            <td style="padding:20px 32px;border-bottom:1px solid #e4e4e7;background-color:#fafafa;">
              ${email.brief_insight ? `<p style="margin:0 0 12px 0;font-size:13.5px;line-height:1.6;color:#2c2c2c;"><strong style="color:#0a0a0a;">Background:</strong> ${htmlEscape(email.brief_insight)}</p>` : ""}
              ${email.brief_experiment ? `<p style="margin:0 0 12px 0;font-size:13.5px;line-height:1.6;color:#2c2c2c;"><strong style="color:#0a0a0a;">Try tonight:</strong> ${htmlEscape(email.brief_experiment)}</p>` : ""}
              ${email.brief_advisor_question ? `<p style="margin:0;font-size:13.5px;line-height:1.6;color:#2c2c2c;"><strong style="color:#0a0a0a;">Worth checking:</strong> &ldquo;${htmlEscape(email.brief_advisor_question)}&rdquo;</p>` : ""}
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
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">Test-mode demo. No charge, nothing ships. ${htmlEscape(email.code)}: ${discountStr} off your ${listPrice} Orient Sleep Test (${finalPrice} total).</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#f7f7f7;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e4e4e7;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="padding:28px 32px 22px 32px;border-bottom:1px solid #e4e4e7;">
              <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#5f5f5f;font-weight:600;">${eyebrow}</div>
              <h1 style="margin:10px 0 0 0;font-size:22px;line-height:1.3;font-weight:600;color:#0a0a0a;letter-spacing:-0.02em;">${htmlEscape(emailHeadline(email))}</h1>
              <p style="margin:12px 0 0 0;font-size:14.5px;line-height:1.6;color:#2c2c2c;">${leadCopy}</p>
            </td>
          </tr>
          ${briefDetailsHtml}
          <tr>
            <td style="padding:26px 32px;">
              <div style="background-color:#fafafa;border:1px solid #e4e4e7;border-radius:10px;padding:18px;text-align:center;">
                <div style="font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:#5f5f5f;font-weight:600;">SINGLE-USE PERSONAL CODE</div>
                <div style="margin:8px 0 10px 0;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:24px;font-weight:700;letter-spacing:0.08em;color:#0a0a0a;">${htmlEscape(email.code)}</div>
                <div style="font-size:13.5px;color:#2c2c2c;">
                  <span style="text-decoration:line-through;color:#5f5f5f;">${listPrice}</span>
                  &nbsp;&middot;&nbsp;
                  <strong style="color:#00803b;">${discountStr} off</strong>
                  &nbsp;&middot;&nbsp;
                  <strong style="color:#0a0a0a;">${finalPrice} total</strong>
                </div>
              </div>
              <div style="margin-top:22px;text-align:center;">
                <a href="${htmlEscape(checkoutUrl)}" style="display:inline-block;background-color:#0a0a0a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:600;padding:12px 24px;border-radius:8px;">${ctaLabel}</a>
              </div>
              <p style="margin:16px 0 0 0;font-size:12px;line-height:1.5;color:#5f5f5f;text-align:center;">
                Direct demo checkout link:<br />
                <a href="${htmlEscape(checkoutUrl)}" style="color:#2c2c2c;word-break:break-all;">${htmlEscape(checkoutUrl)}</a>
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:18px 32px 24px 32px;background-color:#fafafa;border-top:1px solid #e4e4e7;font-size:12px;line-height:1.6;color:#5f5f5f;">
              <p style="margin:0 0 8px 0;color:#2c2c2c;">
                Know a hot sleeper?
                <a href="${htmlEscape(partnerShareUrl)}" style="color:#1565b8;text-decoration:underline;font-weight:500;">Share the demo quiz</a>
              </p>
              <p style="margin:0 0 6px 0;">This is an automated no-reply address; replies are not monitored. Estimated from your quiz answers; not a diagnosis or medical advice.</p>
              <p style="margin:0 0 6px 0;">Test-mode demo: no card is charged and nothing ships.</p>
              <p style="margin:0;">
                Orient Sleep &middot;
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
  const origin = sanitizePublicOrigin(publicOrigin);
  const checkoutUrl = `${origin}/checkout?code=${encodeURIComponent(email.code)}`;
  const unsubUrl = `${origin}/unsubscribe/${encodeURIComponent(email.unsubscribe_token)}`;
  const partnerShareUrl = `${origin}/?utm_source=referral&utm_medium=email_forward&utm_campaign=partner_invite&ad_id=email_share`;
  const listPrice = formatUsd(email.list_price_cents ?? TEST_PRICE_CENTS);
  const intro = email.is_reminder
    ? `Code ${email.code} is still active for the one-night sleep test: sensor patch, report and advisor call (${formatUsd(email.final_price_cents)}). Demo: no charge, nothing ships.`
    : email.brief_summary || "Single-use code for the $25 one-night sleep test: sensor patch, report and advisor call. Demo: no charge, nothing ships.";
  const extras = !email.is_reminder
    ? [
        email.brief_insight ? `Background: ${email.brief_insight}` : "",
        email.brief_experiment ? `Try tonight: ${email.brief_experiment}` : "",
        email.brief_advisor_question ? `Worth checking: "${email.brief_advisor_question}"` : "",
      ]
        .filter(Boolean)
        .join("\n\n")
    : "";
  return `ORIENT SLEEP · TEST-MODE DEMO
${emailHeadline(email)}

${intro}${extras ? `\n\n${extras}` : ""}

Personal single-use code: ${email.code}
List price: ${listPrice} | Your discount: -${formatUsd(email.discount_cents)} | Total: ${formatUsd(email.final_price_cents)}

Apply code at demo checkout:
${checkoutUrl}

Know a hot sleeper? Share the demo quiz:
${partnerShareUrl}

Automated no-reply address (replies are not monitored). Estimated from your quiz answers; not a diagnosis or medical advice.
Test-mode demo: no card is charged and nothing ships.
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
  const origin = sanitizePublicOrigin(publicOrigin);
  const subject = emailSubject(email);
  const html = renderEmailPreviewHtml(email, origin);
  const text = renderEmailPlainText(email, origin);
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
    return {
      status: "failed",
      provider_message_id: null,
      preview_html: html,
      preview_text: text,
      subject,
      error: `Resend HTTP ${res.status}`,
    };
  } catch {
    return {
      status: "failed",
      provider_message_id: null,
      preview_html: html,
      preview_text: text,
      subject,
      error: "Resend request failed",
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

export interface TeamExecutiveMemoAdChannel {
  label: string;
  max_cac_cents: number;
  action: string;
}

export type SrmState = "pending" | "passed" | "failed";

export function containsEmailMarker(raw: string): boolean {
  return /@|%(?:25)*(?:40|EF%(?:25)*BC%(?:25)*A0)/i.test(raw.normalize("NFKC"));
}

const SOURCE_NAMES: Readonly<Record<string, string>> = { tiktok: "TikTok", youtube: "YouTube", linkedin: "LinkedIn" };

/** A link tag as words: no contact details, no markup, no id punctuation ("partner_share" reads "partner share"). */
function readableTag(raw: string): string {
  if (containsEmailMarker(raw) || /(?<!\d)\d{3}\)?[ .-]\d{3}[ .-]\d{4}(?!\d)/.test(raw)) return "redacted";
  return raw.normalize("NFKC").replace(/[^\w .\/-]/g, "").replace(/[_\/-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60).trim();
}

export function channelLabel(source: string, detail: string): string {
  const tag = readableTag(source) || "unnamed channel";
  const name = SOURCE_NAMES[tag.toLowerCase()] ?? tag.charAt(0).toUpperCase() + tag.slice(1);
  return [name, readableTag(detail)].filter(Boolean).join(": ");
}

export interface TeamExecutiveMemoOnboarding {
  median_quiz_seconds: number;
  biggest_macro_leak_label: string;
  biggest_macro_leak_drop_pct: number;
  biggest_drop_step: string;
  biggest_drop_rate: number;
  slowest_step: string;
  slowest_step_seconds: number;
  highest_signal_question: string;
  highest_signal_bits: number;
  lowest_signal_question: string;
  lowest_signal_bits: number;
  partner_shares_count: number;
  heatmap_interactions_count: number;
  heatmap_claim_lift_pp?: number;
  plain_english_headline: string;
}

export interface TeamExecutiveMemoInput {
  scope: string;
  kpis: Record<string, unknown>;
  top_signals: Array<{ label: string; lift_pp: number; significant: boolean }>;
  bandit_lift_cents: number;
  lift_readable: boolean;
  srm: { arm_split: SrmState; random_price_split: SrmState };
  sequential_srm_alert?: boolean;
  top_drop_step: string;
  zero_cac_share_pct: number;
  best_ad: TeamExecutiveMemoAdChannel | null;
  worst_ad: TeamExecutiveMemoAdChannel | null;
  onboarding?: TeamExecutiveMemoOnboarding | null;
}

export type TeamMemoInput = TeamExecutiveMemoInput;

export interface TeamExecutiveMemoResult {
  source: "claude" | "fallback";
  model_id: string;
  headline: string;
  bullets: string[];
  next_action: string;
}

/**
 * Asks Claude for one JSON object. Every failure (HTTP error, refusal, bad JSON, deadline) is logged
 * and returned as null, so callers always have their rule-based result to show instead.
 */
export async function askClaudeForJson(
  env: IntegrationSecrets,
  params: { event: string; system: string; userContent: string; maxTokens: number; temperature: number }
): Promise<{ model: string; json: Record<string, unknown> } | null> {
  let model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
  const fail = (reason: string, status?: number): null => {
    logFallback(params.event, reason, status);
    return null;
  };
  const signal = AbortSignal.timeout(CLAUDE_TIMEOUT_MS);
  const send = (): Promise<Response> =>
    fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": env.ANTHROPIC_API_KEY?.trim() || "",
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: params.maxTokens,
        temperature: params.temperature,
        system: params.system,
        messages: [{ role: "user", content: params.userContent }],
      }),
      signal,
    });

  try {
    let res = await send();
    if ((res.status === 404 || res.status === 400) && model !== FALLBACK_ANTHROPIC_MODEL) {
      const errText = (await res.text().catch(() => "")).slice(0, 300);
      if (res.status === 400 && errText && !/\bmodel\b|not_found/i.test(errText)) return fail("http_error", res.status);
      logFallback("anthropic_model_retry", "http_error", res.status);
      model = FALLBACK_ANTHROPIC_MODEL;
      res = await send();
    }
    if (!res.ok) return fail("http_error", res.status);

    const data = (await res.json()) as {
      stop_reason?: string;
      content?: Array<{ type: string; text?: string }>;
    };
    if (data.stop_reason === "refusal") return fail("refusal");
    const text = (data.content ?? []).map((c) => (c.type === "text" ? c.text ?? "" : "")).join("");
    const json = extractJsonObject(text);
    return json ? { model, json } : fail(data.stop_reason === "max_tokens" ? "truncated" : "invalid_json");
  } catch {
    return fail(signal.aborted ? "timeout" : "request_failed");
  }
}

export function logFallback(event: string, reason: string, http_status: number | null = null): void {
  console.warn(JSON.stringify({ event, reason, http_status }));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Finds the first complete JSON object, ignoring markdown fences and any prose around it. */
function extractJsonObject(text: string): Record<string, unknown> | null {
  let attempts = 0;
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length && attempts < 8; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '{') {
      if (depth === 0) {
        start = i;
      }
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start !== -1) {
        attempts++;
        const candidate = text.slice(start, i + 1);
        try {
          const parsed = JSON.parse(candidate);
          if (isRecord(parsed)) {
            return parsed;
          }
        } catch {
          // Invalid JSON object, continue searching
        }
        start = -1;
      }
    }
  }
  return null;
}

/** Model text as plain copy: no markdown marks, line breaks or em dashes. Oversized text reads as missing. */
export function cleanModelText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value
    .replace(/[*`]+/g, "")
    .replace(/\s*\u2014\s*/g, ", ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["\u201c]([^"\u201c\u201d]*)["\u201d]$/, "$1")
    .trim();
  return text.length <= MAX_FIELD_CHARS ? text : "";
}

function readFiniteNumber(record: Record<string, unknown>, key: string): number {
  const val = record[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function formatSignedDollars(cents: number): string {
  const safe = Number.isFinite(cents) ? cents : 0;
  const rounded = Math.round(safe);
  const sign = rounded > 0 ? "+" : rounded < 0 ? "-" : "";
  return `${sign}$${(Math.abs(safe) / 100).toFixed(2)}`;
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

  const { data: schema } = getCachedQuizSchema<{
    q1: { title: string; options: { label: string }[] };
    q2_branches: Record<string, { title: string; options: { label: string }[] }>;
    shared_questions: { step_index: number; title: string; options: { label: string }[] }[];
  }>();

  const lines: string[] = [
    "7-step Orient Night Audit answers (ground every field in these exact specifics and obey every word cap):",
  ];
  const a0 = answers[0];
  if (a0 !== undefined) {
    lines.push(`1. ${schema.q1.title}: ${schema.q1.options[a0]?.label ?? a0}`);
  }
  const q2 = schema.q2_branches[fallback.branch_key];
  const a1 = answers[1];
  if (q2 && a1 !== undefined) {
    lines.push(`2. ${q2.title}: ${q2.options[a1]?.label ?? a1}`);
  }
  // Purchase barrier (Q6) and readiness (Q7) say nothing about sleep, so the writer never sees them.
  for (const q of schema.shared_questions) {
    const idx = answers[q.step_index];
    if (idx !== undefined && q.step_index < 5) {
      lines.push(`${q.step_index + 1}. ${q.title}: ${q.options[idx]?.label ?? idx}`);
    }
  }

  const reply = await askClaudeForJson(env, {
    event: "claude_brief_fallback",
    system: ORIENT_SYSTEM_PROMPT,
    userContent: lines.join("\n"),
    maxTokens: 700,
    temperature: 0.35,
  });
  if (!reply) return fallback;

  const { json, model } = reply;
  const curve = cleanModelText(json["curve_profile"]);
  const copy = {
    headline: cleanModelText(json["headline"]),
    pattern_summary: cleanModelText(json["pattern_summary"]),
    physiology_insight: cleanModelText(json["physiology_insight"]),
    patch_value: cleanModelText(json["patch_value"]),
    tonight_experiment: cleanModelText(json["tonight_experiment"]),
    advisor_question: cleanModelText(json["advisor_question"]),
  };
  const brief: SleepBrief = {
    ...copy,
    curve_profile: VALID_CURVES.has(curve) ? curve : fallback.brief.curve_profile,
    result_source: "claude",
    model_id: model,
  };
  const fields = Object.values(copy);
  // The $25 test is the only price a visitor may ever be shown here.
  const prices = fields.join(" ").match(/\$\s?\d[\d,.]*/g) ?? [];
  const reason = !fields.every(Boolean)
    ? "incomplete_json"
    : prices.some((price) => parseFloat(price.replace(/[$,\s]/g, "")) !== 25)
      ? "unverified_price"
      : !callWasm<{ safe: boolean }>("check_safe_brief", { brief }).safe
        ? "safety_filter"
        : null;
  if (reason) {
    logFallback("claude_brief_fallback", reason);
    return fallback;
  }
  return { branch_key: fallback.branch_key, brief };
}

function formatMaxCpa(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.max(0, cents) : 0;
  return `$${(safe / 100).toFixed(2)}`;
}

function normalizeAdChannel(
  channel: TeamExecutiveMemoAdChannel | null | undefined
): { label: string; maxCacCents: number; action: string } | null {
  if (!channel || typeof channel.label !== "string") return null;
  const label = channel.label.trim();
  if (!label) return null;
  return {
    label,
    maxCacCents: Number.isFinite(channel.max_cac_cents) ? Math.max(0, Math.round(channel.max_cac_cents)) : 0,
    action: typeof channel.action === "string" ? channel.action.trim().toLowerCase() : "",
  };
}

interface NormalizedOnboarding {
  median_quiz_seconds: number;
  biggest_macro_leak_label: string;
  biggest_macro_leak_drop_pct: number;
  biggest_drop_step: string;
  biggest_drop_rate: number;
  slowest_step: string;
  slowest_step_seconds: number;
  highest_signal_question: string;
  highest_signal_bits: number;
  lowest_signal_question: string;
  lowest_signal_bits: number;
  partner_shares_count: number;
  heatmap_interactions_count: number;
  heatmap_claim_lift_pp: number | null;
}

function normalizeOnboarding(
  raw: TeamExecutiveMemoOnboarding | null | undefined
): NormalizedOnboarding | null {
  if (!raw || typeof raw !== "object") return null;
  const roundTo = (v: unknown, digits: number, min = 0): number => {
    if (typeof v !== "number" || !Number.isFinite(v)) return min;
    const factor = 10 ** digits;
    return Math.round(Math.max(min, v) * factor) / factor;
  };
  const cleanStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const liftRaw = raw.heatmap_claim_lift_pp;
  const heatmap_claim_lift_pp =
    typeof liftRaw === "number" && Number.isFinite(liftRaw)
      ? Math.round(liftRaw * 10) / 10
      : null;

  return {
    median_quiz_seconds: roundTo(raw.median_quiz_seconds, 1),
    biggest_macro_leak_label: cleanStr(raw.biggest_macro_leak_label),
    biggest_macro_leak_drop_pct: Math.min(100, roundTo(raw.biggest_macro_leak_drop_pct, 1)),
    biggest_drop_step: cleanStr(raw.biggest_drop_step),
    biggest_drop_rate: Math.min(1, roundTo(raw.biggest_drop_rate, 4)),
    slowest_step: cleanStr(raw.slowest_step),
    slowest_step_seconds: roundTo(raw.slowest_step_seconds, 1),
    highest_signal_question: cleanStr(raw.highest_signal_question),
    highest_signal_bits: roundTo(raw.highest_signal_bits, 4),
    lowest_signal_question: cleanStr(raw.lowest_signal_question),
    lowest_signal_bits: roundTo(raw.lowest_signal_bits, 4),
    partner_shares_count: Math.max(0, Math.round(roundTo(raw.partner_shares_count, 0))),
    heatmap_interactions_count: Math.max(0, Math.round(roundTo(raw.heatmap_interactions_count, 0))),
    heatmap_claim_lift_pp,
  };
}

/** The engine's short stage names, as the dashboard writes them. */
const STAGE_LABELS: Readonly<Record<string, string>> = {
  Landing: "Landing Visits",
  "Quiz Start": "Quiz Started",
  "Quiz Done": "Quiz Completed",
  "Email Gate": "Offer Claimed",
  Checkout: "Checkout Started",
  Paid: "Test Kit Purchased",
};

/** "Quiz Done -> Email Gate" as "Quiz Completed to Offer Claimed". */
function readableLeak(label: string): string {
  return label
    .split("->")
    .map((stage) => STAGE_LABELS[stage.trim()] ?? stage.trim())
    .join(" to ");
}

function buildTeamMemoFallback(input: TeamExecutiveMemoInput): TeamExecutiveMemoResult {
  const write = (headline: string, bullets: string[], next_action: string): TeamExecutiveMemoResult => ({
    source: "fallback",
    model_id: "rules",
    headline,
    bullets,
    next_action,
  });
  const count = (key: string): number => Math.max(0, Math.round(readFiniteNumber(input.kpis, key)));
  const people = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const pct = (value: number): string => `${value.toFixed(1)}%`;

  const scopeLabel = input.scope.trim().toLowerCase() === "real" ? "live" : "simulated";
  const visits = count("total_visits");
  if (visits === 0) {
    return write(
      `Not enough data yet: no ${scopeLabel} visits`,
      [
        `No ${scopeLabel} visits so far.`,
        "No buyer signals or drop-off to report yet.",
        "Not enough data yet to pause or scale a channel.",
      ],
      "Send the first visitors through the quiz, then run this readout again."
    );
  }

  const quizCompleted = count("quiz_completed");
  const orders = count("total_orders");
  const conv7d = readableRate(count("mature_offers"), input.kpis.conv_rate_7d);
  const finishShare = visits >= MIN_SAMPLE ? ` (${((quizCompleted / visits) * 100).toFixed(0)}%)` : "";
  const sellRate = conv7d === null ? "" : ` ${pct(conv7d * 100)} of offers sell within 7 days.`;

  const { arm_split: armSplit, random_price_split: priceSplit } = input.srm;
  const failedSplits = [
    armSplit === "failed" ? "random vs smart pricing" : "",
    priceSplit === "failed" ? "$3, $6 or $10 off" : "",
  ].filter(Boolean);
  const liftReadable = failedSplits.length === 0 && armSplit === "passed" && input.lift_readable;
  const liftCents = Number.isFinite(input.bandit_lift_cents) ? Math.round(input.bandit_lift_cents) : 0;
  const lift = `$${(Math.abs(liftCents) / 100).toFixed(2)} ${liftCents > 0 ? "more" : "less"} per offer`;
  const pricing = failedSplits.length
    ? `The fair split check failed (${failedSplits.join("; ")}), so smart pricing cannot be trusted yet.`
    : !liftReadable
      ? "Smart pricing does not have enough data yet."
      : liftCents === 0
        ? "Smart pricing and random discounts earn the same."
        : `Smart pricing earns ${lift} than random discounts.`;

  const ob = normalizeOnboarding(input.onboarding);
  const found = (label: string | undefined): boolean => Boolean(label) && label!.toLowerCase() !== "none yet";
  const stageDrop = ob && found(ob.biggest_macro_leak_label) ? ob.biggest_macro_leak_drop_pct : 0;
  const stepDrop = ob && found(ob.biggest_drop_step) ? ob.biggest_drop_rate * 100 : 0;
  // `leak` names the place; `leakSize` is a sentence of its own.
  const leak =
    ob && stageDrop > 0 && stageDrop >= stepDrop
      ? readableLeak(ob.biggest_macro_leak_label)
      : ob && stepDrop > 0
        ? ob.biggest_drop_step.replace(/^(Q\d+) · (.+)$/, "$1 ($2)")
        : input.top_drop_step.replace(/\s*\([^()]*% drop\)$/, "").trim();
  const leakPct =
    Math.max(stageDrop, stepDrop) > 0
      ? pct(Math.max(stageDrop, stepDrop))
      : (/([\d.]+%) drop\)$/.exec(input.top_drop_step)?.[1] ?? "");
  const leakSize = leak
    ? `Biggest drop-off: ${leak}${leakPct ? `, where ${leakPct} leave` : ""}.`
    : "Not enough data yet to name the biggest drop-off.";

  const signal = input.top_signals.find((row) => row.label.trim() && Number.isFinite(row.lift_pp));
  const signalText = signal
    ? `People who answer "${signal.label.trim()}" buy ${Math.abs(signal.lift_pp).toFixed(1)} points ${
        signal.lift_pp >= 0 ? "more" : "less"
      } often (${signal.significant ? "proven" : "early sign, not proven"}).`
    : ob && ob.median_quiz_seconds > 0
      ? `The quiz typically takes ${Math.round(ob.median_quiz_seconds)} seconds. No proven buyer signal yet.`
      : "No proven buyer signal yet.";
  const mapLift = ob?.heatmap_claim_lift_pp ?? 0;
  const mapText =
    Math.abs(mapLift) >= 0.1
      ? ` People who tap the heat map claim an offer ${Math.abs(mapLift).toFixed(1)} points ${mapLift > 0 ? "more" : "less"} often.`
      : "";

  const best = normalizeAdChannel(input.best_ad);
  const worst = normalizeAdChannel(input.worst_ad);
  const growVerb = best?.action === "organic" ? "Grow" : "Scale";
  const freeShare = Number.isFinite(input.zero_cac_share_pct) ? Math.max(0, Math.min(100, input.zero_cac_share_pct)) : 0;
  const shares = ob?.partner_shares_count ?? 0;
  const channels = [
    worst ? `Pause ${worst.label}: a visit is worth only ${formatMaxCpa(worst.maxCacCents)}.` : "",
    best ? `${growVerb} ${best.label}: a visit is worth up to ${formatMaxCpa(best.maxCacCents)}.` : "",
    !worst && !best ? "Not enough data yet to pause or scale a channel." : "",
    freeShare > 0 ? `${pct(freeShare)} of visits are free.` : "",
    shares > 0 ? `${people(shares, "person", "people")} shared a partner link.` : "",
  ].filter(Boolean);

  const headline = failedSplits.length
    ? "The fair split check failed"
    : worst
      ? `Pause ${worst.label}`
      : liftReadable && liftCents > 0
        ? `Smart pricing earns ${lift}`
        : leak
          ? `Fix the biggest drop-off: ${leak}`
          : "Not enough data yet";
  const moves = [
    worst ? `Pause ${worst.label}.` : "",
    best ? `${growVerb} ${best.label}.` : "",
    leak ? `Fix the drop-off at ${leak}.` : "",
  ].filter(Boolean);
  const next_action = failedSplits.length
    ? "Find out why the visitor split is uneven before updating smart pricing."
    : moves.length
      ? moves.join(" ")
      : "Keep sending visitors. Offers count once they are 7 days old.";

  return write(
    headline,
    [
      `${people(visits, "visit")}, ${people(quizCompleted, "quiz", "quizzes")} completed${finishShare} and ${people(orders, "order")} for ${formatUsd(count("total_net_revenue_cents"))}.${sellRate} ${pricing}`,
      `${signalText} ${leakSize}${mapText}`,
      channels.join(" "),
    ],
    next_action
  );
}

/**
 * Applies the dashboard's 20-person floor to the funnel findings, which the engine does not gate.
 * Only funnel totals reach this function, so each check uses a total that can never exceed the real
 * group size. Q2 branch sizes are unknown here, so live Q2 findings are always withheld.
 */
function withholdThinFindings(input: TeamExecutiveMemoInput): TeamExecutiveMemoInput {
  const base: TeamExecutiveMemoInput =
    input.sequential_srm_alert === true
      ? {
          ...input,
          lift_readable: false,
          srm: {
            arm_split: "failed",
            random_price_split: input.srm.random_price_split,
          },
        }
      : input;
  if (base.scope.trim().toLowerCase() !== "real") return base;
  const total = (key: string): boolean => readFiniteNumber(base.kpis, key) >= MIN_SAMPLE;
  const completed = total("quiz_completed");
  const stepReadable = (label: string): boolean => completed && !/^Q2\b/.test(label.trim());
  const leakReadable = (label: string): boolean => {
    const from = label.split("->")[0]?.trim();
    if (from === "Landing") return total("total_visits");
    if (from === "Quiz Start" || from === "Quiz Done") return completed;
    if (from === "Email Gate") return total("total_offers");
    return from === "Checkout" && total("total_orders");
  };
  const ob = base.onboarding;
  return {
    ...base,
    top_drop_step: stepReadable(base.top_drop_step) ? base.top_drop_step : "",
    onboarding: ob && {
      ...ob,
      median_quiz_seconds: completed ? ob.median_quiz_seconds : 0,
      ...(leakReadable(ob.biggest_macro_leak_label)
        ? {}
        : { biggest_macro_leak_label: "", biggest_macro_leak_drop_pct: 0 }),
      ...(stepReadable(ob.biggest_drop_step) ? {} : { biggest_drop_step: "", biggest_drop_rate: 0 }),
      ...(stepReadable(ob.slowest_step) ? {} : { slowest_step: "", slowest_step_seconds: 0 }),
    },
  };
}

/** The only facts Claude sees: totals already formatted for display, null where the page says "not enough data". */
function buildMemoSnapshot(input: TeamExecutiveMemoInput) {
  const count = (key: string): number => Math.max(0, Math.round(readFiniteNumber(input.kpis, key)));
  const pct = (share: number): string => `${(share * 100).toFixed(1)}%`;
  const visits = count("total_visits");
  const mature = count("mature_offers");
  const conv7d = readableRate(mature, input.kpis.conv_rate_7d);
  const { arm_split, random_price_split } = input.srm;
  const failed = arm_split === "failed" || random_price_split === "failed" || input.sequential_srm_alert === true;
  const readable = !failed && arm_split === "passed" && input.lift_readable;
  const ad = (channel: TeamExecutiveMemoAdChannel | null, token: string) => {
    const row = normalizeAdChannel(channel);
    return row && { name: token, max_cost_per_visit: formatMaxCpa(row.maxCacCents), action: row.action };
  };
  const ob = normalizeOnboarding(input.onboarding);
  const named = (label: string, value: string) =>
    label && label.toLowerCase() !== "none yet" ? { name: label, value } : null;
  return {
    visits,
    quiz_finishes: count("quiz_completed"),
    quiz_finish_rate: visits >= MIN_SAMPLE ? pct(count("quiz_completed") / visits) : null,
    offers: count("total_offers"),
    orders: count("total_orders"),
    mature_offers: mature,
    seven_day_conversion: conv7d === null ? null : pct(conv7d),
    net_revenue: formatUsd(count("total_net_revenue_cents")),
    smart_pricing: {
      lift_per_claimant: readable ? formatSignedDollars(input.bandit_lift_cents) : null,
      status: failed
        ? "fair split check failed, do not trust smart pricing yet"
        : readable
          ? "fair split check passed"
          : "smart pricing: not enough data yet",
    },
    buyer_signals: input.top_signals.slice(0, 5).map((signal) => ({
      answer: signal.label,
      lift: `${signal.lift_pp >= 0 ? "+" : ""}${signal.lift_pp.toFixed(1)} points`,
      proven: signal.significant,
    })),
    funnel_leak: ob && named(readableLeak(ob.biggest_macro_leak_label), `${ob.biggest_macro_leak_drop_pct.toFixed(1)}% drop`),
    quiz_step_leak: ob
      ? named(ob.biggest_drop_step, `${pct(ob.biggest_drop_rate)} drop`)
      : input.top_drop_step || null,
    slowest_question: ob && named(ob.slowest_step, `${ob.slowest_step_seconds.toFixed(1)}s`),
    median_quiz_time: ob && ob.median_quiz_seconds >= 1 ? `${Math.round(ob.median_quiz_seconds)}s` : null,
    strongest_question: ob?.highest_signal_question || null,
    weakest_question: ob?.lowest_signal_question || null,
    heatmap_claim_lift:
      ob && ob.heatmap_claim_lift_pp !== null
        ? `${ob.heatmap_claim_lift_pp >= 0 ? "+" : ""}${ob.heatmap_claim_lift_pp.toFixed(1)} points`
        : null,
    partner_shares: ob ? ob.partner_shares_count : 0,
    free_traffic_share: `${input.zero_cac_share_pct.toFixed(1)}%`,
    worst_ad: ad(input.worst_ad, "WORST_AD"),
    best_ad: ad(input.best_ad, "BEST_AD"),
  };
}

const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
const toNumber = (raw: string): number => Number(raw.replaceAll(",", ""));
const toNumbers = (text: string): number[] => (text.match(NUMBER) ?? []).map(toNumber);
/** Product facts from the prompt: prices, the 30% split and the 7-day window. */
const PRODUCT_NUMBERS = [0, 1, 3, 6, 7, 10, 25, 30, 70];
const HEDGE = /\b(?:no|not|never|none|yet|until|before|untrusted|pending|collecting|failed|unproven|without)\b/i;

/** Why a readout says something the page would not, or null when every claim is backed by the snapshot. */
function memoProblem(lines: string[], snapshot: ReturnType<typeof buildMemoSnapshot>): string | null {
  const known = [...PRODUCT_NUMBERS, ...toNumbers(JSON.stringify(snapshot))];
  const text = lines.join("\n");
  // A correctly rounded snapshot number is still true, so 41% passes for 41.2%.
  const backed = (raw: string): boolean => {
    const half = 0.5 / 10 ** (raw.split(".")[1]?.length ?? 0);
    return known.some((n) => Math.abs(n - toNumber(raw)) <= half + 1e-9);
  };
  if (!(text.match(NUMBER) ?? []).every(backed)) return "unknown_number";
  const claims = (pattern: RegExp): boolean =>
    text.split(/[;\n]|[.,](?=\s|$)/).some((clause) => pattern.test(clause) && !HEDGE.test(clause));
  // Product numbers and counts can coincide with an invented buying percentage.
  for (const sentence of text.split(/[;\n]|[.!?](?=\s|$)/)) {
    if (!/\b(?:buy|buys|buying|bought|sold|sell|sales|offers?|convert\w*|conversion\w*|purchases?|paid|orders?)\b/i.test(sentence)) continue;
    for (const [, value] of sentence.matchAll(/(\d+(?:\.\d+)?)\s*(?:%|percent(?!age)\b)/gi)) {
      if (snapshot.seven_day_conversion === null ||
          Math.abs(Number(value) - parseFloat(snapshot.seven_day_conversion)) > 0.5) return "unbacked_conversion";
    }
  }
  if (snapshot.smart_pricing.lift_per_claimant === null) {
    if (/[+-]\s?\$\s?\d/.test(text)) return "unreadable_lift";
    if (claims(/smart pricing.*(?:\$|\b(?:beat|win|won|gain|earn|lift|add|lead|ahead|up|outperform|lose|losing))/i)) {
      return "unreadable_lift";
    }
  }
  if (!snapshot.buyer_signals.some((signal) => signal.proven) && claims(/\bproven\b/i)) return "unproven_signal";
  if (!snapshot.worst_ad && (/WORST_AD/.test(text) || claims(/\bpause\b/i))) return "unbacked_pause";
  if (!snapshot.best_ad && (/BEST_AD/.test(text) || claims(/\bscale\b/i))) return "unbacked_scale";
  return null;
}

export async function writeTeamExecutiveMemo(
  env: IntegrationSecrets,
  rawInput: TeamExecutiveMemoInput
): Promise<TeamExecutiveMemoResult> {
  const input = withholdThinFindings(rawInput);
  const fallback = buildTeamMemoFallback(input);
  if (!isAiLive(env) || readFiniteNumber(input.kpis, "total_visits") <= 0) {
    return fallback;
  }

  const snapshot = buildMemoSnapshot(input);
  const reply = await askClaudeForJson(env, {
    event: "claude_team_memo_fallback",
    system: TEAM_MEMO_SYSTEM_PROMPT,
    userContent: `Orient Sleep ${input.scope} funnel snapshot:\n${JSON.stringify(snapshot)}`,
    maxTokens: 700,
    temperature: 0.25,
  });
  if (!reply) return fallback;

  const { json, model } = reply;
  const bullets = (Array.isArray(json["bullets"]) ? json["bullets"] : []).map(cleanModelText).filter(Boolean);
  const lines = [cleanModelText(json["headline"]), cleanModelText(json["next_action"]), ...bullets.slice(0, 3)];
  const reason = lines.length !== 5 || !lines.every(Boolean) ? "incomplete_json" : memoProblem(lines, snapshot);
  if (reason) {
    logFallback("claude_team_memo_fallback", reason);
    return fallback;
  }

  // Channel names come from public link tags, so Claude only ever handles tokens and the names go in here.
  const [headline = "", next_action = "", ...named] = lines.map((line) =>
    line
      .replace(/\bWORST_AD\b/g, () => input.worst_ad?.label ?? "")
      .replace(/\bBEST_AD\b/g, () => input.best_ad?.label ?? "")
  );
  return { source: "claude", model_id: model, headline, bullets: named, next_action };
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
      decline_reason: "Test card declined. Your discount code was not used.",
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
  /** Stripe's session state: "open", "complete" or "expired". */
  status: string | null;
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

const STRIPE_SESSION_FAILED = "Payment could not open. No charge was made.";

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
  const origin = sanitizePublicOrigin(params.publicOrigin);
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
    `Orient Sleep One-Night Sleep Test (${params.code} applied)`
  );
  form.set(
    "line_items[0][price_data][product_data][description]",
    `One-night sensor patch, report and advisor call. Test-mode demo: no real charge, nothing ships (-$${(params.discountCents / 100).toFixed(2)} discount applied)`
  );
  form.set("metadata[offer_id]", params.offerId);
  form.set("metadata[attempt_id]", params.attemptId);
  form.set("metadata[code]", params.code);
  form.set("metadata[checkout_mode]", "stripe-test");

  const idemBucket = Math.floor(Date.now() / 30_000);
  let res: Response;
  try {
    res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": `orient-sess-${params.offerId}-${idemBucket}`,
      },
      body: form.toString(),
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    console.error(JSON.stringify({ event: "stripe_session_create_error", http_status: null }));
    throw new UpstreamHttpError(502, STRIPE_SESSION_FAILED, "stripe_session_failed");
  }
  const data = res.ok ? await res.json<Partial<StripeTestSessionResult>>().catch(() => null) : null;
  if (!res.ok || !data?.id || !data.url) {
    const status = res.status >= 400 && res.status < 500 ? 400 : 502;
    console.error(JSON.stringify({ event: "stripe_session_create_failed", http_status: res.status }));
    throw new UpstreamHttpError(status, STRIPE_SESSION_FAILED, "stripe_session_failed");
  }
  if (data.livemode !== false || !data.id.startsWith("cs_test_")) {
    throw new UpstreamHttpError(403, "Refusing non-test Stripe Checkout session.", "forbidden");
  }
  return {
    id: data.id,
    url: data.url,
    status: data.status ?? null,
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
  let res: Response;
  try {
    res = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(8000),
      }
    );
  } catch {
    console.error(JSON.stringify({ event: "stripe_session_lookup_error", http_status: null }));
    throw new UpstreamHttpError(
      502,
      "Unable to verify Stripe test checkout session right now. Please try again shortly.",
      "stripe_lookup_failed"
    );
  }
  const data = res.ok ? await res.json<Partial<StripeTestSessionResult>>().catch(() => null) : null;
  if (!res.ok || !data?.id) {
    const status = res.status === 404 ? 404 : res.status >= 400 && res.status < 500 ? 400 : 502;
    console.error(JSON.stringify({ event: "stripe_session_lookup_failed", http_status: res.status }));
    const clientMessage =
      status === 404
        ? "Stripe test checkout session not found."
        : status === 400
          ? "Invalid Stripe test checkout session request."
          : "Unable to verify Stripe test checkout session right now. Please try again shortly.";
    throw new UpstreamHttpError(
      status,
      clientMessage,
      status === 404 ? "not_found" : "stripe_lookup_failed"
    );
  }
  if (data.livemode !== false || !data.id.startsWith("cs_test_")) {
    throw new UpstreamHttpError(403, "Refusing non-test Stripe session.", "forbidden");
  }
  return {
    id: data.id,
    url: data.url ?? null,
    status: data.status ?? null,
    payment_status: data.payment_status || "unpaid",
    livemode: false,
    amount_total: data.amount_total ?? null,
    currency: data.currency ?? null,
    client_reference_id: data.client_reference_id ?? null,
    customer_email: data.customer_email ?? null,
    metadata: data.metadata ?? {},
  };
}
