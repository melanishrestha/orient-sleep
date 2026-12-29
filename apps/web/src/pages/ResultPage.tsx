import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { trackOnboardingEvent } from '../api/track';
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
};

function loadStoredBrief(
  attemptId: string | undefined,
  answers: Record<number, number> | null
): SleepBrief | null {
  if (!attemptId || !answers) return null;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.brief);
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
    const raw = sessionStorage.getItem(STORAGE_KEYS.answers);
    if (!raw) return null;
    return normalizeAnswersMap(JSON.parse(raw));
  } catch {
    return null;
  }
}

function loadStoredBranchKey(): string | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.branchKey);
    const trimmed = raw?.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function hasStoredOffer(): boolean {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.offer);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { code?: unknown } | null;
    return Boolean(
      parsed && typeof parsed.code === 'string' && parsed.code.trim().length > 0
    );
  } catch {
    return false;
  }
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
  const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId)?.trim();
  const [answers, setAnswers] = useState(loadStoredAnswers);
  const [brief, setBrief] = useState(() => loadStoredBrief(attemptId, answers));
  const [branchKey, setBranchKey] = useState<string | null>(loadStoredBranchKey);
  const [hasClaimedOffer, setHasClaimedOffer] = useState<boolean>(hasStoredOffer);
  const [recovery, setRecovery] = useState<'loading' | 'required' | 'error'>(
    attemptId ? 'loading' : 'required'
  );

  const [email, setEmail] = useState<string>(
    () => sessionStorage.getItem(STORAGE_KEYS.email) ?? ''
  );
  const reminderKey = `orient_sleep_reminder:${attemptId}`;
  const [reminderOptIn, setReminderOptIn] = useState(
    () => sessionStorage.getItem(reminderKey) !== 'false'
  );
  const [website, setWebsite] = useState<string>('');
  const verification = useTurnstile(Boolean(brief));
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [claimError, setClaimError] = useState<string | null>(null);

  useEffect(() => {
    if (brief || !attemptId || recovery !== 'loading') return;
    let cancelled = false;

    fetch('/api/quiz/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attempt_id: attemptId }),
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
        if (!cancelled) {
          try {
            sessionStorage.setItem(
              STORAGE_KEYS.brief,
              JSON.stringify(resolvedBrief)
            );
            if (resolvedAnswers) {
              sessionStorage.setItem(
                STORAGE_KEYS.answers,
                JSON.stringify(resolvedAnswers)
              );
            }
            if (resolvedBranchKey) {
              sessionStorage.setItem(STORAGE_KEYS.branchKey, resolvedBranchKey);
            }
          } catch {
            // ignore storage quota restrictions
          }
          setBrief(resolvedBrief);
          if (resolvedAnswers) {
            setAnswers(resolvedAnswers);
          }
          if (resolvedBranchKey) {
            setBranchKey(resolvedBranchKey);
          }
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
  const isEmailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail);

  async function handleClaimOffer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting || !verification.ready) return;

    if (trimmedEmail !== email) setEmail(trimmedEmail);
    if (!isEmailValid) {
      setClaimError('Please enter a valid email address to receive your code.');
      return;
    }

    if (!attemptId) {
      setClaimError('Your sleep quiz session expired. Please complete the sleep quiz again.');
      return;
    }

    setSubmitting(true);
    setClaimError(null);
    let failureMessage = 'Could not unlock your discount right now.';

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
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if (res.status === 403 && data?.code === 'turnstile_required') {
          verification.retryVerification();
        }
        const message = data?.error || data?.message;
        if (typeof message === 'string' && message) failureMessage = message;
        throw new Error();
      }

      if (!data) throw new Error();
      const storedOffer = extractOfferFromResponse(data, trimmedEmail);
      if (!storedOffer.code || !storedOffer.offer_id) throw new Error();

      sessionStorage.setItem(STORAGE_KEYS.email, trimmedEmail);
      sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(storedOffer));
      setHasClaimedOffer(true);

      window.scrollTo(0, 0);
      navigate('/offer');
    } catch {
      verification.resetVerification();
      setClaimError(failureMessage);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep" aria-hidden="true"> · </span>
            <span className="os-brand-sub">Sleep Summary</span>
          </Link>
          {hasClaimedOffer ? (
            <Link to="/offer" className="os-team-link">
              View Code →
            </Link>
          ) : (
            <Link to="/quiz?review=1" className="os-team-link">
              Review Quiz
            </Link>
          )}
        </div>
      </header>

      <main className="os-container-brief">
        {!brief && recovery === 'loading' && (
          <div className="os-surface-card" style={{ textAlign: 'center' }}>
            <p className="os-eyebrow">LOADING SUMMARY…</p>
          </div>
        )}

        {!brief && recovery === 'error' && (
          <div className="os-surface-card">
            <div className="os-banner os-banner-error" role="alert">
              Unable to recover your sleep profile.
            </div>
            <button type="button" className="os-btn-primary" onClick={() => setRecovery('loading')}>
              Try Again
            </button>
          </div>
        )}

        {!brief && recovery === 'required' && (
          <div className="os-surface-card">
            <p className="os-eyebrow">QUIZ REQUIRED</p>
            <h1 className="os-serif-md">
              Take the 45-second quiz first.
            </h1>
            <Link to="/quiz" className="os-btn-primary">
              Start Quiz →
            </Link>
          </div>
        )}

        {brief && (
          <>
            <article className="rp-sheet">
              <div className="rp-top-bar">
                <span className="rp-eyebrow">
                  SLEEP PROFILE · NON-DIAGNOSTIC
                </span>
                <span
                  className={`rp-ai-pill ${
                    brief.result_source === 'claude' ? 'is-claude' : 'is-fallback'
                  }`}
                >
                  <span className="rp-ai-dot" aria-hidden="true" />
                  {brief.result_source === 'claude'
                    ? 'Personalized · 7 answers'
                    : 'Pattern Match · 7 answers'}
                </span>
              </div>

              <div className="rp-head">
                <h1 className="rp-title">{brief.headline}</h1>
                <p className="rp-verdict">{brief.pattern_summary}</p>
                <a
                  href="#claim-gate"
                  className="rp-jump-cta"
                  style={{ marginTop: 4 }}
                >
                  Get $25 kit code ↓
                </a>
              </div>

              <PersonalSleepProfileChart
                answers={answers}
                branchKey={branchKey}
                brief={brief}
                hideShareBar
              />

              <div className="rp-actions-grid">
                <div className="rp-action-card">
                  <span className="rp-action-label">TRY TONIGHT</span>
                  <p className="rp-action-text">{brief.tonight_experiment}</p>
                </div>

                <div className="rp-action-card is-accent">
                  <span className="rp-action-label">ASK ADVISOR</span>
                  <p className="rp-action-text">“{brief.advisor_question}”</p>
                </div>
              </div>

              <details
                className="rp-details"
                onToggle={(e) =>
                  trackOnboardingEvent('result_details_toggled', {
                    open: e.currentTarget.open,
                  })
                }
              >
                <summary className="rp-details-summary">
                  How the $25 patch works
                </summary>
                <div className="rp-details-body">
                  <div className="rp-detail-block">
                    <h3>Why this happens</h3>
                    <p>{brief.physiology_insight}</p>
                  </div>
                  <div className="rp-detail-block">
                    <h3>What the patch measures</h3>
                    <p>{brief.patch_value}</p>
                  </div>
                </div>
              </details>
            </article>

            <section
              id="claim-gate"
              className="os-surface-card"
              aria-labelledby="unlock-heading"
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <p className="os-eyebrow">SINGLE-USE CODE · $25 KIT</p>
                <h2 id="unlock-heading" className="os-serif-md">
                  Get your $25 kit code
                </h2>
              </div>

              <form
                onSubmit={handleClaimOffer}
                style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
                noValidate
              >
                <div className="os-field">
                  <label htmlFor="os-claim-email" className="os-label">
                    Email
                  </label>
                  <div className="os-input-wrap">
                    <input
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
                    />
                    {isEmailValid && (
                      <span
                        className="os-input-valid-badge"
                        aria-label="Valid email address"
                      >
                        ✓
                      </span>
                    )}
                  </div>
                </div>

                <label className="os-checkbox-row">
                  <input
                    type="checkbox"
                    checked={reminderOptIn}
                    onChange={(e) => {
                      setReminderOptIn(e.target.checked);
                      sessionStorage.setItem(reminderKey, String(e.target.checked));
                    }}
                  />
                  <span>
                    1 reminder in 48h if unused · 1-click opt-out
                  </span>
                </label>

                {claimError && (
                  <div className="os-banner os-banner-error" role="alert">
                    {claimError}
                  </div>
                )}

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
                  disabled={submitting || !verification.ready}
                >
                  {submitting ? 'Sending your code…' : 'Email My Code →'}
                </button>
              </form>
            </section>

            <PartnerShareBar profileKey={brief.curve_profile} />
          </>
        )}
      </main>
    </div>
  );
}

export default ResultPage;
