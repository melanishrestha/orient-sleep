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

const DEFAULT_ANTHROPIC_MODEL = "claude-haiku-4-5-20251001";
const FALLBACK_ANTHROPIC_MODEL = "claude-haiku-4-5";
const CLAUDE_TIMEOUT_MS = 12000;
const TEAM_MEMO_TIMEOUT_MS = 10000;
const TEST_PRICE_CENTS = 2500;
const DEFAULT_PUBLIC_ORIGIN = "https://orientsleep.com";

const ORIENT_SYSTEM_PROMPT = `Write an ultra-short, blunt, zero-fluff Sleep Brief for Orient Sleep (Cosene voice).
Ground every field directly in ALL 7 quiz answers: exact wake pattern, timing/trigger, bed/partner setup, weekly frequency, wearable or prior fixes, hesitation, and timeline. Zero generic copy, zero filler.

Facts (never invent stats; $25 one-night patch + 30-min advisor call only — never mention bed coolers, cooling pads, or subscriptions):
- Sleep onset needs a ~1°C core drop (~40 min pre-sleep) via warm hands/feet heat release.
- Deep sleep needs an 87–95°F skin microclimate in a cool room.
- Around 2–4 AM, longer REM pauses sweating/shivering, so trapped bed heat triggers wake-ups.
- Orient's $25 1-night wire-free underarm patch tracks continuous core-proxy temperature—beating blanket-skewed wrist/ring wearables and bedding guesswork—plus a 30-min 1:1 advisor review.

Guardrails:
- Strictly non-diagnostic. If persistent all-day fatigue or sudden sweats appear, calmly suggest sharing data with a clinician.
- NEVER output: "you have sleep apnea", "you have insomnia", "diagnosed with", "diagnosis:", "we diagnose", "prescribe", "medical advice", "cure your", "treats sleep apnea", "hipaa", "fda-cleared", "fda approved", "medical-grade".
- Plain English, zero exclamation marks, zero AI clichés ("delve", "unlock", "game-changer", "journey", "tapestry", "dive in", "transform").

Output ONLY one valid JSON object (no markdown fences, no commentary) with exact string keys and strict caps:
- "headline": 4–7 words max, blunt and specific to their answers
- "pattern_summary": <=14 words, 1 sharp sentence tying their 7 answers together
- "physiology_insight": <=22 words, plain English thermoregulation link
- "patch_value": <=18 words, why the $25 underarm patch beats what they track/tried
- "tonight_experiment": <=14 words, 1 concrete zero-cost step tonight
- "advisor_question": <=13 words, 1 sharp question for their 30-min call
- "curve_profile": exactly one of "heat_spike", "rem_3am", "delayed_onset", "flat_recovery"`;

const TEAM_MEMO_SYSTEM_PROMPT = `Write a blunt, numbers-first, plain-English executive readout for Orient Sleep (Cosene voice).
Product: $25 1-night underarm thermal patch + 30-min advisor call, smart pricing ($3/$6/$10 single-use codes) vs 30% fair random split.

Rules:
- Cite ONLY numbers in the JSON payload. Lead with exact numbers, steps, and channel names.
- Use instant plain English: say "proven signal" (not "FDR"), "fair split check" (not "SRM"), and "smart pricing" (not "bandit").
- When onboarding data exists, surface the exact top leak (biggest_macro_leak_label/drop_pct or biggest_drop_step, plus slowest_step or median_quiz_seconds), strong vs weak signal question, and heatmap/partner-share engagement (heatmap_claim_lift_pp, partner_shares_count).
- When ad/CAC data exists, explicitly name worst_ad to PAUSE (wasted CAC), best_ad to SCALE (highest break-even Max CPA), and zero_cac_share_pct pulling blended CAC toward $0.
- If srm_passed is false, lead with "fair split check failed" and warn not to trust smart pricing updates yet.
- Zero filler, zero raw statistical jargon, zero exclamation marks, zero AI clichés.

Output ONLY one valid JSON object (no markdown fences, no commentary) with exact keys:
- "headline": 4–8 words max, plain-English numbers-first verdict
- "bullets": JSON array of EXACTLY 3 strings (<=16 words each, numbers first): (1) funnel volume, conv%, net rev, smart pricing lift & fair split check status, (2) top proven/directional buyer signal + top onboarding leak (macro drop, step friction, or heatmap lift), (3) PAUSE worst_ad, SCALE best_ad (Max CPA), zero_cac_share_pct & partner shares toward $0 CAC
- "next_action": <=16 words, 1 concrete highest-leverage growth move naming exact channel or onboarding leak`;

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
    ? `Your ${discount} Orient Sleep Test code (${email.code}) is still ready`
    : `Your Orient Sleep Brief + ${discount} off your $25 Sleep Test`;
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
    ? `Code ${htmlEscape(email.code)} is still active: 1-night thermal patch + 30-min advisor call (${finalPrice}).`
    : email.brief_summary
      ? htmlEscape(email.brief_summary)
      : "Single-use code for the $25 1-night thermal patch + 30-min advisor call.";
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
              <p style="margin:0 0 8px 0;color:#2c2c2c;">
                Know a hot sleeper?
                <a href="${htmlEscape(partnerShareUrl)}" style="color:#1565b8;text-decoration:underline;font-weight:500;">Share the 45s sleep check</a>
              </p>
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
  const origin = sanitizePublicOrigin(publicOrigin);
  const checkoutUrl = `${origin}/checkout?code=${encodeURIComponent(email.code)}`;
  const unsubUrl = `${origin}/unsubscribe/${encodeURIComponent(email.unsubscribe_token)}`;
  const partnerShareUrl = `${origin}/?utm_source=referral&utm_medium=email_forward&utm_campaign=partner_invite&ad_id=email_share`;
  const listPrice = formatUsd(email.list_price_cents ?? TEST_PRICE_CENTS);
  const intro = email.is_reminder
    ? `Code ${email.code} is still active: 1-night patch + 30-min advisor call (${formatUsd(email.final_price_cents)}).`
    : email.brief_summary || "Single-use code for the $25 1-night thermal patch + 30-min advisor call.";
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

Know a hot sleeper? Share the 45s sleep check:
${partnerShareUrl}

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

export interface TeamExecutiveMemoAdChannel {
  label: string;
  max_cac_cents: number;
  action: string;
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
  srm_passed: boolean;
  top_drop_step: string;
  zero_cac_share_pct?: number;
  best_ad?: TeamExecutiveMemoAdChannel | null;
  worst_ad?: TeamExecutiveMemoAdChannel | null;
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

type AnthropicCallResult =
  | { ok: true; model: string; text: string }
  | { ok: false; model: string; reason: string };

async function callAnthropicMessage(params: {
  apiKey: string;
  model: string;
  system: string;
  userContent: string;
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
}): Promise<AnthropicCallResult> {
  const send = (modelId: string, timeoutMs: number): Promise<Response> =>
    fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": params.apiKey,
        "anthropic-version": "2023-06-01",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: modelId,
        max_tokens: params.maxTokens,
        temperature: params.temperature,
        system: params.system,
        messages: [{ role: "user", content: params.userContent }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

  const startedAt = Date.now();
  let activeModel = params.model;
  let res = await send(activeModel, params.timeoutMs);

  if (!res.ok && (res.status === 404 || res.status === 400) && activeModel !== FALLBACK_ANTHROPIC_MODEL) {
    const errText = (await res.text().catch(() => "")).slice(0, 300);
    const isUnknownModel = res.status === 404 || !errText || /\bmodel\b|not_found/i.test(errText);
    if (isUnknownModel) {
      console.warn(
        JSON.stringify({
          event: "anthropic_model_retry",
          from_model: activeModel,
          to_model: FALLBACK_ANTHROPIC_MODEL,
          http_status: res.status,
        })
      );
      activeModel = FALLBACK_ANTHROPIC_MODEL;
      const remainingMs = Math.max(4000, params.timeoutMs - (Date.now() - startedAt));
      res = await send(activeModel, remainingMs);
    } else {
      return { ok: false, model: activeModel, reason: `http_${res.status}` };
    }
  }

  if (!res.ok) {
    return { ok: false, model: activeModel, reason: `http_${res.status}` };
  }

  const data = (await res.json()) as {
    content?: Array<{ type: string; text?: string }>;
  };
  const text = data.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text ?? "";
  return { ok: true, model: activeModel, text };
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const cleaned = rawText
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  if (!cleaned) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(cleaned);
  if (direct) return direct;

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParse(cleaned.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

function readTrimmedString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  return typeof value === "string" ? value.trim() : "";
}

function stripWrappingQuotes(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("“") && s.endsWith("”") && s.length >= 2)
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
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
  const apiKey = env.ANTHROPIC_API_KEY?.trim() || "";
  if (!apiKey) {
    return fallback;
  }

  const schema = callWasm<{
    q1: { title: string; options: { label: string }[] };
    q2_branches: Record<string, { title: string; options: { label: string }[] }>;
    shared_questions: { step_index: number; title: string; options: { label: string }[] }[];
  }>("quiz_schema");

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
  for (const q of schema.shared_questions) {
    const idx = answers[q.step_index];
    if (idx !== undefined) {
      lines.push(`${q.step_index + 1}. ${q.title}: ${q.options[idx]?.label ?? idx}`);
    }
  }

  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
  try {
    const call = await callAnthropicMessage({
      apiKey,
      model,
      system: ORIENT_SYSTEM_PROMPT,
      userContent: lines.join("\n"),
      maxTokens: 420,
      temperature: 0.35,
      timeoutMs: CLAUDE_TIMEOUT_MS,
    });
    if (!call.ok) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: call.reason, model: call.model }));
      return fallback;
    }
    const parsed = extractJsonObject(call.text);
    if (!parsed) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: "invalid_json", model: call.model }));
      return fallback;
    }
    const rawCurve = readTrimmedString(parsed, "curve_profile");
    const candidate: SleepBrief = {
      headline: readTrimmedString(parsed, "headline"),
      pattern_summary: readTrimmedString(parsed, "pattern_summary"),
      physiology_insight: readTrimmedString(parsed, "physiology_insight"),
      patch_value: readTrimmedString(parsed, "patch_value"),
      tonight_experiment: readTrimmedString(parsed, "tonight_experiment"),
      advisor_question: stripWrappingQuotes(readTrimmedString(parsed, "advisor_question")),
      curve_profile: VALID_CURVES.has(rawCurve) ? rawCurve : fallback.brief.curve_profile,
      result_source: "claude",
      model_id: call.model,
    };
    if (
      !candidate.headline ||
      !candidate.pattern_summary ||
      !candidate.physiology_insight ||
      !candidate.patch_value ||
      !candidate.tonight_experiment ||
      !candidate.advisor_question
    ) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: "incomplete_json", model: call.model }));
      return fallback;
    }
    const safety = callWasm<{ safe: boolean }>("check_safe_brief", { brief: candidate });
    if (!safety.safe) {
      console.warn(JSON.stringify({ event: "claude_brief_fallback", reason: "safety_filter", model: call.model }));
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
  plain_english_headline: string;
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
    plain_english_headline: cleanStr(raw.plain_english_headline),
  };
}

function buildTeamMemoFallback(input: TeamExecutiveMemoInput): TeamExecutiveMemoResult {
  const scopeLabel = input.scope.trim().toLowerCase() === "real" ? "Live" : "Synthetic";
  const visits = Math.max(0, Math.round(readFiniteNumber(input.kpis, "total_visits")));
  const quizCompleted = Math.max(0, Math.round(readFiniteNumber(input.kpis, "quiz_completed")));
  const offers = Math.max(0, Math.round(readFiniteNumber(input.kpis, "total_offers")));
  const orders = Math.max(0, Math.round(readFiniteNumber(input.kpis, "total_orders")));
  const netRevCents = Math.max(0, Math.round(readFiniteNumber(input.kpis, "total_net_revenue_cents")));
  const convRate7d = readFiniteNumber(input.kpis, "conv_rate_7d");
  const overallConv = readFiniteNumber(input.kpis, "overall_conv_rate");
  const effectiveConv =
    convRate7d > 0 ? convRate7d : overallConv > 0 ? overallConv : offers > 0 ? orders / offers : 0;
  const convPct = (effectiveConv * 100).toFixed(1);
  const quizPct = visits > 0 ? ((quizCompleted / visits) * 100).toFixed(0) : "0";
  const dropStep = input.top_drop_step.trim() || "early quiz steps";
  const safeLiftCents = Number.isFinite(input.bandit_lift_cents) ? input.bandit_lift_cents : 0;
  const liftRounded = Math.round(safeLiftCents);
  const liftStr = formatSignedDollars(safeLiftCents);

  const zeroCacPct =
    typeof input.zero_cac_share_pct === "number" && Number.isFinite(input.zero_cac_share_pct)
      ? Math.max(0, Math.min(100, input.zero_cac_share_pct))
      : null;
  const bestAd = normalizeAdChannel(input.best_ad);
  const worstAd = normalizeAdChannel(input.worst_ad);
  const hasCacData = zeroCacPct !== null || bestAd !== null || worstAd !== null;

  const ob = normalizeOnboarding(input.onboarding);
  const hasMacroLeak =
    ob !== null &&
    ob.biggest_macro_leak_label.length > 0 &&
    ob.biggest_macro_leak_label.toLowerCase() !== "none yet" &&
    ob.biggest_macro_leak_drop_pct > 0;
  const hasStepDrop =
    ob !== null &&
    ob.biggest_drop_step.length > 0 &&
    ob.biggest_drop_step.toLowerCase() !== "none yet" &&
    ob.biggest_drop_rate > 0;
  const stepDropPct = hasStepDrop && ob ? ob.biggest_drop_rate * 100 : 0;
  const macroDominates =
    hasMacroLeak && ob !== null && (!hasStepDrop || ob.biggest_macro_leak_drop_pct >= stepDropPct);
  const topLeakLabel =
    macroDominates && ob
      ? `${ob.biggest_macro_leak_label} (${ob.biggest_macro_leak_drop_pct.toFixed(1)}% drop)`
      : hasStepDrop && ob
        ? `${ob.biggest_drop_step} (${stepDropPct.toFixed(1)}% drop)`
        : dropStep;
  const topLeakShort =
    macroDominates && ob
      ? ob.biggest_macro_leak_label
      : hasStepDrop && ob
        ? ob.biggest_drop_step
        : dropStep;
  const heatmapLift =
    ob && ob.heatmap_claim_lift_pp !== null && Math.abs(ob.heatmap_claim_lift_pp) >= 0.1
      ? ob.heatmap_claim_lift_pp
      : null;
  const partnerShares = ob ? ob.partner_shares_count : 0;

  const pricingSummary = !input.srm_passed
    ? `fair split check failed (${liftStr}/claimant untrusted)`
    : liftRounded !== 0
      ? `smart pricing ${liftStr}/claimant (fair split ok)`
      : `smart pricing flat (fair split ok)`;

  const bullet1 =
    visits > 0
      ? hasCacData
        ? `${visits} visits, ${orders} orders (${convPct}%, ${formatUsd(netRevCents)} rev); ${pricingSummary}.`
        : `${visits} visits, ${quizCompleted} finishes (${quizPct}%), ${orders} orders (${convPct}%, ${formatUsd(netRevCents)} rev).`
      : `0 ${scopeLabel.toLowerCase()} visits yet; run a quiz pass or inspect Synthetic Replay.`;

  const signals = Array.isArray(input.top_signals) ? [...input.top_signals] : [];
  signals.sort((a, b) => {
    if (a.significant !== b.significant) return a.significant ? -1 : 1;
    const aAbs = Number.isFinite(a.lift_pp) ? Math.abs(a.lift_pp) : 0;
    const bAbs = Number.isFinite(b.lift_pp) ? Math.abs(b.lift_pp) : 0;
    return bAbs - aAbs;
  });
  const topSignal = signals[0];
  const heatNote =
    heatmapLift !== null
      ? `; heatmap ${heatmapLift >= 0 ? "+" : ""}${heatmapLift.toFixed(1)}pp claims`
      : "";
  let bullet2: string;
  if (topSignal && topSignal.label.trim()) {
    const safeLiftPp = Number.isFinite(topSignal.lift_pp) ? topSignal.lift_pp : 0;
    const sign = safeLiftPp >= 0 ? "+" : "";
    const sigTag = topSignal.significant ? "proven signal" : "directional";
    bullet2 = `${sign}${safeLiftPp.toFixed(1)}pp on "${topSignal.label.trim()}" (${sigTag}); top leak: ${topLeakLabel}${heatNote}.`;
  } else if (ob && ob.median_quiz_seconds > 0) {
    bullet2 = `${Math.round(ob.median_quiz_seconds)}s median quiz; top leak: ${topLeakLabel}${heatNote} (signals maturing).`;
  } else {
    bullet2 = `0 proven buyer signals yet; top onboarding leak: ${topLeakLabel}${heatNote}.`;
  }

  let bullet3: string;
  if (hasCacData) {
    const cacParts: string[] = [];
    if (worstAd) {
      const verb = worstAd.action === "pause" ? "PAUSE" : "Trim";
      cacParts.push(`${verb} ${worstAd.label} (${formatMaxCpa(worstAd.maxCacCents)} Max CPA)`);
    }
    if (bestAd) {
      const verb = bestAd.action === "organic" ? "$0-CAC" : "SCALE";
      cacParts.push(`${verb} ${bestAd.label} (${formatMaxCpa(bestAd.maxCacCents)})`);
    }
    if (zeroCacPct !== null) {
      const shareSuffix = partnerShares > 0 ? `, ${partnerShares} partner shares` : "";
      cacParts.push(`${zeroCacPct.toFixed(1)}% $0-CAC share${shareSuffix}`);
    }
    bullet3 = `${cacParts.join(" · ")}.`;
  } else {
    bullet3 = !input.srm_passed
      ? `Fair split check failed — split drift blocks smart pricing updates (${liftStr}/claimant untrusted).`
      : liftRounded > 0
        ? `Fair split ok: smart pricing ${liftStr}/claimant vs fair split above $25 margin floor.`
        : liftRounded < 0
          ? `Fair split ok: smart pricing ${liftStr}/claimant vs fair split; keep exploring.`
          : `Fair split ok: smart pricing flat (${liftStr}/claimant) pending mature 7d orders.`;
  }

  const headline = !input.srm_passed
    ? `Fair split check failed on ${scopeLabel.toLowerCase()} data`
    : visits === 0
      ? `0 ${scopeLabel.toLowerCase()} visits recorded yet`
      : worstAd && worstAd.action === "pause"
        ? `Pause ${worstAd.label}; fix ${topLeakShort}`
        : liftRounded > 0
          ? `Smart pricing ${liftStr}/claimant; fix ${topLeakShort}`
          : `Fix ${topLeakShort} while orders mature`;

  const next_action = !input.srm_passed
    ? "Audit fair split logging before turning on any smart pricing update."
    : worstAd && worstAd.action === "pause" && bestAd
      ? `Pause ${worstAd.label} (${formatMaxCpa(worstAd.maxCacCents)} Max CPA), scale ${bestAd.label}, fix ${topLeakShort}.`
      : worstAd && worstAd.action === "pause"
        ? `Pause ${worstAd.label} (${formatMaxCpa(worstAd.maxCacCents)} Max CPA) to cut wasted CAC; fix ${topLeakShort}.`
        : hasMacroLeak || hasStepDrop
          ? `Fix ${topLeakLabel}${bestAd ? ` and scale ${bestAd.label} (${formatMaxCpa(bestAd.maxCacCents)} Max CPA)` : ""}.`
          : bestAd
            ? `Scale ${bestAd.label} (${formatMaxCpa(bestAd.maxCacCents)} Max CPA) and grow partner shares.`
            : input.top_drop_step.trim()
              ? `Cut friction at ${dropStep}, then re-check 7d conversion and proven signals.`
              : "Collect mature 7d fair-split orders before tightening smart pricing discounts.";

  return {
    source: "fallback",
    model_id: "deterministic-memo-v1",
    headline,
    bullets: [bullet1, bullet2, bullet3],
    next_action,
  };
}

export async function writeTeamExecutiveMemo(
  env: IntegrationSecrets,
  input: TeamExecutiveMemoInput
): Promise<TeamExecutiveMemoResult> {
  const fallback = buildTeamMemoFallback(input);
  if (!isAiLive(env)) {
    return fallback;
  }
  const apiKey = env.ANTHROPIC_API_KEY?.trim() || "";
  if (!apiKey) {
    return fallback;
  }

  const onboarding = normalizeOnboarding(input.onboarding);
  const payload = {
    scope: input.scope,
    kpis: input.kpis,
    top_signals: Array.isArray(input.top_signals) ? input.top_signals.slice(0, 8) : [],
    bandit_lift_cents: input.bandit_lift_cents,
    srm_passed: input.srm_passed,
    top_drop_step: input.top_drop_step,
    zero_cac_share_pct:
      typeof input.zero_cac_share_pct === "number" && Number.isFinite(input.zero_cac_share_pct)
        ? Number(Math.max(0, Math.min(100, input.zero_cac_share_pct)).toFixed(1))
        : null,
    best_ad: input.best_ad ?? null,
    worst_ad: input.worst_ad ?? null,
    onboarding,
  };

  const model = env.ANTHROPIC_MODEL?.trim() || DEFAULT_ANTHROPIC_MODEL;
  try {
    const call = await callAnthropicMessage({
      apiKey,
      model,
      system: TEAM_MEMO_SYSTEM_PROMPT,
      userContent: `Orient Sleep ${input.scope} funnel snapshot:\n${JSON.stringify(payload)}`,
      maxTokens: 340,
      temperature: 0.25,
      timeoutMs: TEAM_MEMO_TIMEOUT_MS,
    });
    if (!call.ok) {
      console.warn(JSON.stringify({ event: "claude_team_memo_fallback", reason: call.reason, model: call.model }));
      return fallback;
    }
    const parsed = extractJsonObject(call.text);
    if (!parsed) {
      console.warn(JSON.stringify({ event: "claude_team_memo_fallback", reason: "invalid_json", model: call.model }));
      return fallback;
    }
    const headline = readTrimmedString(parsed, "headline");
    const nextAction = readTrimmedString(parsed, "next_action");
    const rawBullets = Array.isArray(parsed["bullets"]) ? parsed["bullets"] : [];
    const bullets = rawBullets
      .filter((item): item is string => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 3);

    if (!headline || !nextAction || bullets.length !== 3) {
      console.warn(JSON.stringify({ event: "claude_team_memo_fallback", reason: "incomplete_json", model: call.model }));
      return fallback;
    }

    return {
      source: "claude",
      model_id: call.model,
      headline,
      bullets,
      next_action: nextAction,
    };
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: "claude_team_memo_fallback",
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

type StripeErrorPayload = {
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
};

async function safeParseJsonWithRaw<T>(res: Response): Promise<{ data: T | null; rawText: string }> {
  const rawText = await res.text().catch(() => "");
  if (!rawText) return { data: null, rawText: "" };
  try {
    return { data: JSON.parse(rawText) as T, rawText };
  } catch {
    return { data: null, rawText };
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
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "stripe_session_create_error",
        offer_id: params.offerId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    throw new UpstreamHttpError(
      502,
      "Stripe test checkout is temporarily unavailable. Please try again shortly.",
      "stripe_session_failed"
    );
  }
  const { data, rawText } = await safeParseJsonWithRaw<Partial<StripeTestSessionResult> & StripeErrorPayload>(res);
  if (!res.ok || !data?.id || !data.url) {
    const status = res.status >= 400 && res.status < 500 ? 400 : 502;
    console.error(
      JSON.stringify({
        event: "stripe_session_create_failed",
        http_status: res.status,
        offer_id: params.offerId,
        stripe_error_type: data?.error?.type ?? null,
        stripe_error_code: data?.error?.code ?? null,
        stripe_error_message: data?.error?.message ?? (!res.ok && rawText ? rawText.slice(0, 500) : null),
      })
    );
    throw new UpstreamHttpError(
      status,
      status === 400
        ? "Unable to start Stripe test checkout session. Please verify your offer details and try again."
        : "Stripe test checkout is temporarily unavailable. Please try again shortly.",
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
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "stripe_session_lookup_error",
        session_id: sessionId,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    throw new UpstreamHttpError(
      502,
      "Unable to verify Stripe test checkout session right now. Please try again shortly.",
      "stripe_lookup_failed"
    );
  }
  const { data, rawText } = await safeParseJsonWithRaw<Partial<StripeTestSessionResult> & StripeErrorPayload>(res);
  if (!res.ok || !data?.id) {
    const status = res.status === 404 ? 404 : res.status >= 400 && res.status < 500 ? 400 : 502;
    console.error(
      JSON.stringify({
        event: "stripe_session_lookup_failed",
        http_status: res.status,
        session_id: sessionId,
        stripe_error_type: data?.error?.type ?? null,
        stripe_error_code: data?.error?.code ?? null,
        stripe_error_message: data?.error?.message ?? (!res.ok && rawText ? rawText.slice(0, 500) : null),
      })
    );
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
    payment_status: data.payment_status || "unpaid",
    livemode: false,
    amount_total: data.amount_total ?? null,
    currency: data.currency ?? null,
    client_reference_id: data.client_reference_id ?? null,
    customer_email: data.customer_email ?? null,
    metadata: data.metadata ?? {},
  };
}
