import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { QuizQuestion, QuizSchemaResponse, SleepBrief } from '../api/types';
import { OrientMark } from '../components/OrientMark';
import { ThermalCurveSvg } from '../components/ThermalCurveSvg';
import type { ThermalCurveProfile } from '../components/ThermalCurveSvg';
import '../styles/consumer.css';

interface StartVisitResponse {
  visitor_id: string;
  attempt_id: string;
}

type ResultApiResponse =
  | SleepBrief
  | {
      brief: SleepBrief;
      branch_key?: string | null;
      answers?: Record<string, unknown> | null;
    };

type NavDirection = 'forward' | 'back';

interface ApiErrorPayload {
  code: string | null;
  message: string;
}

type PostAnswerOutcome = 'synced' | 'locked';

/** A failure whose message is already written for the visitor. */
class QuizError extends Error {}

/** The server no longer knows this attempt, so its answers need a new one. */
class AttemptGoneError extends Error {}

const STORAGE_KEYS = {
  visitorId: 'orient_sleep_visitor_id',
  attemptId: 'orient_sleep_attempt_id',
  attribution: 'orient_sleep_attribution',
  answers: 'orient_sleep_answers',
  pendingAnswers: 'orient_sleep_pending_answers',
  branchKey: 'orient_sleep_branch_key',
  step: 'orient_sleep_step',
  brief: 'orient_sleep_brief',
  offer: 'orient_sleep_offer',
  schemaCache: 'orient_sleep_schema_cache',
};

const DEFAULT_TOTAL_STEPS = 7;
const HIT_CONFIRM_MS = 160;
const RETARGET_CONFIRM_MS = 120;
const DOUBLE_TAP_MS = 350;
const ANSWER_TIMEOUT_MS = 8000;
// Longer than the worker's own 12s limit on writing the brief
const RESULT_TIMEOUT_MS = 20000;

const TRANSITION_LINES = ['Answers', 'Heat window', 'Sleep profile'];

const CONNECTION_MESSAGE = 'Connection lost. Your answers are safe.';
const BUSY_MESSAGE = 'Busy right now. Try again in a minute.';

function branchKeyForQ1(q1Answer: number | undefined): string {
  switch (q1Answer) {
    case 0:
      return 'heat_trap';
    case 1:
      return 'wake_3am';
    case 2:
      return 'sleep_onset';
    default:
      return 'morning_fog';
  }
}

function curveProfileForQ1(q1Answer: number | undefined): ThermalCurveProfile {
  switch (q1Answer) {
    case 0:
      return 'heat_spike';
    case 1:
      return 'rem_3am';
    case 2:
      return 'delayed_onset';
    default:
      return 'flat_recovery';
  }
}

function normalizeAnswersMap(raw: unknown): Record<number, number> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<number, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d+$/.test(k)) continue;
    const idx = Number(k);
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      typeof v === 'number' &&
      Number.isInteger(v)
    ) {
      out[idx] = v;
      count += 1;
    }
  }
  return count > 0 ? out : null;
}

function readAnswersMap(key: string): Record<number, number> {
  if (!sessionStorage.getItem(STORAGE_KEYS.attemptId)) {
    return {};
  }
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return {};
    return normalizeAnswersMap(JSON.parse(raw)) ?? {};
  } catch {
    return {};
  }
}

// STORAGE_KEYS.answers holds only what the server accepted; taps still waiting
// to save live under pendingAnswers so a reload can restore and resend them.
function loadStoredAnswers(): Record<number, number> {
  const answers = readAnswersMap(STORAGE_KEYS.answers);
  const pending = readAnswersMap(STORAGE_KEYS.pendingAnswers);
  if (pending[0] !== undefined && pending[0] !== answers[0]) {
    delete answers[1];
  }
  return { ...answers, ...pending };
}

function savePendingAnswers(steps: Set<number>, answers: Record<number, number>) {
  const pending: Record<number, number> = {};
  for (const step of steps) {
    const option = answers[step];
    if (option !== undefined) pending[step] = option;
  }
  if (Object.keys(pending).length > 0) {
    sessionStorage.setItem(STORAGE_KEYS.pendingAnswers, JSON.stringify(pending));
  } else {
    sessionStorage.removeItem(STORAGE_KEYS.pendingAnswers);
  }
}

function loadStoredStep(): number {
  if (!sessionStorage.getItem(STORAGE_KEYS.attemptId)) {
    return 0;
  }
  const raw = sessionStorage.getItem(STORAGE_KEYS.step);
  const parsed = raw ? Number(raw) : 0;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function loadCachedSchema(): QuizSchemaResponse | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.schemaCache);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<QuizSchemaResponse> | null;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.total_steps !== 'number' ||
      parsed.total_steps <= 0 ||
      !parsed.q1 ||
      !Array.isArray(parsed.q1.options) ||
      !parsed.q2_branches ||
      typeof parsed.q2_branches !== 'object' ||
      !Array.isArray(parsed.shared_questions)
    ) {
      return null;
    }
    return parsed as QuizSchemaResponse;
  } catch {
    return null;
  }
}

function saveCachedSchema(schema: QuizSchemaResponse): void {
  try {
    sessionStorage.setItem(STORAGE_KEYS.schemaCache, JSON.stringify(schema));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

function extractAttribution() {
  const params = new URLSearchParams(window.location.search);
  const utm_source = params.get('utm_source');
  const utm_medium = params.get('utm_medium');
  const utm_campaign = params.get('utm_campaign');
  const utm_content = params.get('utm_content');
  const ad_id = params.get('ad_id') ?? params.get('ad');

  if (utm_source || utm_medium || utm_campaign || utm_content || ad_id) {
    const fresh = {
      utm_source: utm_source || null,
      utm_medium: utm_medium || null,
      utm_campaign: utm_campaign || null,
      utm_content: utm_content || null,
      ad_id: ad_id || null,
      referrer: document.referrer || null,
    };
    sessionStorage.setItem(STORAGE_KEYS.attribution, JSON.stringify(fresh));
    return fresh;
  }

  try {
    const existing = sessionStorage.getItem(STORAGE_KEYS.attribution);
    if (existing) {
      return JSON.parse(existing);
    }
  } catch {
    // ignore
  }

  return {
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    ad_id: null,
    referrer: document.referrer || null,
  };
}

function normalizeBrief(payload: ResultApiResponse): SleepBrief {
  if ('brief' in payload && payload.brief) {
    return payload.brief;
  }
  return payload as SleepBrief;
}

async function readErrorPayload(res: Response): Promise<ApiErrorPayload> {
  const text = await res.text();
  if (!text) {
    return { code: null, message: '' };
  }
  try {
    const parsed = JSON.parse(text) as {
      error?: unknown;
      message?: unknown;
      code?: unknown;
    };
    const message =
      typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error
        : typeof parsed.message === 'string' && parsed.message.trim().length > 0
          ? parsed.message
          : text;
    const code = typeof parsed.code === 'string' ? parsed.code : null;
    return { code, message };
  } catch {
    return { code: null, message: text };
  }
}

// The server locks the attempt that earned the code; a retake that got the old code back stays open
function hasLockingOffer(): boolean {
  try {
    const offer = JSON.parse(sessionStorage.getItem(STORAGE_KEYS.offer) ?? 'null') as {
      is_retake_return?: boolean;
    } | null;
    return Boolean(offer) && !offer?.is_retake_return;
  } catch {
    return false;
  }
}

function errorForStatus(status: number): Error {
  if (status === 404) return new AttemptGoneError();
  return new QuizError(
    status === 429 ? BUSY_MESSAGE : 'Something went wrong. Your answers are safe.'
  );
}

function visitorMessage(err: unknown): string {
  return err instanceof QuizError ? err.message : CONNECTION_MESSAGE;
}

export function QuizPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const isReviewMode = searchParams.get('review') === '1';

  const initialSchemaRef = useRef<QuizSchemaResponse | null | undefined>(
    undefined
  );
  if (initialSchemaRef.current === undefined) {
    initialSchemaRef.current = loadCachedSchema();
  }
  const initialSchema = initialSchemaRef.current;

  const [schema, setSchema] = useState<QuizSchemaResponse | null>(
    initialSchema
  );
  const [attemptId, setAttemptId] = useState<string | null>(() =>
    sessionStorage.getItem(STORAGE_KEYS.attemptId)
  );
  const [answers, setAnswers] = useState<Record<number, number>>(loadStoredAnswers);
  const [stepIndex, setStepIndex] = useState<number>(() => {
    if (isReviewMode) return 0;
    const stored = loadStoredStep();
    return initialSchema
      ? Math.min(Math.max(stored, 0), Math.max(0, initialSchema.total_steps - 1))
      : stored;
  });
  const [navDirection, setNavDirection] = useState<NavDirection>('forward');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);
  const [hasStoredBrief, setHasStoredBrief] = useState<boolean>(() =>
    Boolean(sessionStorage.getItem(STORAGE_KEYS.brief))
  );
  // Claiming a code locks the answers, so say so before a tap instead of after it
  const [attemptLocked, setAttemptLocked] = useState<boolean>(hasLockingOffer);
  const [focusedSlot, setFocusedSlot] = useState<number>(0);

  const [loading, setLoading] = useState<boolean>(initialSchema === null);
  const [error, setError] = useState<string | null>(null);

  // Labor illusion transition state
  const [analyzing, setAnalyzing] = useState(false);
  const [statusLineIdx, setStatusLineIdx] = useState(0);
  const [resultError, setResultError] = useState<string | null>(null);

  // Synchronous game-feel refs: prevent double-tap races, support favor-the-shooter retargeting & clean unmount
  const stepShownAtRef = useRef<number>(performance.now());
  const inFlightVisitRef = useRef<Promise<string> | null>(null);
  const answerQueueRef = useRef<Promise<void>>(Promise.resolve());
  const unsyncedStepsRef = useRef<Set<number>>(new Set());
  const answerLatenciesRef = useRef<Record<number, number>>({});
  const lastTapRef = useRef<{ step: number; time: number } | null>(null);
  const answerTimedOutRef = useRef(false);
  const resultInFlightRef = useRef<boolean>(false);
  const confirmTimerRef = useRef<number | null>(null);
  const confirmingStepRef = useRef<number | null>(null);
  const confirmingOptionRef = useRef<number | null>(null);
  const answersRef = useRef<Record<number, number>>(answers);
  const attemptLockedRef = useRef<boolean>(attemptLocked);
  const lastConfirmedRef = useRef<{
    answers: Record<number, number>;
    briefRaw: string | null;
  }>({
    answers: readAnswersMap(STORAGE_KEYS.answers),
    briefRaw: sessionStorage.getItem(STORAGE_KEYS.brief),
  });
  const optionBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);

  useEffect(() => {
    if (isReviewMode) {
      setStepIndex(0);
    }
  }, [isReviewMode]);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
      }
    };
  }, []);

  const ensureAttempt = useCallback(async (): Promise<string> => {
    const existing = sessionStorage.getItem(STORAGE_KEYS.attemptId);
    if (existing) {
      setAttemptId(existing);
      return existing;
    }

    if (!inFlightVisitRef.current) {
      inFlightVisitRef.current = (async () => {
        const existingVisitor = sessionStorage.getItem(STORAGE_KEYS.visitorId);
        const res = await fetch('/api/visit/start', {
          signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            visitor_id: existingVisitor || null,
            attribution: extractAttribution(),
          }),
        });
        if (!res.ok) {
          throw errorForStatus(res.status);
        }
        const data = (await res.json()) as StartVisitResponse;
        sessionStorage.setItem(STORAGE_KEYS.visitorId, data.visitor_id);
        sessionStorage.setItem(STORAGE_KEYS.attemptId, data.attempt_id);
        if (Object.keys(answersRef.current).length === 0) {
          sessionStorage.removeItem(STORAGE_KEYS.answers);
          sessionStorage.removeItem(STORAGE_KEYS.branchKey);
          sessionStorage.removeItem(STORAGE_KEYS.brief);
          sessionStorage.setItem(STORAGE_KEYS.step, '0');
          setHasStoredBrief(false);
          lastConfirmedRef.current = { answers: {}, briefRaw: null };
        }
        setAttemptId(data.attempt_id);
        return data.attempt_id;
      })().finally(() => {
        inFlightVisitRef.current = null;
      });
    }

    return inFlightVisitRef.current;
  }, []);

  useEffect(() => {
    let cancelled = false;
    const hasCachedSchema = Boolean(initialSchemaRef.current);

    async function init() {
      if (!hasCachedSchema) {
        setLoading(true);
      }
      setError(null);
      if (Object.keys(answersRef.current).length === 0) {
        sessionStorage.removeItem(STORAGE_KEYS.answers);
        sessionStorage.removeItem(STORAGE_KEYS.branchKey);
        sessionStorage.removeItem(STORAGE_KEYS.pendingAnswers);
      } else {
        for (const step of Object.keys(readAnswersMap(STORAGE_KEYS.pendingAnswers))) {
          unsyncedStepsRef.current.add(Number(step));
        }
      }
      try {
        if (hasCachedSchema) {
          await ensureAttempt();
        } else {
          const [loadedSchema] = await Promise.all([
            Promise.race([
              api.getQuizSchema(),
              new Promise<never>((_, reject) => {
                window.setTimeout(() => reject(new Error('timeout')), ANSWER_TIMEOUT_MS);
              }),
            ]),
            ensureAttempt(),
          ]);

          saveCachedSchema(loadedSchema);
          if (!cancelled) {
            initialSchemaRef.current = loadedSchema;
            setSchema(loadedSchema);
            setStepIndex((prev) =>
              Math.min(Math.max(prev, 0), Math.max(0, loadedSchema.total_steps - 1))
            );
          }
        }
      } catch {
        if (!cancelled) {
          setError('Could not load the quiz.');
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void init();
    return () => {
      cancelled = true;
    };
  }, [ensureAttempt]);

  useEffect(() => {
    stepShownAtRef.current = performance.now();
    sessionStorage.setItem(STORAGE_KEYS.step, String(stepIndex));
  }, [stepIndex]);

  const currentQuestion: QuizQuestion | null = useMemo(() => {
    if (!schema) return null;
    if (stepIndex === 0) return schema.q1;
    if (stepIndex === 1) {
      const branch = branchKeyForQ1(answers[0]);
      return (
        schema.q2_branches[branch] ??
        Object.values(schema.q2_branches)[0] ??
        null
      );
    }
    return (
      schema.shared_questions.find((q) => q.step_index === stepIndex) ??
      schema.shared_questions[stepIndex - 2] ??
      null
    );
  }, [schema, stepIndex, answers]);

  const titleRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (navDirection === 'back' || stepIndex > 0) {
      titleRef.current?.focus({ preventScroll: true });
    }
  }, [stepIndex, navDirection]);

  useEffect(() => {
    if (analyzing) titleRef.current?.focus({ preventScroll: true });
  }, [analyzing, resultError]);

  useEffect(() => {
    if (!currentQuestion) return;
    optionBtnRefs.current.length = currentQuestion.options.length;
    const chosen = answersRef.current[stepIndex];
    const idx =
      chosen !== undefined
        ? currentQuestion.options.findIndex((o) => o.index === chosen)
        : -1;
    setFocusedSlot(idx >= 0 ? idx : 0);
  }, [currentQuestion, stepIndex]);

  const handleAttemptLocked = useCallback(() => {
    attemptLockedRef.current = true;
    unsyncedStepsRef.current.clear();
    sessionStorage.removeItem(STORAGE_KEYS.pendingAnswers);
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
      confirmingStepRef.current = null;
      confirmingOptionRef.current = null;
    }
    setIsConfirming(false);
    setSelectedIndex(null);
    const confirmed = { ...lastConfirmedRef.current.answers };
    answersRef.current = confirmed;
    setAnswers(confirmed);
    if (lastConfirmedRef.current.briefRaw) {
      sessionStorage.setItem(STORAGE_KEYS.brief, lastConfirmedRef.current.briefRaw);
      setHasStoredBrief(true);
    }
    setAttemptLocked(true);
  }, []);

  const postAnswer = useCallback(
    async (
      activeAttempt: string,
      committedStep: number,
      committedOption: number,
      latencyMs: number
    ): Promise<PostAnswerOutcome> => {
      const res = await fetch('/api/quiz/answer', {
        signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attempt_id: activeAttempt,
          step_index: committedStep,
          answer_index: committedOption,
          latency_ms: latencyMs,
        }),
      });

      if (!res.ok) {
        const errBody = await readErrorPayload(res);
        if (res.status === 409 && errBody.message.includes('locked')) {
          // Locked after an offer claim: restore the answers the server accepted
          handleAttemptLocked();
          return 'locked';
        }
        throw errorForStatus(res.status);
      }

      // Persist confirmed answer to sessionStorage only once accepted by the server
      const prevConfirmed = lastConfirmedRef.current.answers;
      const changedOnServer = prevConfirmed[committedStep] !== committedOption;
      const nextConfirmed: Record<number, number> = {
        ...prevConfirmed,
        [committedStep]: committedOption,
      };
      if (committedStep === 0 && changedOnServer) {
        delete nextConfirmed[1];
      }
      lastConfirmedRef.current.answers = nextConfirmed;
      if (changedOnServer) {
        lastConfirmedRef.current.briefRaw = null;
      }
      sessionStorage.setItem(STORAGE_KEYS.answers, JSON.stringify(nextConfirmed));
      if (committedStep === 0) {
        sessionStorage.setItem(
          STORAGE_KEYS.branchKey,
          branchKeyForQ1(committedOption)
        );
      }

      // Only mark synced if the user has not superseded this step with a newer choice
      if (answersRef.current[committedStep] === committedOption) {
        unsyncedStepsRef.current.delete(committedStep);
        savePendingAnswers(unsyncedStepsRef.current, answersRef.current);
      }
      return 'synced';
    },
    [handleAttemptLocked]
  );

  const flushUnsyncedAnswers = useCallback(
    async (activeAttempt: string, forceAll = false): Promise<void> => {
      const totalSteps = schema?.total_steps ?? DEFAULT_TOTAL_STEPS;

      const flushTask = answerQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          const stepsToFlush = new Set<number>();

          if (forceAll) {
            for (let step = 0; step < totalSteps; step += 1) {
              if (answersRef.current[step] !== undefined) {
                stepsToFlush.add(step);
                unsyncedStepsRef.current.add(step);
              }
            }
          } else {
            for (const step of unsyncedStepsRef.current) {
              if (
                step >= 0 &&
                step < totalSteps &&
                answersRef.current[step] !== undefined
              ) {
                stepsToFlush.add(step);
              }
            }
            // Replaying Q1 on a branch change prunes Q2 on the backend,
            // so always replay Q2 right after Q1 when Q2 has a local answer.
            if (stepsToFlush.has(0) && answersRef.current[1] !== undefined) {
              stepsToFlush.add(1);
              unsyncedStepsRef.current.add(1);
            }
          }

          savePendingAnswers(unsyncedStepsRef.current, answersRef.current);
          for (let step = 0; step < totalSteps; step += 1) {
            if (!stepsToFlush.has(step)) continue;
            const optionIndex = answersRef.current[step];
            if (optionIndex === undefined) continue;
            const latencyMs = answerLatenciesRef.current[step] ?? 0;
            const outcome = await postAnswer(
              activeAttempt,
              step,
              optionIndex,
              latencyMs
            );
            if (outcome === 'locked') {
              break;
            }
          }
        });

      answerQueueRef.current = flushTask.catch(() => undefined);
      await flushTask;
    },
    [postAnswer, schema]
  );

  const runResultTransition = useCallback(
    async (providedAttemptId?: string) => {
      if (resultInFlightRef.current) return;
      resultInFlightRef.current = true;

      setAnalyzing(true);
      setResultError(null);
      setStatusLineIdx(0);

      const t1 = window.setTimeout(() => setStatusLineIdx(1), 360);
      const t2 = window.setTimeout(() => setStatusLineIdx(2), 740);

      const minDuration = new Promise<void>((resolve) => {
        window.setTimeout(resolve, 1150);
      });

      try {
        let activeAttemptId =
          providedAttemptId ||
          sessionStorage.getItem(STORAGE_KEYS.attemptId) ||
          attemptId ||
          (await ensureAttempt());

        const requestResult = () =>
          fetch('/api/quiz/result', {
            signal: AbortSignal.timeout(RESULT_TIMEOUT_MS),
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ attempt_id: activeAttemptId }),
          });

        const fetchBrief = async (replayAll = false): Promise<Response | null> => {
          // Await the serialized answer queue and replay any unsynced steps in ascending order (0..6)
          await flushUnsyncedAnswers(activeAttemptId, replayAll);
          if (attemptLockedRef.current) {
            return null;
          }

          let res = await requestResult();

          if (res.status === 400) {
            const errBody = await readErrorPayload(res);
            if (errBody.code === 'quiz_incomplete') {
              // Full ascending reconciliation if a prior tab/reload dropped any persisted step
              await flushUnsyncedAnswers(activeAttemptId, true);
              if (attemptLockedRef.current) {
                return null;
              }
              res = await requestResult();
            }
          }

          if (!res.ok) throw errorForStatus(res.status);
          return res;
        };

        const [res] = await Promise.all([
          fetchBrief().catch(async (err: unknown) => {
            if (!(err instanceof AttemptGoneError)) throw err;
            // Replay the same answers into a fresh attempt instead of failing every retry
            sessionStorage.removeItem(STORAGE_KEYS.attemptId);
            activeAttemptId = await ensureAttempt();
            return fetchBrief(true);
          }),
          minDuration,
        ]);
        if (!res) {
          window.clearTimeout(t1);
          window.clearTimeout(t2);
          setAnalyzing(false);
          return;
        }

        const raw = (await res.json()) as ResultApiResponse;
        const brief = normalizeBrief(raw);
        const serverAnswers =
          'brief' in raw ? normalizeAnswersMap(raw.answers) : null;
        const finalAnswers: Record<number, number> =
          serverAnswers &&
          Object.keys(serverAnswers).length >=
            Object.keys(answersRef.current).length
            ? serverAnswers
            : { ...answersRef.current };
        const serverBranchKey =
          'brief' in raw &&
          typeof raw.branch_key === 'string' &&
          raw.branch_key.trim().length > 0
            ? raw.branch_key.trim()
            : null;
        const resolvedBranchKey =
          serverBranchKey ?? branchKeyForQ1(finalAnswers[0]);

        const briefRaw = JSON.stringify(brief);
        sessionStorage.setItem(STORAGE_KEYS.brief, briefRaw);
        sessionStorage.setItem(
          STORAGE_KEYS.answers,
          JSON.stringify(finalAnswers)
        );
        sessionStorage.setItem(STORAGE_KEYS.branchKey, resolvedBranchKey);
        lastConfirmedRef.current = {
          answers: { ...finalAnswers },
          briefRaw,
        };
        setHasStoredBrief(true);

        window.clearTimeout(t1);
        window.clearTimeout(t2);
        navigate('/result');
      } catch (err) {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
        setResultError(visitorMessage(err));
      } finally {
        resultInFlightRef.current = false;
      }
    },
    [attemptId, ensureAttempt, flushUnsyncedAnswers, navigate]
  );

  const persistAnswerOptimistic = useCallback(
    (committedStep: number, committedOption: number, latencyMs: number) => {
      answerTimedOutRef.current = false;
      unsyncedStepsRef.current.add(committedStep);
      answerLatenciesRef.current[committedStep] = latencyMs;

      // Serialize all POST /api/quiz/answer requests FIFO to prevent out-of-order Q2-before-Q1
      // and concurrent D1 read-modify-write overwrites during rapid tapping.
      answerQueueRef.current = answerQueueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (
            attemptLockedRef.current ||
            answerTimedOutRef.current ||
            answersRef.current[committedStep] !== committedOption
          ) {
            return;
          }

          try {
            const activeAttempt =
              sessionStorage.getItem(STORAGE_KEYS.attemptId) ??
              attemptId ??
              (await ensureAttempt());

            // Q2 requires Q1 on the backend; if Q1 failed earlier, replay Q1 first
            if (committedStep === 1 && unsyncedStepsRef.current.has(0)) {
              const q1Option = answersRef.current[0];
              if (q1Option === undefined) {
                return;
              }
              const q1Outcome = await postAnswer(
                activeAttempt,
                0,
                q1Option,
                answerLatenciesRef.current[0] ?? 0
              );
              if (q1Outcome === 'locked') {
                return;
              }
            }

            if (
              attemptLockedRef.current ||
              answersRef.current[committedStep] !== committedOption
            ) {
              return;
            }

            await postAnswer(
              activeAttempt,
              committedStep,
              committedOption,
              latencyMs
            );
          } catch (err) {
            if (err instanceof DOMException && err.name === 'TimeoutError') {
              answerTimedOutRef.current = true;
            }
            // Keep step tracked in unsyncedStepsRef; flushed in ascending order
            // before POST /api/quiz/result (and on Retry).
            if (!attemptLockedRef.current) {
              unsyncedStepsRef.current.add(committedStep);
            }
          }
        });
    },
    [attemptId, ensureAttempt, postAnswer]
  );

  const hasAllAnswers = useMemo(() => {
    const total = schema?.total_steps ?? DEFAULT_TOTAL_STEPS;
    for (let i = 0; i < total; i += 1) {
      if (answers[i] === undefined) return false;
    }
    return true;
  }, [answers, schema]);

  const canReturnToProfile = hasStoredBrief || hasAllAnswers || attemptLocked;

  const handleReturnToProfile = useCallback(() => {
    if (analyzing || resultInFlightRef.current) return;
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
      confirmingStepRef.current = null;
      confirmingOptionRef.current = null;
      setIsConfirming(false);
      setSelectedIndex(null);
    }
    if (hasStoredBrief && unsyncedStepsRef.current.size === 0) {
      navigate('/result');
      return;
    }
    if (hasAllAnswers && !attemptLockedRef.current) {
      void runResultTransition();
      return;
    }
    navigate('/result');
  }, [analyzing, hasAllAnswers, hasStoredBrief, navigate, runResultTransition]);

  const handleBack = useCallback(() => {
    if (analyzing || resultInFlightRef.current) return;

    // If pressed during the 160ms hit-confirmation beat, cancel the forward commit cleanly
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
      confirmingStepRef.current = null;
      confirmingOptionRef.current = null;
      setIsConfirming(false);
      setSelectedIndex(null);
      return;
    }

    if (stepIndex === 0) {
      navigate('/');
      return;
    }
    setNavDirection('back');
    setStepIndex((prev) => Math.max(0, prev - 1));
  }, [analyzing, navigate, stepIndex]);

  const handleSelectOption = useCallback(
    (optionIndex: number, pointer = false) => {
      if (
        analyzing ||
        resultInFlightRef.current ||
        attemptLockedRef.current ||
        !schema ||
        !currentQuestion
      ) {
        return;
      }

      const lastTap = lastTapRef.current;
      const now = performance.now();
      if (
        pointer && lastTap && lastTap.step + 1 === stepIndex &&
        now - lastTap.time < DOUBLE_TAP_MS
      ) return;
      lastTapRef.current = pointer ? { step: stepIndex, time: now } : null;

      // Guard 1: absorb rapid accidental double-taps on the exact same option during the 160ms beat
      if (
        confirmingStepRef.current === stepIndex &&
        confirmingOptionRef.current === optionIndex
      ) {
        return;
      }

      // Guard 2: favor-the-shooter drift correction — tapping a sibling option during the beat
      // retargets confirmation on the same step without double-posting or skipping steps
      const isRetarget = confirmingStepRef.current === stepIndex;
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }

      const latencyMs = Math.max(
        0,
        Math.round(performance.now() - stepShownAtRef.current)
      );

      confirmingStepRef.current = stepIndex;
      confirmingOptionRef.current = optionIndex;

      setIsConfirming(true);
      setSelectedIndex(optionIndex);
      setError(null);

      const prevAnswers = answersRef.current;
      const answerChanged = prevAnswers[stepIndex] !== optionIndex;
      const nextAnswers: Record<number, number> = {
        ...prevAnswers,
        [stepIndex]: optionIndex,
      };

      // If Q1 changed, reset Q2 since its adaptive branch changed
      if (stepIndex === 0 && answerChanged) {
        delete nextAnswers[1];
        unsyncedStepsRef.current.delete(1);
        delete answerLatenciesRef.current[1];
      }

      if (answerChanged) {
        sessionStorage.removeItem(STORAGE_KEYS.brief);
        setHasStoredBrief(false);
      }

      answersRef.current = nextAnswers;
      unsyncedStepsRef.current.add(stepIndex);
      savePendingAnswers(unsyncedStepsRef.current, nextAnswers);
      setAnswers(nextAnswers);

      const committedStep = stepIndex;
      const isLastStep = committedStep >= schema.total_steps - 1;
      const beatMs = isRetarget ? RETARGET_CONFIRM_MS : HIT_CONFIRM_MS;

      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = null;
        confirmingStepRef.current = null;
        confirmingOptionRef.current = null;

        persistAnswerOptimistic(committedStep, optionIndex, latencyMs);

        setIsConfirming(false);
        setSelectedIndex(null);

        if (isLastStep) {
          void runResultTransition();
        } else {
          setNavDirection('forward');
          setStepIndex((prev) =>
            Math.min(prev + 1, schema.total_steps - 1)
          );
        }
      }, beatMs);
    },
    [analyzing, currentQuestion, persistAnswerOptimistic, runResultTransition, schema, stepIndex]
  );

  // Keyboard shortcuts: 1-4 select option, ArrowDown/ArrowRight next option, ArrowUp prev option, ArrowLeft/Backspace back
  useEffect(() => {
    if (loading || analyzing || error || !currentQuestion) return;

    function onKeyDown(e: KeyboardEvent) {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'Backspace' || e.key === 'ArrowLeft') {
        e.preventDefault();
        handleBack();
        return;
      }

      const opts = currentQuestion?.options ?? [];
      if (
        opts.length > 0 &&
        (e.key === 'ArrowDown' || e.key === 'ArrowRight' || e.key === 'ArrowUp')
      ) {
        e.preventDefault();
        const activeIdx = optionBtnRefs.current.findIndex(
          (el) => el !== null && el === document.activeElement
        );
        const chosenOpt = answersRef.current[stepIndex];
        const selectedSlot =
          chosenOpt !== undefined
            ? opts.findIndex((o) => o.index === chosenOpt)
            : -1;
        const delta = e.key === 'ArrowUp' ? -1 : 1;
        let nextSlot: number;
        if (activeIdx >= 0 && activeIdx < opts.length) {
          nextSlot = (activeIdx + delta + opts.length) % opts.length;
        } else if (selectedSlot >= 0) {
          nextSlot = (selectedSlot + delta + opts.length) % opts.length;
        } else {
          nextSlot = delta > 0 ? 0 : opts.length - 1;
        }
        setFocusedSlot(nextSlot);
        optionBtnRefs.current[nextSlot]?.focus();
        return;
      }

      if (e.key >= '1' && e.key <= '4') {
        const slot = Number(e.key) - 1;
        const option = opts[slot];
        if (option) {
          e.preventDefault();
          handleSelectOption(option.index);
        }
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loading, analyzing, error, currentQuestion, stepIndex, handleBack, handleSelectOption]);

  if (analyzing) {
    const inferredProfile = curveProfileForQ1(answers[0]);

    return (
      <div className="os-transition-screen">
        <div className="os-transition-inner">
          <span className="cos-brand">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
          </span>

          <h1 ref={titleRef} tabIndex={-1} className="os-serif-lg">
            {resultError ? 'Not ready yet.' : 'Building your sleep profile.'}
          </h1>

          {!resultError && (
            <ThermalCurveSvg profile={inferredProfile} theme="light" animated />
          )}

          {resultError ? (
            <>
              <div className="os-banner os-banner-error" role="alert">
                {resultError}
              </div>
              <div className="os-transition-actions">
                <button
                  type="button"
                  className="os-btn-ghost"
                  onClick={() => {
                    setResultError(null);
                    setAnalyzing(false);
                  }}
                >
                  ← Back
                </button>
                <button
                  type="button"
                  className="os-btn-primary"
                  onClick={() => void runResultTransition()}
                >
                  Try Again →
                </button>
              </div>
            </>
          ) : (
            <ul className="os-status-list">
              {TRANSITION_LINES.map((line, idx) => {
                const isDone = idx < statusLineIdx;
                const isActive = idx === statusLineIdx;
                return (
                  <li
                    key={line}
                    className={`os-status-item ${isDone ? 'is-done' : ''} ${
                      isActive ? 'is-active' : ''
                    }`.trim()}
                  >
                    <span className="os-status-dot" aria-hidden="true" />
                    <span>{line}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    );
  }

  const totalSteps = schema?.total_steps ?? DEFAULT_TOTAL_STEPS;
  const progressPct = Math.round(
    ((stepIndex + (isConfirming ? 1 : 0.45)) / totalSteps) * 100
  );
  const stepCounter = `${String(stepIndex + 1).padStart(2, '0')} / ${String(
    totalSteps
  ).padStart(2, '0')}`;

  return (
    <div className="os-quiz-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" aria-label="Orient Sleep home">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep" aria-hidden="true"> · </span>
            <span className="os-brand-sub">45s Quiz</span>
          </Link>
          <span className="os-step-counter tabular">{stepCounter}</span>
        </div>
      </header>

      <div
        className="os-progress-track"
        style={{
          gridTemplateColumns: `repeat(${totalSteps}, 1fr)`,
        }}
        role="progressbar"
        aria-valuenow={progressPct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`Question ${stepIndex + 1} of ${totalSteps}`}
      >
        {Array.from({ length: totalSteps }, (_, idx) => {
          const isDone = idx < stepIndex;
          const isCurrent = idx === stepIndex;
          const segClass = isDone
            ? 'os-progress-seg is-done'
            : isCurrent && isConfirming
              ? 'os-progress-seg is-confirming'
              : isCurrent
                ? 'os-progress-seg is-current'
                : 'os-progress-seg';
          return (
            <div key={idx} className={segClass}>
              <div className="os-progress-seg-fill" />
            </div>
          );
        })}
      </div>

      <div className="os-quiz-nav">
        <button
          type="button"
          className="os-btn-ghost"
          style={{ marginLeft: -12 }}
          onClick={handleBack}
        >
          ← Back
        </button>
        {canReturnToProfile && (
          <button
            type="button"
            className="os-btn-ghost"
            style={{ marginRight: -12, color: 'var(--ink-primary)' }}
            onClick={handleReturnToProfile}
          >
            Profile →
          </button>
        )}
      </div>

      <main className="os-quiz-main">
        {loading && (
          <div style={{ textAlign: 'center', padding: '48px 0' }}>
            <p className="os-eyebrow">LOADING QUIZ…</p>
          </div>
        )}

        {!loading && error && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div className="os-banner os-banner-error" role="alert">
              {error}
            </div>
            <button
              type="button"
              className="os-btn-primary"
              onClick={() => window.location.reload()}
            >
              Reload Quiz
            </button>
          </div>
        )}

        {!loading && !error && attemptLocked && (
          <div className="os-banner os-banner-info os-quiz-locked" role="status">
            <span>Answers locked.</span>
            <Link to="/offer">View Code →</Link>
          </div>
        )}

        {!loading && !error && currentQuestion && (
          <section
            key={`${currentQuestion.key}-${currentQuestion.branch_key}`}
            className={
              navDirection === 'back'
                ? 'os-question-stage os-question-stage-back'
                : 'os-question-stage'
            }
          >
            {stepIndex === 1 ? (
              <div className="os-adaptive-pill">
                <span className="os-adaptive-pill-dot" aria-hidden="true" />
                <span>{currentQuestion.eyebrow}</span>
              </div>
            ) : (
              <p className="os-eyebrow">{currentQuestion.eyebrow}</p>
            )}

            <h1 ref={titleRef} tabIndex={-1} className="os-question-title">{currentQuestion.title}</h1>
            {currentQuestion.subtitle && (
              <p className="os-question-subtitle">{currentQuestion.subtitle}</p>
            )}

            <div className="os-options-list" role="radiogroup" aria-label={currentQuestion.title}>
              {currentQuestion.options.map((option, idx) => {
                const isActiveConfirm = isConfirming && selectedIndex === option.index;
                const isSelected =
                  selectedIndex === option.index ||
                  (selectedIndex === null && answers[stepIndex] === option.index);
                const activeTabSlot =
                  focusedSlot >= 0 && focusedSlot < currentQuestion.options.length
                    ? focusedSlot
                    : 0;
                return (
                  <button
                    key={option.index}
                    ref={(el) => {
                      optionBtnRefs.current[idx] = el;
                    }}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    aria-disabled={attemptLocked || undefined}
                    tabIndex={idx === activeTabSlot ? 0 : -1}
                    className={`os-option-card ${isSelected ? 'is-selected' : ''} ${
                      isActiveConfirm ? 'is-confirming' : ''
                    }`.trim()}
                    onFocus={() => setFocusedSlot(idx)}
                    onClick={(event) => handleSelectOption(option.index, event.detail > 0)}
                  >
                    <span className="os-option-key" aria-hidden="true">
                      {isActiveConfirm ? '✓' : String(idx + 1)}
                    </span>
                    <span className="os-option-label">{option.label}</span>
                  </button>
                );
              })}
            </div>

            <div className="os-kbd-hint" aria-hidden="true">
              <kbd className="os-kbd">1</kbd>–<kbd className="os-kbd">{currentQuestion.options.length}</kbd>
              <span>or</span>
              <kbd className="os-kbd">↑↓</kbd>
              <kbd className="os-kbd">↵</kbd>
              <span>·</span>
              <kbd className="os-kbd">←</kbd>
              <span>back</span>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default QuizPage;
