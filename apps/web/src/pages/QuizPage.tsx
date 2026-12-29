import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import type { QuizQuestion, QuizSchemaResponse, SleepBrief } from '../api/types';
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
    };

type NavDirection = 'forward' | 'back';

const STORAGE_KEYS = {
  visitorId: 'orient_sleep_visitor_id',
  attemptId: 'orient_sleep_attempt_id',
  attribution: 'orient_sleep_attribution',
  answers: 'orient_sleep_answers',
  step: 'orient_sleep_step',
  brief: 'orient_sleep_brief',
};

const HIT_CONFIRM_MS = 160;
const RETARGET_CONFIRM_MS = 120;

const TRANSITION_LINES = [
  'Mapping your overnight thermal signature…',
  'Cross-referencing thermoregulation physiology…',
  'Preparing your Sleep Brief & advisor questions…',
];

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

function loadStoredAnswers(): Record<number, number> {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.answers);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, number>;
    const out: Record<number, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      const idx = Number(k);
      if (!Number.isNaN(idx) && typeof v === 'number') {
        out[idx] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function loadStoredStep(): number {
  const raw = sessionStorage.getItem(STORAGE_KEYS.step);
  const parsed = raw ? Number(raw) : 0;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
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

export function QuizPage() {
  const navigate = useNavigate();

  const [schema, setSchema] = useState<QuizSchemaResponse | null>(null);
  const [attemptId, setAttemptId] = useState<string | null>(() =>
    sessionStorage.getItem(STORAGE_KEYS.attemptId)
  );
  const [answers, setAnswers] = useState<Record<number, number>>(loadStoredAnswers);
  const [stepIndex, setStepIndex] = useState<number>(loadStoredStep);
  const [navDirection, setNavDirection] = useState<NavDirection>('forward');
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [isConfirming, setIsConfirming] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Labor illusion transition state
  const [analyzing, setAnalyzing] = useState(false);
  const [statusLineIdx, setStatusLineIdx] = useState(0);
  const [resultError, setResultError] = useState<string | null>(null);

  // Synchronous game-feel refs: prevent double-tap races, support favor-the-shooter retargeting & clean unmount
  const stepShownAtRef = useRef<number>(performance.now());
  const inFlightVisitRef = useRef<Promise<string> | null>(null);
  const pendingAnswersRef = useRef<Set<Promise<void>>>(new Set());
  const confirmTimerRef = useRef<number | null>(null);
  const confirmingStepRef = useRef<number | null>(null);
  const confirmingOptionRef = useRef<number | null>(null);
  const answersRef = useRef<Record<number, number>>(answers);

  useEffect(() => {
    answersRef.current = answers;
  }, [answers]);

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
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            visitor_id: existingVisitor || null,
            attribution: extractAttribution(),
          }),
        });
        if (!res.ok) {
          throw new Error(`Could not initialize audit session (${res.status})`);
        }
        const data = (await res.json()) as StartVisitResponse;
        sessionStorage.setItem(STORAGE_KEYS.visitorId, data.visitor_id);
        sessionStorage.setItem(STORAGE_KEYS.attemptId, data.attempt_id);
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

    async function init() {
      setLoading(true);
      setError(null);
      try {
        const [loadedSchema] = await Promise.all([
          api.getQuizSchema(),
          ensureAttempt(),
        ]);

        if (!cancelled) {
          setSchema(loadedSchema);
          setStepIndex((prev) =>
            Math.min(Math.max(prev, 0), Math.max(0, loadedSchema.total_steps - 1))
          );
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error
              ? err.message
              : 'Unable to load the Night Audit right now.'
          );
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

  const runResultTransition = useCallback(
    async (providedAttemptId?: string) => {
      setAnalyzing(true);
      setResultError(null);
      setStatusLineIdx(0);

      const t1 = window.setTimeout(() => setStatusLineIdx(1), 480);
      const t2 = window.setTimeout(() => setStatusLineIdx(2), 980);

      const minDuration = new Promise<void>((resolve) => {
        window.setTimeout(resolve, 1480);
      });

      try {
        const activeAttemptId =
          providedAttemptId ||
          attemptId ||
          sessionStorage.getItem(STORAGE_KEYS.attemptId) ||
          (await ensureAttempt());

        // Drain every in-flight answer write before asking the backend for the Sleep Brief
        if (pendingAnswersRef.current.size > 0) {
          await Promise.allSettled(Array.from(pendingAnswersRef.current));
        }

        const [res] = await Promise.all([
          fetch('/api/quiz/result', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ attempt_id: activeAttemptId }),
          }),
          minDuration,
        ]);

        if (!res.ok) {
          const text = await res.text();
          throw new Error(text || `Unable to build your Sleep Brief (${res.status})`);
        }

        const raw = (await res.json()) as ResultApiResponse;
        const brief = normalizeBrief(raw);
        sessionStorage.setItem(STORAGE_KEYS.brief, JSON.stringify(brief));

        window.clearTimeout(t1);
        window.clearTimeout(t2);
        navigate('/result');
      } catch (err) {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
        setResultError(
          err instanceof Error
            ? err.message
            : 'Something interrupted your Sleep Brief generation.'
        );
      }
    },
    [attemptId, ensureAttempt, navigate]
  );

  const persistAnswerOptimistic = useCallback(
    (committedStep: number, committedOption: number, latencyMs: number) => {
      const task = (async () => {
        const activeAttempt =
          attemptId ??
          sessionStorage.getItem(STORAGE_KEYS.attemptId) ??
          (await ensureAttempt());

        const res = await fetch('/api/quiz/answer', {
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
          throw new Error(`Answer save failed (${res.status})`);
        }
      })().catch(() => {
        // Non-blocking mid-quiz; final /api/quiz/result syncs with persisted backend state
      });

      pendingAnswersRef.current.add(task);
      void task.finally(() => {
        pendingAnswersRef.current.delete(task);
      });
    },
    [attemptId, ensureAttempt]
  );

  const handleBack = useCallback(() => {
    if (analyzing) return;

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
    (optionIndex: number) => {
      if (analyzing || !schema || !currentQuestion) return;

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
      const nextAnswers: Record<number, number> = {
        ...prevAnswers,
        [stepIndex]: optionIndex,
      };

      // If Q1 changed, reset Q2 since its adaptive branch changed
      if (stepIndex === 0 && prevAnswers[0] !== optionIndex) {
        delete nextAnswers[1];
      }

      answersRef.current = nextAnswers;
      setAnswers(nextAnswers);
      sessionStorage.setItem(STORAGE_KEYS.answers, JSON.stringify(nextAnswers));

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

  // Instant keyboard shortcuts: 1-4 to select option, Backspace to go back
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

      if (e.key === 'Backspace') {
        e.preventDefault();
        handleBack();
        return;
      }

      if (e.key >= '1' && e.key <= '4') {
        const slot = Number(e.key) - 1;
        const option = currentQuestion?.options[slot];
        if (option) {
          e.preventDefault();
          handleSelectOption(option.index);
        }
      }
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loading, analyzing, error, currentQuestion, handleBack, handleSelectOption]);

  if (analyzing) {
    const inferredProfile = curveProfileForQ1(answers[0]);

    return (
      <div className="os-transition-screen">
        <div className="os-transition-inner">
          <div>
            <p className="os-eyebrow os-eyebrow-dark">
              ORIENT SLEEP · ANALYZING YOUR 7-STEP NIGHT AUDIT
            </p>
            <h1
              className="os-serif-lg"
              style={{ color: 'var(--ink-on-dark)', marginTop: 10 }}
            >
              Building your personalized Sleep Brief.
            </h1>
          </div>

          <ThermalCurveSvg profile={inferredProfile} theme="dark" animated />

          <ul className="os-status-list" aria-live="polite">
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

          {resultError && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="os-banner os-banner-error" role="alert">
                {resultError}
              </div>
              <button
                type="button"
                className="os-btn-primary os-btn-primary-on-dark"
                onClick={() => {
                  const id = attemptId ?? sessionStorage.getItem(STORAGE_KEYS.attemptId) ?? undefined;
                  void runResultTransition(id);
                }}
              >
                Retry Sleep Brief →
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const totalSteps = schema?.total_steps ?? 7;
  const progressPct = Math.max(
    14,
    Math.min(100, Math.round(((stepIndex + (isConfirming ? 1 : 0.45)) / totalSteps) * 100))
  );
  const stepCounter = `${String(stepIndex + 1).padStart(2, '0')} / ${String(
    totalSteps
  ).padStart(2, '0')}`;
  const remainingSec = Math.max(5, (totalSteps - stepIndex) * 5);

  return (
    <div className="os-quiz-page">
      <div
        className="os-progress-track"
        style={{ gridTemplateColumns: `repeat(${totalSteps}, 1fr)` }}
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

      <header className="os-quiz-nav">
        <button
          type="button"
          className="os-btn-ghost"
          onClick={handleBack}
        >
          ← Back
        </button>
        <div className="os-step-meta">
          <span className="os-step-eta tabular">~{remainingSec}s left</span>
          <span className="os-step-counter tabular">{stepCounter}</span>
        </div>
      </header>

      <main className="os-quiz-main">
        {loading && (
          <div style={{ textAlign: 'center', padding: '48px 0' }}>
            <p className="os-eyebrow">LOADING NIGHT AUDIT…</p>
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
              Reload Audit
            </button>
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

            <h1 className="os-question-title">{currentQuestion.title}</h1>
            {currentQuestion.subtitle && (
              <p className="os-question-subtitle">{currentQuestion.subtitle}</p>
            )}

            <div className="os-options-list" role="radiogroup" aria-label={currentQuestion.title}>
              {currentQuestion.options.map((option, idx) => {
                const isActiveConfirm = isConfirming && selectedIndex === option.index;
                const isSelected =
                  selectedIndex === option.index ||
                  (selectedIndex === null && answers[stepIndex] === option.index);
                return (
                  <button
                    key={option.index}
                    type="button"
                    role="radio"
                    aria-checked={isSelected}
                    className={`os-option-card ${isSelected ? 'is-selected' : ''} ${
                      isActiveConfirm ? 'is-confirming' : ''
                    }`.trim()}
                    onClick={() => handleSelectOption(option.index)}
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
              <span>Press</span>
              <kbd className="os-kbd">1</kbd>–<kbd className="os-kbd">{currentQuestion.options.length}</kbd>
              <span>to answer</span>
              <span>·</span>
              <kbd className="os-kbd">⌫</kbd>
              <span>back</span>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default QuizPage;
