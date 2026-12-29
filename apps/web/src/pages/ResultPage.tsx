import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { OfferSummary, QuizResultResponse, SleepBrief } from '../api/types';
import { PersonalSleepProfileChart } from '../components/PersonalSleepProfileChart';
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

function loadStoredBrief(): SleepBrief | null {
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
  const out: Record<number, number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const idx = Number(k);
    if (
      Number.isInteger(idx) &&
      idx >= 0 &&
      typeof v === 'number' &&
      Number.isFinite(v)
    ) {
      out[idx] = v;
      count += 1;
    }
  }
  return count > 0 ? out : null;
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

export function ResultPage() {
  const navigate = useNavigate();

  const [brief, setBrief] = useState<SleepBrief | null>(loadStoredBrief);
  const [answers, setAnswers] = useState<Record<number, number> | null>(
    loadStoredAnswers
  );
  const [branchKey, setBranchKey] = useState<string | null>(loadStoredBranchKey);
  const [loadingBrief, setLoadingBrief] = useState(false);
  const [briefError, setBriefError] = useState<string | null>(null);

  const [email, setEmail] = useState<string>(
    () => sessionStorage.getItem(STORAGE_KEYS.email) ?? ''
  );
  const [reminderOptIn, setReminderOptIn] = useState<boolean>(true);
  const [website, setWebsite] = useState<string>('');
  const [turnstileSiteKey, setTurnstileSiteKey] = useState<string | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string>('');
  const turnstileBoxRef = useRef<HTMLDivElement | null>(null);
  const turnstileWidgetIdRef = useRef<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [claimError, setClaimError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/config')
      .then((r) => (r.ok ? (r.json() as Promise<{ turnstile_enabled?: boolean; turnstile_site_key?: string | null }>) : null))
      .then((cfg) => {
        if (!cancelled && cfg?.turnstile_enabled && cfg.turnstile_site_key) {
          setTurnstileSiteKey(cfg.turnstile_site_key);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!turnstileSiteKey || !brief || !turnstileBoxRef.current) return;
    let cancelled = false;
    const mountWidget = () => {
      if (cancelled || !turnstileBoxRef.current || !window.turnstile) return;
      if (turnstileWidgetIdRef.current) {
        try {
          window.turnstile.remove(turnstileWidgetIdRef.current);
        } catch {
          // ignore
        }
      }
      turnstileWidgetIdRef.current = window.turnstile.render(turnstileBoxRef.current, {
        sitekey: turnstileSiteKey,
        action: 'offer_claim',
        theme: 'light',
        size: 'flexible',
        callback: (token: string) => {
          if (!cancelled) setTurnstileToken(token);
        },
        'expired-callback': () => {
          if (!cancelled) setTurnstileToken('');
        },
        'error-callback': () => {
          if (!cancelled) setTurnstileToken('');
        },
      });
    };

    if (window.turnstile) {
      mountWidget();
    } else {
      let script = document.querySelector<HTMLScriptElement>('script[data-orient-turnstile="1"]');
      if (!script) {
        script = document.createElement('script');
        script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
        script.async = true;
        script.defer = true;
        script.dataset['orientTurnstile'] = '1';
        document.head.appendChild(script);
      }
      script.addEventListener('load', mountWidget);
      return () => {
        cancelled = true;
        script?.removeEventListener('load', mountWidget);
      };
    }

    return () => {
      cancelled = true;
      if (turnstileWidgetIdRef.current && window.turnstile) {
        try {
          window.turnstile.remove(turnstileWidgetIdRef.current);
        } catch {
          // ignore
        }
        turnstileWidgetIdRef.current = null;
      }
    };
  }, [turnstileSiteKey, brief]);

  useEffect(() => {
    if (brief) return;
    const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId);
    if (!attemptId) return;

    let cancelled = false;
    setLoadingBrief(true);
    setBriefError(null);

    fetch('/api/quiz/result', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attempt_id: attemptId }),
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`Could not load your Sleep Brief (${res.status})`);
        }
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

        if (!cancelled) {
          setBrief(resolvedBrief);
          sessionStorage.setItem(STORAGE_KEYS.brief, JSON.stringify(resolvedBrief));
          if (resolvedAnswers) {
            setAnswers(resolvedAnswers);
            sessionStorage.setItem(
              STORAGE_KEYS.answers,
              JSON.stringify(resolvedAnswers)
            );
          }
          if (resolvedBranchKey) {
            setBranchKey(resolvedBranchKey);
            sessionStorage.setItem(STORAGE_KEYS.branchKey, resolvedBranchKey);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setBriefError(
            err instanceof Error ? err.message : 'Unable to recover your Sleep Brief.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingBrief(false);
      });

    return () => {
      cancelled = true;
    };
  }, [brief]);

  const trimmedEmail = email.trim();
  const isEmailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail);

  async function handleClaimOffer(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submitting) return;

    const trimmed = email.trim();
    if (trimmed !== email) {
      setEmail(trimmed);
    }
    if (!trimmed || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      setClaimError('Please enter a valid email address to receive your code.');
      return;
    }

    const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId);
    if (!attemptId) {
      setClaimError('Your audit session expired. Please complete the quick audit again.');
      return;
    }

    if (turnstileSiteKey && !turnstileToken) {
      setClaimError('Please complete the quick human verification check below.');
      return;
    }

    setSubmitting(true);
    setClaimError(null);

    try {
      const res = await fetch('/api/offer/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attempt_id: attemptId,
          email: trimmed,
          reminder_opt_in: reminderOptIn,
          website,
          ...(turnstileSiteKey ? { 'cf-turnstile-response': turnstileToken } : {}),
        }),
      });

      if (!res.ok) {
        let message = `Unable to unlock your credit (${res.status})`;
        try {
          const errJson = (await res.json()) as { error?: string; message?: string };
          if (errJson.error || errJson.message) {
            message = errJson.error || errJson.message || message;
          }
        } catch {
          const text = await res.text();
          if (text) message = text;
        }
        if (turnstileWidgetIdRef.current && window.turnstile) {
          window.turnstile.reset(turnstileWidgetIdRef.current);
          setTurnstileToken('');
        }
        throw new Error(message);
      }

      const raw = (await res.json()) as ClaimApiResponse;
      const storedOffer = extractOfferFromResponse(raw, trimmed);

      sessionStorage.setItem(STORAGE_KEYS.email, trimmed);
      sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(storedOffer));

      navigate('/offer');
    } catch (err) {
      setClaimError(
        err instanceof Error ? err.message : 'Could not unlock your credit right now.'
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <svg width="20" height="14" viewBox="0 0 22 15" fill="none" aria-hidden="true">
              <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="#0a0a0a" strokeWidth="2.2" />
              <circle cx="11" cy="7.5" r="2" fill="#0a0a0a" />
            </svg>
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep" aria-hidden="true"> · </span>
            <span className="os-brand-sub">Sleep Summary</span>
          </Link>
          <Link to="/quiz" className="os-team-link">
            Review Quiz
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        {loadingBrief && (
          <div className="os-surface-card" style={{ textAlign: 'center' }}>
            <p className="os-eyebrow">LOADING YOUR SUMMARY…</p>
          </div>
        )}

        {!loadingBrief && !brief && (
          <div className="os-surface-card">
            <p className="os-eyebrow">QUIZ REQUIRED</p>
            <h1 className="os-serif-md">
              Take the 45-second quiz to see your sleep summary.
            </h1>
            {briefError && (
              <div className="os-banner os-banner-error" role="alert">
                {briefError}
              </div>
            )}
            <Link to="/quiz" className="os-btn-primary">
              Start the 45-Second Quiz →
            </Link>
          </div>
        )}

        {brief && (
          <>
            {/* Top half: Pure-white Cosene Diagnostic Sheet */}
            <article className="rp-sheet">
              <div className="rp-top-bar">
                <span className="rp-eyebrow">
                  YOUR SLEEP PROFILE · NON-DIAGNOSTIC
                </span>
                <span
                  className={`rp-ai-pill ${
                    brief.result_source === 'claude' ? 'is-claude' : 'is-fallback'
                  }`}
                >
                  <span className="rp-ai-dot" aria-hidden="true" />
                  {brief.result_source === 'claude'
                    ? 'Claude AI · 7 answers'
                    : 'Pattern Match · 7 answers'}
                </span>
              </div>

              <div className="rp-head">
                <h1 className="rp-title">{brief.headline}</h1>
                <p className="rp-verdict">{brief.pattern_summary}</p>
              </div>

              <PersonalSleepProfileChart
                answers={answers}
                branchKey={branchKey}
                brief={brief}
              />

              <div className="rp-actions-grid">
                <div className="rp-action-card">
                  <span className="rp-action-label">TRY TONIGHT</span>
                  <p className="rp-action-text">{brief.tonight_experiment}</p>
                </div>

                <div className="rp-action-card is-accent">
                  <span className="rp-action-label">ASK YOUR ADVISOR</span>
                  <p className="rp-action-text">“{brief.advisor_question}”</p>
                </div>
              </div>

              <details className="rp-details">
                <summary className="rp-details-summary">
                  Why this happens &amp; what the $25 patch measures
                </summary>
                <div className="rp-details-body">
                  <div className="rp-detail-block">
                    <h3>Why this happens</h3>
                    <p>{brief.physiology_insight}</p>
                  </div>
                  <div className="rp-detail-block">
                    <h3>What the $25 patch measures</h3>
                    <p>{brief.patch_value}</p>
                  </div>
                </div>
              </details>
            </article>

            {/* Bottom half: Clean Email Gate Card */}
            <section className="os-surface-card" aria-labelledby="unlock-heading">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="os-eyebrow">YOUR QUIZ CODE</p>
                <h2 id="unlock-heading" className="os-serif-md">
                  Get your code toward the $25 kit
                </h2>
                <p
                  style={{
                    margin: 0,
                    fontSize: 14.5,
                    color: 'var(--ink-secondary)',
                    lineHeight: 1.58,
                  }}
                >
                  Enter your email to unlock your single-use code right away and
                  get a copy of your summary by email.
                </p>
              </div>

              <form
                onSubmit={handleClaimOffer}
                style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
                noValidate
              >
                <div className="os-field">
                  <label htmlFor="os-claim-email" className="os-label">
                    Email address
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
                    onChange={(e) => setReminderOptIn(e.target.checked)}
                  />
                  <span>
                    Send one reminder in 48 hours if I don’t use my code.
                    Unsubscribe in one click.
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

                {turnstileSiteKey && (
                  <div ref={turnstileBoxRef} aria-label="Human verification" />
                )}

                <button
                  type="submit"
                  className="os-btn-primary"
                  disabled={submitting}
                >
                  {submitting ? 'Sending your code…' : 'Email My Code →'}
                </button>
              </form>
            </section>
          </>
        )}
      </main>
    </div>
  );
}

export default ResultPage;
