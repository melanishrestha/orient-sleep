import { randomHex, randomSeedPair } from "./crypto";
import {
  IntegrationSecrets,
  renderEmailPreviewHtml,
  sendOfferEmail,
  SleepBrief,
  writeSleepBrief,
  processTestPayment,
} from "./integrations";
import { callWasm, WasmDispatchError } from "./wasm";

export const TEST_PRICE_CENTS = 2500;
export const ESTIMATED_COGS_CENTS = 1100;
export const QUIZ_VERSION = "v2-orion-7q";
export const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
export const FORTY_EIGHT_HOURS_MS = 48 * 3_600_000;
const MAX_SYNTHETIC_EXTRA_BATCHES = 22;

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, message: string, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function nowMs(): number {
  return Date.now();
}

function cleanStr(val: string | null | undefined, fallback = ""): string {
  const t = (val ?? "").trim();
  return t.length > 0 ? t.slice(0, 240) : fallback;
}

function nonEmptyOrNull(val: string | null | undefined): string | null {
  const t = (val ?? "").trim();
  return t.length > 0 ? t : null;
}

function parseAnswersMap(raw: string | null | undefined): Record<number, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<number, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const idx = Number.parseInt(k, 10);
      if (Number.isInteger(idx) && idx >= 0 && typeof v === "number" && Number.isInteger(v)) {
        out[idx] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("UNIQUE") || msg.includes("constraint failed");
}

function wrapWasm<T>(op: string, payload?: unknown): T {
  try {
    return callWasm<T>(op, payload);
  } catch (err) {
    if (err instanceof WasmDispatchError) {
      throw new HttpError(err.status, err.message, err.status === 404 ? "not_found" : "bad_request");
    }
    throw err;
  }
}

async function logEvent(
  db: D1Database,
  visitorId: string,
  personId: string | null,
  attemptId: string | null,
  eventType: string,
  detail: Record<string, unknown>,
  occurredAt: number
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)`
    )
    .bind(visitorId, personId, attemptId, eventType, JSON.stringify(detail), occurredAt)
    .run();
}

export interface AttributionInput {
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_content?: string | null;
  ad_id?: string | null;
  referrer?: string | null;
}

export interface StartVisitRequest {
  visitor_id?: string | null;
  attribution?: AttributionInput | null;
}

export async function startVisit(db: D1Database, req: StartVisitRequest) {
  const ts = nowMs();
  const attr = req.attribution ?? {};
  const utmSource = cleanStr(attr.utm_source, "direct");
  const utmMedium = cleanStr(attr.utm_medium, "");
  const utmCampaign = cleanStr(attr.utm_campaign, "");
  const utmContent = cleanStr(attr.utm_content, "");
  const adId = cleanStr(attr.ad_id, "");
  const referrer = cleanStr(attr.referrer, "");

  let visitorId = cleanStr(req.visitor_id, "");
  let isReturning = false;

  if (visitorId) {
    const existing = await db
      .prepare("SELECT id FROM v2_visitors WHERE id = ?1 AND is_synthetic = 0")
      .bind(visitorId)
      .first<{ id: string }>();
    if (existing) {
      isReturning = true;
    } else {
      visitorId = "";
    }
  }

  if (!visitorId) {
    visitorId = `vis_${randomHex(16)}`;
    await db
      .prepare(
        `INSERT INTO v2_visitors
         (id, first_seen_at, utm_source, utm_medium, utm_campaign, utm_content, ad_id, referrer, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)`
      )
      .bind(visitorId, ts, utmSource, utmMedium, utmCampaign, utmContent, adId, referrer)
      .run();
    await logEvent(
      db,
      visitorId,
      null,
      null,
      "landing_viewed",
      {
        utm_source: utmSource,
        utm_medium: utmMedium,
        utm_campaign: utmCampaign,
        utm_content: utmContent,
        ad_id: adId,
        referrer,
      },
      ts
    );
  }

  const attemptId = `att_${randomHex(16)}`;
  const schema = wrapWasm<{ q1: { step_index: number; key: string } }>("quiz_schema");

  await db
    .prepare(
      `INSERT INTO v2_quiz_attempts
       (id, visitor_id, person_id, quiz_version, started_at, completed_at, last_active_at, answers_json, branch_key, is_synthetic)
       VALUES (?1, ?2, NULL, ?3, ?4, NULL, ?4, '{}', NULL, 0)`
    )
    .bind(attemptId, visitorId, QUIZ_VERSION, ts)
    .run();

  await db
    .prepare(
      `INSERT OR IGNORE INTO v2_question_exposures
       (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
       VALUES (?1, 0, ?2, 'core', 'shown', NULL, ?3, NULL, NULL, 0)`
    )
    .bind(attemptId, schema.q1.key, ts)
    .run();

  await logEvent(
    db,
    visitorId,
    null,
    attemptId,
    "quiz_started",
    { quiz_version: QUIZ_VERSION, is_returning_visitor: isReturning },
    ts
  );

  return {
    visitor_id: visitorId,
    attempt_id: attemptId,
    quiz_version: QUIZ_VERSION,
    is_returning_visitor: isReturning,
    first_question: schema.q1,
  };
}

export interface AnswerRequest {
  attempt_id: string;
  step_index: number;
  answer_index: number;
  latency_ms?: number | null;
}

export async function recordAnswer(db: D1Database, req: AnswerRequest) {
  const ts = nowMs();
  const attempt = await db
    .prepare(
      `SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
       FROM v2_quiz_attempts
       WHERE id = ?1 AND is_synthetic = 0`
    )
    .bind(req.attempt_id)
    .first<{
      id: string;
      visitor_id: string;
      person_id: string | null;
      answers_json: string;
      branch_key: string | null;
      completed_at: number | null;
    }>();

  if (!attempt) {
    throw new HttpError(404, "Quiz attempt not found.", "not_found");
  }

  // Post-claim tamper lock: answers tied to an issued offer are immutable.
  const lockedOffer = await db
    .prepare("SELECT id FROM v2_offers WHERE first_attempt_id = ?1 AND is_synthetic = 0")
    .bind(attempt.id)
    .first<{ id: string }>();
  if (lockedOffer) {
    throw new HttpError(
      409,
      "Quiz answers are locked after an offer has been claimed for this attempt.",
      "conflict"
    );
  }

  const currentAnswers = parseAnswersMap(attempt.answers_json);
  const validated = wrapWasm<{
    answers: Record<number, number>;
    step_index: number;
    question_key: string;
    branch_key: string;
    answer_index: number;
    answered_count: number;
    total_steps: number;
    completed: boolean;
    branch_changed: boolean;
    pruned_q2_key: string | null;
    bypassed_q2_keys: string[];
    next_question: { step_index: number; key: string; branch_key: string } | null;
  }>("validate_answer", {
    current_answers: currentAnswers,
    step_index: req.step_index,
    answer_index: req.answer_index,
  });

  const completedAt = validated.completed ? (attempt.completed_at ?? ts) : null;
  const answersJson = JSON.stringify(validated.answers);

  await db
    .prepare(
      `UPDATE v2_quiz_attempts
       SET answers_json = ?1, branch_key = ?2, completed_at = ?3, last_active_at = ?4
       WHERE id = ?5`
    )
    .bind(answersJson, validated.branch_key, completedAt, ts, attempt.id)
    .run();

  if (validated.branch_changed && validated.pruned_q2_key) {
    await db
      .prepare("DELETE FROM v2_question_exposures WHERE attempt_id = ?1 AND question_key = ?2")
      .bind(attempt.id, validated.pruned_q2_key)
      .run();
  }

  const existingExp = await db
    .prepare(
      "SELECT shown_at FROM v2_question_exposures WHERE attempt_id = ?1 AND question_key = ?2"
    )
    .bind(attempt.id, validated.question_key)
    .first<{ shown_at: number | null }>();
  const shownAt = existingExp?.shown_at ?? ts;
  const latencyMs =
    typeof req.latency_ms === "number" && Number.isFinite(req.latency_ms) && req.latency_ms >= 0
      ? Math.min(Math.round(req.latency_ms), 3_600_000)
      : Math.max(0, ts - shownAt);

  const expBranch = req.step_index === 1 ? validated.branch_key : "core";
  await db
    .prepare(
      `INSERT INTO v2_question_exposures
       (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
       VALUES (?1, ?2, ?3, ?4, 'answered', ?5, ?6, ?7, ?8, 0)
       ON CONFLICT(attempt_id, question_key) DO UPDATE SET
         state = 'answered',
         answer_index = excluded.answer_index,
         answered_at = excluded.answered_at,
         latency_ms = excluded.latency_ms`
    )
    .bind(
      attempt.id,
      req.step_index,
      validated.question_key,
      expBranch,
      req.answer_index,
      shownAt,
      ts,
      latencyMs
    )
    .run();

  if (req.step_index === 0) {
    for (const bypassedKey of validated.bypassed_q2_keys) {
      await db
        .prepare(
          `INSERT INTO v2_question_exposures
           (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
           VALUES (?1, 1, ?2, 'bypassed', 'bypassed_by_branch', NULL, NULL, NULL, NULL, 0)
           ON CONFLICT(attempt_id, question_key) DO UPDATE SET state = 'bypassed_by_branch'`
        )
        .bind(attempt.id, bypassedKey)
        .run();
    }
  }

  if (validated.next_question) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO v2_question_exposures
         (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, 'shown', NULL, ?5, NULL, NULL, 0)`
      )
      .bind(
        attempt.id,
        validated.next_question.step_index,
        validated.next_question.key,
        validated.next_question.branch_key,
        ts
      )
      .run();
  }

  await logEvent(
    db,
    attempt.visitor_id,
    attempt.person_id,
    attempt.id,
    "question_answered",
    {
      step_index: req.step_index,
      question_key: validated.question_key,
      answer_index: req.answer_index,
      branch_key: validated.branch_key,
      latency_ms: latencyMs,
    },
    ts
  );

  if (validated.completed && attempt.completed_at === null) {
    await logEvent(
      db,
      attempt.visitor_id,
      attempt.person_id,
      attempt.id,
      "quiz_completed",
      { branch_key: validated.branch_key, answered_count: validated.answered_count },
      ts
    );
  }

  return {
    attempt_id: attempt.id,
    step_index: validated.step_index,
    question_key: validated.question_key,
    answer_index: validated.answer_index,
    branch_key: validated.branch_key,
    completed: validated.completed,
    answered_count: validated.answered_count,
    total_steps: validated.total_steps,
    next_question: validated.next_question,
  };
}

export async function generateOrGetResult(
  db: D1Database,
  env: IntegrationSecrets,
  attemptId: string
) {
  const attempt = await db
    .prepare(
      `SELECT id, visitor_id, person_id, answers_json, branch_key
       FROM v2_quiz_attempts
       WHERE id = ?1 AND is_synthetic = 0`
    )
    .bind(attemptId)
    .first<{
      id: string;
      visitor_id: string;
      person_id: string | null;
      answers_json: string;
      branch_key: string | null;
    }>();

  if (!attempt) {
    throw new HttpError(404, "Quiz attempt not found.", "not_found");
  }

  const cached = await db
    .prepare(
      `SELECT headline, pattern_summary, physiology_insight, patch_value,
              tonight_experiment, advisor_question, curve_profile, result_source, model_id, created_at
       FROM v2_ai_results WHERE attempt_id = ?1`
    )
    .bind(attempt.id)
    .first<SleepBrief & { created_at: number }>();

  if (cached) {
    return {
      attempt_id: attempt.id,
      branch_key: attempt.branch_key || "heat_trap",
      cached: true,
      brief: {
        headline: cached.headline,
        pattern_summary: cached.pattern_summary,
        physiology_insight: cached.physiology_insight,
        patch_value: cached.patch_value,
        tonight_experiment: cached.tonight_experiment,
        advisor_question: cached.advisor_question,
        curve_profile: cached.curve_profile,
        result_source: cached.result_source,
        model_id: cached.model_id,
      },
      created_at: cached.created_at,
    };
  }

  const answers = parseAnswersMap(attempt.answers_json);
  const { branch_key, brief } = await writeSleepBrief(env, answers);
  const ts = nowMs();

  await db
    .prepare(
      `INSERT OR IGNORE INTO v2_ai_results
       (attempt_id, headline, pattern_summary, physiology_insight, patch_value,
        tonight_experiment, advisor_question, curve_profile, result_source, model_id, prompt_version, created_at, is_synthetic)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'v1', ?11, 0)`
    )
    .bind(
      attempt.id,
      brief.headline,
      brief.pattern_summary,
      brief.physiology_insight,
      brief.patch_value,
      brief.tonight_experiment,
      brief.advisor_question,
      brief.curve_profile,
      brief.result_source,
      brief.model_id,
      ts
    )
    .run();

  await logEvent(
    db,
    attempt.visitor_id,
    attempt.person_id,
    attempt.id,
    "result_viewed",
    {
      result_source: brief.result_source,
      model_id: brief.model_id,
      curve_profile: brief.curve_profile,
    },
    ts
  );

  return {
    attempt_id: attempt.id,
    branch_key,
    cached: false,
    brief,
    created_at: ts,
  };
}

async function loadRealPolicy(db: D1Database): Promise<unknown> {
  const row = await db
    .prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'real_policy'")
    .first<{ value_json: string }>();
  if (row) {
    try {
      return JSON.parse(row.value_json);
    } catch {
      // Fallback to calibrated prior if stored JSON is corrupted.
    }
  }
  return wrapWasm("policy_prior", { version: "v1-cf-live" });
}

export interface ClaimOfferRequest {
  attempt_id: string;
  email: string;
  reminder_opt_in?: boolean;
}

export async function claimOffer(
  db: D1Database,
  env: IntegrationSecrets,
  publicOrigin: string,
  req: ClaimOfferRequest
) {
  const { email_normalized: emailNorm } = wrapWasm<{ email_normalized: string }>(
    "canonical_email",
    { email: req.email || "" }
  );
  const reminderOptIn = Boolean(req.reminder_opt_in);
  const ts = nowMs();

  const attempt = await db
    .prepare(
      `SELECT id, visitor_id, person_id, answers_json, branch_key
       FROM v2_quiz_attempts
       WHERE id = ?1 AND is_synthetic = 0`
    )
    .bind(req.attempt_id)
    .first<{
      id: string;
      visitor_id: string;
      person_id: string | null;
      answers_json: string;
      branch_key: string | null;
    }>();
  if (!attempt) {
    throw new HttpError(404, "Quiz attempt not found.", "not_found");
  }

  const origin = publicOrigin.trim().replace(/\/+$/, "");

  const buildExistingReturn = async (existing: {
    id: string;
    person_id: string;
    code: string;
    discount_cents: number;
    list_price_cents: number;
    arm: string;
    policy_version: string;
    propensity_score: number;
    unsubscribe_token: string;
    retake_count: number;
    first_attempt_id: string;
  }) => {
    const newRetake = existing.retake_count + 1;
    await db
      .prepare("UPDATE v2_offers SET retake_count = ?1 WHERE id = ?2")
      .bind(newRetake, existing.id)
      .run();

    // Stitch current attempt and visitor-wide unlinked attempts to this person.
    await db
      .prepare("UPDATE v2_quiz_attempts SET person_id = ?1 WHERE id = ?2 AND person_id IS NULL")
      .bind(existing.person_id, attempt.id)
      .run();
    await db
      .prepare(
        "UPDATE v2_quiz_attempts SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL"
      )
      .bind(existing.person_id, attempt.visitor_id)
      .run();

    const person = await db
      .prepare("SELECT reminder_opt_in, unsubscribed_at FROM v2_people WHERE id = ?1")
      .bind(existing.person_id)
      .first<{ reminder_opt_in: number; unsubscribed_at: number | null }>();
    const redeemedRow = await db
      .prepare("SELECT id FROM v2_orders WHERE offer_id = ?1")
      .bind(existing.id)
      .first<{ id: string }>();
    const lastJob = await db
      .prepare(
        "SELECT status FROM v2_email_jobs WHERE offer_id = ?1 AND job_type = 'welcome_code' ORDER BY created_at DESC LIMIT 1"
      )
      .bind(existing.id)
      .first<{ status: string }>();
    const briefRow = await db
      .prepare("SELECT headline FROM v2_ai_results WHERE attempt_id = ?1")
      .bind(existing.first_attempt_id)
      .first<{ headline: string }>();

    await logEvent(
      db,
      attempt.visitor_id,
      existing.person_id,
      attempt.id,
      "retake_detected",
      {
        code: existing.code,
        discount_cents: existing.discount_cents,
        arm: existing.arm,
        retake_count: newRetake,
      },
      ts
    );

    const finalPrice = Math.max(0, existing.list_price_cents - existing.discount_cents);
    const previewHtml = renderEmailPreviewHtml(
      {
        to: emailNorm,
        code: existing.code,
        discount_cents: existing.discount_cents,
        final_price_cents: finalPrice,
        unsubscribe_token: existing.unsubscribe_token,
        brief_headline: briefRow?.headline || "Your Orient Night Audit & Sleep Test Code",
        is_reminder: false,
      },
      origin
    );

    return {
      offer_id: existing.id,
      code: existing.code,
      list_price_cents: existing.list_price_cents,
      discount_cents: existing.discount_cents,
      final_price_cents: finalPrice,
      arm: existing.arm,
      policy_version: existing.policy_version,
      propensity_score: existing.propensity_score,
      is_retake_return: true,
      redeemed: Boolean(redeemedRow),
      email_status: lastJob?.status || "preview",
      email: emailNorm,
      retake_count: newRetake,
      reminder_opt_in: Boolean(person?.reminder_opt_in && !person?.unsubscribed_at),
      unsubscribe_token: existing.unsubscribe_token,
      checkout_url: `${origin}/checkout?code=${encodeURIComponent(existing.code)}`,
      email_preview_html: previewHtml,
    };
  };

  const existingOffer = await db
    .prepare(
      `SELECT id, person_id, code, discount_cents, list_price_cents, arm, policy_version,
              propensity_score, unsubscribe_token, retake_count, first_attempt_id
       FROM v2_offers WHERE email_normalized = ?1 AND is_synthetic = 0`
    )
    .bind(emailNorm)
    .first<{
      id: string;
      person_id: string;
      code: string;
      discount_cents: number;
      list_price_cents: number;
      arm: string;
      policy_version: string;
      propensity_score: number;
      unsubscribe_token: string;
      retake_count: number;
      first_attempt_id: string;
    }>();

  if (existingOffer) {
    return buildExistingReturn(existingOffer);
  }

  const answers = parseAnswersMap(attempt.answers_json);
  const policy = await loadRealPolicy(db);
  const decision = wrapWasm<{
    arm: string;
    discount_cents: number;
    propensity_score: number;
    policy_version: string;
    is_exploration: boolean;
  }>("assign_discount", {
    policy,
    answers,
    ...randomSeedPair(),
  });
  const { code } = wrapWasm<{ code: string }>("generate_code", randomSeedPair());

  const personId = `per_${randomHex(16)}`;
  const offerId = `off_${randomHex(16)}`;
  const unsubToken = `unsub_${randomHex(16)}`;

  try {
    await db
      .prepare(
        `INSERT INTO v2_people
         (id, email_normalized, first_visitor_id, created_at, reminder_opt_in, unsubscribed_at, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, ?5, NULL, 0)`
      )
      .bind(personId, emailNorm, attempt.visitor_id, ts, reminderOptIn ? 1 : 0)
      .run();

    await db
      .prepare(
        `INSERT INTO v2_offers
         (id, person_id, email_normalized, first_attempt_id, first_visitor_id, code,
          discount_cents, list_price_cents, arm, policy_version, propensity_score,
          is_exploration, unsubscribe_token, issued_at, retake_count, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, 0, 0)`
      )
      .bind(
        offerId,
        personId,
        emailNorm,
        attempt.id,
        attempt.visitor_id,
        code,
        decision.discount_cents,
        TEST_PRICE_CENTS,
        decision.arm,
        decision.policy_version,
        decision.propensity_score,
        decision.is_exploration ? 1 : 0,
        unsubToken,
        ts
      )
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const raced = await db
        .prepare(
          `SELECT id, person_id, code, discount_cents, list_price_cents, arm, policy_version,
                  propensity_score, unsubscribe_token, retake_count, first_attempt_id
           FROM v2_offers WHERE email_normalized = ?1 AND is_synthetic = 0`
        )
        .bind(emailNorm)
        .first<{
          id: string;
          person_id: string;
          code: string;
          discount_cents: number;
          list_price_cents: number;
          arm: string;
          policy_version: string;
          propensity_score: number;
          unsubscribe_token: string;
          retake_count: number;
          first_attempt_id: string;
        }>();
      if (raced) {
        return buildExistingReturn(raced);
      }
    }
    throw err;
  }

  await db
    .prepare("UPDATE v2_quiz_attempts SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL")
    .bind(personId, attempt.visitor_id)
    .run();
  await db
    .prepare("UPDATE v2_events SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL")
    .bind(personId, attempt.visitor_id)
    .run();

  await logEvent(
    db,
    attempt.visitor_id,
    personId,
    attempt.id,
    "email_submitted",
    { reminder_opt_in: reminderOptIn },
    ts
  );
  await logEvent(
    db,
    attempt.visitor_id,
    personId,
    attempt.id,
    "discount_assigned",
    {
      offer_id: offerId,
      code,
      list_price_cents: TEST_PRICE_CENTS,
      discount_cents: decision.discount_cents,
      arm: decision.arm,
      policy_version: decision.policy_version,
      propensity_score: decision.propensity_score,
    },
    ts
  );

  const briefRow = await db
    .prepare("SELECT headline FROM v2_ai_results WHERE attempt_id = ?1")
    .bind(attempt.id)
    .first<{ headline: string }>();

  const finalPrice = Math.max(0, TEST_PRICE_CENTS - decision.discount_cents);
  const jobId = `emj_${randomHex(16)}`;
  const idemKey = `welcome:${offerId}`;

  await db
    .prepare(
      `INSERT OR IGNORE INTO v2_email_jobs
       (id, idempotency_key, offer_id, person_id, job_type, status, attempts, created_at, is_synthetic)
       VALUES (?1, ?2, ?3, ?4, 'welcome_code', 'queued', 0, ?5, 0)`
    )
    .bind(jobId, idemKey, offerId, personId, ts)
    .run();

  const sendRes = await sendOfferEmail(
    env,
    origin,
    {
      to: emailNorm,
      code,
      discount_cents: decision.discount_cents,
      final_price_cents: finalPrice,
      unsubscribe_token: unsubToken,
      brief_headline: briefRow?.headline || "Your Orient Night Audit & Sleep Test Code",
      is_reminder: false,
    },
    idemKey
  );

  const sentAt = sendRes.status === "sent" ? nowMs() : null;
  await db
    .prepare(
      `UPDATE v2_email_jobs
       SET status = ?1, provider_message_id = ?2, attempts = attempts + 1, last_error = ?3, sent_at = ?4
       WHERE id = ?5`
    )
    .bind(sendRes.status, sendRes.provider_message_id, sendRes.error, sentAt, jobId)
    .run();

  await logEvent(
    db,
    attempt.visitor_id,
    personId,
    attempt.id,
    sendRes.status === "sent" ? "email_sent" : "email_preview",
    { job_type: "welcome_code", status: sendRes.status, provider_message_id: sendRes.provider_message_id },
    nowMs()
  );

  return {
    offer_id: offerId,
    code,
    list_price_cents: TEST_PRICE_CENTS,
    discount_cents: decision.discount_cents,
    final_price_cents: finalPrice,
    arm: decision.arm,
    policy_version: decision.policy_version,
    propensity_score: decision.propensity_score,
    is_retake_return: false,
    redeemed: false,
    email_status: sendRes.status,
    email: emailNorm,
    retake_count: 0,
    reminder_opt_in: reminderOptIn,
    unsubscribe_token: unsubToken,
    checkout_url: `${origin}/checkout?code=${encodeURIComponent(code)}`,
    email_preview_html: sendRes.preview_html,
  };
}

export async function applyCode(db: D1Database, attemptId: string, rawCode: string) {
  const code = rawCode.trim().toUpperCase();
  if (!code) {
    return {
      valid: false,
      redeemed: false,
      code,
      offer_id: null,
      list_price_cents: TEST_PRICE_CENTS,
      discount_cents: 0,
      final_price_cents: TEST_PRICE_CENTS,
      message: "Enter your discount code to apply it.",
    };
  }
  const offer = await db
    .prepare(
      `SELECT id, first_visitor_id, person_id, code, list_price_cents, discount_cents
       FROM v2_offers WHERE UPPER(code) = ?1 AND is_synthetic = 0`
    )
    .bind(code)
    .first<{
      id: string;
      first_visitor_id: string;
      person_id: string;
      code: string;
      list_price_cents: number;
      discount_cents: number;
    }>();

  if (!offer) {
    return {
      valid: false,
      redeemed: false,
      code,
      offer_id: null,
      list_price_cents: TEST_PRICE_CENTS,
      discount_cents: 0,
      final_price_cents: TEST_PRICE_CENTS,
      message: "Discount code not found.",
    };
  }

  const existingOrder = await db
    .prepare("SELECT id FROM v2_orders WHERE offer_id = ?1")
    .bind(offer.id)
    .first<{ id: string }>();

  if (existingOrder) {
    return {
      valid: false,
      redeemed: true,
      code: offer.code,
      offer_id: offer.id,
      list_price_cents: offer.list_price_cents,
      discount_cents: 0,
      final_price_cents: offer.list_price_cents,
      message: "This discount code has already been redeemed.",
    };
  }

  const finalPrice = Math.max(0, offer.list_price_cents - offer.discount_cents);
  await logEvent(
    db,
    offer.first_visitor_id,
    offer.person_id,
    attemptId || null,
    "code_applied",
    { code: offer.code, discount_cents: offer.discount_cents, final_price_cents: finalPrice },
    nowMs()
  );

  return {
    valid: true,
    redeemed: false,
    code: offer.code,
    offer_id: offer.id,
    list_price_cents: offer.list_price_cents,
    discount_cents: offer.discount_cents,
    final_price_cents: finalPrice,
    message: "Discount applied — valid for one checkout.",
  };
}

export interface CheckoutRequest {
  attempt_id?: string | null;
  code: string;
  test_card_last4?: string | null;
  card_number?: string;
  card_exp?: string;
  card_cvc?: string;
  cardholder_name?: string;
}

export async function completeCheckout(db: D1Database, req: CheckoutRequest) {
  const code = (req.code || "").trim().toUpperCase();
  const offer = await db
    .prepare(
      `SELECT id, person_id, email_normalized, first_attempt_id, first_visitor_id,
              code, list_price_cents, discount_cents
       FROM v2_offers WHERE UPPER(code) = ?1 AND is_synthetic = 0`
    )
    .bind(code)
    .first<{
      id: string;
      person_id: string;
      email_normalized: string;
      first_attempt_id: string;
      first_visitor_id: string;
      code: string;
      list_price_cents: number;
      discount_cents: number;
    }>();

  if (!offer) {
    throw new HttpError(404, "Discount code not found.", "not_found");
  }

  const already = await db
    .prepare("SELECT id FROM v2_orders WHERE offer_id = ?1 OR email_normalized = ?2")
    .bind(offer.id, offer.email_normalized)
    .first<{ id: string }>();
  if (already) {
    throw new HttpError(409, "This discount code has already been redeemed.", "conflict");
  }

  const netCents = Math.max(0, offer.list_price_cents - offer.discount_cents);
  const charge = processTestPayment(req.test_card_last4 ?? req.card_number ?? "4242");
  const ts = nowMs();

  if (!charge.approved) {
    await logEvent(
      db,
      offer.first_visitor_id,
      offer.person_id,
      req.attempt_id || offer.first_attempt_id,
      "checkout_declined",
      { code: offer.code, reason: charge.decline_reason },
      ts
    );
    return {
      ok: false,
      status: "declined",
      order_id: null,
      offer_id: offer.id,
      code: offer.code,
      gross_cents: offer.list_price_cents,
      discount_cents: offer.discount_cents,
      net_cents: netCents,
      payment_mode: charge.payment_mode,
      payment_ref: null,
      redeemed: false,
      code_still_valid: true,
      decline_reason: charge.decline_reason,
      purchased_at: null,
    };
  }

  const orderId = `ord_${randomHex(16)}`;
  try {
    await db
      .prepare(
        `INSERT INTO v2_orders
         (id, offer_id, person_id, email_normalized, attempt_id, first_visitor_id,
          gross_cents, discount_cents, net_cents, cogs_cents, payment_mode, payment_ref, purchased_at, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, 0)`
      )
      .bind(
        orderId,
        offer.id,
        offer.person_id,
        offer.email_normalized,
        req.attempt_id || offer.first_attempt_id,
        offer.first_visitor_id,
        offer.list_price_cents,
        offer.discount_cents,
        netCents,
        ESTIMATED_COGS_CENTS,
        charge.payment_mode,
        charge.payment_ref || "",
        ts
      )
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new HttpError(409, "This discount code has already been redeemed.", "conflict");
    }
    throw err;
  }

  await logEvent(
    db,
    offer.first_visitor_id,
    offer.person_id,
    req.attempt_id || offer.first_attempt_id,
    "purchase_completed",
    {
      order_id: orderId,
      code: offer.code,
      gross_cents: offer.list_price_cents,
      discount_cents: offer.discount_cents,
      net_cents: netCents,
      cogs_cents: ESTIMATED_COGS_CENTS,
      net_contribution_cents: netCents - ESTIMATED_COGS_CENTS,
      payment_mode: charge.payment_mode,
    },
    ts
  );

  return {
    ok: true,
    status: "succeeded",
    order_id: orderId,
    offer_id: offer.id,
    code: offer.code,
    gross_cents: offer.list_price_cents,
    discount_cents: offer.discount_cents,
    net_cents: netCents,
    payment_mode: charge.payment_mode,
    payment_ref: charge.payment_ref,
    redeemed: true,
    code_still_valid: false,
    decline_reason: null,
    purchased_at: ts,
  };
}

export async function unsubscribeByToken(db: D1Database, token: string) {
  const clean = token.trim();
  const ts = nowMs();

  const row = await db
    .prepare(
      `SELECT o.id AS offer_id, o.person_id, o.first_visitor_id, o.first_attempt_id, p.unsubscribed_at
       FROM v2_offers o
       JOIN v2_people p ON p.id = o.person_id
       WHERE o.unsubscribe_token = ?1 AND o.is_synthetic = 0`
    )
    .bind(clean)
    .first<{
      offer_id: string;
      person_id: string;
      first_visitor_id: string;
      first_attempt_id: string;
      unsubscribed_at: number | null;
    }>();

  if (row) {
    const upd = await db
      .prepare(
        `UPDATE v2_people
         SET unsubscribed_at = ?1, reminder_opt_in = 0
         WHERE id = ?2 AND unsubscribed_at IS NULL`
      )
      .bind(ts, row.person_id)
      .run();

    const changed = (upd.meta?.changes ?? 0) > 0;
    if (changed) {
      await db
        .prepare(
          `UPDATE v2_email_jobs SET status = 'suppressed'
           WHERE person_id = ?1 AND job_type = 'reminder_48h' AND status = 'queued'`
        )
        .bind(row.person_id)
        .run();
      await logEvent(
        db,
        row.first_visitor_id,
        row.person_id,
        row.first_attempt_id,
        "unsubscribed",
        { offer_id: row.offer_id },
        ts
      );
      return {
        ok: true,
        already_unsubscribed: false,
        unsubscribed_at: ts,
        message: "You have been unsubscribed from Orient Sleep reminders.",
      };
    }

    const current = await db
      .prepare("SELECT unsubscribed_at FROM v2_people WHERE id = ?1")
      .bind(row.person_id)
      .first<{ unsubscribed_at: number | null }>();
    return {
      ok: true,
      already_unsubscribed: true,
      unsubscribed_at: current?.unsubscribed_at ?? ts,
      message: "You were already unsubscribed from Orient Sleep reminders.",
    };
  }

  // Graceful compatibility fallback for legacy Codex unsubscribe links if legacy offers table exists.
  try {
    const legacy = await db
      .prepare("SELECT email, stopped FROM offers WHERE unsubscribe = ?1")
      .bind(clean)
      .first<{ email: string; stopped: number | null }>();
    if (legacy) {
      if (legacy.stopped == null) {
        await db
          .prepare("UPDATE offers SET stopped = ?1 WHERE email = ?2 AND stopped IS NULL")
          .bind(ts, legacy.email)
          .run();
        return {
          ok: true,
          already_unsubscribed: false,
          unsubscribed_at: ts,
          message: "You have been unsubscribed from Orient Sleep reminders.",
        };
      }
      return {
        ok: true,
        already_unsubscribed: true,
        unsubscribed_at: legacy.stopped,
        message: "You were already unsubscribed from Orient Sleep reminders.",
      };
    }
  } catch {
    // Legacy table absent in clean local DB; return 404 below.
  }

  throw new HttpError(404, "Invalid unsubscribe link.", "not_found");
}

export async function handleResendWebhook(
  db: D1Database,
  eventType: string,
  providerMessageId: string
) {
  const ts = nowMs();
  if (!providerMessageId) {
    return { matched: false, job_id: null, event_type: eventType, recorded_event: null };
  }
  const job = await db
    .prepare(
      `SELECT j.id, j.person_id, o.first_visitor_id, o.first_attempt_id
       FROM v2_email_jobs j
       JOIN v2_offers o ON o.id = j.offer_id
       WHERE j.provider_message_id = ?1`
    )
    .bind(providerMessageId)
    .first<{
      id: string;
      person_id: string;
      first_visitor_id: string;
      first_attempt_id: string;
    }>();

  if (!job) {
    return { matched: false, job_id: null, event_type: eventType, recorded_event: null };
  }

  let recorded: string | null = null;
  if (eventType === "email.delivered") {
    const r = await db
      .prepare("UPDATE v2_email_jobs SET delivered_at = ?1 WHERE id = ?2 AND delivered_at IS NULL")
      .bind(ts, job.id)
      .run();
    if ((r.meta?.changes ?? 0) > 0) recorded = "email_delivered";
  } else if (eventType === "email.opened") {
    const r = await db
      .prepare("UPDATE v2_email_jobs SET opened_at = ?1 WHERE id = ?2 AND opened_at IS NULL")
      .bind(ts, job.id)
      .run();
    if ((r.meta?.changes ?? 0) > 0) recorded = "email_opened";
  } else if (eventType === "email.clicked") {
    const r = await db
      .prepare("UPDATE v2_email_jobs SET clicked_at = ?1 WHERE id = ?2 AND clicked_at IS NULL")
      .bind(ts, job.id)
      .run();
    if ((r.meta?.changes ?? 0) > 0) recorded = "email_clicked";
  } else if (eventType === "email.bounced" || eventType === "email.complained") {
    const r = await db
      .prepare(
        "UPDATE v2_email_jobs SET status = 'suppressed', last_error = ?1 WHERE id = ?2 AND status != 'suppressed'"
      )
      .bind(eventType, job.id)
      .run();
    await db
      .prepare("UPDATE v2_people SET reminder_opt_in = 0 WHERE id = ?1")
      .bind(job.person_id)
      .run();
    if ((r.meta?.changes ?? 0) > 0) recorded = "email_bounced";
  }

  if (recorded) {
    await logEvent(
      db,
      job.first_visitor_id,
      job.person_id,
      job.first_attempt_id,
      recorded,
      { provider_message_id: providerMessageId, resend_type: eventType },
      ts
    );
  }

  return { matched: true, job_id: job.id, event_type: eventType, recorded_event: recorded };
}

export async function sendDueReminders(
  db: D1Database,
  env: IntegrationSecrets,
  publicOrigin: string,
  targetEmail: string | null
) {
  const ts = nowMs();
  const origin = publicOrigin.trim().replace(/\/+$/, "");

  const stmt = targetEmail
    ? db
        .prepare(
          `SELECT o.id AS offer_id, o.person_id, o.email_normalized, o.code,
                  o.discount_cents, o.list_price_cents, o.unsubscribe_token,
                  o.first_visitor_id, o.first_attempt_id, r.headline
           FROM v2_offers o
           JOIN v2_people p ON p.id = o.person_id
           LEFT JOIN v2_ai_results r ON r.attempt_id = o.first_attempt_id
           WHERE o.is_synthetic = 0
             AND o.email_normalized = ?1
             AND p.reminder_opt_in = 1
             AND p.unsubscribed_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id)`
        )
        .bind(targetEmail.trim().toLowerCase())
    : db
        .prepare(
          `SELECT o.id AS offer_id, o.person_id, o.email_normalized, o.code,
                  o.discount_cents, o.list_price_cents, o.unsubscribe_token,
                  o.first_visitor_id, o.first_attempt_id, r.headline
           FROM v2_offers o
           JOIN v2_people p ON p.id = o.person_id
           LEFT JOIN v2_ai_results r ON r.attempt_id = o.first_attempt_id
           WHERE o.is_synthetic = 0
             AND o.issued_at <= ?1
             AND p.reminder_opt_in = 1
             AND p.unsubscribed_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id)`
        )
        .bind(ts - FORTY_EIGHT_HOURS_MS);

  const { results: eligible } = await stmt.all<{
    offer_id: string;
    person_id: string;
    email_normalized: string;
    code: string;
    discount_cents: number;
    list_price_cents: number;
    unsubscribe_token: string;
    first_visitor_id: string;
    first_attempt_id: string;
    headline: string | null;
  }>();

  let sent = 0;
  let preview = 0;
  let failed = 0;
  let skipped = 0;
  const results: Array<{
    offer_id: string;
    email: string;
    code: string;
    status: string;
    provider_message_id: string | null;
    preview_html: string | null;
    error: string | null;
  }> = [];

  for (const row of eligible) {
    const idemKey = `rem:${row.offer_id}`;
    const jobId = `emj_${randomHex(16)}`;
    const ins = await db
      .prepare(
        `INSERT OR IGNORE INTO v2_email_jobs
         (id, idempotency_key, offer_id, person_id, job_type, status, attempts, created_at, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, 'reminder_48h', 'queued', 0, ?5, 0)`
      )
      .bind(jobId, idemKey, row.offer_id, row.person_id, ts)
      .run();

    if ((ins.meta?.changes ?? 0) === 0) {
      skipped++;
      continue;
    }

    const finalPrice = Math.max(0, row.list_price_cents - row.discount_cents);
    const sendRes = await sendOfferEmail(
      env,
      origin,
      {
        to: row.email_normalized,
        code: row.code,
        discount_cents: row.discount_cents,
        final_price_cents: finalPrice,
        unsubscribe_token: row.unsubscribe_token,
        brief_headline: row.headline || "Your Orient Sleep Test Code Is Waiting",
        is_reminder: true,
      },
      idemKey
    );

    const sentAt = sendRes.status === "sent" ? nowMs() : null;
    await db
      .prepare(
        `UPDATE v2_email_jobs
         SET status = ?1, provider_message_id = ?2, attempts = attempts + 1, last_error = ?3, sent_at = ?4
         WHERE id = ?5`
      )
      .bind(sendRes.status, sendRes.provider_message_id, sendRes.error, sentAt, jobId)
      .run();

    await logEvent(
      db,
      row.first_visitor_id,
      row.person_id,
      row.first_attempt_id,
      "reminder_sent",
      { job_id: jobId, status: sendRes.status },
      nowMs()
    );

    if (sendRes.status === "sent") sent++;
    else if (sendRes.status === "preview") preview++;
    else failed++;

    results.push({
      offer_id: row.offer_id,
      email: row.email_normalized,
      code: row.code,
      status: sendRes.status,
      provider_message_id: sendRes.provider_message_id,
      preview_html: sendRes.preview_html,
      error: sendRes.error,
    });
  }

  return {
    checked_eligible: eligible.length,
    sent,
    preview,
    failed,
    skipped_already_queued: skipped,
    results,
  };
}

export async function buildRealReport(db: D1Database) {
  const ts = nowMs();

  const [visitRes, expRes, offerRes, orderRes, eventRes, snapRes] = await Promise.all([
    db
      .prepare(
        `SELECT a.id AS attempt_id, a.visitor_id, a.started_at,
                v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id, v.referrer
         FROM v2_quiz_attempts a
         JOIN v2_visitors v ON v.id = a.visitor_id
         WHERE a.is_synthetic = 0 AND v.is_synthetic = 0
         ORDER BY a.started_at ASC`
      )
      .all<{
        attempt_id: string;
        visitor_id: string;
        started_at: number;
        utm_source: string;
        utm_medium: string;
        utm_campaign: string;
        utm_content: string;
        ad_id: string;
        referrer: string;
      }>(),
    db
      .prepare(
        `SELECT attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms
         FROM v2_question_exposures
         WHERE is_synthetic = 0 AND state IN ('shown', 'answered')`
      )
      .all<{
        attempt_id: string;
        step_index: number;
        question_key: string;
        branch_key: string;
        answer_index: number | null;
        shown_at: number | null;
        answered_at: number | null;
        latency_ms: number | null;
      }>(),
    db
      .prepare(
        `SELECT o.id AS offer_id, o.first_attempt_id, o.person_id, o.email_normalized,
                o.code, o.arm, o.discount_cents, o.list_price_cents, o.propensity_score,
                o.policy_version, o.issued_at, o.retake_count,
                p.reminder_opt_in, p.unsubscribed_at, a.answers_json,
                (SELECT status FROM v2_email_jobs ej WHERE ej.offer_id = o.id AND ej.job_type = 'reminder_48h' ORDER BY ej.created_at DESC LIMIT 1) AS rem_status
         FROM v2_offers o
         JOIN v2_people p ON p.id = o.person_id
         JOIN v2_quiz_attempts a ON a.id = o.first_attempt_id
         WHERE o.is_synthetic = 0
         ORDER BY o.issued_at ASC`
      )
      .all<{
        offer_id: string;
        first_attempt_id: string;
        person_id: string;
        email_normalized: string;
        code: string;
        arm: string;
        discount_cents: number;
        list_price_cents: number;
        propensity_score: number;
        policy_version: string;
        issued_at: number;
        retake_count: number;
        reminder_opt_in: number;
        unsubscribed_at: number | null;
        answers_json: string;
        rem_status: string | null;
      }>(),
    db
      .prepare(
        `SELECT ord.id AS order_id, ord.offer_id, ord.person_id, o.first_attempt_id, o.code,
                ord.gross_cents, ord.discount_cents, ord.net_cents, ord.cogs_cents, ord.purchased_at
         FROM v2_orders ord
         JOIN v2_offers o ON o.id = ord.offer_id
         WHERE ord.is_synthetic = 0
         ORDER BY ord.purchased_at ASC`
      )
      .all<{
        order_id: string;
        offer_id: string;
        person_id: string;
        first_attempt_id: string;
        code: string;
        gross_cents: number;
        discount_cents: number;
        net_cents: number;
        cogs_cents: number;
        purchased_at: number;
      }>(),
    db
      .prepare(
        `SELECT id, visitor_id, person_id, attempt_id, event_type, occurred_at
         FROM v2_events
         WHERE is_synthetic = 0
         ORDER BY occurred_at ASC, id ASC`
      )
      .all<{
        id: number;
        visitor_id: string;
        person_id: string | null;
        attempt_id: string | null;
        event_type: string;
        occurred_at: number;
      }>(),
    db
      .prepare(
        `SELECT weights_json FROM v2_policy_snapshots
         WHERE is_synthetic = 0 ORDER BY created_at ASC`
      )
      .all<{ weights_json: string }>(),
  ]);

  const attemptToVisitor = new Map<string, string>();
  const visits = visitRes.results.map((r) => {
    attemptToVisitor.set(r.attempt_id, r.visitor_id);
    return {
      visit_id: r.attempt_id,
      visitor_id: r.visitor_id,
      started_at: r.started_at,
      utm_source: nonEmptyOrNull(r.utm_source),
      utm_medium: nonEmptyOrNull(r.utm_medium),
      utm_campaign: nonEmptyOrNull(r.utm_campaign),
      utm_content: nonEmptyOrNull(r.utm_content),
      ad_id: nonEmptyOrNull(r.ad_id),
      referrer: nonEmptyOrNull(r.referrer),
      is_synthetic: false,
    };
  });

  const exposures = expRes.results.map((r) => ({
    attempt_id: r.attempt_id,
    visit_id: r.attempt_id,
    visitor_id: attemptToVisitor.get(r.attempt_id) ?? "",
    step_index: Math.max(0, r.step_index),
    question_key: r.question_key,
    branch_key: r.branch_key,
    shown_at: r.shown_at ?? r.answered_at ?? ts,
    answered_at: r.answered_at,
    answer_index: r.answer_index !== null ? Math.max(0, r.answer_index) : null,
    latency_ms: r.latency_ms,
    is_synthetic: false,
  }));

  const offers = offerRes.results.map((r) => {
    const reminderStatus =
      r.unsubscribed_at !== null
        ? "unsubscribed"
        : r.rem_status
          ? r.rem_status
          : r.reminder_opt_in === 1
            ? "opted_in"
            : "no_opt_in";
    return {
      offer_id: r.offer_id,
      attempt_id: r.first_attempt_id,
      visit_id: r.first_attempt_id,
      person_id: r.person_id,
      email: r.email_normalized,
      offer_code: r.code,
      arm: r.arm,
      discount_cents: r.discount_cents,
      list_price_cents: r.list_price_cents,
      final_price_cents: Math.max(0, r.list_price_cents - r.discount_cents),
      propensity_score: r.propensity_score,
      policy_version: r.policy_version,
      answers: parseAnswersMap(r.answers_json),
      offered_at: r.issued_at,
      reminder_opt_in: r.reminder_opt_in === 1,
      unsubscribed: r.unsubscribed_at !== null,
      reminder_status: reminderStatus,
      is_retake_return: r.retake_count > 0,
    };
  });

  const orders = orderRes.results.map((r) => ({
    order_id: r.order_id,
    offer_id: r.offer_id,
    person_id: r.person_id,
    visit_id: r.first_attempt_id,
    offer_code: r.code,
    list_price_cents: r.gross_cents,
    discount_cents: r.discount_cents,
    net_paid_cents: r.net_cents,
    cogs_cents: r.cogs_cents,
    ordered_at: r.purchased_at,
    advisor_call_booked: false,
    system_ordered: false,
    system_revenue_cents: 0,
    is_synthetic: false,
  }));

  const events = eventRes.results.map((r) => ({
    event_id: String(r.id),
    visitor_id: r.visitor_id,
    person_id: r.person_id,
    visit_id: r.attempt_id,
    event_type: r.event_type,
    occurred_at: r.occurred_at,
    is_synthetic: false,
  }));

  const policyHistory: unknown[] = [];
  for (const s of snapRes.results) {
    try {
      policyHistory.push(JSON.parse(s.weights_json));
    } catch {
      // Ignore malformed historical snapshot rows.
    }
  }

  return wrapWasm("build_real_report", {
    now_ms: ts,
    visits,
    exposures,
    offers,
    orders,
    events,
    policy_history: policyHistory,
  });
}

export async function searchRealVisitors(db: D1Database, query: string) {
  const q = `%${query.trim().toLowerCase()}%`;
  const { results } = await db
    .prepare(
      `SELECT o.email_normalized, o.person_id, o.code, o.discount_cents, o.arm, o.issued_at,
              p.unsubscribed_at, v.utm_source, v.utm_campaign, v.ad_id,
              EXISTS(SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id) AS purchased
       FROM v2_offers o
       JOIN v2_people p ON p.id = o.person_id
       JOIN v2_visitors v ON v.id = o.first_visitor_id
       WHERE o.is_synthetic = 0
         AND (LOWER(o.email_normalized) LIKE ?1 OR LOWER(o.code) LIKE ?2)
       ORDER BY o.issued_at DESC
       LIMIT 50`
    )
    .bind(q, q)
    .all<{
      email_normalized: string;
      person_id: string;
      code: string;
      discount_cents: number;
      arm: string;
      issued_at: number;
      unsubscribed_at: number | null;
      utm_source: string;
      utm_campaign: string;
      ad_id: string;
      purchased: number;
    }>();

  return {
    scope: "real",
    total: results.length,
    matches: results.map((r) => ({
      email: r.email_normalized,
      person_id: r.person_id,
      offer_code: r.code,
      discount_cents: r.discount_cents,
      arm: r.arm,
      purchased: r.purchased === 1,
      unsubscribed: r.unsubscribed_at !== null,
      offered_at: r.issued_at,
      source: r.utm_source,
      campaign: r.utm_campaign,
      ad_id: r.ad_id,
      is_synthetic: false,
    })),
  };
}

export async function realVisitorXRay(db: D1Database, rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  const person = await db
    .prepare(
      `SELECT p.id, p.email_normalized, p.first_visitor_id, p.created_at,
              p.reminder_opt_in, p.unsubscribed_at,
              v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id, v.referrer
       FROM v2_people p
       JOIN v2_visitors v ON v.id = p.first_visitor_id
       WHERE p.email_normalized = ?1 AND p.is_synthetic = 0`
    )
    .bind(email)
    .first<{
      id: string;
      email_normalized: string;
      first_visitor_id: string;
      created_at: number;
      reminder_opt_in: number;
      unsubscribed_at: number | null;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      utm_content: string;
      ad_id: string;
      referrer: string;
    }>();

  if (!person) {
    throw new HttpError(404, "Visitor not found.", "not_found");
  }

  const offer = await db
    .prepare(
      `SELECT id, first_attempt_id, code, list_price_cents, discount_cents, arm, policy_version,
              propensity_score, is_exploration, retake_count, unsubscribe_token, issued_at
       FROM v2_offers WHERE person_id = ?1 AND is_synthetic = 0`
    )
    .bind(person.id)
    .first<{
      id: string;
      first_attempt_id: string;
      code: string;
      list_price_cents: number;
      discount_cents: number;
      arm: string;
      policy_version: string;
      propensity_score: number;
      is_exploration: number;
      retake_count: number;
      unsubscribe_token: string;
      issued_at: number;
    }>();

  const attempt = offer
    ? await db
        .prepare("SELECT id, answers_json, branch_key FROM v2_quiz_attempts WHERE id = ?1")
        .bind(offer.first_attempt_id)
        .first<{ id: string; answers_json: string; branch_key: string | null }>()
    : await db
        .prepare(
          "SELECT id, answers_json, branch_key FROM v2_quiz_attempts WHERE person_id = ?1 ORDER BY started_at ASC LIMIT 1"
        )
        .bind(person.id)
        .first<{ id: string; answers_json: string; branch_key: string | null }>();

  const aiResult = attempt
    ? await db
        .prepare(
          `SELECT headline, pattern_summary, physiology_insight, patch_value,
                  tonight_experiment, advisor_question, curve_profile, result_source, model_id
           FROM v2_ai_results WHERE attempt_id = ?1`
        )
        .bind(attempt.id)
        .first<SleepBrief>()
    : null;

  const order = await db
    .prepare(
      `SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
       FROM v2_orders WHERE person_id = ?1 AND is_synthetic = 0`
    )
    .bind(person.id)
    .first<{
      id: string;
      gross_cents: number;
      discount_cents: number;
      net_cents: number;
      payment_mode: string;
      payment_ref: string;
      purchased_at: number;
    }>();

  const [jobsRes, eventsRes] = await Promise.all([
    db
      .prepare(
        `SELECT id, job_type, status, provider_message_id, created_at, sent_at, delivered_at, opened_at, clicked_at
         FROM v2_email_jobs WHERE person_id = ?1 ORDER BY created_at ASC`
      )
      .bind(person.id)
      .all(),
    db
      .prepare(
        `SELECT id, event_type, detail_json, occurred_at
         FROM v2_events
         WHERE is_synthetic = 0 AND (person_id = ?1 OR visitor_id = ?2)
         ORDER BY occurred_at ASC, id ASC`
      )
      .bind(person.id, person.first_visitor_id)
      .all<{ id: number; event_type: string; detail_json: string; occurred_at: number }>(),
  ]);

  return {
    scope: "real",
    is_synthetic: false,
    person_id: person.id,
    email: person.email_normalized,
    created_at: person.created_at,
    reminder_opt_in: person.reminder_opt_in === 1,
    unsubscribed_at: person.unsubscribed_at,
    attribution: {
      utm_source: person.utm_source,
      utm_medium: person.utm_medium,
      utm_campaign: person.utm_campaign,
      utm_content: person.utm_content,
      ad_id: person.ad_id,
      referrer: person.referrer,
    },
    branch_key: attempt?.branch_key ?? null,
    answers: parseAnswersMap(attempt?.answers_json),
    ai_result: aiResult ?? null,
    offer: offer
      ? {
          offer_id: offer.id,
          code: offer.code,
          list_price_cents: offer.list_price_cents,
          discount_cents: offer.discount_cents,
          final_price_cents: Math.max(0, offer.list_price_cents - offer.discount_cents),
          arm: offer.arm,
          policy_version: offer.policy_version,
          propensity_score: offer.propensity_score,
          is_exploration: offer.is_exploration === 1,
          retake_count: offer.retake_count,
          unsubscribe_token: offer.unsubscribe_token,
          issued_at: offer.issued_at,
        }
      : null,
    order: order
      ? {
          order_id: order.id,
          gross_cents: order.gross_cents,
          discount_cents: order.discount_cents,
          net_cents: order.net_cents,
          payment_mode: order.payment_mode,
          payment_ref: order.payment_ref,
          purchased_at: order.purchased_at,
        }
      : null,
    email_jobs: jobsRes.results,
    events: eventsRes.results.map((e) => {
      let detail: unknown = {};
      try {
        detail = JSON.parse(e.detail_json);
      } catch {
        detail = {};
      }
      return {
        id: String(e.id),
        event_type: e.event_type,
        detail,
        occurred_at: e.occurred_at,
      };
    }),
  };
}

export async function getSyntheticExtraBatches(db: D1Database): Promise<number> {
  const row = await db
    .prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'synthetic_extra_batches'")
    .first<{ value_json: string }>();
  if (!row) return 0;
  try {
    const parsed = JSON.parse(row.value_json) as { batches?: number };
    return Math.max(0, Math.min(MAX_SYNTHETIC_EXTRA_BATCHES, parsed.batches ?? 0));
  } catch {
    return 0;
  }
}

export async function incrementSyntheticExtraBatches(db: D1Database): Promise<number> {
  const current = await getSyntheticExtraBatches(db);
  if (current >= MAX_SYNTHETIC_EXTRA_BATCHES) {
    throw new HttpError(400, "Synthetic simulation cap (15,000 visitors) reached.", "bad_request");
  }
  const next = current + 1;
  await db
    .prepare(
      `INSERT INTO v2_runtime_state (key, value_json, updated_at)
       VALUES ('synthetic_extra_batches', ?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    )
    .bind(JSON.stringify({ batches: next }), nowMs())
    .run();
  return next;
}

export async function refitAndPersistRealPolicy(db: D1Database): Promise<void> {
  const ts = nowMs();
  const cutoff = ts - SEVEN_DAYS_MS;
  const { results: obsRows } = await db
    .prepare(
      `SELECT o.discount_cents, a.answers_json,
              EXISTS(
                SELECT 1 FROM v2_orders ord
                WHERE ord.offer_id = o.id
                  AND ord.purchased_at >= o.issued_at
                  AND ord.purchased_at <= o.issued_at + ?1
              ) AS converted
       FROM v2_offers o
       JOIN v2_quiz_attempts a ON a.id = o.first_attempt_id
       WHERE o.is_synthetic = 0 AND o.issued_at <= ?2`
    )
    .bind(SEVEN_DAYS_MS, cutoff)
    .all<{ discount_cents: number; answers_json: string; converted: number }>();

  const countRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM v2_policy_snapshots WHERE is_synthetic = 0")
    .first<{ cnt: number }>();
  const existingCount = Number(countRow?.cnt ?? 0);
  const report = (await buildRealReport(db)) as {
    bandit_comparison: {
      bandit: { net_contribution_per_claimant_cents: number };
      random_holdout: { net_contribution_per_claimant_cents: number };
    };
  };

  const version = `v1-cf-${Math.floor(ts / 3_600_000)}`;
  const refit = wrapWasm<{ policy: unknown; snapshot: { mature_observations: number } }>(
    "refit_policy",
    {
      observations: obsRows.map((r) => ({
        answers: parseAnswersMap(r.answers_json),
        discount_cents: r.discount_cents,
        converted_7d: r.converted === 1,
      })),
      policy_version: version,
      existing_snapshot_count: existingCount,
      now_ms: ts,
      bandit_net_contribution_cents:
        report.bandit_comparison.bandit.net_contribution_per_claimant_cents,
      random_net_contribution_cents:
        report.bandit_comparison.random_holdout.net_contribution_per_claimant_cents,
    }
  );

  await db
    .prepare(
      `INSERT INTO v2_runtime_state (key, value_json, updated_at)
       VALUES ('real_policy', ?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
    )
    .bind(JSON.stringify(refit.policy), ts)
    .run();

  await db
    .prepare(
      `INSERT INTO v2_policy_snapshots (policy_version, weights_json, mature_observations, created_at, is_synthetic)
       VALUES (?1, ?2, ?3, ?4, 0)`
    )
    .bind(version, JSON.stringify(refit.snapshot), refit.snapshot.mature_observations, ts)
    .run();
}

export async function prepareStripeCheckoutOffer(db: D1Database, rawCode: string) {
  const code = rawCode.trim().toUpperCase();
  const offer = await db
    .prepare(
      `SELECT id, person_id, email_normalized, first_attempt_id, first_visitor_id,
              code, list_price_cents, discount_cents
       FROM v2_offers WHERE UPPER(code) = ?1 AND is_synthetic = 0`
    )
    .bind(code)
    .first<{
      id: string;
      person_id: string;
      email_normalized: string;
      first_attempt_id: string;
      first_visitor_id: string;
      code: string;
      list_price_cents: number;
      discount_cents: number;
    }>();
  if (!offer) {
    throw new HttpError(404, "Discount code not found.", "not_found");
  }
  const existing = await db
    .prepare("SELECT id FROM v2_orders WHERE offer_id = ?1 OR email_normalized = ?2")
    .bind(offer.id, offer.email_normalized)
    .first<{ id: string }>();
  if (existing) {
    throw new HttpError(409, "This discount code has already been redeemed.", "conflict");
  }
  return {
    ...offer,
    net_cents: Math.max(0, offer.list_price_cents - offer.discount_cents),
  };
}

export async function bumpStripeWebhookHealth(db: D1Database, outcome: string): Promise<void> {
  try {
    await db
      .prepare(
        `INSERT INTO stripe_webhook_health (outcome, observed_at, count)
         VALUES (?1, ?2, 1)
         ON CONFLICT(outcome) DO UPDATE SET observed_at = excluded.observed_at, count = count + 1`
      )
      .bind(outcome, nowMs())
      .run();
  } catch {
    // Table may not exist in clean standalone local DBs.
  }
}

export async function recordStripeTestOrder(
  db: D1Database,
  params: { offerId: string; attemptId?: string | null; stripeSessionId: string }
) {
  const offer = await db
    .prepare(
      `SELECT o.id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id,
              o.code, o.list_price_cents, o.discount_cents,
              v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id
       FROM v2_offers o
       JOIN v2_visitors v ON v.id = o.first_visitor_id
       WHERE o.id = ?1 AND o.is_synthetic = 0`
    )
    .bind(params.offerId)
    .first<{
      id: string;
      person_id: string;
      email_normalized: string;
      first_attempt_id: string;
      first_visitor_id: string;
      code: string;
      list_price_cents: number;
      discount_cents: number;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      utm_content: string;
      ad_id: string;
    }>();

  if (!offer) {
    throw new HttpError(404, "Offer not found for Stripe session.", "not_found");
  }

  const existing = await db
    .prepare(
      `SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
       FROM v2_orders WHERE offer_id = ?1 OR email_normalized = ?2`
    )
    .bind(offer.id, offer.email_normalized)
    .first<{
      id: string;
      gross_cents: number;
      discount_cents: number;
      net_cents: number;
      payment_mode: string;
      payment_ref: string;
      purchased_at: number;
    }>();

  if (existing) {
    return {
      created: false,
      order_id: existing.id,
      gross_cents: existing.gross_cents,
      discount_cents: existing.discount_cents,
      net_cents: existing.net_cents,
      code: offer.code,
      email: offer.email_normalized,
      payment_mode: existing.payment_mode,
      payment_ref: existing.payment_ref,
      purchased_at: existing.purchased_at,
      attribution: {
        utm_source: offer.utm_source,
        utm_medium: offer.utm_medium,
        utm_campaign: offer.utm_campaign,
        utm_content: offer.utm_content,
        ad_id: offer.ad_id,
      },
    };
  }

  const ts = nowMs();
  const netCents = Math.max(0, offer.list_price_cents - offer.discount_cents);
  const orderId = `ord_${randomHex(16)}`;
  const attemptId = params.attemptId || offer.first_attempt_id;

  try {
    await db
      .prepare(
        `INSERT INTO v2_orders
         (id, offer_id, person_id, email_normalized, attempt_id, first_visitor_id,
          gross_cents, discount_cents, net_cents, cogs_cents, payment_mode, payment_ref, purchased_at, is_synthetic)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'stripe_test', ?11, ?12, 0)`
      )
      .bind(
        orderId,
        offer.id,
        offer.person_id,
        offer.email_normalized,
        attemptId,
        offer.first_visitor_id,
        offer.list_price_cents,
        offer.discount_cents,
        netCents,
        ESTIMATED_COGS_CENTS,
        params.stripeSessionId,
        ts
      )
      .run();
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const raced = await db
        .prepare(
          `SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
           FROM v2_orders WHERE offer_id = ?1 OR email_normalized = ?2`
        )
        .bind(offer.id, offer.email_normalized)
        .first<{
          id: string;
          gross_cents: number;
          discount_cents: number;
          net_cents: number;
          payment_mode: string;
          payment_ref: string;
          purchased_at: number;
        }>();
      if (raced) {
        return {
          created: false,
          order_id: raced.id,
          gross_cents: raced.gross_cents,
          discount_cents: raced.discount_cents,
          net_cents: raced.net_cents,
          code: offer.code,
          email: offer.email_normalized,
          payment_mode: raced.payment_mode,
          payment_ref: raced.payment_ref,
          purchased_at: raced.purchased_at,
          attribution: {
            utm_source: offer.utm_source,
            utm_medium: offer.utm_medium,
            utm_campaign: offer.utm_campaign,
            utm_content: offer.utm_content,
            ad_id: offer.ad_id,
          },
        };
      }
    }
    throw err;
  }

  await logEvent(
    db,
    offer.first_visitor_id,
    offer.person_id,
    attemptId,
    "purchase_completed",
    {
      order_id: orderId,
      code: offer.code,
      gross_cents: offer.list_price_cents,
      discount_cents: offer.discount_cents,
      net_cents: netCents,
      cogs_cents: ESTIMATED_COGS_CENTS,
      net_contribution_cents: netCents - ESTIMATED_COGS_CENTS,
      payment_mode: "stripe_test",
      stripe_session_id: params.stripeSessionId,
    },
    ts
  );

  return {
    created: true,
    order_id: orderId,
    gross_cents: offer.list_price_cents,
    discount_cents: offer.discount_cents,
    net_cents: netCents,
    code: offer.code,
    email: offer.email_normalized,
    payment_mode: "stripe_test",
    payment_ref: params.stripeSessionId,
    purchased_at: ts,
    attribution: {
      utm_source: offer.utm_source,
      utm_medium: offer.utm_medium,
      utm_campaign: offer.utm_campaign,
      utm_content: offer.utm_content,
      ad_id: offer.ad_id,
    },
  };
}

export async function getOrderReceiptByStripeSession(db: D1Database, stripeSessionId: string) {
  const row = await db
    .prepare(
      `SELECT ord.id AS order_id, ord.gross_cents, ord.discount_cents, ord.net_cents,
              ord.payment_mode, ord.payment_ref, ord.purchased_at,
              o.code, o.email_normalized,
              v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id
       FROM v2_orders ord
       JOIN v2_offers o ON o.id = ord.offer_id
       JOIN v2_visitors v ON v.id = ord.first_visitor_id
       WHERE ord.payment_ref = ?1 AND ord.is_synthetic = 0`
    )
    .bind(stripeSessionId)
    .first<{
      order_id: string;
      gross_cents: number;
      discount_cents: number;
      net_cents: number;
      payment_mode: string;
      payment_ref: string;
      purchased_at: number;
      code: string;
      email_normalized: string;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      utm_content: string;
      ad_id: string;
    }>();
  if (!row) return null;
  return {
    order_id: row.order_id,
    gross_cents: row.gross_cents,
    discount_cents: row.discount_cents,
    net_cents: row.net_cents,
    code: row.code,
    email: row.email_normalized,
    payment_mode: row.payment_mode,
    payment_ref: row.payment_ref,
    purchased_at: row.purchased_at,
    attribution: {
      utm_source: row.utm_source,
      utm_medium: row.utm_medium,
      utm_campaign: row.utm_campaign,
      utm_content: row.utm_content,
      ad_id: row.ad_id,
    },
  };
}
