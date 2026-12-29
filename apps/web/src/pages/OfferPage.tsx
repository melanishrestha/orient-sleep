import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type { OfferSummary, SleepBrief } from '../api/types';
import '../styles/consumer.css';

interface StoredOffer extends OfferSummary {
  email?: string;
  email_preview_html?: string | null;
  email_preview_text?: string | null;
  email_preview_subject?: string | null;
  unsubscribe_token?: string | null;
}

interface ApplyLookupResponse {
  valid?: boolean;
  reason?: string;
  error?: string;
  code?: string;
  offer_id?: string;
  list_price_cents?: number;
  discount_cents?: number;
  final_price_cents?: number;
  redeemed?: boolean;
  email?: string;
  offer?: Partial<OfferSummary>;
}

const STORAGE_KEYS = {
  attemptId: 'orient_sleep_attempt_id',
  brief: 'orient_sleep_brief',
  email: 'orient_sleep_email',
  offer: 'orient_sleep_offer',
};

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function loadStoredOffer(): StoredOffer | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.offer);
    return raw ? (JSON.parse(raw) as StoredOffer) : null;
  } catch {
    return null;
  }
}

function loadStoredBrief(): SleepBrief | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.brief);
    return raw ? (JSON.parse(raw) as SleepBrief) : null;
  } catch {
    return null;
  }
}

export function OfferPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const queryCode = searchParams.get('code')?.trim().toUpperCase() || '';
  const queryAttempt = searchParams.get('attempt')?.trim() || '';

  const [offer, setOffer] = useState<StoredOffer | null>(() => loadStoredOffer());
  const [brief] = useState<SleepBrief | null>(() => loadStoredBrief());
  const [email, setEmail] = useState<string>(
    () =>
      loadStoredOffer()?.email ||
      sessionStorage.getItem(STORAGE_KEYS.email) ||
      ''
  );
  const [hydrating, setHydrating] = useState<boolean>(false);
  const [lookupError, setLookupError] = useState<string | null>(null);
  const [copied, setCopied] = useState<boolean>(false);
  const [showPreview, setShowPreview] = useState<boolean>(() =>
    Boolean(loadStoredOffer()?.email_preview_html?.trim())
  );
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (queryAttempt) {
      sessionStorage.setItem(STORAGE_KEYS.attemptId, queryAttempt);
    }

    if (!queryCode) return;
    if (offer && offer.code.toUpperCase() === queryCode) return;

    let cancelled = false;
    setHydrating(true);
    setLookupError(null);

    const activeAttempt =
      queryAttempt || sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';

    fetch('/api/checkout/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        attempt_id: activeAttempt,
        code: queryCode,
      }),
    })
      .then(async (res) => {
        let data: ApplyLookupResponse = {};
        try {
          data = (await res.json()) as ApplyLookupResponse;
        } catch {
          // ignore
        }

        const nested = data.offer;
        const listPrice =
          data.list_price_cents ?? nested?.list_price_cents ?? 2500;
        const discount = data.discount_cents ?? nested?.discount_cents ?? 0;
        const finalPrice =
          data.final_price_cents ??
          nested?.final_price_cents ??
          Math.max(0, listPrice - discount);
        const isRedeemed = Boolean(data.redeemed ?? nested?.redeemed);

        if (!res.ok && !isRedeemed && discount === 0) {
          throw new Error(
            data.reason ||
              data.error ||
              `We couldn't find code ${queryCode}.`
          );
        }

        if (data.valid === false && !isRedeemed && discount === 0) {
          throw new Error(
            data.reason ||
              data.error ||
              `Code ${queryCode} is not valid.`
          );
        }

        const hydrated: StoredOffer = {
          offer_id: data.offer_id ?? nested?.offer_id ?? '',
          code: data.code ?? nested?.code ?? queryCode,
          list_price_cents: listPrice,
          discount_cents: discount,
          final_price_cents: finalPrice,
          arm: (nested?.arm as 'random_holdout' | 'bandit') ?? 'bandit',
          policy_version: nested?.policy_version ?? 'resumed',
          propensity_score: nested?.propensity_score ?? 1,
          is_retake_return: false,
          redeemed: isRedeemed,
          email_status: 'sent',
          email: data.email || email || undefined,
        };

        if (!cancelled) {
          setOffer(hydrated);
          if (data.email) {
            setEmail(data.email);
            sessionStorage.setItem(STORAGE_KEYS.email, data.email);
          }
          sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(hydrated));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLookupError(
            err instanceof Error
              ? err.message
              : 'Unable to load your saved code from the link.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) setHydrating(false);
      });

    return () => {
      cancelled = true;
    };
  }, [queryCode, queryAttempt, offer, email]);

  async function handleCopyCode() {
    if (!offer?.code) return;
    try {
      await navigator.clipboard.writeText(offer.code);
      setCopied(true);
    } catch {
      const el = document.createElement('textarea');
      el.value = offer.code;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      document.body.removeChild(el);
      setCopied(true);
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  }

  function handleProceedToCheckout() {
    if (offer) {
      sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(offer));
    }
    navigate('/checkout');
  }

  const emailStatusNormalized = (offer?.email_status || 'preview').toLowerCase();
  const isEmailSent = emailStatusNormalized === 'sent';
  const isEmailFailed =
    emailStatusNormalized === 'failed' || emailStatusNormalized === 'error';
  const isLocalPreview =
    emailStatusNormalized === 'preview' ||
    emailStatusNormalized === 'queued' ||
    emailStatusNormalized === 'local_preview';
  const emailPreviewHtml = offer?.email_preview_html?.trim() || '';
  const hasHtmlPreview = Boolean(emailPreviewHtml);

  const activeAttemptId =
    queryAttempt || sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';
  const resumeHref = offer
    ? `/offer?code=${encodeURIComponent(offer.code)}${
        activeAttemptId
          ? `&attempt=${encodeURIComponent(activeAttemptId)}`
          : ''
      }`
    : '/offer';

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <span className="os-brand-dot" aria-hidden="true" />
            <span className="os-brand-name">Orient Sleep</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Your Personal Credit</span>
          </Link>
          <Link to="/result" className="os-team-link">
            ← Sleep Brief
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        {hydrating && (
          <div className="os-surface-card" style={{ textAlign: 'center' }}>
            <p className="os-eyebrow">RESTORING YOUR PERSONAL CODE…</p>
          </div>
        )}

        {!hydrating && !offer && (
          <div className="os-surface-card">
            <p className="os-eyebrow">PERSONAL OFFER</p>
            <h1 className="os-serif-md">
              {lookupError
                ? 'We could not restore that credit code.'
                : 'Complete the Night Audit to unlock your personal credit.'}
            </h1>
            {lookupError && (
              <div className="os-banner os-banner-error" role="alert">
                {lookupError}
              </div>
            )}
            <Link to="/quiz" className="os-btn-primary">
              Start the 45-Second Night Audit →
            </Link>
          </div>
        )}

        {!hydrating && offer && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {offer.is_retake_return && (
              <div className="os-banner os-banner-info" role="status">
                <span>
                  Welcome back — we recognized your email and kept your original
                  personal code and credit locked so your pricing never jumps
                  around.
                </span>
              </div>
            )}

            {/* Code Vault Card */}
            <section className="os-code-vault" aria-label="Personal discount code">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <p className="os-eyebrow os-eyebrow-dark">
                  SINGLE-USE NIGHT AUDIT CREDIT
                </p>
                {offer.redeemed && (
                  <span
                    className="os-pill-emerald"
                    style={{
                      background: 'rgba(31, 138, 91, 0.24)',
                      color: '#9ee8c4',
                    }}
                  >
                    Already redeemed
                  </span>
                )}
              </div>

              <h1
                className="os-serif-lg"
                style={{ color: 'var(--ink-on-dark)' }}
              >
                You unlocked {formatDollars(offer.discount_cents)} off the
                Sleep Disruption Test.
              </h1>

              <div className="os-code-row">
                <span className="os-code-value">{offer.code}</span>
                <button
                  type="button"
                  className={`os-copy-btn ${copied ? 'is-copied' : ''}`}
                  onClick={handleCopyCode}
                >
                  {copied ? 'Copied ✓' : 'Copy code'}
                </button>
              </div>

              <p
                style={{
                  margin: 0,
                  fontSize: 13.5,
                  color: 'var(--ink-on-dark-muted)',
                }}
              >
                We’ll pre-fill this code at checkout. It is single-use and only
                redeemed once your order completes.
              </p>
            </section>

            {/* Transparent Pricing Math & Checkout CTA */}
            <section className="os-surface-card" style={{ marginTop: 0 }}>
              <p className="os-eyebrow">TRANSPARENT PRICING BREAKDOWN</p>

              <div className="os-price-rows">
                <div className="os-price-row">
                  <span>Orient Sleep Disruption Test (1-night patch + advisor)</span>
                  <span className="mono">
                    {formatDollars(offer.list_price_cents)}
                  </span>
                </div>
                <div className="os-price-row os-price-row-discount">
                  <span>
                    Personal Night Audit credit{' '}
                    <span className="mono">({offer.code})</span>
                  </span>
                  <span className="mono">
                    -{formatDollars(offer.discount_cents)}
                  </span>
                </div>
                <div className="os-price-divider" />
                <div className="os-price-row os-price-row-total">
                  <span>Your total today</span>
                  <span className="mono">
                    {formatDollars(offer.final_price_cents)}
                  </span>
                </div>
              </div>

              <button
                type="button"
                className="os-btn-primary"
                onClick={handleProceedToCheckout}
              >
                Continue to Checkout →
              </button>

              {/* Email delivery status */}
              <div className="os-email-status-bar">
                <div className="os-email-status-left">
                  <span
                    className={`os-status-led ${
                      isEmailSent
                        ? 'os-status-led-sent'
                        : isLocalPreview
                        ? 'os-status-led-preview'
                        : 'os-status-led-warn'
                    }`}
                    aria-hidden="true"
                  />
                  <span>
                    {isEmailSent
                      ? `Sent to ${email || 'your email'}`
                      : isLocalPreview
                      ? `Email Preview${email ? ` (${email})` : ''}`
                      : isEmailFailed
                      ? `Email Copy${email ? ` (${email})` : ''}`
                      : `Email status: ${offer.email_status}`}
                  </span>
                </div>

                {!isEmailSent && (
                  <button
                    type="button"
                    className="os-btn-secondary"
                    style={{ minHeight: 34, padding: '6px 12px', fontSize: 12.5 }}
                    onClick={() => setShowPreview((prev) => !prev)}
                  >
                    {showPreview ? 'Hide Email Copy' : 'View Email Copy'}
                  </button>
                )}
              </div>

              {showPreview && !isEmailSent && (
                <div className="os-email-preview-box">
                  <div className="os-email-preview-meta">
                    <div className="os-email-preview-meta-top">
                      <span>From: Orient Sleep &lt;brief@orientsleep.com&gt;</span>
                      {hasHtmlPreview && (
                        <span className="os-pill-neutral">Email Copy</span>
                      )}
                    </div>
                    <span>To: {email || 'guest@example.com'}</span>
                    <span>
                      Subject:{' '}
                      {offer.email_preview_subject ||
                        `Your ${formatDollars(offer.discount_cents)} Orient Sleep Test Code (${offer.code})`}
                    </span>
                  </div>

                  {hasHtmlPreview ? (
                    <>
                      <iframe
                        srcDoc={emailPreviewHtml}
                        sandbox=""
                        title="Email preview"
                        className="os-email-preview-iframe"
                      />
                      <div className="os-email-preview-foot">
                        <span>
                          Resume link:{' '}
                          <Link to={resumeHref} className="mono">
                            {resumeHref}
                          </Link>
                        </span>
                        {offer.unsubscribe_token && (
                          <Link to={`/unsubscribe/${offer.unsubscribe_token}`}>
                            One-click unsubscribe
                          </Link>
                        )}
                      </div>
                    </>
                  ) : (
                    <div className="os-email-preview-body">
                      {offer.email_preview_text ? (
                        <pre
                          style={{
                            margin: 0,
                            whiteSpace: 'pre-wrap',
                            fontFamily: 'var(--font-sans)',
                            fontSize: 13.5,
                            lineHeight: 1.6,
                          }}
                        >
                          {offer.email_preview_text}
                        </pre>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <p style={{ margin: 0, fontWeight: 500 }}>
                            {brief?.headline ||
                              'Your Overnight Thermal Sleep Brief & Personal Code'}
                          </p>
                          <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
                            Use code <strong className="mono">{offer.code}</strong>{' '}
                            to save{' '}
                            <strong>{formatDollars(offer.discount_cents)}</strong>{' '}
                            on the $25.00 Orient Sleep Disruption Test — bringing
                            your total to{' '}
                            <strong>
                              {formatDollars(offer.final_price_cents)}
                            </strong>
                            .
                          </p>
                          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
                            Resume link:{' '}
                            <Link to={resumeHref} className="mono">
                              {resumeHref}
                            </Link>
                          </p>
                          {offer.unsubscribe_token && (
                            <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                              Prefer no 48-hour reminder?{' '}
                              <Link to={`/unsubscribe/${offer.unsubscribe_token}`}>
                                One-click unsubscribe
                              </Link>
                            </p>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

export default OfferPage;
