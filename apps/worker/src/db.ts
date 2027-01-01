import { type EngineReport, publishReport } from "./rates";
import { randomHex, randomSeedPair } from "./crypto";
import {
  emailSubject,
  EmailSendResult,
  IntegrationSecrets,
  isEmailLive,
  processTestPayment,
  renderEmailPlainText,
  renderEmailPreviewHtml,
  sendOfferEmail,
  SleepBrief,
  writeSleepBrief,
} from "./integrations";
import { callWasm, getCachedQuizSchema, WasmDispatchError } from "./wasm";

export const TEST_PRICE_CENTS = 2500;
export const ESTIMATED_COGS_CENTS = 1100;
export const QUIZ_VERSION = "v2-orion-7q";
export const SEVEN_DAYS_MS = 7 * 24 * 3_600_000;
export const FORTY_EIGHT_HOURS_MS = 48 * 3_600_000;
const DAY_MS = 24 * 3_600_000;
export const SYNTHETIC_BUCKET_MS = 60 * 60_000;
const MAX_CLIENT_LATENCY_MS = 1_800_000;
const ONBOARDING_DEDUP_WINDOW_MS = 1_500;
const REAL_REPORT_CACHE_TTL_MS = 60_000;

export type RealReportPayload = ReturnType<typeof publishReport> & {
  telemetry: Awaited<ReturnType<typeof getLiveTelemetry>>;
};

export interface RealReportCacheEntry {
  watermark: string;
  report: RealReportPayload;
  bodyJson: string;
  cachedAt: number;
}

let realReportCache: RealReportCacheEntry | null = null;
const realReportInflight = new Map<string, Promise<RealReportCacheEntry>>();
const realReportInvalidators = new Set<() => void>();

export function registerRealReportInvalidator(fn: () => void): void {
  realReportInvalidators.add(fn);
}

export function invalidateRealReportCache(): void {
  realReportCache = null;
  for (const fn of realReportInvalidators) {
    try {
      fn();
    } catch {
      // Never let cache listener errors break D1 write paths.
    }
  }
}
export const MAX_SYNTHETIC_EXTRA_BATCHES = 22;
const TOTAL_QUIZ_STEPS = 7;
const EXPORT_PAGE_SIZE = 1000;
/** The version every offer and report carries until the first live pricing update. */
export const PRIOR_POLICY_VERSION = "v1-prior";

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

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function clampLatencyMs(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(MAX_CLIENT_LATENCY_MS, Math.round(raw)));
}

function cleanStr(val: string | null | undefined, fallback = ""): string {
  const t = (val ?? "").trim();
  return t.length > 0 ? t.slice(0, 240) : fallback;
}

function nonEmptyOrNull(val: string | null | undefined): string | null {
  const t = (val ?? "").trim();
  return t.length > 0 ? t : null;
}

function escapeLike(raw: string): string {
  return raw.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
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
  return msg.includes("UNIQUE constraint failed");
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

function eventStmt(
  db: D1Database,
  visitorId: string,
  personId: string | null,
  attemptId: string | null,
  eventType: string,
  detail: Record<string, unknown>,
  occurredAt: number
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)`
    )
    .bind(visitorId, personId, attemptId, eventType, JSON.stringify(detail), occurredAt);
}

async function resolveValidAttemptId(
  db: D1Database,
  candidate: string | null | undefined,
  fallbackAttemptId: string
): Promise<string> {
  const clean = (candidate ?? "").trim();
  if (!clean || clean === fallbackAttemptId) return fallbackAttemptId;
  const row = await db
    .prepare("SELECT id FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0")
    .bind(clean)
    .first<{ id: string }>();
  return row ? row.id : fallbackAttemptId;
}

export interface AttributionInput {
  utm_source?: string | null;
  utm_medium?: string | null;
  utm_campaign?: string | null;
  utm_content?: string | null;
  ad_id?: string | null;
  referrer?: string | null;
}

export async function startVisit(
  db: D1Database,
  req: { visitor_id?: string | null; attribution?: AttributionInput | null }
) {
  const ts = nowMs();
  const attr = req.attribution ?? {};
  const utmSource = cleanStr(attr.utm_source, "direct");
  const utmMedium = cleanStr(attr.utm_medium);
  const utmCampaign = cleanStr(attr.utm_campaign);
  const utmContent = cleanStr(attr.utm_content);
  const adId = cleanStr(attr.ad_id);
  const referrer = cleanStr(attr.referrer);

  let visitorId = cleanStr(req.visitor_id);
  let isReturning = false;
  if (visitorId) {
    const existing = await db
      .prepare("SELECT id FROM v2_visitors WHERE id = ?1 AND is_synthetic = 0")
      .bind(visitorId)
      .first<{ id: string }>();
    if (existing) isReturning = true;
    else visitorId = "";
  }

  const attemptId = `att_${randomHex(16)}`;
  const { data: schema } = getCachedQuizSchema<{ q1: { step_index: number; key: string } }>();
  const stmts: D1PreparedStatement[] = [];

  if (!visitorId) {
    visitorId = `vis_${randomHex(16)}`;
    stmts.push(
      db
        .prepare(
          `INSERT INTO v2_visitors
           (id, first_seen_at, utm_source, utm_medium, utm_campaign, utm_content, ad_id, referrer, is_synthetic)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 0)`
        )
        .bind(visitorId, ts, utmSource, utmMedium, utmCampaign, utmContent, adId, referrer),
      eventStmt(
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
      )
    );
  }

  stmts.push(
    db
      .prepare(
        `INSERT INTO v2_quiz_attempts
         (id, visitor_id, person_id, quiz_version, started_at, completed_at, last_active_at, answers_json, branch_key, is_synthetic)
         VALUES (?1, ?2, NULL, ?3, ?4, NULL, ?4, '{}', NULL, 0)`
      )
      .bind(attemptId, visitorId, QUIZ_VERSION, ts),
    db
      .prepare(
        `INSERT OR IGNORE INTO v2_question_exposures
         (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
         VALUES (?1, 0, ?2, 'core', 'shown', NULL, ?3, NULL, NULL, 0)`
      )
      .bind(attemptId, schema.q1.key, ts),
    eventStmt(
      db,
      visitorId,
      null,
      attemptId,
      "quiz_started",
      { quiz_version: QUIZ_VERSION, is_returning_visitor: isReturning },
      ts
    )
  );

  await db.batch(stmts);
  invalidateRealReportCache();
  return {
    visitor_id: visitorId,
    attempt_id: attemptId,
    quiz_version: QUIZ_VERSION,
    is_returning_visitor: isReturning,
    first_question: schema.q1,
  };
}

const SINGLETON_ONBOARDING_CAP = 1;
const INTERACTIVE_ONBOARDING_CAP = 10;
const ONBOARDING_EVENT_CAPS: Readonly<Record<string, number>> = {
  partner_link_shared: SINGLETON_ONBOARDING_CAP,
  offer_code_copied: SINGLETON_ONBOARDING_CAP,
  checkout_page_viewed: SINGLETON_ONBOARDING_CAP,
  preview_pattern_tapped: INTERACTIVE_ONBOARDING_CAP,
  result_heatmap_tapped: INTERACTIVE_ONBOARDING_CAP,
  result_details_toggled: INTERACTIVE_ONBOARDING_CAP,
};

export async function recordOnboardingEvent(
  db: D1Database,
  input: {
    visitorId: string | null;
    attemptId: string | null;
    eventType: string;
    meta: Record<string, string | number | boolean> | null;
    latency_ms?: number | null;
  }
): Promise<{ ok: boolean; recorded: boolean; deduplicated?: boolean }> {
  const eventType = cleanStr(input.eventType);
  const cleanAttemptId = nonEmptyOrNull(input.attemptId);
  const cleanVisitorId = nonEmptyOrNull(input.visitorId);
  if (!eventType || (!cleanAttemptId && !cleanVisitorId)) {
    return { ok: true, recorded: false };
  }

  let resolvedVisitorId: string | null = null;
  let resolvedPersonId: string | null = null;
  let resolvedAttemptId: string | null = null;

  if (cleanAttemptId) {
    const attempt = await db
      .prepare(
        `SELECT id, visitor_id, person_id
         FROM v2_quiz_attempts
         WHERE id = ?1 AND is_synthetic = 0`
      )
      .bind(cleanAttemptId)
      .first<{ id: string; visitor_id: string; person_id: string | null }>();
    if (attempt) {
      resolvedVisitorId = attempt.visitor_id;
      resolvedPersonId = attempt.person_id;
      resolvedAttemptId = attempt.id;
    }
  }

  if (!resolvedVisitorId && cleanVisitorId) {
    const visitor = await db
      .prepare(
        `SELECT v.id,
                (SELECT p.id
                 FROM v2_people p
                 WHERE p.first_visitor_id = v.id AND p.is_synthetic = 0
                 ORDER BY p.created_at DESC
                 LIMIT 1) AS person_id
         FROM v2_visitors v
         WHERE v.id = ?1 AND v.is_synthetic = 0`
      )
      .bind(cleanVisitorId)
      .first<{ id: string; person_id: string | null }>();
    if (visitor) {
      resolvedVisitorId = visitor.id;
      resolvedPersonId = visitor.person_id;
    }
  }

  if (!resolvedVisitorId) {
    return { ok: true, recorded: false };
  }

  const maxPerVisitor = ONBOARDING_EVENT_CAPS[eventType] ?? INTERACTIVE_ONBOARDING_CAP;
  const detail: Record<string, unknown> = input.meta ? { ...input.meta } : {};
  if ("latency_ms" in detail) {
    detail.latency_ms = clampLatencyMs(detail.latency_ms);
  } else if (input.latency_ms !== undefined) {
    detail.latency_ms = clampLatencyMs(input.latency_ms);
  }
  const detailJson = JSON.stringify(detail);
  const ts = nowMs();

  if (resolvedAttemptId && Object.hasOwn(ONBOARDING_EVENT_CAPS, eventType)) {
    const dup = await db
      .prepare(
        `SELECT 1 AS hit
         FROM v2_events
         WHERE is_synthetic = 0
           AND event_type = ?1
           AND attempt_id = ?2
           AND detail_json = ?3
           AND occurred_at >= ?4
         LIMIT 1`
      )
      .bind(eventType, resolvedAttemptId, detailJson, ts - ONBOARDING_DEDUP_WINDOW_MS)
      .first<{ hit: number }>();
    if (dup) {
      return { ok: true, recorded: false, deduplicated: true };
    }
  }
  const insertRes = await db
    .prepare(
      `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0
       WHERE (
         SELECT COUNT(*)
         FROM v2_events
         WHERE visitor_id = ?1 AND event_type = ?4 AND is_synthetic = 0
       ) < ?7`
    )
    .bind(
      resolvedVisitorId,
      resolvedPersonId,
      resolvedAttemptId,
      eventType,
      detailJson,
      ts,
      maxPerVisitor
    )
    .run();

  const recorded = (insertRes.meta?.changes ?? 0) === 1;
  if (recorded) invalidateRealReportCache();
  return { ok: true, recorded };
}

// A retake is linked through person_id even though it never becomes first_attempt_id.
const OTHER_CLAIM = `SELECT 1 FROM v2_offers o
  WHERE o.is_synthetic = 0 AND o.email_normalized <> ?2
    AND (o.first_attempt_id = ?1 OR o.person_id = (
      SELECT person_id FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0
    ))`;

// Check ownership again inside each write batch. A concurrent claim or edit rolls back all writes.
const CLAIM_GUARD = `SELECT json(CASE WHEN NOT EXISTS (${OTHER_CLAIM}) AND EXISTS (
  SELECT 1 FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0 AND answers_json = ?3 AND completed_at IS NOT NULL
) THEN '1' ELSE 'stale' END)`;

/** Raises "malformed JSON" when the update before it matched no row, which rolls back the whole batch. */
const STALE_ANSWERS_GUARD = "SELECT json(CASE WHEN changes() = 1 THEN '1' ELSE 'stale' END)";

export async function recordAnswer(
  db: D1Database,
  req: { attempt_id: string; step_index: number; answer_index: number; latency_ms?: number | null }
) {
  const ts = nowMs();
  const maxCasRetries = 3;

  for (let casAttempt = 0; casAttempt < maxCasRetries; casAttempt++) {
    const [attRes, lockRes, expRes] = await db.batch([
      db
        .prepare(
          `SELECT id, visitor_id, person_id, answers_json, branch_key, completed_at
           FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0`
        )
        .bind(req.attempt_id),
      db
        .prepare("SELECT id FROM v2_offers WHERE first_attempt_id = ?1 AND is_synthetic = 0")
        .bind(req.attempt_id),
      db
        .prepare("SELECT question_key, shown_at FROM v2_question_exposures WHERE is_synthetic = 0 AND attempt_id = ?1")
        .bind(req.attempt_id),
    ]);

    const attempt = attRes?.results?.[0] as
      | {
          id: string;
          visitor_id: string;
          person_id: string | null;
          answers_json: string;
          branch_key: string | null;
          completed_at: number | null;
        }
      | undefined;
    if (!attempt) throw new HttpError(404, "Quiz attempt not found.", "not_found");
    if ((lockRes?.results?.length ?? 0) > 0) {
      throw new HttpError(409, "Quiz answers are locked after an offer has been claimed.", "conflict");
    }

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
      current_answers: parseAnswersMap(attempt.answers_json),
      step_index: req.step_index,
      answer_index: req.answer_index,
    });

    const shownMap = new Map<string, number>();
    for (const r of (expRes?.results ?? []) as Array<{ question_key: string; shown_at: number | null }>) {
      if (r.shown_at !== null) shownMap.set(r.question_key, r.shown_at);
    }
    const shownAt = shownMap.get(validated.question_key) ?? ts;
    const clampedClientLatency = clampLatencyMs(req.latency_ms);
    const latencyMs = clampedClientLatency !== null ? clampedClientLatency : Math.max(0, ts - shownAt);

    const completedAt = validated.completed ? (attempt.completed_at ?? ts) : null;
    const expBranch = req.step_index === 1 ? validated.branch_key : "core";

    const answersJson = JSON.stringify(validated.answers);
    // One transaction: if another write got in first, STALE_ANSWERS_GUARD fails it and nothing is saved.
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE v2_quiz_attempts
           SET answers_json = ?1, branch_key = ?2, completed_at = ?3, last_active_at = ?4
           WHERE id = ?5 AND is_synthetic = 0
             AND answers_json = ?6
             AND NOT EXISTS (SELECT 1 FROM v2_offers WHERE first_attempt_id = ?5 AND is_synthetic = 0)`
        )
        .bind(answersJson, validated.branch_key, completedAt, ts, attempt.id, attempt.answers_json),
      db.prepare(STALE_ANSWERS_GUARD),
    ];
    if (attempt.completed_at !== null && attempt.answers_json !== answersJson) {
      stmts.push(db.prepare("DELETE FROM v2_ai_results WHERE is_synthetic = 0 AND attempt_id = ?1").bind(attempt.id));
    }

    if (validated.branch_changed && validated.pruned_q2_key) {
      stmts.push(
        db
          .prepare("DELETE FROM v2_question_exposures WHERE is_synthetic = 0 AND attempt_id = ?1 AND question_key = ?2")
          .bind(attempt.id, validated.pruned_q2_key)
      );
    }

    stmts.push(
      db
        .prepare(
          `INSERT INTO v2_question_exposures
           (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
           VALUES (?1, ?2, ?3, ?4, 'answered', ?5, ?6, ?7, ?8, 0)
           ON CONFLICT(attempt_id, question_key) DO UPDATE SET
             branch_key = excluded.branch_key,
             state = 'answered',
             answer_index = excluded.answer_index,
             shown_at = COALESCE(v2_question_exposures.shown_at, excluded.shown_at),
             answered_at = excluded.answered_at,
             latency_ms = excluded.latency_ms
           WHERE v2_question_exposures.is_synthetic = 0`
        )
        .bind(attempt.id, req.step_index, validated.question_key, expBranch, req.answer_index, shownAt, ts, latencyMs)
    );

    if (req.step_index === 0) {
      for (const bypassedKey of validated.bypassed_q2_keys) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO v2_question_exposures
               (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
               VALUES (?1, 1, ?2, 'bypassed', 'bypassed_by_branch', NULL, NULL, NULL, NULL, 0)
               ON CONFLICT(attempt_id, question_key) DO UPDATE SET
                 branch_key = 'bypassed',
                 state = 'bypassed_by_branch',
                 answer_index = NULL,
                 answered_at = NULL,
                 latency_ms = NULL
               WHERE v2_question_exposures.is_synthetic = 0`
            )
            .bind(attempt.id, bypassedKey)
        );
      }
    }

    if (validated.next_question) {
      stmts.push(
        db
          .prepare(
            `INSERT INTO v2_question_exposures
             (attempt_id, step_index, question_key, branch_key, state, answer_index, shown_at, answered_at, latency_ms, is_synthetic)
             VALUES (?1, ?2, ?3, ?4, 'shown', NULL, ?5, NULL, NULL, 0)
             ON CONFLICT(attempt_id, question_key) DO UPDATE SET
               branch_key = excluded.branch_key,
               state = CASE WHEN v2_question_exposures.state = 'answered' THEN 'answered' ELSE 'shown' END,
               shown_at = COALESCE(v2_question_exposures.shown_at, excluded.shown_at)
             WHERE v2_question_exposures.is_synthetic = 0`
          )
          .bind(
            attempt.id,
            validated.next_question.step_index,
            validated.next_question.key,
            validated.next_question.branch_key,
            ts
          )
      );
    }

    stmts.push(
      eventStmt(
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
      )
    );

    if (validated.completed && attempt.completed_at === null) {
      stmts.push(
        eventStmt(
          db,
          attempt.visitor_id,
          attempt.person_id,
          attempt.id,
          "quiz_completed",
          { branch_key: validated.branch_key, answered_count: validated.answered_count },
          ts
        )
      );
    }

    try {
      await db.batch(stmts);
    } catch (err) {
      if (!/malformed JSON/i.test(String(err))) throw err;
      continue; // The next read reports a claimed attempt as locked.
    }
    invalidateRealReportCache();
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

  throw new HttpError(409, "Quiz answers changed concurrently; please retry.", "conflict");
}

type SavedBriefRow = Omit<SleepBrief, "substituted"> & { created_at: number; answers_json: string };

const SAVED_BRIEF_SELECT = `SELECT r.headline, r.pattern_summary, r.physiology_insight, r.patch_value,
            r.tonight_experiment, r.advisor_question, r.curve_profile, r.result_source, r.model_id, r.created_at, a.answers_json
     FROM v2_ai_results r JOIN v2_quiz_attempts a ON a.id = r.attempt_id
     WHERE r.attempt_id = ?1 AND r.is_synthetic = 0 AND a.is_synthetic = 0`;

/**
 * The only way a saved brief leaves the database. One that fails today's safety check is swapped for the
 * rule-based brief for the same answers, or null when answers are missing. The saved row is never changed.
 */
function readSavedBrief(result: D1Result | undefined): SleepBrief | null {
  const row = result?.results?.[0] as SavedBriefRow | undefined;
  if (!row) return null;
  const { created_at: _createdAt, answers_json, ...brief } = row;
  if (wrapWasm<{ safe: boolean }>("check_safe_brief", { brief }).safe) return brief;
  const answers = parseAnswersMap(answers_json);
  if (Object.keys(answers).length < TOTAL_QUIZ_STEPS) return null;
  return { ...wrapWasm<{ brief: SleepBrief }>("deterministic_brief", { answers }).brief, substituted: true };
}

/** Email copy from a saved brief, or the neutral wording when there is none to show. */
function briefEmailFields(result: D1Result | undefined) {
  const brief = readSavedBrief(result);
  return {
    brief_headline: brief?.headline || "Your Orient Sleep Brief & Personal Code",
    brief_summary: brief?.pattern_summary ?? null,
    brief_insight: brief?.physiology_insight ?? null,
    brief_experiment: brief?.tonight_experiment ?? null,
    brief_advisor_question: brief?.advisor_question ?? null,
  };
}

export async function generateOrGetResult(db: D1Database, env: IntegrationSecrets, attemptId: string) {
  const readBrief = db.prepare(
    `${SAVED_BRIEF_SELECT} AND (?2 IS NULL OR a.answers_json = ?2)`
  );
  const [attRes, cachedRes] = await db.batch([
    db
      .prepare("SELECT id, answers_json, branch_key FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0")
      .bind(attemptId),
    readBrief.bind(attemptId, null),
  ]);

  const attempt = attRes?.results?.[0] as
    | { id: string; answers_json: string; branch_key: string | null }
    | undefined;
  if (!attempt) throw new HttpError(404, "Quiz attempt not found.", "not_found");

  const answers = parseAnswersMap(attempt.answers_json);
  if (Object.keys(answers).length < TOTAL_QUIZ_STEPS) {
    throw new HttpError(400, "Complete all 7 quiz questions before generating your Sleep Brief.", "quiz_incomplete");
  }

  const cached = readSavedBrief(cachedRes);
  if (cached) {
    const { created_at } = cachedRes?.results?.[0] as SavedBriefRow;
    return { attempt_id: attempt.id, branch_key: attempt.branch_key || "heat_trap", cached: true, answers, brief: cached, created_at };
  }

  const { branch_key, brief } = await writeSleepBrief(env, answers);
  const ts = nowMs();

  const [insert, , stored] = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO v2_ai_results
         (attempt_id, headline, pattern_summary, physiology_insight, patch_value,
          tonight_experiment, advisor_question, curve_profile, result_source, model_id, prompt_version, created_at, is_synthetic)
         SELECT id, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'v2-haiku', ?11, 0
         FROM v2_quiz_attempts WHERE id = ?1 AND answers_json = ?12 AND is_synthetic = 0`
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
        ts,
        attempt.answers_json
      ),
    db
      .prepare(
        `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
         SELECT visitor_id, person_id, id, 'result_viewed', ?2, ?3, 0
         FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0 AND changes() = 1`
      )
      .bind(
        attempt.id,
        JSON.stringify({ result_source: brief.result_source, model_id: brief.model_id, curve_profile: brief.curve_profile }),
        ts
      ),
    readBrief.bind(attempt.id, attempt.answers_json),
  ]);

  const storedBrief = readSavedBrief(stored);
  if (!storedBrief) throw new HttpError(409, "Quiz answers changed concurrently; please retry.", "conflict");
  const { created_at } = stored?.results?.[0] as SavedBriefRow;
  if (insert?.meta.changes === 1) invalidateRealReportCache();
  return { attempt_id: attempt.id, branch_key, cached: insert?.meta.changes !== 1, answers, brief: storedBrief, created_at };
}

interface ExistingOfferRow {
  id: string;
  person_id: string;
  code: string;
  discount_cents: number;
  list_price_cents: number;
  arm: string;
  policy_version: string;
  propensity_score: number;
  unsubscribe_token: string;
  first_attempt_id: string;
}

export async function claimOffer(
  db: D1Database,
  env: IntegrationSecrets,
  publicOrigin: string,
  req: { attempt_id: string; email: string; reminder_opt_in?: boolean }
) {
  const { email_normalized: emailNorm } = wrapWasm<{ email_normalized: string }>("canonical_email", {
    email: req.email || "",
  });
  const reminderOptIn = Boolean(req.reminder_opt_in);
  const ts = nowMs();
  const origin = publicOrigin.trim().replace(/\/+$/, "");

  const [attRes, byEmailRes, byAttemptRes, briefRes, policyRes] = await db.batch([
    db
      .prepare("SELECT id, visitor_id, person_id, answers_json, branch_key FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0")
      .bind(req.attempt_id),
    db
      .prepare(
        `SELECT id, person_id, code, discount_cents, list_price_cents, arm, policy_version,
                propensity_score, unsubscribe_token, first_attempt_id
         FROM v2_offers WHERE email_normalized = ?1 AND is_synthetic = 0`
      )
      .bind(emailNorm),
    db.prepare(OTHER_CLAIM).bind(req.attempt_id, emailNorm),
    db.prepare(SAVED_BRIEF_SELECT).bind(req.attempt_id),
    db.prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'real_policy'"),
  ]);

  const attempt = attRes?.results?.[0] as
    | { id: string; visitor_id: string; person_id: string | null; answers_json: string; branch_key: string | null }
    | undefined;
  if (!attempt) throw new HttpError(404, "Quiz attempt not found.", "not_found");

  const alreadyClaimed = () => new HttpError(409, "A code has already been issued for this quiz attempt.", "attempt_already_claimed");
  if (byAttemptRes?.results.length) throw alreadyClaimed();

  const saveClaim = async (statements: D1PreparedStatement[]) => {
    try {
      const res = await db.batch([db.prepare(CLAIM_GUARD).bind(attempt.id, emailNorm, attempt.answers_json), ...statements]);
      invalidateRealReportCache();
      return res;
    } catch (err) {
      if (!/malformed JSON/i.test(String(err))) throw err;
      if (await db.prepare(OTHER_CLAIM).bind(attempt.id, emailNorm).first()) throw alreadyClaimed();
      throw new HttpError(409, "Quiz answers changed concurrently; please retry.", "conflict");
    }
  };

  const recordWelcome = async (jobId: string, personId: string, attempts: number, result: EmailSendResult) => {
    const eventType = result.status === "sent" ? "email_sent" : result.status === "failed" ? "email_failed" : "email_preview";
    for (let writeTry = 0; writeTry < 2; writeTry++) {
      const sentAt = nowMs();
      try {
        await db.batch([
          db
            .prepare(
              `UPDATE v2_email_jobs
               SET status = ?1, provider_message_id = ?2, last_error = ?3, sent_at = ?4
               WHERE id = ?5 AND is_synthetic = 0 AND status = 'queued' AND attempts = ?6`
            )
            .bind(result.status, result.provider_message_id, result.error, result.status === "sent" ? sentAt : null, jobId, attempts),
          db
            .prepare(
              `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0 WHERE changes() = 1`
            )
            .bind(
              attempt.visitor_id,
              personId,
              attempt.id,
              eventType,
              JSON.stringify({ job_type: "welcome_code", status: result.status, provider_message_id: result.provider_message_id, error: result.error }),
              sentAt
            ),
        ]);
        invalidateRealReportCache();
        return;
      } catch (err) {
        if (writeTry === 1) {
          console.error(
            JSON.stringify({
              event: "record_welcome_failed",
              job_id: jobId,
              error_type: err instanceof Error ? err.name : "Error",
            })
          );
        }
      }
    }
  };

  const buildExistingReturn = async (existing: ExistingOfferRow) => {
    const isGenuineRetake = attempt.id !== existing.first_attempt_id;
    const writeStmts: D1PreparedStatement[] = [
      db
        .prepare("UPDATE v2_quiz_attempts SET person_id = ?1 WHERE (id = ?2 OR visitor_id = ?3) AND person_id IS NULL AND is_synthetic = 0")
        .bind(existing.person_id, attempt.id, attempt.visitor_id),
      db
        .prepare("UPDATE v2_events SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL AND is_synthetic = 0")
        .bind(existing.person_id, attempt.visitor_id),
    ];
    if (isGenuineRetake) {
      writeStmts.push(
        db
          .prepare(
            `UPDATE v2_offers SET retake_count = retake_count + 1
             WHERE id = ?1 AND is_synthetic = 0 AND NOT EXISTS (
               SELECT 1 FROM v2_events WHERE person_id = ?2 AND attempt_id = ?3
                 AND event_type = 'retake_detected' AND is_synthetic = 0
             )`
          )
          .bind(existing.id, existing.person_id, attempt.id),
        db
          .prepare(
            `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
             SELECT ?1, person_id, ?2, 'retake_detected',
                    json_object('code', code, 'discount_cents', discount_cents, 'arm', arm, 'retake_count', retake_count), ?3, 0
             FROM v2_offers WHERE id = ?4 AND is_synthetic = 0 AND changes() = 1`
          )
          .bind(attempt.visitor_id, attempt.id, ts, existing.id)
      );
    }

    // Consent only ever narrows here: a later claim without the reminder opt-in withdraws
    // the earlier one, and a later opt-in never overrides the first answer.
    if (!reminderOptIn) {
      writeStmts.push(
        db.prepare("UPDATE v2_people SET reminder_opt_in = 0 WHERE id = ?1 AND is_synthetic = 0 AND reminder_opt_in = 1").bind(existing.person_id),
        db
          .prepare("UPDATE v2_email_jobs SET status = 'suppressed' WHERE person_id = ?1 AND is_synthetic = 0 AND job_type = 'reminder_48h' AND status = 'queued'")
          .bind(existing.person_id)
      );
    }

    const rest = await saveClaim([
      ...writeStmts,
      db
        .prepare(
          `SELECT p.reminder_opt_in, p.unsubscribed_at, o.retake_count
           FROM v2_people p JOIN v2_offers o ON o.person_id = p.id
           WHERE o.id = ?1 AND o.is_synthetic = 0 AND p.is_synthetic = 0`
        )
        .bind(existing.id),
      db.prepare("SELECT id FROM v2_orders WHERE is_synthetic = 0 AND offer_id = ?1").bind(existing.id),
      db
        .prepare("SELECT status FROM v2_email_jobs WHERE is_synthetic = 0 AND offer_id = ?1 AND job_type = 'welcome_code' ORDER BY created_at DESC LIMIT 1")
        .bind(existing.id),
      db.prepare(SAVED_BRIEF_SELECT).bind(existing.first_attempt_id),
    ]);
    const tail = rest.slice(-4);
    const person = tail[0]?.results?.[0] as { reminder_opt_in: number; unsubscribed_at: number | null; retake_count: number };
    const redeemedRow = tail[1]?.results?.[0] as { id: string } | undefined;
    const lastJob = tail[2]?.results?.[0] as { status: string } | undefined;

    const finalPrice = Math.max(0, existing.list_price_cents - existing.discount_cents);
    const outbound = {
      to: emailNorm,
      code: existing.code,
      list_price_cents: existing.list_price_cents,
      discount_cents: existing.discount_cents,
      final_price_cents: finalPrice,
      unsubscribe_token: existing.unsubscribe_token,
      ...briefEmailFields(tail[3]),
      is_reminder: false,
    };

    let emailStatus = lastJob?.status || "preview";
    if (isEmailLive(env) && (emailStatus === "failed" || emailStatus === "queued")) {
      const job = await db
        .prepare(
          `UPDATE v2_email_jobs SET status = 'queued', attempts = attempts + 1, created_at = ?3
           WHERE is_synthetic = 0 AND offer_id = ?1 AND job_type = 'welcome_code' AND attempts < 3
             AND (status = 'failed' OR (status = 'queued' AND created_at <= ?2))
             AND EXISTS (SELECT 1 FROM v2_people WHERE id = ?4 AND is_synthetic = 0 AND unsubscribed_at IS NULL)
             AND NOT EXISTS (SELECT 1 FROM v2_orders WHERE is_synthetic = 0 AND offer_id = ?1)
           RETURNING id, idempotency_key, attempts`
        )
        .bind(existing.id, ts - 30_000, ts, existing.person_id)
        .first<{ id: string; idempotency_key: string; attempts: number }>();
      if (job) {
        const retry = await sendOfferEmail(env, origin, outbound, job.idempotency_key);
        emailStatus = retry.status;
        await recordWelcome(job.id, existing.person_id, job.attempts, retry);
      }
    }

    const redactRetakeSecrets = isGenuineRetake;
    return {
      offer_id: existing.id,
      code: existing.code,
      list_price_cents: existing.list_price_cents,
      discount_cents: existing.discount_cents,
      final_price_cents: finalPrice,
      arm: existing.arm,
      policy_version: existing.policy_version,
      propensity_score: existing.propensity_score,
      is_retake_return: isGenuineRetake,
      redeemed: Boolean(redeemedRow),
      email_status: emailStatus,
      email: emailNorm,
      checkout_url: `${origin}/checkout?code=${encodeURIComponent(existing.code)}`,
      email_preview_subject: emailSubject(outbound),
      ...(redactRetakeSecrets
        ? {}
        : {
            retake_count: person.retake_count,
            reminder_opt_in: Boolean(person.reminder_opt_in && person.unsubscribed_at === null),
            unsubscribe_token: existing.unsubscribe_token,
            email_preview_html: renderEmailPreviewHtml(outbound, origin),
            email_preview_text: renderEmailPlainText(outbound, origin),
          }),
    };
  };

  const existingOffer = byEmailRes?.results?.[0] as ExistingOfferRow | undefined;
  const isSameAttemptDoubleSubmit = existingOffer?.first_attempt_id === attempt.id;

  const answers = parseAnswersMap(attempt.answers_json);
  if (!isSameAttemptDoubleSubmit && Object.keys(answers).length < TOTAL_QUIZ_STEPS) {
    throw new HttpError(400, "Complete all 7 quiz questions before claiming your code.", "quiz_incomplete");
  }

  if (existingOffer) return buildExistingReturn(existingOffer);

  let policy: unknown;
  const polRow = policyRes?.results?.[0] as { value_json?: string } | undefined;
  if (polRow?.value_json) {
    try {
      policy = JSON.parse(polRow.value_json);
    } catch {
      policy = wrapWasm("policy_prior", { version: PRIOR_POLICY_VERSION });
    }
  } else {
    policy = wrapWasm("policy_prior", { version: PRIOR_POLICY_VERSION });
  }
  const decision = wrapWasm<{
    arm: string;
    discount_cents: number;
    propensity_score: number;
    policy_version: string;
    is_exploration: boolean;
  }>("assign_discount", { policy, answers, ...randomSeedPair() });
  let code = "";
  let offerId = "";
  let unsubToken = "";
  let jobId = "";
  let idemKey = "";
  let personId = "";

  for (let attemptIdx = 0; attemptIdx < 3; attemptIdx++) {
    code = wrapWasm<{ code: string }>("generate_code", randomSeedPair()).code;
    personId = `per_${randomHex(16)}`;
    offerId = `off_${randomHex(16)}`;
    unsubToken = `unsub_${randomHex(16)}`;
    jobId = `emj_${randomHex(16)}`;
    idemKey = `welcome:${offerId}`;

    try {
      await saveClaim([
        db
          .prepare(
            `INSERT INTO v2_people
             (id, email_normalized, first_visitor_id, created_at, reminder_opt_in, unsubscribed_at, is_synthetic)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, 0)`
          )
          .bind(personId, emailNorm, attempt.visitor_id, ts, reminderOptIn ? 1 : 0),
        db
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
          ),
        db
          .prepare("UPDATE v2_quiz_attempts SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL AND is_synthetic = 0")
          .bind(personId, attempt.visitor_id),
        db
          .prepare("UPDATE v2_events SET person_id = ?1 WHERE visitor_id = ?2 AND person_id IS NULL AND is_synthetic = 0")
          .bind(personId, attempt.visitor_id),
        eventStmt(db, attempt.visitor_id, personId, attempt.id, "email_submitted", { reminder_opt_in: reminderOptIn }, ts),
        eventStmt(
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
        ),
        db
          .prepare(
            `INSERT OR IGNORE INTO v2_email_jobs
             (id, idempotency_key, offer_id, person_id, job_type, status, attempts, created_at, is_synthetic)
             VALUES (?1, ?2, ?3, ?4, 'welcome_code', 'queued', 1, ?5, 0)`
          )
          .bind(jobId, idemKey, offerId, personId, ts),
      ]);
      break;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const raced = await db
          .prepare(
            `SELECT id, person_id, code, discount_cents, list_price_cents, arm, policy_version,
                    propensity_score, unsubscribe_token, first_attempt_id
             FROM v2_offers WHERE email_normalized = ?1 AND is_synthetic = 0`
          )
          .bind(emailNorm)
          .first<ExistingOfferRow>();
        if (raced) return buildExistingReturn(raced);

        if (await db.prepare(OTHER_CLAIM).bind(attempt.id, emailNorm).first()) throw alreadyClaimed();

        if (attemptIdx === 2) throw err;
        continue;
      }
      throw err;
    }
  }

  const finalPrice = Math.max(0, TEST_PRICE_CENTS - decision.discount_cents);
  const sendRes = await sendOfferEmail(
    env,
    origin,
    {
      to: emailNorm,
      code,
      list_price_cents: TEST_PRICE_CENTS,
      discount_cents: decision.discount_cents,
      final_price_cents: finalPrice,
      unsubscribe_token: unsubToken,
      ...briefEmailFields(briefRes),
      is_reminder: false,
    },
    idemKey
  );

  await recordWelcome(jobId, personId, 1, sendRes);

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
    email_preview_subject: sendRes.subject,
    email_preview_html: sendRes.preview_html,
    email_preview_text: sendRes.preview_text,
  };
}

/** `resume` only reads the offer back (a resume link); it is not a code applied at checkout, so nothing is logged. */
export async function applyCode(db: D1Database, attemptId: string, rawCode: string, resume = false) {
  const code = rawCode.trim().toUpperCase();
  if (!code) {
    return {
      valid: false,
      redeemed: false,
      code,
      offer_id: null,
      attempt_id: null,
      list_price_cents: TEST_PRICE_CENTS,
      discount_cents: 0,
      final_price_cents: TEST_PRICE_CENTS,
      message: "Enter your discount code to apply it.",
    };
  }

  const offer = await db
    .prepare(
      `SELECT o.id, o.first_visitor_id, o.first_attempt_id, o.person_id, o.code, o.list_price_cents, o.discount_cents,
              EXISTS(SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id AND ord.is_synthetic = 0) AS redeemed
       FROM v2_offers o WHERE o.code = ?1 AND o.is_synthetic = 0`
    )
    .bind(code)
    .first<{
      id: string;
      first_visitor_id: string;
      first_attempt_id: string;
      person_id: string;
      code: string;
      list_price_cents: number;
      discount_cents: number;
      redeemed: number;
    }>();

  if (!offer) {
    return {
      valid: false,
      redeemed: false,
      code,
      offer_id: null,
      attempt_id: null,
      list_price_cents: TEST_PRICE_CENTS,
      discount_cents: 0,
      final_price_cents: TEST_PRICE_CENTS,
      message: "Discount code not found.",
    };
  }

  if (offer.redeemed === 1) {
    return {
      valid: false,
      redeemed: true,
      code: offer.code,
      offer_id: offer.id,
      attempt_id: offer.first_attempt_id ?? null,
      list_price_cents: offer.list_price_cents,
      discount_cents: 0,
      final_price_cents: offer.list_price_cents,
      message: "This discount code has already been redeemed.",
    };
  }

  const finalPrice = Math.max(0, offer.list_price_cents - offer.discount_cents);
  if (!resume) {
    const validAttempt = await resolveValidAttemptId(db, attemptId, offer.first_attempt_id);
    await eventStmt(
      db,
      offer.first_visitor_id,
      offer.person_id,
      validAttempt,
      "code_applied",
      { offer_id: offer.id, code: offer.code, discount_cents: offer.discount_cents, final_price_cents: finalPrice },
      nowMs()
    ).run();
    invalidateRealReportCache();
  }

  return {
    valid: true,
    redeemed: false,
    code: offer.code,
    offer_id: offer.id,
    attempt_id: offer.first_attempt_id ?? null,
    list_price_cents: offer.list_price_cents,
    discount_cents: offer.discount_cents,
    final_price_cents: finalPrice,
    message: "Discount applied. Valid for one checkout.",
  };
}

export async function completeCheckout(
  db: D1Database,
  req: { attempt_id?: string | null; code: string; test_card_last4?: string | null; card_number?: string }
) {
  const code = (req.code || "").trim().toUpperCase();
  const offer = await db
    .prepare(
      `SELECT o.id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id,
              o.code, o.list_price_cents, o.discount_cents,
              v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id,
              EXISTS(SELECT 1 FROM v2_orders ord WHERE ord.is_synthetic = 0 AND (ord.offer_id = o.id OR ord.email_normalized = o.email_normalized)) AS already_redeemed
       FROM v2_offers o
       JOIN v2_visitors v ON v.id = o.first_visitor_id AND v.is_synthetic = 0
       WHERE o.code = ?1 AND o.is_synthetic = 0`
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
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      utm_content: string;
      ad_id: string;
      already_redeemed: number;
    }>();
  if (!offer) throw new HttpError(404, "Discount code not found.", "not_found");
  if (offer.already_redeemed === 1) throw new HttpError(409, "This discount code has already been redeemed.", "conflict");

  const attemptId = await resolveValidAttemptId(db, req.attempt_id, offer.first_attempt_id);
  const netCents = Math.max(0, offer.list_price_cents - offer.discount_cents);
  const charge = processTestPayment(req.test_card_last4 ?? req.card_number ?? "4242");
  const ts = nowMs();

  if (!charge.approved) {
    await eventStmt(
      db,
      offer.first_visitor_id,
      offer.person_id,
      attemptId,
      "checkout_declined",
      { offer_id: offer.id, code: offer.code, reason: charge.decline_reason },
      ts
    ).run();
    invalidateRealReportCache();
    return {
      ok: false,
      status: "declined",
      order_id: null,
      offer_id: offer.id,
      code: offer.code,
      email: offer.email_normalized,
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
    await db.batch([
      db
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
          attemptId,
          offer.first_visitor_id,
          offer.list_price_cents,
          offer.discount_cents,
          netCents,
          ESTIMATED_COGS_CENTS,
          charge.payment_mode,
          charge.payment_ref || "",
          ts
        ),
      eventStmt(
        db,
        offer.first_visitor_id,
        offer.person_id,
        attemptId,
        "purchase_completed",
        {
          order_id: orderId,
          offer_id: offer.id,
          code: offer.code,
          gross_cents: offer.list_price_cents,
          discount_cents: offer.discount_cents,
          net_cents: netCents,
          cogs_cents: ESTIMATED_COGS_CENTS,
          payment_mode: charge.payment_mode,
        },
        ts
      ),
    ]);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new HttpError(409, "This discount code has already been redeemed.", "conflict");
    }
    throw err;
  }
  invalidateRealReportCache();

  return {
    ok: true,
    status: "succeeded",
    order_id: orderId,
    offer_id: offer.id,
    code: offer.code,
    email: offer.email_normalized,
    gross_cents: offer.list_price_cents,
    discount_cents: offer.discount_cents,
    net_cents: netCents,
    payment_mode: charge.payment_mode,
    payment_ref: charge.payment_ref,
    redeemed: true,
    code_still_valid: false,
    decline_reason: null,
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

export async function prepareStripeCheckoutOffer(db: D1Database, rawCode: string, rawAttemptId?: string | null) {
  const code = rawCode.trim().toUpperCase();
  const offer = await db
    .prepare(
      `SELECT o.id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id, o.code, o.list_price_cents, o.discount_cents,
              EXISTS(SELECT 1 FROM v2_orders ord WHERE ord.is_synthetic = 0 AND (ord.offer_id = o.id OR ord.email_normalized = o.email_normalized)) AS already_redeemed
       FROM v2_offers o WHERE o.code = ?1 AND o.is_synthetic = 0`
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
      already_redeemed: number;
    }>();
  if (!offer) throw new HttpError(404, "Discount code not found.", "not_found");
  if (offer.already_redeemed === 1) throw new HttpError(409, "This discount code has already been redeemed.", "conflict");

  const attemptId = await resolveValidAttemptId(db, rawAttemptId, offer.first_attempt_id);
  const netCents = Math.max(0, offer.list_price_cents - offer.discount_cents);
  await eventStmt(
    db,
    offer.first_visitor_id,
    offer.person_id,
    attemptId,
    "checkout_started",
    { offer_id: offer.id, code: offer.code, net_cents: netCents, mode: "stripe-test" },
    nowMs()
  ).run();
  invalidateRealReportCache();

  return { ...offer, attempt_id: attemptId, net_cents: netCents };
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
    invalidateRealReportCache();
  } catch {
    // Table optional in standalone local DBs.
  }
}

export async function recordStripeTestOrder(
  db: D1Database,
  params: {
    offerId: string;
    attemptId?: string | null;
    stripeSessionId: string;
    amountTotalCents?: number | null;
    currency?: string | null;
  }
) {
  const offer = await db
    .prepare(
      `SELECT o.id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id,
              o.code, o.list_price_cents, o.discount_cents,
              v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id
       FROM v2_offers o
       JOIN v2_visitors v ON v.id = o.first_visitor_id AND v.is_synthetic = 0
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
  if (!offer) throw new HttpError(404, "Offer not found for Stripe session.", "not_found");

  const expectedNet = Math.max(0, offer.list_price_cents - offer.discount_cents);
  if (typeof params.currency !== "string" || params.currency.toLowerCase() !== "usd") {
    throw new HttpError(400, "Stripe session currency mismatch (expected usd).", "currency_mismatch");
  }
  if (
    typeof params.amountTotalCents !== "number" ||
    !Number.isInteger(params.amountTotalCents) ||
    params.amountTotalCents !== expectedNet
  ) {
    throw new HttpError(400, "Stripe session amount does not match offer total.", "amount_mismatch");
  }

  const formatReceipt = (
    ord: { id: string; gross_cents: number; discount_cents: number; net_cents: number; payment_mode: string; payment_ref: string; purchased_at: number },
    created: boolean
  ) => ({
    created,
    order_id: ord.id,
    gross_cents: ord.gross_cents,
    discount_cents: ord.discount_cents,
    net_cents: ord.net_cents,
    code: offer.code,
    email: offer.email_normalized,
    payment_mode: ord.payment_mode,
    payment_ref: ord.payment_ref,
    purchased_at: ord.purchased_at,
    attribution: {
      utm_source: offer.utm_source,
      utm_medium: offer.utm_medium,
      utm_campaign: offer.utm_campaign,
      utm_content: offer.utm_content,
      ad_id: offer.ad_id,
    },
  });

  const existing = await db
    .prepare(
      `SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
       FROM v2_orders WHERE is_synthetic = 0 AND (offer_id = ?1 OR email_normalized = ?2)`
    )
    .bind(offer.id, offer.email_normalized)
    .first<{ id: string; gross_cents: number; discount_cents: number; net_cents: number; payment_mode: string; payment_ref: string; purchased_at: number }>();
  if (existing) return formatReceipt(existing, false);

  const ts = nowMs();
  const orderId = `ord_${randomHex(16)}`;
  const attemptId = await resolveValidAttemptId(db, params.attemptId, offer.first_attempt_id);

  try {
    await db.batch([
      db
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
          expectedNet,
          ESTIMATED_COGS_CENTS,
          params.stripeSessionId,
          ts
        ),
      eventStmt(
        db,
        offer.first_visitor_id,
        offer.person_id,
        attemptId,
        "purchase_completed",
        {
          order_id: orderId,
          offer_id: offer.id,
          code: offer.code,
          gross_cents: offer.list_price_cents,
          discount_cents: offer.discount_cents,
          net_cents: expectedNet,
          cogs_cents: ESTIMATED_COGS_CENTS,
          payment_mode: "stripe_test",
          stripe_session_id: params.stripeSessionId,
        },
        ts
      ),
    ]);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const raced = await db
        .prepare(
          `SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
           FROM v2_orders WHERE is_synthetic = 0 AND (offer_id = ?1 OR email_normalized = ?2)`
        )
        .bind(offer.id, offer.email_normalized)
        .first<{ id: string; gross_cents: number; discount_cents: number; net_cents: number; payment_mode: string; payment_ref: string; purchased_at: number }>();
      if (raced) return formatReceipt(raced, false);
    }
    throw err;
  }
  invalidateRealReportCache();

  return formatReceipt(
    {
      id: orderId,
      gross_cents: offer.list_price_cents,
      discount_cents: offer.discount_cents,
      net_cents: expectedNet,
      payment_mode: "stripe_test",
      payment_ref: params.stripeSessionId,
      purchased_at: ts,
    },
    true
  );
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
       WHERE ord.payment_ref = ?1 AND ord.is_synthetic = 0 AND o.is_synthetic = 0 AND v.is_synthetic = 0`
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

export async function unsubscribeByToken(db: D1Database, token: string, mode: "check" | "apply") {
  const clean = token.trim();
  const ts = nowMs();

  const row = await db
    .prepare(
      `SELECT o.id AS offer_id, o.person_id, o.first_visitor_id, o.first_attempt_id, p.email_normalized, p.unsubscribed_at
       FROM v2_offers o
       JOIN v2_people p ON p.id = o.person_id
       WHERE o.unsubscribe_token = ?1 AND o.is_synthetic = 0 AND p.is_synthetic = 0`
    )
    .bind(clean)
    .first<{
      offer_id: string;
      person_id: string;
      first_visitor_id: string;
      first_attempt_id: string;
      email_normalized: string;
      unsubscribed_at: number | null;
    }>();

  if (row) {
    if (mode === "check") {
      return {
        ok: true,
        unsubscribed: row.unsubscribed_at !== null,
        already_unsubscribed: row.unsubscribed_at !== null,
        unsubscribed_at: row.unsubscribed_at,
        email: row.email_normalized,
      };
    }
    if (row.unsubscribed_at !== null) {
      return {
        ok: true,
        unsubscribed: true,
        already_unsubscribed: true,
        unsubscribed_at: row.unsubscribed_at,
        email: row.email_normalized,
        message: "You were already unsubscribed from Orient Sleep reminders.",
      };
    }
    await db.batch([
      db
        .prepare("UPDATE v2_people SET unsubscribed_at = ?1, reminder_opt_in = 0 WHERE id = ?2 AND is_synthetic = 0 AND unsubscribed_at IS NULL")
        .bind(ts, row.person_id),
      db
        .prepare("UPDATE v2_email_jobs SET status = 'suppressed' WHERE person_id = ?1 AND is_synthetic = 0 AND job_type = 'reminder_48h' AND status = 'queued'")
        .bind(row.person_id),
      eventStmt(db, row.first_visitor_id, row.person_id, row.first_attempt_id, "unsubscribed", { offer_id: row.offer_id }, ts),
    ]);
    invalidateRealReportCache();
    return {
      ok: true,
      unsubscribed: true,
      already_unsubscribed: false,
      unsubscribed_at: ts,
      email: row.email_normalized,
      message: "You have been unsubscribed from Orient Sleep reminders.",
    };
  }

  // Compatibility fallback for legacy Codex unsubscribe links.
  try {
    const legacy = await db
      .prepare("SELECT email, stopped FROM offers WHERE unsubscribe = ?1")
      .bind(clean)
      .first<{ email: string; stopped: number | null }>();
    if (legacy) {
      if (mode === "check") {
        return { ok: true, unsubscribed: legacy.stopped !== null, already_unsubscribed: legacy.stopped !== null, unsubscribed_at: legacy.stopped };
      }
      if (legacy.stopped == null) {
        await db.prepare("UPDATE offers SET stopped = ?1 WHERE email = ?2 AND stopped IS NULL").bind(ts, legacy.email).run();
        return { ok: true, unsubscribed: true, already_unsubscribed: false, unsubscribed_at: ts, message: "You have been unsubscribed from Orient Sleep reminders." };
      }
      return { ok: true, unsubscribed: true, already_unsubscribed: true, unsubscribed_at: legacy.stopped, message: "You were already unsubscribed from Orient Sleep reminders." };
    }
  } catch {
    // Legacy table absent in standalone local DBs.
  }

  throw new HttpError(404, "Invalid unsubscribe link.", "not_found");
}

export async function handleResendWebhook(db: D1Database, eventType: string, providerMessageId: string, svixId: string) {
  const ts = nowMs();
  if (!providerMessageId) return { matched: false, job_id: null, event_type: eventType, recorded_event: null };

  const job = await db
    .prepare(
      `SELECT j.id, j.person_id, o.id AS offer_id, o.first_visitor_id, o.first_attempt_id
       FROM v2_email_jobs j
       JOIN v2_offers o ON o.id = j.offer_id
       WHERE j.provider_message_id = ?1 AND j.is_synthetic = 0 AND o.is_synthetic = 0`
    )
    .bind(providerMessageId)
    .first<{ id: string; person_id: string; offer_id: string; first_visitor_id: string; first_attempt_id: string }>();
  if (!job) return { matched: false, job_id: null, event_type: eventType, recorded_event: null };

  const stmts: D1PreparedStatement[] = [];
  let recorded: string | null = null;
  switch (eventType) {
    case "email.delivered":
      stmts.push(db.prepare("UPDATE v2_email_jobs SET delivered_at = COALESCE(delivered_at, ?1) WHERE id = ?2 AND is_synthetic = 0").bind(ts, job.id));
      recorded = "email_delivered";
      break;
    case "email.opened":
      stmts.push(db.prepare("UPDATE v2_email_jobs SET opened_at = COALESCE(opened_at, ?1) WHERE id = ?2 AND is_synthetic = 0").bind(ts, job.id));
      recorded = "email_opened";
      break;
    case "email.clicked":
      stmts.push(db.prepare("UPDATE v2_email_jobs SET clicked_at = COALESCE(clicked_at, ?1) WHERE id = ?2 AND is_synthetic = 0").bind(ts, job.id));
      recorded = "email_clicked";
      break;
    case "email.bounced":
    case "email.complained":
      recorded = eventType === "email.complained" ? "email_complained" : "email_bounced";
      stmts.push(
        db.prepare("UPDATE v2_email_jobs SET status = 'failed', last_error = ?1 WHERE id = ?2 AND is_synthetic = 0").bind(eventType, job.id),
        db.prepare("UPDATE v2_people SET reminder_opt_in = 0, unsubscribed_at = COALESCE(unsubscribed_at, ?1) WHERE id = ?2 AND is_synthetic = 0").bind(ts, job.person_id),
        db.prepare("UPDATE v2_email_jobs SET status = 'suppressed' WHERE person_id = ?1 AND is_synthetic = 0 AND job_type = 'reminder_48h' AND status = 'queued'").bind(job.person_id)
      );
      break;
    default:
      break;
  }

  if (!recorded) return { matched: true, job_id: job.id, event_type: eventType, recorded_event: null };

  // Resend redelivers with the same svix-id, so each one is logged once.
  stmts.push(
    db
      .prepare(
        `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0
         WHERE NOT EXISTS (
           SELECT 1 FROM v2_events WHERE is_synthetic = 0 AND person_id = ?2 AND json_extract(detail_json, '$.svix_id') = ?7
         )`
      )
      .bind(
        job.first_visitor_id,
        job.person_id,
        job.first_attempt_id,
        recorded,
        JSON.stringify({ offer_id: job.offer_id, provider_message_id: providerMessageId, svix_id: svixId }),
        ts,
        svixId
      )
  );
  const inserted = (await db.batch(stmts)).at(-1)?.meta.changes === 1;
  invalidateRealReportCache();
  return { matched: true, job_id: job.id, event_type: eventType, recorded_event: inserted ? recorded : null };
}

/** Why a one-person reminder was not sent again, by the state of the reminder already on file. */
const SKIP_REASONS: Readonly<Record<string, string>> = {
  sent: "already_sent",
  preview: "already_previewed",
  failed: "too_many_failures",
  suppressed: "not_eligible",
};

export async function sendDueReminders(
  db: D1Database,
  env: IntegrationSecrets,
  publicOrigin: string,
  targetEmail: string | null
) {
  const ts = nowMs();
  const staleCutoff = ts - 300_000;
  const origin = publicOrigin.trim().replace(/\/+$/, "");

  const eligibleRes = targetEmail
    ? await db
        .prepare(
          `SELECT o.id AS offer_id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id,
                  o.code, o.list_price_cents, o.discount_cents, o.unsubscribe_token
           FROM v2_offers o
           JOIN v2_people p ON p.id = o.person_id
           WHERE o.is_synthetic = 0 AND o.email_normalized = ?1
             AND p.is_synthetic = 0 AND p.reminder_opt_in = 1 AND p.unsubscribed_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id AND ord.is_synthetic = 0)`
        )
        .bind(targetEmail.trim().toLowerCase())
        .all()
    : await db
        .prepare(
          `SELECT o.id AS offer_id, o.person_id, o.email_normalized, o.first_attempt_id, o.first_visitor_id,
                  o.code, o.list_price_cents, o.discount_cents, o.unsubscribe_token
           FROM v2_offers o
           JOIN v2_people p ON p.id = o.person_id
           WHERE o.is_synthetic = 0 AND p.is_synthetic = 0 AND p.reminder_opt_in = 1 AND p.unsubscribed_at IS NULL
             AND o.issued_at <= ?1
             AND NOT EXISTS (SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id AND ord.is_synthetic = 0)
             AND NOT EXISTS (
               SELECT 1 FROM v2_email_jobs ej
               WHERE ej.offer_id = o.id AND ej.is_synthetic = 0 AND ej.job_type = 'reminder_48h'
                 AND (
                   ej.status IN ('sent', 'preview', 'suppressed')
                   OR ej.attempts >= 3
                   OR (ej.status = 'queued' AND ej.created_at > ?2)
                 )
             )
           ORDER BY o.issued_at ASC
           LIMIT 25`
        )
        .bind(ts - FORTY_EIGHT_HOURS_MS, staleCutoff)
        .all();

  const eligible = eligibleRes.results as Array<{
    offer_id: string;
    person_id: string;
    email_normalized: string;
    first_attempt_id: string;
    first_visitor_id: string;
    code: string;
    list_price_cents: number;
    discount_cents: number;
    unsubscribe_token: string;
  }>;

  let sent = 0;
  let preview = 0;
  let failed = 0;
  let skipped = 0;
  const results: Array<{ status: string; reason?: string } & Record<string, unknown>> = [];
  const skip = (row: (typeof eligible)[number], reason: string) => {
    skipped++;
    results.push({ offer_id: row.offer_id, email: row.email_normalized, code: row.code, status: "skipped", reason });
  };

  try {
    for (const row of eligible) {
      try {
        const existing = await db
          .prepare(
            "SELECT id, status, attempts, created_at, idempotency_key FROM v2_email_jobs WHERE is_synthetic = 0 AND offer_id = ?1 AND job_type = 'reminder_48h' ORDER BY created_at DESC LIMIT 1"
          )
          .bind(row.offer_id)
          .first<{ id: string; status: string; attempts: number; created_at: number; idempotency_key: string }>();

        const isReclaimable =
          existing !== null &&
          existing.attempts < 3 &&
          (existing.status === "failed" ||
            (existing.status === "queued" && existing.created_at <= staleCutoff));
        if (existing && !isReclaimable) {
          skip(row, SKIP_REASONS[existing.status] ?? "in_progress");
          continue;
        }

        const jobId = existing?.id ?? `emj_${randomHex(16)}`;
        const idemKey = existing?.idempotency_key ?? `rem:${row.offer_id}`;
        let claimedAttempts = 1;
        if (!existing) {
          const insertRes = await db
            .prepare(
              `INSERT OR IGNORE INTO v2_email_jobs
               (id, idempotency_key, offer_id, person_id, job_type, status, attempts, created_at, is_synthetic)
               VALUES (?1, ?2, ?3, ?4, 'reminder_48h', 'queued', 1, ?5, 0)`
            )
            .bind(jobId, idemKey, row.offer_id, row.person_id, ts)
            .run();
          if (insertRes.meta.changes !== 1) {
            skip(row, "in_progress");
            continue;
          }
        } else {
          const claimed = await db
            .prepare(
              `UPDATE v2_email_jobs
               SET status = 'queued', attempts = attempts + 1, created_at = ?3
               WHERE id = ?1 AND is_synthetic = 0
                 AND attempts < 3
                 AND (status = 'failed' OR (status = 'queued' AND created_at <= ?2))
               RETURNING attempts`
            )
            .bind(existing.id, staleCutoff, ts)
            .first<{ attempts: number }>();
          if (!claimed) {
            skip(row, "in_progress");
            continue;
          }
          claimedAttempts = claimed.attempts;
        }

        const stillEligible = await db
          .prepare(
            `SELECT 1 AS ok FROM v2_people p
             WHERE p.id = ?1 AND p.is_synthetic = 0 AND p.reminder_opt_in = 1 AND p.unsubscribed_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM v2_orders ord WHERE ord.offer_id = ?2 AND ord.is_synthetic = 0)`
          )
          .bind(row.person_id, row.offer_id)
          .first<{ ok: number }>();
        if (!stillEligible) {
          await db
            .prepare(
              "UPDATE v2_email_jobs SET status = 'suppressed' WHERE id = ?1 AND is_synthetic = 0 AND status = 'queued' AND attempts = ?2"
            )
            .bind(jobId, claimedAttempts)
            .run();
          skip(row, "not_eligible");
          continue;
        }

        const finalPrice = Math.max(0, row.list_price_cents - row.discount_cents);
        const sendRes = await sendOfferEmail(
          env,
          origin,
          {
            to: row.email_normalized,
            code: row.code,
            list_price_cents: row.list_price_cents,
            discount_cents: row.discount_cents,
            final_price_cents: finalPrice,
            unsubscribe_token: row.unsubscribe_token,
            brief_headline: "Your Orient Sleep Test Code Is Ready",
            is_reminder: true,
          },
          idemKey
        );

        const completedAt = nowMs();
        const remEvent =
          sendRes.status === "sent" ? "reminder_sent" : sendRes.status === "failed" ? "reminder_failed" : "reminder_preview";
        const [updateRes] = await db.batch([
          db
            .prepare(
              `UPDATE v2_email_jobs
               SET status = CASE WHEN status = 'suppressed' THEN 'suppressed' ELSE ?1 END,
                   provider_message_id = COALESCE(?2, provider_message_id),
                   last_error = CASE WHEN status = 'suppressed' THEN last_error ELSE ?3 END,
                   sent_at = COALESCE(sent_at, ?4)
               WHERE id = ?5 AND is_synthetic = 0 AND attempts = ?6
                 AND status IN ('queued', 'suppressed')`
            )
            .bind(
              sendRes.status,
              sendRes.provider_message_id,
              sendRes.error,
              sendRes.status === "sent" ? completedAt : null,
              jobId,
              claimedAttempts
            ),
          db
            .prepare(
              `INSERT INTO v2_events (visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at, is_synthetic)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, 0 WHERE changes() = 1`
            )
            .bind(
              row.first_visitor_id,
              row.person_id,
              row.first_attempt_id,
              remEvent,
              JSON.stringify({ job_id: jobId, offer_id: row.offer_id, status: sendRes.status, error: sendRes.error }),
              completedAt
            ),
        ]);

        if ((updateRes?.meta?.changes ?? 0) !== 1) {
          skip(row, "in_progress");
          continue;
        }

        if (sendRes.status === "sent") sent++;
        else if (sendRes.status === "preview") preview++;
        else failed++;

        results.push({
          offer_id: row.offer_id,
          email: row.email_normalized,
          code: row.code,
          status: sendRes.status,
          provider_message_id: sendRes.provider_message_id,
          error: sendRes.error,
        });
      } catch (rowErr) {
        console.error(
          JSON.stringify({
            event: "reminder_row_failed",
            offer_id: row.offer_id,
            error_type: rowErr instanceof Error ? rowErr.name : "Error",
          })
        );
        failed++;
        results.push({
          offer_id: row.offer_id,
          email: row.email_normalized,
          code: row.code,
          status: "failed",
          provider_message_id: null,
          error: "Internal reminder error",
        });
      }
    }
  } finally {
    if (sent + preview + failed > 0) invalidateRealReportCache();
  }
  const counts = { checked_eligible: eligible.length, sent, preview, failed, skipped_already_queued: skipped, results };
  if (!targetEmail) return counts;
  const { status, reason = null } = results[0] ?? { status: "skipped", reason: "not_eligible" };
  return { ...counts, status, reason };
}

async function getLiveTelemetry(db: D1Database) {
  const [jobsRes, polRes, gateRes] = await db.batch([
    db.prepare("SELECT status, COUNT(*) AS cnt FROM v2_email_jobs WHERE is_synthetic = 0 GROUP BY status"),
    db.prepare("SELECT value_json, updated_at FROM v2_runtime_state WHERE key = 'real_policy'"),
    db.prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'refit_gate'"),
  ]);
  const emailCounts: Record<string, number> = { sent: 0, preview: 0, failed: 0, queued: 0, suppressed: 0 };
  for (const r of (jobsRes?.results ?? []) as Array<{ status: string; cnt: number }>) {
    emailCounts[r.status] = Number(r.cnt ?? 0);
  }
  let policyVersion = PRIOR_POLICY_VERSION;
  let policyUpdatedAt: number | null = null;
  const polRow = polRes?.results?.[0] as { value_json: string; updated_at: number } | undefined;
  if (polRow) {
    policyUpdatedAt = polRow.updated_at;
    try {
      const p = JSON.parse(polRow.value_json) as { policy_version?: string };
      if (p.policy_version) policyVersion = p.policy_version;
    } catch {
      // ignore
    }
  }
  let refitGate: {
    srm_blocked: boolean;
    srm_reason: string;
    evaluated_at: number;
    sequential_srm_e_value?: number;
    sequential_srm_always_valid_p?: number;
    sequential_srm_alert?: boolean;
    pricing_mode?: string;
  } | null = null;
  const gateRow = gateRes?.results?.[0] as { value_json: string } | undefined;
  if (gateRow) {
    try {
      refitGate = JSON.parse(gateRow.value_json) as {
        srm_blocked: boolean;
        srm_reason: string;
        evaluated_at: number;
        sequential_srm_e_value?: number;
        sequential_srm_always_valid_p?: number;
        sequential_srm_alert?: boolean;
        pricing_mode?: string;
      };
    } catch {
      // ignore
    }
  }
  let webhookHealth: Array<{ outcome: string; count: number; observed_at: number }> = [];
  try {
    const wh = await db
      .prepare("SELECT outcome, count, observed_at FROM stripe_webhook_health ORDER BY observed_at DESC LIMIT 10")
      .all<{ outcome: string; count: number; observed_at: number }>();
    webhookHealth = wh.results;
  } catch {
    // Table absent in standalone local DBs.
  }
  return { email_counts: emailCounts, policy_version: policyVersion, policy_updated_at: policyUpdatedAt, refit_gate: refitGate, stripe_webhooks: webhookHealth };
}

/**
 * Reports count people. Once an email ties attempts `a` to one person, only the attempt behind their offer counts,
 * so retakes and restarts add no visits or completions. An attempt nobody has claimed still counts on its own.
 */
const ONE_ATTEMPT_PER_PERSON = `(a.person_id IS NULL OR EXISTS (
           SELECT 1 FROM v2_offers fo WHERE fo.first_attempt_id = a.id AND fo.is_synthetic = 0))`;

/**
 * Who attempt `a` belongs to: the person who claimed it, else the first person to claim from that browser,
 * else the browser itself. Two people sharing one browser stay two people.
 */
const ATTEMPT_IDENTITY = `COALESCE(a.person_id, (
           SELECT fp.id FROM v2_people fp WHERE fp.first_visitor_id = a.visitor_id AND fp.is_synthetic = 0
           ORDER BY fp.created_at, fp.id LIMIT 1), a.visitor_id)`;

const HOUR_MS = 60 * 60 * 1000;

/** Count one anonymous landing page view. Never fails the visitor: without the table it does nothing. */
export async function recordLandingView(db: D1Database, source: string | null): Promise<boolean> {
  const ts = nowMs();
  try {
    await db
      .prepare(
        `INSERT INTO v2_landing_views (hour_start, utm_source, views, first_seen_at)
         VALUES (?1, ?2, 1, ?3)
         ON CONFLICT(hour_start, utm_source) DO UPDATE SET views = views + 1,
           first_seen_at = MIN(first_seen_at, excluded.first_seen_at)`
      )
      .bind(Math.floor(ts / HOUR_MS) * HOUR_MS, source?.trim().toLowerCase() || "direct", ts)
      .run();
    invalidateRealReportCache();
    return true;
  } catch {
    return false;
  }
}

/** Real landing views per source, or null while nothing has been counted (or migration 0006 is missing). */
async function loadLandingViews(db: D1Database, now: number) {
  // Anonymous views cannot be paired with a quiz start. For channel losses
  // compare only whole hours that ended at least 30 minutes ago.
  const settledBefore = Math.floor((now - 30 * 60_000) / HOUR_MS) * HOUR_MS;
  try {
    const { results } = await db
      .prepare(
        `SELECT utm_source AS source, SUM(views) AS views, MIN(first_seen_at) AS since,
                SUM(CASE WHEN hour_start < ?1 THEN views ELSE 0 END) AS settled_views
         FROM v2_landing_views GROUP BY utm_source ORDER BY utm_source`
      )
      .bind(settledBefore)
      .all<{ source: string; views: number; since: number; settled_views: number }>();
    if (results.length === 0) return null;
    return {
      recorded_since: results.reduce((min, r) => Math.min(min, r.since), Infinity),
      settled_before: settledBefore,
      by_source: results.map(({ source, views, settled_views }) => ({ source, views, settled_views })),
    };
  } catch {
    return null;
  }
}


async function loadStripeWebhookHealth(
  db: D1Database
): Promise<Array<{ outcome: string; count: number; observed_at: number }>> {
  try {
    const wh = await db
      .prepare("SELECT outcome, count, observed_at FROM stripe_webhook_health ORDER BY observed_at DESC LIMIT 10")
      .all<{ outcome: string; count: number; observed_at: number }>();
    return wh.results;
  } catch {
    return [];
  }
}

function parseTelemetryFromBatch(
  jobsRes: D1Result | undefined,
  polRes: D1Result | undefined,
  gateRes: D1Result | undefined,
  webhookHealth: Array<{ outcome: string; count: number; observed_at: number }>
) {
  const emailCounts: Record<string, number> = { sent: 0, preview: 0, failed: 0, queued: 0, suppressed: 0 };
  for (const r of (jobsRes?.results ?? []) as Array<{ status: string; cnt: number }>) {
    emailCounts[r.status] = Number(r.cnt ?? 0);
  }
  let policyVersion = PRIOR_POLICY_VERSION;
  let policyUpdatedAt: number | null = null;
  const polRow = polRes?.results?.[0] as { value_json: string; updated_at: number } | undefined;
  if (polRow) {
    policyUpdatedAt = polRow.updated_at;
    try {
      const p = JSON.parse(polRow.value_json) as { policy_version?: string };
      if (p.policy_version) policyVersion = p.policy_version;
    } catch {
      // ignore
    }
  }
  let refitGate: {
    srm_blocked: boolean;
    srm_reason: string;
    evaluated_at: number;
    sequential_srm_e_value?: number;
    sequential_srm_always_valid_p?: number;
    sequential_srm_alert?: boolean;
    pricing_mode?: string;
  } | null = null;
  const gateRow = gateRes?.results?.[0] as { value_json: string } | undefined;
  if (gateRow) {
    try {
      refitGate = JSON.parse(gateRow.value_json) as {
        srm_blocked: boolean;
        srm_reason: string;
        evaluated_at: number;
        sequential_srm_e_value?: number;
        sequential_srm_always_valid_p?: number;
        sequential_srm_alert?: boolean;
        pricing_mode?: string;
      };
    } catch {
      // ignore
    }
  }
  return {
    email_counts: emailCounts,
    policy_version: policyVersion,
    policy_updated_at: policyUpdatedAt,
    refit_gate: refitGate,
    stripe_webhooks: webhookHealth,
  };
}

async function computeRealReportWatermark(db: D1Database, ts: number): Promise<string> {
  const [coreRow, landingMark, webhookMark] = await Promise.all([
    db
      .prepare(
        `SELECT
           (SELECT COALESCE(MAX(id), 0) || ':' || COUNT(*) FROM v2_events WHERE is_synthetic = 0) AS ev,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(issued_at), 0) || ':' || COALESCE(SUM(retake_count), 0) || ':' || COALESCE(SUM(CASE WHEN arm = 'random_holdout' THEN 1 ELSE 0 END), 0) || ':' || COALESCE(SUM(discount_cents), 0) FROM v2_offers WHERE is_synthetic = 0) AS off,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(purchased_at), 0) FROM v2_orders WHERE is_synthetic = 0) AS ord,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at), 0) FROM v2_runtime_state WHERE key IN ('real_policy', 'refit_gate')) AS rt,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(last_active_at), 0) FROM v2_quiz_attempts WHERE is_synthetic = 0) AS att,
           (SELECT COUNT(*) || ':' || COALESCE(SUM(CASE WHEN unsubscribed_at IS NOT NULL THEN 1 ELSE 0 END), 0) || ':' || COALESCE(SUM(reminder_opt_in), 0) FROM v2_people WHERE is_synthetic = 0) AS ppl,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(first_seen_at), 0) FROM v2_visitors WHERE is_synthetic = 0) AS vis,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) || ':' || COALESCE(MAX(answered_at), 0) FROM v2_question_exposures WHERE is_synthetic = 0) AS exp,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(created_at), 0) || ':' || COALESCE(MAX(sent_at), 0) || ':' || COALESCE(MAX(delivered_at), 0) || ':' || COALESCE(MAX(opened_at), 0) || ':' || COALESCE(MAX(clicked_at), 0) || ':' || COALESCE(SUM(CASE status WHEN 'sent' THEN 1 WHEN 'preview' THEN 3 WHEN 'failed' THEN 7 WHEN 'suppressed' THEN 13 ELSE 0 END), 0) FROM v2_email_jobs WHERE is_synthetic = 0) AS emj,
           (SELECT COUNT(*) || ':' || COALESCE(MAX(id), 0) FROM v2_policy_snapshots WHERE is_synthetic = 0) AS snap`
      )
      .first<Record<string, unknown>>(),
    db
      .prepare("SELECT COALESCE(SUM(views), 0) AS views FROM v2_landing_views")
      .first<{ views: number }>()
      .then((r) => String(r?.views ?? 0))
      .catch(() => "missing"),
    db
      .prepare("SELECT COALESCE(SUM(count), 0) AS total, COALESCE(MAX(observed_at), 0) AS max_ts FROM stripe_webhook_health")
      .first<{ total: number; max_ts: number }>()
      .then((r) => `${r?.total ?? 0}:${r?.max_ts ?? 0}`)
      .catch(() => "missing"),
  ]);

  const parts = Object.values(coreRow ?? {}).map((v) => String(v ?? ""));
  const utcDay = Math.floor(ts / DAY_MS);
  return `${utcDay}|${parts.join("|")}|L=${landingMark}|W=${webhookMark}`;
}

export async function buildRealReportEntry(db: D1Database): Promise<RealReportCacheEntry> {
  const ts = nowMs();
  const watermark = await computeRealReportWatermark(db, ts);
  if (
    realReportCache &&
    realReportCache.watermark === watermark &&
    ts - realReportCache.cachedAt < REAL_REPORT_CACHE_TTL_MS
  ) {
    return realReportCache;
  }

  const inflight = realReportInflight.get(watermark);
  if (inflight) return inflight;

  const promise = (async (): Promise<RealReportCacheEntry> => {
    const [
      [
        visitRes,
        expRes,
        offerRes,
        orderRes,
        eventRes,
        snapRes,
        attemptRes,
        jobsRes,
        polRes,
        gateRes,
        changesRes,
        checkoutsRes,
        repeatsRes,
      ],
      webhookHealth,
      landing,
    ] = await Promise.all([
      db.batch([
        db.prepare(
          `SELECT a.id AS attempt_id, ${ATTEMPT_IDENTITY} AS visitor_id, a.started_at,
                  v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id, v.referrer
           FROM v2_quiz_attempts a
           JOIN v2_visitors v ON v.id = a.visitor_id
           WHERE a.is_synthetic = 0 AND v.is_synthetic = 0 AND ${ONE_ATTEMPT_PER_PERSON}
           ORDER BY a.started_at ASC`
        ),
        // A branch change clears Q2 but keeps later answers for reuse. Until
        // the new Q2 is answered those rows cannot complete the current path.
        db.prepare(
          `SELECT e.attempt_id, e.step_index, e.question_key, e.branch_key, e.answer_index, e.shown_at,
                  CASE WHEN e.step_index = ${TOTAL_QUIZ_STEPS - 1} AND e.answered_at IS NOT NULL
                       THEN COALESCE(a.completed_at, e.answered_at) ELSE e.answered_at END AS answered_at,
                  e.latency_ms
           FROM v2_question_exposures e
           JOIN v2_quiz_attempts a ON a.id = e.attempt_id
           JOIN v2_visitors v ON v.id = a.visitor_id
           WHERE e.is_synthetic = 0 AND a.is_synthetic = 0 AND v.is_synthetic = 0
             AND e.state IN ('shown', 'answered') AND ${ONE_ATTEMPT_PER_PERSON}
             AND (e.step_index < 2 OR json_extract(a.answers_json, '$."1"') IS NOT NULL)`
        ),
        db.prepare(
          `SELECT o.id AS offer_id, o.first_attempt_id, o.person_id, o.email_normalized,
                  o.code, o.arm, o.discount_cents, o.list_price_cents, o.propensity_score,
                  o.policy_version, o.issued_at, o.retake_count,
                  p.reminder_opt_in, p.unsubscribed_at, a.answers_json,
                  (SELECT status FROM v2_email_jobs ej WHERE ej.offer_id = o.id AND ej.is_synthetic = 0 AND ej.job_type = 'reminder_48h' ORDER BY ej.created_at DESC LIMIT 1) AS rem_status
           FROM v2_offers o
           JOIN v2_people p ON p.id = o.person_id
           JOIN v2_quiz_attempts a ON a.id = o.first_attempt_id
           JOIN v2_visitors v ON v.id = a.visitor_id
           WHERE o.is_synthetic = 0 AND a.is_synthetic = 0 AND v.is_synthetic = 0 AND p.is_synthetic = 0
           ORDER BY o.issued_at ASC`
        ),
        db.prepare(
          `SELECT ord.id AS order_id, ord.offer_id, ord.person_id, o.first_attempt_id, o.code,
                  ord.gross_cents, ord.discount_cents, ord.net_cents, ord.cogs_cents, ord.purchased_at
           FROM v2_orders ord
           JOIN v2_offers o ON o.id = ord.offer_id
           WHERE ord.is_synthetic = 0 AND o.is_synthetic = 0
           ORDER BY ord.purchased_at ASC`
        ),
        db.prepare(
          `SELECT id, visitor_id, person_id, attempt_id, event_type, detail_json, occurred_at
           FROM v2_events
           WHERE is_synthetic = 0
           ORDER BY occurred_at DESC, id DESC
           LIMIT 25000`
        ),
        // The last update of each day since the first one (SQLite takes the other columns from the MAX row).
        db.prepare(
          `SELECT weights_json, MAX(created_at) AS created_at,
                  (created_at - (SELECT MIN(created_at) FROM v2_policy_snapshots WHERE is_synthetic = 0)) / ${DAY_MS} + 1 AS day_index
           FROM v2_policy_snapshots WHERE is_synthetic = 0
           GROUP BY day_index ORDER BY day_index ASC`
        ),
        // Every attempt that showed a question, before ONE_ATTEMPT_PER_PERSON leaves retakes out.
        db.prepare(
          `SELECT COUNT(DISTINCT attempt_id) AS n FROM v2_question_exposures
           WHERE is_synthetic = 0 AND step_index = 0 AND state IN ('shown', 'answered')`
        ),
        // Live telemetry (merged into this single roundtrip)
        db.prepare("SELECT status, COUNT(*) AS cnt FROM v2_email_jobs WHERE is_synthetic = 0 GROUP BY status"),
        db.prepare("SELECT value_json, updated_at FROM v2_runtime_state WHERE key = 'real_policy'"),
        db.prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'refit_gate'"),
        // Onboarding signals (merged into this single roundtrip)
        db.prepare(
          `WITH answered AS (
             SELECT id, attempt_id, occurred_at,
                    json_extract(detail_json, '$.question_key') AS question_key,
                    json_extract(detail_json, '$.answer_index') AS answer
             FROM v2_events
             WHERE is_synthetic = 0 AND event_type = 'question_answered' AND attempt_id IS NOT NULL
           ), ordered AS (
             SELECT *, LAG(answer) OVER (PARTITION BY attempt_id, question_key ORDER BY occurred_at, id) AS previous
             FROM answered WHERE question_key IS NOT NULL AND answer IS NOT NULL
           )
           SELECT attempt_id, question_key, previous AS from_answer, answer AS to_answer
           FROM ordered WHERE previous <> answer
           ORDER BY attempt_id, occurred_at, id`
        ),
        db.prepare(
          `SELECT o.id AS offer_id, MIN(e.occurred_at) AS started_at
           FROM v2_events e
           JOIN v2_offers o ON o.id = json_extract(e.detail_json, '$.offer_id')
           WHERE e.is_synthetic = 0 AND o.is_synthetic = 0 AND e.event_type = 'checkout_started'
             AND e.occurred_at >= o.issued_at
           GROUP BY o.id ORDER BY o.id`
        ),
        db.prepare(
          `SELECT a.id FROM v2_quiz_attempts a
           JOIN v2_visitors v ON v.id = a.visitor_id
           WHERE a.is_synthetic = 0 AND v.is_synthetic = 0
             AND (NOT ${ONE_ATTEMPT_PER_PERSON} OR a.id IN (
               SELECT attempt_id FROM v2_events
               WHERE is_synthetic = 0 AND event_type = 'retake_detected' AND attempt_id IS NOT NULL
             ))
             AND EXISTS (SELECT 1 FROM v2_question_exposures e WHERE e.attempt_id = a.id
                         AND e.step_index = 0 AND e.is_synthetic = 0 AND e.state IN ('shown', 'answered'))
           ORDER BY a.id`
        ),
      ]),
      loadStripeWebhookHealth(db),
      loadLandingViews(db, ts),
    ]);

    const telemetry = parseTelemetryFromBatch(jobsRes, polRes, gateRes, webhookHealth);
    const onboarding = {
      answer_changes: changesRes?.results ?? [],
      checkout_starts: checkoutsRes?.results ?? [],
      repeat_attempt_ids: ((repeatsRes?.results ?? []) as Array<{ id: string }>).map((r) => r.id),
      landing,
    };

    const attemptToVisitor = new Map<string, string>();
    const visits = (
      (visitRes?.results ?? []) as Array<{
        attempt_id: string;
        visitor_id: string;
        started_at: number;
        utm_source: string;
        utm_medium: string;
        utm_campaign: string;
        utm_content: string;
        ad_id: string;
        referrer: string;
      }>
    ).map((r) => {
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

    const exposures = (
      (expRes?.results ?? []) as Array<{
        attempt_id: string;
        step_index: number;
        question_key: string;
        branch_key: string;
        answer_index: number | null;
        shown_at: number | null;
        answered_at: number | null;
        latency_ms: number | null;
      }>
    ).map((r) => ({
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

    const offers = (
      (offerRes?.results ?? []) as Array<{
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
      }>
    ).map((r) => ({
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
      reminder_status:
        r.unsubscribed_at !== null
          ? "unsubscribed"
          : r.rem_status
            ? r.rem_status
            : r.reminder_opt_in === 1
              ? "opted_in"
              : "no_opt_in",
      is_retake_return: r.retake_count > 0,
    }));

    const orders = (
      (orderRes?.results ?? []) as Array<{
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
      }>
    ).map((r) => ({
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

    const attemptByPerson = new Map(offers.map((o) => [o.person_id, o.attempt_id]));
    const events = (
      (eventRes?.results ?? []) as Array<{
        id: number;
        visitor_id: string;
        person_id: string | null;
        attempt_id: string | null;
        event_type: string;
        detail_json: string;
        occurred_at: number;
      }>
    ).map((r) => {
      let offerId: string | null = null;
      try {
        const d = JSON.parse(r.detail_json) as { offer_id?: string };
        if (typeof d.offer_id === "string" && d.offer_id) offerId = d.offer_id;
      } catch {
        // ignore
      }
      return {
        event_id: String(r.id),
        person_id: r.person_id,
        visit_id: attemptByPerson.get(r.person_id ?? "") ?? r.attempt_id ?? nonEmptyOrNull(r.visitor_id),
        offer_id: offerId,
        event_type: r.event_type,
        occurred_at: r.occurred_at,
        is_synthetic: false,
      };
    }).reverse();

    const policyHistory: unknown[] = [];
    for (const s of (snapRes?.results ?? []) as Array<{ weights_json: string; day_index: number }>) {
      try {
        policyHistory.push({ ...(JSON.parse(s.weights_json) as object), day_index: s.day_index });
      } catch {
        // Ignore malformed historical snapshot rows.
      }
    }

    // The event read above is capped, so checkout starts come from the full history.
    const seenCheckoutOffers = new Set(
      events.filter((e) => e.event_type === "checkout_started" && e.offer_id).map((e) => e.offer_id)
    );
    for (const c of onboarding.checkout_starts as Array<{ offer_id: string; started_at: number }>) {
      if (!seenCheckoutOffers.has(c.offer_id)) {
        events.push({
          event_id: `checkout_${c.offer_id}`,
          person_id: null,
          visit_id: null,
          offer_id: c.offer_id,
          event_type: "checkout_started",
          occurred_at: c.started_at,
          is_synthetic: false,
        });
      }
    }
    events.sort((a, b) => a.occurred_at - b.occurred_at || a.event_id.localeCompare(b.event_id));

    const report = wrapWasm<EngineReport>("build_real_report", {
      now_ms: ts,
      visits,
      exposures,
      offers,
      orders,
      events,
      policy_history: policyHistory,
      onboarding,
    });
    const { basis } = report.onboarding;
    basis.attempts = (attemptRes?.results?.[0] as { n: number } | undefined)?.n ?? basis.attempts;
    basis.extra_attempts_excluded = Math.max(0, basis.attempts - basis.people);
    const result: RealReportPayload = { ...publishReport(report), telemetry };
    const entry: RealReportCacheEntry = {
      watermark,
      report: result,
      bodyJson: JSON.stringify(result),
      cachedAt: ts,
    };
    realReportCache = entry;
    return entry;
  })().finally(() => {
    realReportInflight.delete(watermark);
  });

  realReportInflight.set(watermark, promise);
  return promise;
}

export async function buildRealReport(db: D1Database): Promise<RealReportPayload> {
  return (await buildRealReportEntry(db)).report;
}

export async function buildTeamIntelligence(
  db: D1Database,
  scope: "real" | "synthetic",
  prebuiltSyntheticReport?: Record<string, unknown>
) {
  const bucketMs = Math.floor(nowMs() / SYNTHETIC_BUCKET_MS) * SYNTHETIC_BUCKET_MS;
  let report: Record<string, unknown>;
  let telemetry: Awaited<ReturnType<typeof getLiveTelemetry>> | null = null;
  let refitGate: Record<string, unknown> | null = null;

  if (scope === "real") {
    const real = await buildRealReport(db);
    report = real as unknown as Record<string, unknown>;
    telemetry = real.telemetry;
    refitGate = (real.telemetry.refit_gate as Record<string, unknown> | null) ?? null;
  } else {
    const synReport = prebuiltSyntheticReport
      ? prebuiltSyntheticReport
      : publishReport(
          wrapWasm<EngineReport>("synthetic_report", {
            now_ms: bucketMs,
            extra_batches: await getSyntheticExtraBatches(db),
          })
        );
    report = synReport as unknown as Record<string, unknown>;
    refitGate = null;
  }

  const banditComparison = isRecord(report["bandit_comparison"]) ? report["bandit_comparison"] : null;
  const proof = isRecord(report["proof"]) ? report["proof"] : null;
  return {
    scope,
    generated_at: report["generated_at"] ?? nowMs(),
    intelligence: report["intelligence"] ?? null,
    media_intelligence: report["media_intelligence"] ?? null,
    srm: report["srm"] ?? null,
    model_calibration: report["model_calibration"] ?? null,
    off_policy_eval: banditComparison?.["off_policy_eval"] ?? report["off_policy_eval"] ?? null,
    proof_summary: proof
      ? {
          randomization: proof["randomization"] ?? null,
          randomization_reason: proof["randomization_reason"] ?? null,
          min_sample: proof["min_sample"] ?? null,
          clock: proof["clock"] ?? null,
          findings_count: Array.isArray(proof["findings"]) ? proof["findings"].length : 0,
        }
      : null,
    refit_gate: refitGate,
    telemetry: scope === "real" ? telemetry : null,
    cache_ttl_ms: REAL_REPORT_CACHE_TTL_MS,
  };
}

interface RealVisitorRow {
  offer_id: string;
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
}

const REAL_VISITOR_FROM = `FROM v2_offers o
         JOIN v2_people p ON p.id = o.person_id AND p.is_synthetic = 0
         JOIN v2_visitors v ON v.id = o.first_visitor_id AND v.is_synthetic = 0
         WHERE o.is_synthetic = 0`;

const REAL_VISITOR_SELECT = `SELECT o.id AS offer_id, o.email_normalized, o.person_id, o.code, o.discount_cents, o.arm, o.issued_at,
                p.unsubscribed_at, v.utm_source, v.utm_campaign, v.ad_id,
                EXISTS(SELECT 1 FROM v2_orders ord WHERE ord.offer_id = o.id AND ord.is_synthetic = 0) AS purchased
         ${REAL_VISITOR_FROM}`;

function toVisitorMatch(r: RealVisitorRow) {
  return {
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
  };
}

export async function searchRealVisitors(db: D1Database, query: string) {
  const q = `%${escapeLike(query.trim().toLowerCase())}%`;
  const matching = `AND (o.email_normalized LIKE ?1 ESCAPE '\\'
             OR LOWER(o.code) LIKE ?1 ESCAPE '\\'
             OR LOWER(v.utm_source) LIKE ?1 ESCAPE '\\')`;
  const [countRes, rowsRes] = await db.batch([
    db.prepare(`SELECT COUNT(*) AS total ${REAL_VISITOR_FROM} ${matching}`).bind(q),
    db.prepare(`${REAL_VISITOR_SELECT} ${matching} ORDER BY o.issued_at DESC LIMIT 50`).bind(q),
  ]);

  const total = Number(((countRes?.results?.[0] as { total?: number } | undefined)?.total) ?? 0);
  const rows = (rowsRes?.results ?? []) as unknown as RealVisitorRow[];
  return { scope: "real", total, matches: rows.map(toVisitorMatch) };
}

export async function exportRealVisitors(db: D1Database) {
  const matches: Array<ReturnType<typeof toVisitorMatch>> = [];
  let issuedAt = Number.MAX_SAFE_INTEGER;
  let offerId = "";
  for (;;) {
    const { results } = await db
      .prepare(
        `${REAL_VISITOR_SELECT}
           AND (o.issued_at < ?1 OR (o.issued_at = ?1 AND o.id < ?2))
         ORDER BY o.issued_at DESC, o.id DESC
         LIMIT ?3`
      )
      .bind(issuedAt, offerId, EXPORT_PAGE_SIZE)
      .all<RealVisitorRow>();
    matches.push(...results.map(toVisitorMatch));
    const last = results.at(-1);
    if (!last || results.length < EXPORT_PAGE_SIZE) return { scope: "real", total: matches.length, matches };
    issuedAt = last.issued_at;
    offerId = last.offer_id;
  }
}

export async function realVisitorXRay(db: D1Database, rawEmail: string) {
  const email = rawEmail.trim().toLowerCase();
  const person = await db
    .prepare(
      `SELECT p.id, p.email_normalized, p.first_visitor_id, v.first_seen_at,
              p.reminder_opt_in, p.unsubscribed_at,
              v.utm_source, v.utm_medium, v.utm_campaign, v.utm_content, v.ad_id, v.referrer,
              o.id AS offer_id, o.first_attempt_id AS offer_first_attempt_id, o.code AS offer_code,
              o.list_price_cents AS offer_list_price_cents, o.discount_cents AS offer_discount_cents,
              o.arm AS offer_arm, o.policy_version AS offer_policy_version,
              o.propensity_score AS offer_propensity_score, o.is_exploration AS offer_is_exploration,
              o.retake_count AS offer_retake_count, o.issued_at AS offer_issued_at
       FROM v2_people p
       JOIN v2_visitors v ON v.id = p.first_visitor_id AND v.is_synthetic = 0
       LEFT JOIN v2_offers o ON o.person_id = p.id AND o.is_synthetic = 0
       WHERE p.email_normalized = ?1 AND p.is_synthetic = 0`
    )
    .bind(email)
    .first<{
      id: string;
      email_normalized: string;
      first_visitor_id: string;
      first_seen_at: number;
      reminder_opt_in: number;
      unsubscribed_at: number | null;
      utm_source: string;
      utm_medium: string;
      utm_campaign: string;
      utm_content: string;
      ad_id: string;
      referrer: string;
      offer_id: string | null;
      offer_first_attempt_id: string | null;
      offer_code: string | null;
      offer_list_price_cents: number | null;
      offer_discount_cents: number | null;
      offer_arm: string | null;
      offer_policy_version: string | null;
      offer_propensity_score: number | null;
      offer_is_exploration: number | null;
      offer_retake_count: number | null;
      offer_issued_at: number | null;
    }>();
  if (!person) throw new HttpError(404, "Visitor not found.", "not_found");

  const offer =
    person.offer_id !== null
      ? {
          id: person.offer_id,
          first_attempt_id: person.offer_first_attempt_id ?? "",
          code: person.offer_code ?? "",
          list_price_cents: person.offer_list_price_cents ?? TEST_PRICE_CENTS,
          discount_cents: person.offer_discount_cents ?? 0,
          arm: person.offer_arm ?? "",
          policy_version: person.offer_policy_version ?? "",
          propensity_score: person.offer_propensity_score ?? 0,
          is_exploration: person.offer_is_exploration ?? 0,
          retake_count: person.offer_retake_count ?? 0,
          issued_at: person.offer_issued_at ?? 0,
        }
      : undefined;

  const attemptId = person.offer_first_attempt_id;
  const batchStmts: D1PreparedStatement[] = [
    db
      .prepare(
        `SELECT id, gross_cents, discount_cents, net_cents, payment_mode, payment_ref, purchased_at
         FROM v2_orders WHERE person_id = ?1 AND is_synthetic = 0`
      )
      .bind(person.id),
    db
      .prepare(
        `SELECT id, job_type, status, provider_message_id, last_error, created_at, sent_at, delivered_at, opened_at, clicked_at
         FROM v2_email_jobs WHERE is_synthetic = 0 AND person_id = ?1 ORDER BY created_at ASC`
      )
      .bind(person.id),
    db
      .prepare(
        `SELECT id, event_type, detail_json, occurred_at
         FROM v2_events
         WHERE is_synthetic = 0 AND (person_id = ?1 OR (person_id IS NULL AND attempt_id IS NULL AND visitor_id = ?2))
         ORDER BY occurred_at ASC, id ASC`
      )
      .bind(person.id, person.first_visitor_id),
  ];
  if (attemptId) {
    batchStmts.push(
      db.prepare("SELECT id, answers_json, branch_key FROM v2_quiz_attempts WHERE id = ?1 AND is_synthetic = 0").bind(attemptId),
      db.prepare(SAVED_BRIEF_SELECT).bind(attemptId),
      db
        .prepare("SELECT step_index, question_key, branch_key, answer_index, latency_ms FROM v2_question_exposures WHERE is_synthetic = 0 AND attempt_id = ?1 AND state = 'answered' ORDER BY step_index ASC")
        .bind(attemptId)
    );
  }

  const [orderRes, jobsRes, eventsRes, attRes, aiRes, expRes] = await db.batch(batchStmts);
  const order = orderRes?.results?.[0] as
    | { id: string; gross_cents: number; discount_cents: number; net_cents: number; payment_mode: string; payment_ref: string; purchased_at: number }
    | undefined;

  const attempt = attRes?.results?.[0] as { id: string; answers_json: string; branch_key: string | null } | undefined;
  const aiResult = readSavedBrief(aiRes);
  const exposures = (expRes?.results ?? []) as Array<{
    step_index: number;
    question_key: string;
    branch_key: string;
    answer_index: number | null;
    latency_ms: number | null;
  }>;

  return {
    scope: "real",
    is_synthetic: false,
    visitor_id: person.first_visitor_id,
    person_id: person.id,
    email: person.email_normalized,
    created_at: person.first_seen_at,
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
    exposures,
    ai_result: aiResult,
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
    email_jobs: jobsRes?.results ?? [],
    events: ((eventsRes?.results ?? []) as Array<{ id: number; event_type: string; detail_json: string; occurred_at: number }>).map((e) => {
      let detail: unknown = {};
      try {
        detail = JSON.parse(e.detail_json);
      } catch {
        detail = {};
      }
      return { id: String(e.id), event_type: e.event_type, detail, occurred_at: e.occurred_at };
    }),
  };
}

const SYNTHETIC_BATCHES_CACHE_TTL_MS = 5_000;
let syntheticExtraBatchesCache: { value: number; cachedAt: number } | null = null;

export async function getSyntheticExtraBatches(db: D1Database): Promise<number> {
  const now = nowMs();
  if (syntheticExtraBatchesCache && now - syntheticExtraBatchesCache.cachedAt < SYNTHETIC_BATCHES_CACHE_TTL_MS) {
    return syntheticExtraBatchesCache.value;
  }
  const row = await db
    .prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'synthetic_extra_batches'")
    .first<{ value_json: string }>();
  let value = 0;
  if (row) {
    try {
      const parsed = JSON.parse(row.value_json) as { batches?: number };
      value = Math.max(0, Math.min(MAX_SYNTHETIC_EXTRA_BATCHES, parsed.batches ?? 0));
    } catch {
      value = 0;
    }
  }
  syntheticExtraBatchesCache = { value, cachedAt: now };
  return value;
}

/** Adds one batch, or restarts at batch 1 once the sandbox is full. One statement, so clicks at the same moment all count. */
export async function incrementSyntheticExtraBatches(db: D1Database): Promise<number> {
  const now = nowMs();
  const row = await db
    .prepare(
      `INSERT INTO v2_runtime_state (key, value_json, updated_at)
       VALUES ('synthetic_extra_batches', json_object('batches', 1), ?1)
       ON CONFLICT(key) DO UPDATE SET
         value_json = json_object('batches', COALESCE(json_extract(value_json, '$.batches'), 0) % ${MAX_SYNTHETIC_EXTRA_BATCHES} + 1),
         updated_at = excluded.updated_at
       RETURNING json_extract(value_json, '$.batches') AS batches`
    )
    .bind(now)
    .first<{ batches: number }>();
  const value = row?.batches ?? 1;
  syntheticExtraBatchesCache = { value, cachedAt: now };
  return value;
}

export async function refitAndPersistRealPolicy(db: D1Database, force = false) {
  const ts = nowMs();
  const [obsRes, snapMetaRes, allOffersRes, curPolRes, curGateRes] = await db.batch([
    db
      .prepare(
        `SELECT o.arm, o.discount_cents, o.list_price_cents, o.issued_at, a.answers_json,
                EXISTS(
                  SELECT 1 FROM v2_orders ord
                  WHERE ord.offer_id = o.id
                    AND ord.is_synthetic = 0
                    AND ord.purchased_at >= o.issued_at
                    AND ord.purchased_at <= o.issued_at + ?1
                ) AS converted
         FROM v2_offers o
         JOIN v2_quiz_attempts a ON a.id = o.first_attempt_id
         WHERE o.is_synthetic = 0 AND a.is_synthetic = 0 AND o.issued_at <= ?2`
      )
      .bind(SEVEN_DAYS_MS, ts - SEVEN_DAYS_MS),
    db.prepare("SELECT MIN(created_at) AS first_at FROM v2_policy_snapshots WHERE is_synthetic = 0"),
    db.prepare("SELECT arm, discount_cents FROM v2_offers WHERE is_synthetic = 0"),
    db.prepare("SELECT value_json FROM v2_runtime_state WHERE key = 'real_policy'"),
    db.prepare("SELECT json_extract(value_json, '$.policy_version') AS gate_version FROM v2_runtime_state WHERE key = 'refit_gate'"),
  ]);

  const obsRows = (obsRes?.results ?? []) as Array<{
    arm: string;
    discount_cents: number;
    list_price_cents: number;
    issued_at: number;
    answers_json: string;
    converted: number;
  }>;
  const meta = snapMetaRes?.results?.[0] as { first_at: number | null } | undefined;
  const daysSinceFirst = Math.floor((ts - (meta?.first_at ?? ts)) / DAY_MS);

  let randomCount = 0;
  let banditCount = 0;
  const holdoutTiers: [number, number, number] = [0, 0, 0];
  for (const r of (allOffersRes?.results ?? []) as Array<{ arm: string; discount_cents: number }>) {
    if (r.arm === "random_holdout") {
      randomCount++;
      if (r.discount_cents === 300) holdoutTiers[0]++;
      else if (r.discount_cents === 600) holdoutTiers[1]++;
      else if (r.discount_cents === 1000) holdoutTiers[2]++;
    } else {
      banditCount++;
    }
  }

  let currentPolicy: { policy_version?: string } | null = null;
  const curRow = curPolRes?.results?.[0] as { value_json?: string } | undefined;
  if (curRow?.value_json) {
    try {
      currentPolicy = JSON.parse(curRow.value_json) as { policy_version?: string };
    } catch {
      currentPolicy = null;
    }
  }
  const prevGateVer = (curGateRes?.results?.[0] as { gate_version?: string | null } | undefined)?.gate_version ?? null;

  const noResultsYet = {
    ok: true,
    promoted: false,
    srm_blocked: false,
    srm_reason: "Not enough data yet. Offers count once they are 7 days old.",
    policy_version: currentPolicy?.policy_version ?? PRIOR_POLICY_VERSION,
    mature_observations: 0,
    snapshot_saved: false,
  };
  if (!force && obsRows.length === 0) return noResultsYet;

  let bN = 0;
  let bContrib = 0;
  let rN = 0;
  let rContrib = 0;
  for (const r of obsRows) {
    const c = r.converted === 1 ? Math.max(0, r.list_price_cents - r.discount_cents - ESTIMATED_COGS_CENTS) : 0;
    if (r.arm === "random_holdout") {
      rN++;
      rContrib += c;
    } else {
      bN++;
      bContrib += c;
    }
  }

  const version = `v1-cf-${ts}-${randomHex(4)}`;
  const refit = wrapWasm<{
    policy: { policy_version?: string };
    snapshot: { mature_observations: number };
    promoted: boolean;
    srm_blocked: boolean;
    srm_reason: string;
    sequential_srm_e_value?: number;
    sequential_srm_always_valid_p?: number;
    sequential_srm_alert?: boolean;
    pricing_mode?: string;
  }>("refit_policy", {
    observations: obsRows.map((r) => ({
      answers: parseAnswersMap(r.answers_json),
      discount_cents: r.discount_cents,
      converted_7d: r.converted === 1,
      age_days: Math.max(0, (ts - r.issued_at) / DAY_MS),
    })),
    policy_version: version,
    existing_snapshot_count: daysSinceFirst, // The engine numbers this update as day N + 1.
    now_ms: ts,
    bandit_net_contribution_cents: bN > 0 ? bContrib / bN : 0,
    random_net_contribution_cents: rN > 0 ? rContrib / rN : 0,
    arm_counts: [randomCount, banditCount],
    holdout_discount_counts: holdoutTiers,
    current_policy: currentPolicy,
  });

  const telemetryExtras = {
    ...(refit.sequential_srm_e_value !== undefined
      ? { sequential_srm_e_value: refit.sequential_srm_e_value }
      : {}),
    ...(refit.sequential_srm_always_valid_p !== undefined
      ? { sequential_srm_always_valid_p: refit.sequential_srm_always_valid_p }
      : {}),
    ...(refit.sequential_srm_alert !== undefined
      ? { sequential_srm_alert: refit.sequential_srm_alert }
      : {}),
    ...(refit.pricing_mode !== undefined ? { pricing_mode: refit.pricing_mode } : {}),
  };

  const gatePayload = JSON.stringify({
    srm_blocked: refit.srm_blocked,
    srm_reason: refit.srm_reason,
    evaluated_at: ts,
    policy_version: version,
    ...telemetryExtras,
  });

  if (refit.srm_blocked) {
    await db
      .prepare(
        `INSERT INTO v2_runtime_state (key, value_json, updated_at)
         VALUES ('refit_gate', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
           WHERE excluded.updated_at > v2_runtime_state.updated_at
             OR (excluded.updated_at = v2_runtime_state.updated_at
                 AND json_extract(v2_runtime_state.value_json, '$.policy_version') IS ?3)`
      )
      .bind(gatePayload, ts, prevGateVer)
      .run();
    invalidateRealReportCache();
    return {
      ok: true,
      promoted: false,
      srm_blocked: true,
      srm_reason: refit.srm_reason,
      policy_version: refit.policy.policy_version || "v1-srm-frozen",
      mature_observations: refit.snapshot.mature_observations,
      snapshot_saved: false,
      ...telemetryExtras,
    };
  }

  if (obsRows.length === 0) return noResultsYet;

  // Every promoted version leaves a snapshot, so an offer's policy_version always traces back to one row.
  // Statement 0 wins the CAS for refit_gate only if no newer or same-ms concurrent refit already committed.
  const [, , saved, live] = await db.batch([
    db
      .prepare(
        `INSERT INTO v2_runtime_state (key, value_json, updated_at)
         VALUES ('refit_gate', ?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
           WHERE excluded.updated_at > v2_runtime_state.updated_at
             OR (excluded.updated_at = v2_runtime_state.updated_at
                 AND json_extract(v2_runtime_state.value_json, '$.policy_version') IS ?3)`
      )
      .bind(gatePayload, ts, prevGateVer),
    db
      .prepare(
        `INSERT INTO v2_runtime_state (key, value_json, updated_at)
         SELECT 'real_policy', ?1, ?2
         WHERE EXISTS (
           SELECT 1 FROM v2_runtime_state
           WHERE key = 'refit_gate' AND updated_at = ?2
             AND json_extract(value_json, '$.policy_version') = ?3
         )
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .bind(JSON.stringify(refit.policy), ts, version),
    db
      .prepare(
        `INSERT INTO v2_policy_snapshots (policy_version, weights_json, mature_observations, created_at, is_synthetic)
         SELECT ?1, ?2, ?3, ?4, 0
         WHERE EXISTS (
           SELECT 1 FROM v2_runtime_state
           WHERE key = 'refit_gate' AND updated_at = ?4
             AND json_extract(value_json, '$.policy_version') = ?1
         )`
      )
      .bind(version, JSON.stringify(refit.snapshot), refit.snapshot.mature_observations, ts),
    db.prepare("SELECT json_extract(value_json, '$.policy_version') AS version FROM v2_runtime_state WHERE key = 'real_policy'"),
  ]);
  const promoted = saved?.meta.changes === 1;
  const liveVersion = (live?.results?.[0] as { version: string | null } | undefined)?.version;
  invalidateRealReportCache();
  return {
    ok: true,
    promoted,
    srm_blocked: false,
    srm_reason: refit.srm_reason,
    policy_version: promoted ? version : (liveVersion ?? PRIOR_POLICY_VERSION),
    mature_observations: refit.snapshot.mature_observations,
    snapshot_saved: promoted,
    ...telemetryExtras,
  };
}
