import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { OfferSummary, SleepBrief } from '../api/types';
import { ThermalCurveSvg } from '../components/ThermalCurveSvg';
import '../styles/consumer.css';

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          action?: string;
          theme?: 'light' | 'dark' | 'auto';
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
        const data = (await res.json()) as SleepBrief | { brief: SleepBrief };
        const resolved = 'brief' in data && data.brief ? data.brief : (data as SleepBrief);
        if (!cancelled) {
          setBrief(resolved);
          sessionStorage.setItem(STORAGE_KEYS.brief, JSON.stringify(resolved));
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
            <span className="os-brand-dot" aria-hidden="true" />
            <span className="os-brand-name">Orient Sleep</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Your Sleep Brief</span>
          </Link>
          <Link to="/quiz" className="os-team-link">
            Review Audit
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        {loadingBrief && (
          <div className="os-surface-card" style={{ textAlign: 'center' }}>
            <p className="os-eyebrow">RETRIEVING YOUR SLEEP BRIEF…</p>
          </div>
        )}

        {!loadingBrief && !brief && (
          <div className="os-surface-card">
            <p className="os-eyebrow">NIGHT AUDIT REQUIRED</p>
            <h1 className="os-serif-md">
              Take the 45-second Night Audit to generate your Sleep Brief.
            </h1>
            {briefError && (
              <div className="os-banner os-banner-error" role="alert">
                {briefError}
              </div>
            )}
            <Link to="/quiz" className="os-btn-primary">
              Start the 45-Second Night Audit →
            </Link>
          </div>
        )}

        {brief && (
          <>
            {/* Top half: Midnight Obsidian Glass Sleep Brief Card */}
            <article className="os-brief-card">
              <div className="os-brief-badges">
                <span className="os-science-badge">
                  Tailored to your night · Non-diagnostic
                </span>
                <span className="os-eyebrow os-eyebrow-dark">
                  SLEEP PROFILE
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <h1
                  className="os-serif-lg"
                  style={{ color: 'var(--ink-on-dark)' }}
                >
                  {brief.headline}
                </h1>
                <p className="os-brief-summary">{brief.pattern_summary}</p>
              </div>

              <ThermalCurveSvg profile={brief.curve_profile} theme="dark" />

              <div className="os-brief-block">
                <h2 className="os-brief-block-title">
                  Thermoregulation Physiology
                </h2>
                <p>{brief.physiology_insight}</p>
              </div>

              <div className="os-brief-block">
                <h2 className="os-brief-block-title">
                  What the 1-Night Thermal Patch Measures
                </h2>
                <p>{brief.patch_value}</p>
              </div>

              <div className="os-brief-subgrid">
                <div className="os-brief-tile">
                  <span className="os-brief-tile-label">
                    TONIGHT’S PROTOCOL
                  </span>
                  <p
                    style={{
                      margin: 0,
                      fontSize: 14,
                      lineHeight: 1.55,
                      color: 'rgba(242, 239, 233, 0.88)',
                    }}
                  >
                    {brief.tonight_experiment}
                  </p>
                </div>

                <div className="os-brief-tile os-brief-tile-ember">
                  <span className="os-brief-tile-label">
                    ASK YOUR ORIENT ADVISOR
                  </span>
                  <p className="os-brief-quote">“{brief.advisor_question}”</p>
                </div>
              </div>
            </article>

            {/* Bottom half: Clean Email Gate Card */}
            <section className="os-surface-card" aria-labelledby="unlock-heading">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="os-eyebrow">PRIVATE NIGHT AUDIT CREDIT</p>
                <h2 id="unlock-heading" className="os-serif-md">
                  Unlock your personalized credit toward the $25 Sleep
                  Disruption Test
                </h2>
                <p
                  style={{
                    margin: 0,
                    fontSize: 14.5,
                    color: 'var(--ink-secondary)',
                    lineHeight: 1.58,
                  }}
                >
                  Enter your email to reveal your single-use code immediately
                  and keep a copy of your Sleep Brief in your inbox.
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
                    Send me one gentle reminder in 48 hours if I haven’t used my
                    code — one-click unsubscribe anytime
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
                  {submitting
                    ? 'Unlocking your personal code…'
                    : 'Unlock & Email My Code →'}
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
