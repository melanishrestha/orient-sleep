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
  message?: string;
  code?: string;
  offer_id?: string;
  list_price_cents?: number;
  discount_cents?: number;
  final_price_cents?: number;
  redeemed?: boolean;
  email?: string;
  email_status?: string;
  offer?: Partial<OfferSummary>;
}

const previewStyles = `<style>
  a:focus-visible { outline: 2px solid CanvasText; outline-offset: 2px; }
  @media (max-width: 520px) {
    a { display: block; min-height: 44px; align-content: center; }
  }
</style>`;

const STORAGE_KEYS = {
  attemptId: 'orient_sleep_attempt_id',
  brief: 'orient_sleep_brief',
  email: 'orient_sleep_email',
  offer: 'orient_sleep_offer',
  receipt: 'orient_sleep_receipt',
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

function hasStoredReceiptForCode(code: string): boolean {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.receipt);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { code?: string };
    return Boolean(
      parsed.code && parsed.code.toUpperCase() === code.toUpperCase()
    );
  } catch {
    return false;
  }
}

function CopyButton({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  async function copy() {
    let success = false;
    try {
      await navigator.clipboard.writeText(value);
      success = true;
    } catch {
      const el = document.createElement('textarea');
      const focused = document.activeElement;
      el.value = value;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      try {
        el.select();
        success = document.execCommand('copy');
      } catch {
        success = false;
      } finally {
        el.remove();
        if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
      }
    }
    setCopied(success);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(null), 2000);
  }

  return (
    <button
      type="button"
      className={`os-copy-btn ${copied ? 'is-copied' : ''}`}
      aria-live="polite"
      onClick={copy}
    >
      {copied === null ? label : copied ? 'Copied ✓' : 'Copy failed'}
    </button>
  );
}

export function OfferPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const queryCode = searchParams.get('code')?.trim().toUpperCase() || '';
  const queryAttempt = searchParams.get('attempt')?.trim() || '';

  const [savedOffer, setOffer] = useState(loadStoredOffer);
  const offer =
    queryCode && savedOffer?.code?.toUpperCase() !== queryCode ? null : savedOffer;
  const [brief] = useState(loadStoredBrief);
  const email = offer?.email;
  const [lookupFailure, setLookupFailure] = useState<{
    code: string;
    message: string;
  } | null>(null);
  const lookupError = lookupFailure?.code === queryCode ? lookupFailure.message : null;
  const hydrating = Boolean(queryCode && !offer && !lookupError);
  const [showPreview, setShowPreview] = useState(false);

  useEffect(() => {
    window.scrollTo(0, 0);
  }, []);

  useEffect(() => {
    if (queryAttempt) {
      sessionStorage.setItem(STORAGE_KEYS.attemptId, queryAttempt);
    }

    if (!queryCode || offer) return;

    let cancelled = false;
    setLookupFailure(null);
    setShowPreview(false);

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
        const listPrice = data.list_price_cents ?? nested?.list_price_cents;
        const discount = data.discount_cents ?? nested?.discount_cents;
        const finalPrice = data.final_price_cents ?? nested?.final_price_cents;
        const code = data.code ?? nested?.code;
        const isRedeemed = data.redeemed ?? nested?.redeemed ?? false;

        if ((!res.ok || !data.valid) && !isRedeemed) {
          throw new Error(
            data.reason || data.error || data.message || `We couldn't find code ${queryCode}.`
          );
        }
        if (
          code?.toUpperCase() !== queryCode ||
          typeof listPrice !== 'number' ||
          typeof discount !== 'number' ||
          typeof finalPrice !== 'number'
        ) {
          throw new Error('Unable to load your saved code from the link.');
        }

        const hydrated: StoredOffer = {
          offer_id: data.offer_id ?? nested?.offer_id ?? '',
          code,
          list_price_cents: listPrice,
          discount_cents: discount,
          final_price_cents: finalPrice,
          arm: (nested?.arm as 'random_holdout' | 'bandit') ?? 'bandit',
          policy_version: nested?.policy_version ?? 'resumed',
          propensity_score: nested?.propensity_score ?? 1,
          is_retake_return: false,
          redeemed: isRedeemed,
          email_status: data.email_status ?? nested?.email_status ?? '',
          email: data.email,
        };

        if (!cancelled) {
          setOffer(hydrated);
          if (data.email) {
            sessionStorage.setItem(STORAGE_KEYS.email, data.email);
          }
          sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(hydrated));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLookupFailure({
            code: queryCode,
            message: err instanceof Error
              ? err.message
              : 'Unable to load your saved code from the link.',
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [queryCode, queryAttempt, offer]);

  function handleProceedToCheckout() {
    if (offer) {
      sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(offer));
    }
    navigate('/checkout');
  }

  const emailStatusNormalized = offer?.email_status?.toLowerCase();
  const isEmailSent = emailStatusNormalized === 'sent';
  const canPreview = emailStatusNormalized && !isEmailSent;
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
    <div className="os-page os-offer-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" aria-label="Orient Sleep home">
            <svg width="20" height="14" viewBox="0 0 22 15" fill="none" aria-hidden="true">
              <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="#0a0a0a" strokeWidth="2.2" />
              <circle cx="11" cy="7.5" r="2" fill="#0a0a0a" />
            </svg>
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Your Code</span>
          </Link>
          {(brief || activeAttemptId) && (
            <Link to="/result" className="os-team-link">
              ← Sleep Brief
            </Link>
          )}
        </div>
      </header>

      <main className="os-container-brief">
        {hydrating && (
          <div className="os-surface-card" style={{ textAlign: 'center' }}>
            <p className="os-eyebrow">LOADING YOUR CODE…</p>
          </div>
        )}

        {!hydrating && !offer && (
          <div className="os-surface-card">
            <p className="os-eyebrow">SINGLE-USE KIT CODE</p>
            <h1 className="os-serif-md">
              {lookupError
                ? 'Could not load that code.'
                : 'Take the 45-second quiz for your $25 kit code.'}
            </h1>
            {lookupError && (
              <div className="os-banner os-banner-error" role="alert">
                {lookupError}
              </div>
            )}
            <Link to="/quiz" className="os-btn-primary">
              Start the 45-Second Quiz →
            </Link>
          </div>
        )}

        {!hydrating && offer && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {offer.is_retake_return && (
              <div className="os-banner os-banner-info" role="status">
                <span>
                  Welcome back — your original code and price stay locked to
                  this email.
                </span>
              </div>
            )}

            {/* Code Vault Card */}
            <section
              className="os-code-vault"
              aria-label="Single-use discount code"
            >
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
                  SINGLE-USE CODE · $25 KIT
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
                {offer.redeemed
                  ? 'Code already redeemed'
                  : offer.discount_cents > 0
                    ? `${formatDollars(offer.discount_cents)} off the $25 kit.`
                    : 'Your $25 kit code.'}
              </h1>

              <div className="os-code-row">
                <span className="os-code-value">{offer.code}</span>
                <CopyButton label="Copy code" value={offer.code} />
              </div>

              <p
                style={{
                  margin: 0,
                  fontSize: 13,
                  color: 'var(--ink-on-dark-muted)',
                }}
              >
                {offer.redeemed
                  ? 'This single-use Night Audit credit has already been redeemed on a completed order and cannot be applied again.'
                  : 'Auto-applied at checkout — or copy to save for later.'}
              </p>

              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  paddingTop: 12,
                  borderTop: '1px solid rgba(255, 255, 255, 0.1)',
                }}
              >
                <span
                  style={{
                    fontSize: 12.5,
                    color: 'var(--ink-on-dark-muted)',
                  }}
                >
                  Know someone waking up hot? Share the 45s check
                </span>
                <CopyButton
                  label="Copy link"
                  value={`${window.location.origin}/?utm_source=referral&utm_medium=offer_share&utm_campaign=partner_invite&ad_id=offer_share`}
                />
              </div>
            </section>

            {/* Transparent Pricing Math & Checkout CTA */}
            <section
              className="os-surface-card"
              style={{ marginTop: 0, padding: '20px 22px', gap: 14 }}
            >
              {offer.redeemed ? (
                <>
                  <p className="os-eyebrow">CREDIT STATUS</p>
                  <div className="os-banner os-banner-warn" role="status">
                    Code <strong className="mono">{offer.code}</strong> has already
                    been redeemed. Single-use Night Audit credits can only be applied
                    once.
                  </div>
                  <div className="os-price-rows">
                    <div className="os-price-row">
                      <span>Orient Sleep Disruption Test (1-night patch + advisor)</span>
                      <span className="mono">
                        {formatDollars(offer.list_price_cents)}
                      </span>
                    </div>
                    <div className="os-price-row">
                      <span>
                        Personal Night Audit credit{' '}
                        <span className="mono">({offer.code})</span>
                      </span>
                      <span style={{ color: 'var(--ink-muted)', fontWeight: 500 }}>
                        Code already redeemed
                      </span>
                    </div>
                  </div>
                  {hasStoredReceiptForCode(offer.code) ? (
                    <Link to="/receipt" className="os-btn-primary">
                      View Order Receipt →
                    </Link>
                  ) : (
                    <Link to="/" className="os-btn-secondary">
                      Back to Orient Sleep →
                    </Link>
                  )}
                </>
              ) : (
                <>
                  <p className="os-eyebrow">ORDER BREAKDOWN</p>

                  <div className="os-price-rows">
                    <div className="os-price-row">
                      <span>Sleep Test kit (1-night patch + 30-min advisor)</span>
                      <span className="mono">
                        {formatDollars(offer.list_price_cents)}
                      </span>
                    </div>
                    <div className="os-price-row os-price-row-discount">
                      <span>
                        Code <span className="mono">({offer.code})</span>
                      </span>
                      <span className="mono">
                        -{formatDollars(offer.discount_cents)}
                      </span>
                    </div>
                    <div className="os-price-divider" />
                    <div className="os-price-row os-price-row-total">
                      <span>Total due</span>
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
                    Continue to Test Checkout ({formatDollars(offer.final_price_cents)})&nbsp;→
                  </button>

                  <p
                    style={{
                      margin: 0,
                      fontSize: 12.5,
                      lineHeight: 1.5,
                      color: 'var(--ink-muted)',
                    }}
                  >
                    Stripe test mode — no real charge. Canceling or declining
                    keeps your code active.
                  </p>
                </>
              )}

              {/* Email delivery status */}
              {offer.email_status && (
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
                      style={
                        isEmailFailed
                          ? { background: 'var(--delta-bad)' }
                          : undefined
                      }
                      aria-hidden="true"
                    />
                    <span
                      style={
                        isEmailFailed
                          ? { color: 'var(--status-red-ink)', fontWeight: 500 }
                          : undefined
                      }
                    >
                      {isEmailSent
                        ? `Sent to ${email || 'your email'}`
                        : isLocalPreview
                        ? `Email Preview${email ? ` (${email})` : ''}`
                        : isEmailFailed
                        ? `Email delivery failed${email ? ` (${email})` : ''}`
                        : `Email status: ${offer.email_status}`}
                    </span>
                  </div>

                  {canPreview && (
                    <button
                      type="button"
                      aria-expanded={showPreview}
                      className="os-btn-secondary"
                      style={{ padding: '6px 12px', fontSize: 12.5 }}
                      onClick={() => setShowPreview((prev) => !prev)}
                    >
                      {showPreview ? 'Hide Email Copy' : 'View Email Copy'}
                    </button>
                  )}
                </div>
              )}

              {isEmailFailed && (
                <div
                  className="os-banner os-banner-error"
                  role="alert"
                  style={{ border: '1px solid rgba(153, 62, 75, 0.24)' }}
                >
                  <strong>
                    We couldn&rsquo;t deliver your email
                    {email ? ` to ${email}` : ''}.
                  </strong>{' '}
                  {offer.redeemed ? (
                    <>You can still view a local copy of your message below.</>
                  ) : (
                    <>
                      Your personal code{' '}
                      <strong className="mono">{offer.code}</strong> is still
                      active above — copy it now or continue straight to
                      checkout so you don&rsquo;t lose it.
                    </>
                  )}
                </div>
              )}

              {showPreview && canPreview && (
                <div className="os-email-preview-box">
                  <div className="os-email-preview-meta">
                    <div className="os-email-preview-meta-top">
                      <span>From: Orient Sleep &lt;noreply@orientsleep.com&gt;</span>
                      {hasHtmlPreview && (
                        <span
                          className="os-pill-neutral"
                          style={
                            isEmailFailed
                              ? {
                                  background: 'var(--status-red-bg)',
                                  borderColor: 'rgba(153, 62, 75, 0.24)',
                                  color: 'var(--status-red-ink)',
                                }
                              : undefined
                          }
                        >
                          {isEmailFailed ? 'Delivery Failed · Local Copy' : 'Email Copy'}
                        </span>
                      )}
                    </div>
                    {email && <span>To: {email}</span>}
                    <span>
                      Subject:{' '}
                      {offer.email_preview_subject ||
                        (offer.redeemed
                          ? `Your Orient Sleep Test Code (${offer.code})`
                          : `Your ${formatDollars(offer.discount_cents)} Orient Sleep Test Code (${offer.code})`)}
                    </span>
                  </div>

                  {hasHtmlPreview ? (
                    <>
                      <iframe
                        srcDoc={emailPreviewHtml.replace('</head>', `${previewStyles}</head>`)}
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
                            {brief?.headline || 'Your Sleep Brief & code'}
                          </p>
                          <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
                            {offer.redeemed ? (
                              <>
                                Code <strong className="mono">{offer.code}</strong>{' '}
                                has already been redeemed on a completed Orient
                                Sleep Disruption Test order.
                              </>
                            ) : (
                              <>
                                Code{' '}
                                <strong className="mono">{offer.code}</strong>{' '}
                                takes{' '}
                                <strong>{formatDollars(offer.discount_cents)}</strong>{' '}
                                off the $25 kit (
                                <strong>
                                  {formatDollars(offer.final_price_cents)}
                                </strong>{' '}
                                total).
                              </>
                            )}
                          </p>
                          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
                            Resume link:{' '}
                            <Link to={resumeHref} className="mono">
                              {resumeHref}
                            </Link>
                          </p>
                          {offer.unsubscribe_token && (
                            <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                              No 48-hour reminder?{' '}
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
