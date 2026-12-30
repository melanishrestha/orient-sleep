import { useEffect, useRef, useState } from 'react';
import type { FormEvent, MouseEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { hasUnsavedAnswers, isCurrentAttempt, session } from '../api/session';
import { trackOnboardingEvent } from '../api/track';
import { useNightProfile } from '../api/quizSchema';
import type { OfferSummary, QuizResultResponse, SleepBrief } from '../api/types';
import { OrientMark } from '../components/OrientMark';
import { PartnerShareBar, PersonalSleepProfileChart } from '../components/PersonalSleepProfileChart';
import '../styles/consumer.css';
import '../styles/result-visual.css';

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          action?: string;
          theme?: 'light' | 'dark' | 'auto';
          size?: 'normal' | 'compact' | 'flexible';
          callback?: (token: string) => void;
          'expired-callback'?: () => void;
          'error-callback'?: () => void;
        }
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
  }
}

interface StoredOffer extends OfferSummary {
  email?: string;
  email_preview_html?: string | null;
  email_preview_text?: string | null;
  email_preview_subject?: string | null;
  unsubscribe_token?: string | null;
}

interface ClaimApiResponse {
  offer?: OfferSummary;
  offer_id?: string;
  code?: string;
  list_price_cents?: number;
  discount_cents?: number;
  final_price_cents?: number;
  arm?: 'random_holdout' | 'bandit';
  policy_version?: string;
  propensity_score?: number;
  is_retake_return?: boolean;
  redeemed?: boolean;
  email_status?: string;
  unsubscribe_token?: string | null;
  email_preview?: {
    subject?: string;
    html?: string;
    text?: string;
  } | null;
  email_preview_html?: string | null;
  email_preview_subject?: string | null;
}

const STORAGE_KEYS = {
  attemptId: 'orient_sleep_attempt_id',
  brief: 'orient_sleep_brief',
  answers: 'orient_sleep_answers',
  branchKey: 'orient_sleep_branch_key',
  email: 'orient_sleep_email',
  offer: 'orient_sleep_offer',
  step: 'orient_sleep_step',
};

function loadStoredBrief(
  attemptId: string | undefined,
  answers: Record<number, number> | null
): SleepBrief | null {
  if (!attemptId || !answers) return null;
  try {
    const raw = session.getItem(STORAGE_KEYS.brief);
    return raw ? (JSON.parse(raw) as SleepBrief) : null;
  } catch {
    return null;
  }
}

function normalizeAnswersMap(raw: unknown): Record<number, number> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const answers: Record<number, number> = {};
  for (let step = 0; step < 7; step += 1) {
    const value = (raw as Record<string, unknown>)[step];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 3) {
      return null;
    }
    answers[step] = value;
  }
  return answers;
}

function loadStoredAnswers(): Record<number, number> | null {
  try {
    const raw = session.getItem(STORAGE_KEYS.answers);
    if (!raw) return null;
    return normalizeAnswersMap(JSON.parse(raw));
  } catch {
    return null;
  }
}

// 'unsent' keeps the form open: claiming again with the same email retries the send.
function loadOfferState(): 'none' | 'ready' | 'unsent' {
  try {
    const raw = session.getItem(STORAGE_KEYS.offer);
    const parsed = raw ? (JSON.parse(raw) as Partial<StoredOffer> | null) : null;
    if (typeof parsed?.code !== 'string' || !parsed.code.trim()) return 'none';
    return parsed.email_status === 'failed' ? 'unsent' : 'ready';
  } catch {
    return 'none';
  }
}

const CLAIM_FAILED = 'Could not get your code. Try again.';

/** Our own words for a refused claim. The server's text never reaches the page. */
function claimProblem(status: number, code: unknown): string {
  if (code === 'attempt_already_claimed') return 'This quiz already has a code. Use the same email.';
  if (code === 'quiz_incomplete') return 'Finish the quiz first.';
  if (code === 'turnstile_required' || code === 'turnstile_failed') return 'Human check failed. Try again.';
  if (status === 429) return 'Too many tries. Wait a minute.';
  if (status === 404) return 'Your session expired. Take the quiz again.';
  if (status === 400) return 'Check your email and try again.';
  return CLAIM_FAILED;
}

// Same rules as the server's canonical_email, so the tick never vouches for a rejected address.
function isMailable(email: string): boolean {
  const [local = '', domain = '', ...rest] = email.split('@');
  const labels = domain.split('.');
  return (
    rest.length === 0 &&
    email.length <= 254 &&
    /^[^\s<>"',\\]+$/.test(local) &&
    !/^\.|\.\.|\.$/.test(local) &&
    labels.length > 1 &&
    labels.every((label) => /^[a-z0-9\u0080-\uffff-]+$/i.test(label) && !/^-|-$/.test(label)) &&
    !/^\d+$/.test(labels[labels.length - 1] ?? '')
  );
}

function extractOfferFromResponse(
  raw: ClaimApiResponse,
  email: string
): StoredOffer {
  const base = raw.offer ?? (raw as unknown as OfferSummary);
  return {
    offer_id: base.offer_id,
    code: base.code,
    list_price_cents: base.list_price_cents,
    discount_cents: base.discount_cents,
    final_price_cents: base.final_price_cents,
    arm: base.arm,
    policy_version: base.policy_version,
    propensity_score: base.propensity_score,
    is_retake_return: Boolean(base.is_retake_return),
    redeemed: Boolean(base.redeemed),
    email_status: base.email_status || 'preview',
    email,
    email_preview_html:
      raw.email_preview?.html ?? raw.email_preview_html ?? null,
    email_preview_text: raw.email_preview?.text ?? null,
    email_preview_subject:
      raw.email_preview?.subject ?? raw.email_preview_subject ?? null,
    unsubscribe_token: raw.unsubscribe_token ?? null,
  };
}

function useTurnstile(hasBrief: boolean) {
  const [emailPreview, setEmailPreview] = useState(false);
  const [siteKey, setSiteKey] = useState<string | null>();
  const [verificationError, setVerificationError] = useState(false);
  const [token, setToken] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const scriptRetries = useRef(0);

  function retryVerification() {
    setToken('');
    setVerificationError(false);
    setSiteKey(undefined);
  }

  function resetVerification() {
    setToken('');
    if (widgetIdRef.current) {
      try {
        window.turnstile?.reset(widgetIdRef.current);
      } catch {
        setVerificationError(true);
      }
    }
  }

  useEffect(() => {
    if (!hasBrief || siteKey !== undefined || verificationError) return;
    let cancelled = false;
    fetch('/api/config', { cache: 'no-store', signal: AbortSignal.timeout(10_000) })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const config = await res.json();
        if (cancelled) return;
        setEmailPreview(config?.email_live === false);
        if (config?.turnstile_enabled === false && config.turnstile_site_key == null) {
          setSiteKey(null);
        } else if (
          config?.turnstile_enabled === true &&
          typeof config.turnstile_site_key === 'string' &&
          config.turnstile_site_key.trim()
        ) {
          setSiteKey(config.turnstile_site_key.trim());
        } else {
          setVerificationError(true);
        }
      })
      .catch(() => {
        if (!cancelled) setVerificationError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [hasBrief, siteKey, verificationError]);

  useEffect(() => {
    const box = boxRef.current;
    if (!siteKey || !box || verificationError) return;

    let cancelled = false;
    let script: HTMLScriptElement | null = null;
    let timeout: number | undefined;
    const failVerification = () => {
      if (cancelled) return;
      setToken('');
      setVerificationError(true);
    };
    const failLoad = () => {
      scriptRetries.current += 1;
      script?.remove();
      failVerification();
    };
    const mountWidget = () => {
      window.clearTimeout(timeout);
      if (cancelled) return;
      if (!window.turnstile) return failLoad();
      try {
        widgetIdRef.current = window.turnstile.render(box, {
          sitekey: siteKey,
          action: 'offer_claim',
          theme: 'light',
          size: box.clientWidth < 300 ? 'compact' : 'flexible',
          callback: (value) => {
            if (!cancelled) setToken(value);
          },
          'expired-callback': () => {
            if (!cancelled) setToken('');
          },
          'error-callback': failVerification,
        });
      } catch {
        failVerification();
      }
    };

    if (window.turnstile) {
      mountWidget();
    } else {
      script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      if (scriptRetries.current) script.src += `&retry=${scriptRetries.current}`;
      script.async = true;
      script.dataset.orientTurnstile = '1';
      script.addEventListener('load', mountWidget);
      script.addEventListener('error', failLoad);
      timeout = window.setTimeout(failLoad, 10_000);
      document.head.appendChild(script);
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      script?.removeEventListener('load', mountWidget);
      script?.removeEventListener('error', failLoad);
      if (!window.turnstile) script?.remove();
      if (widgetIdRef.current) {
        try {
          window.turnstile?.remove(widgetIdRef.current);
        } catch {
          // ignore
        }
        widgetIdRef.current = null;
      }
    };
  }, [siteKey, verificationError]);

  return {
    boxRef,
    emailPreview,
    siteKey,
    token,
    verificationError,
    retryVerification,
    resetVerification,
    ready: !verificationError && (siteKey === null || Boolean(siteKey && token)),
  };
}

export function ResultPage() {
  const navigate = useNavigate();
  const attemptId = session.getItem(STORAGE_KEYS.attemptId)?.trim();
  const [answers, setAnswers] = useState(loadStoredAnswers);
  const [brief, setBrief] = useState(() => loadStoredBrief(attemptId, answers));
  const night = useNightProfile(answers);
  const [offerState] = useState(loadOfferState);
  const [recovery, setRecovery] = useState<'loading' | 'required' | 'error'>(
    // An edit that never saved leaves the server on the older answers, so its result is stale
    () => (attemptId && !hasUnsavedAnswers() ? 'loading' : 'required')
  );

  const quizStarted = Boolean(attemptId) && Number(session.getItem(STORAGE_KEYS.step)) > 0;

  const [email, setEmail] = useState<string>(
    () => session.getItem(STORAGE_KEYS.email) ?? ''
  );
  const reminderKey = `orient_sleep_reminder:${attemptId}`;
  const [reminderOptIn, setReminderOptIn] = useState(
    () => session.getItem(reminderKey) !== 'false'
  );
  const [website, setWebsite] = useState<string>('');
  const verification = useTurnstile(Boolean(brief) && offerState !== 'ready');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [claimError, setClaimError] = useState<string | null>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (brief || !attemptId || recovery !== 'loading') return;
    let cancelled = false;

    fetch('/api/quiz/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attempt_id: attemptId }),
      signal: AbortSignal.timeout(30_000),
    })
      .then(async (res) => {
        if (res.status === 400 || res.status === 404) {
          if (!cancelled) setRecovery('required');
          return;
        }
        if (!res.ok) throw new Error();
        const data = (await res.json()) as SleepBrief | QuizResultResponse;
        let resolvedBrief: SleepBrief;
        let resolvedAnswers: Record<number, number> | null = null;
        let resolvedBranchKey: string | null = null;

        if ('brief' in data) {
          resolvedBrief = data.brief;
          resolvedAnswers = normalizeAnswersMap(data.answers);
          const trimmedBranch =
            typeof data.branch_key === 'string' ? data.branch_key.trim() : '';
          if (trimmedBranch) {
            resolvedBranchKey = trimmedBranch;
          }
        } else {
          resolvedBrief = data;
        }

        if (!resolvedBrief?.headline || (!resolvedAnswers && !answers)) throw new Error();
        // A reply for an attempt the browser has left, or for answers edited since, is not this result
        if (!cancelled && (!isCurrentAttempt(attemptId) || hasUnsavedAnswers())) {
          setRecovery('required');
          return;
        }
        if (!cancelled) {
          session.setItem(STORAGE_KEYS.brief, JSON.stringify(resolvedBrief));
          setBrief(resolvedBrief);
          if (resolvedAnswers) {
            session.setItem(STORAGE_KEYS.answers, JSON.stringify(resolvedAnswers));
            setAnswers(resolvedAnswers);
          }
          if (resolvedBranchKey) session.setItem(STORAGE_KEYS.branchKey, resolvedBranchKey);
        }
      })
      .catch(() => {
        if (!cancelled) setRecovery('error');
      });

    return () => {
      cancelled = true;
    };
  }, [answers, attemptId, brief, recovery]);

  const trimmedEmail = email.trim();
  const isEmailValid = isMailable(trimmedEmail);

  function jumpToClaim(e: MouseEvent<HTMLAnchorElement>) {
    e.preventDefault();
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    emailRef.current?.focus({ preventScroll: true });
    document
      .getElementById('claim-gate')
      ?.scrollIntoView({ behavior: calm ? 'auto' : 'smooth' });
  }

  async function handleClaimOffer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting || !verification.ready) return;

    if (trimmedEmail !== email) setEmail(trimmedEmail);
    if (!isEmailValid) {
      setClaimError('Enter a valid email.');
      emailRef.current?.focus();
      return;
    }

    if (!attemptId) {
      setClaimError('Your session expired. Take the quiz again.');
      return;
    }

    setSubmitting(true);
    setClaimError(null);
    let failureMessage = CLAIM_FAILED;

    try {
      const res = await fetch('/api/offer/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attempt_id: attemptId,
          email: trimmedEmail,
          reminder_opt_in: reminderOptIn,
          website,
          ...(verification.siteKey ? { 'cf-turnstile-response': verification.token } : {}),
        }),
        signal: AbortSignal.timeout(30_000),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 403 && data?.code === 'turnstile_required') {
          verification.retryVerification();
        }
        failureMessage = claimProblem(res.status, data?.code);
        throw new Error();
      }

      if (!data) throw new Error();
      const storedOffer = extractOfferFromResponse(data, trimmedEmail);
      if (!storedOffer.code || !storedOffer.offer_id) throw new Error();

      session.setItem(STORAGE_KEYS.email, trimmedEmail);
      session.setItem(STORAGE_KEYS.offer, JSON.stringify(storedOffer));

      window.scrollTo(0, 0);
      navigate('/offer');
    } catch {
      verification.resetVerification();
      setClaimError(failureMessage);
    } finally {
      setSubmitting(false);
    }
  }

  // The note under the actions already says this is not a diagnosis
  const verdict = (brief?.pattern_summary ?? '')
    .replace(/^non-diagnostic:\s*/i, '')
    .replace(/^./, (first) => first.toUpperCase());

  return (
    <div className="os-page os-result-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep" aria-hidden="true"> · </span>
            <span className="os-brand-sub">Sleep Summary</span>
          </Link>
          {offerState !== 'none' ? (
            <Link to="/offer" className="os-team-link">
              View Code →
            </Link>
          ) : brief && (
            <Link to="/quiz?review=1" className="os-team-link">
              Review Quiz
            </Link>
          )}
        </div>
      </header>

      <main className="os-container-brief">
        {!brief && recovery === 'loading' && (
          <div className="os-surface-card os-result-loading" role="status" aria-label="Loading your summary">
            <span /><span /><span /><span />
          </div>
        )}

        {!brief && recovery === 'error' && (
          <div className="os-surface-card">
            <h1 className="os-serif-md" role="alert">Could not load your summary.</h1>
            <button type="button" className="os-btn-primary" onClick={() => setRecovery('loading')}>
              Try Again
            </button>
          </div>
        )}

        {!brief && recovery === 'required' && (
          <div className="os-surface-card">
            <h1 className="os-serif-md">
              {quizStarted ? 'Finish the quiz first.' : 'Take the quiz first.'}
            </h1>
            <Link to="/quiz" className="os-btn-primary">
              {quizStarted ? 'Continue Quiz →' : 'Start Quiz →'}
            </Link>
          </div>
        )}

        {brief && (
          <>
            <article className="rp-sheet">
              <div className="rp-top-bar">
                <span className="rp-eyebrow">
                  QUIZ ESTIMATE
                </span>
                <span
                  className={`rp-ai-pill ${
                    brief.result_source === 'claude' ? 'is-claude' : 'is-fallback'
                  }`}
                >
                  <span className="rp-ai-dot" aria-hidden="true" />
                  Based on 7 answers
                </span>
              </div>

              <div className="rp-head">
                <h1 className="rp-title">{brief.headline}</h1>
                <p className="rp-verdict">{verdict}</p>
                {offerState === 'ready' ? (
                  <Link to="/offer" className="os-btn-primary os-result-cta">
                    View My Code →
                  </Link>
                ) : (
                  <a href="#claim-gate" className="os-btn-primary os-result-cta" onClick={jumpToClaim}>
                    Get discount code ↓
                  </a>
                )}
              </div>

              {night && answers && <PersonalSleepProfileChart night={night} answers={answers} />}

              <div className="rp-actions-grid">
                <div className="rp-action-card">
                  <span className="rp-action-label">TRY TONIGHT</span>
                  <p className="rp-action-text">{brief.tonight_experiment}</p>
                </div>

                <div className="rp-action-card is-accent">
                  <span className="rp-action-label">WORTH CHECKING</span>
                  <p className="rp-action-text">“{brief.advisor_question}”</p>
                </div>
              </div>

              <p className="os-offer-note">
                Estimated from your quiz, not a recording. Warmth near a wake-up is not proof it was
                the reason. Not a diagnosis of sleep apnea or any sleep disorder, and not medical advice.
              </p>

              <details
                className="rp-details"
                onToggle={(e) =>
                  trackOnboardingEvent('result_details_toggled', {
                    open: e.currentTarget.open,
                  })
                }
              >
                <summary className="rp-details-summary">
                  What a one-night test would show
                </summary>
                <div className="rp-details-body">
                  <div className="rp-detail-block">
                    <h3>Background</h3>
                    <p>{brief.physiology_insight}</p>
                  </div>
                  <div className="rp-detail-block">
                    <h3>What a recording adds</h3>
                    <p>{brief.patch_value}</p>
                  </div>
                </div>
              </details>
            </article>

            {offerState !== 'ready' && <section
              id="claim-gate"
              className="os-surface-card"
              aria-labelledby="unlock-heading"
            >
              <h2 id="unlock-heading" className="os-serif-md">
                Get your discount code
              </h2>

              <form
                onSubmit={handleClaimOffer}
                style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
                noValidate
              >
                <div className="os-field">
                  <label htmlFor="os-claim-email" className="os-label">
                    Email
                  </label>
                  <p id="os-claim-note" className="os-offer-note">
                    Test-mode demo. No charge, nothing ships.{' '}
                    {verification.emailPreview
                      ? 'The email preview includes your code and Sleep Brief. No email will be sent.'
                      : 'The email includes your code and Sleep Brief.'}
                  </p>
                  <div className="os-input-wrap">
                    <input
                      ref={emailRef}
                      id="os-claim-email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      placeholder="you@example.com"
                      className={`os-input ${isEmailValid ? 'os-input-with-badge' : ''}`}
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value.replace(/\s+/g, ''));
                        if (claimError) setClaimError(null);
                      }}
                      onBlur={() => setEmail((v) => v.trim())}
                      required
                      aria-invalid={Boolean(claimError) && !isEmailValid}
                      aria-describedby={claimError ? 'os-claim-note os-claim-error' : 'os-claim-note'}
                    />
                    {isEmailValid && !claimError && (
                      <span className="os-input-valid-badge" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </div>
                  {claimError && (
                    <div id="os-claim-error" className="os-banner os-banner-error" role="alert">
                      {claimError}
                    </div>
                  )}
                </div>

                <label className="os-checkbox-row">
                  <input
                    type="checkbox"
                    checked={reminderOptIn}
                    onChange={(e) => {
                      setReminderOptIn(e.target.checked);
                      session.setItem(reminderKey, String(e.target.checked));
                    }}
                  />
                  <span>
                    Remind me once if unused after 48 hours
                  </span>
                </label>

                <input
                  type="text"
                  name="website"
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                  tabIndex={-1}
                  autoComplete="off"
                  aria-hidden="true"
                  style={{
                    position: 'absolute',
                    left: '-9999px',
                    width: 1,
                    height: 1,
                    opacity: 0,
                    pointerEvents: 'none',
                  }}
                />

                {verification.verificationError ? (
                  <button
                    type="button"
                    className="os-btn-secondary"
                    onClick={verification.retryVerification}
                  >
                    Retry verification
                  </button>
                ) : verification.siteKey && (
                  <div ref={verification.boxRef} aria-label="Human verification" />
                )}

                <button
                  type="submit"
                  className="os-btn-primary"
                  disabled={!verification.ready}
                  aria-disabled={submitting}
                >
                  {submitting ? 'Getting your code…' : 'Get My Code →'}
                </button>
              </form>
            </section>}

            <PartnerShareBar profileKey={brief.curve_profile} />
          </>
        )}
      </main>
    </div>
  );
}
