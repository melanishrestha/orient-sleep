import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type { OfferSummary, SleepBrief } from '../api/types';
import {
  flushPendingOnboardingEvents,
  trackOnboardingEvent,
} from '../api/track';
import { OrientMark } from '../components/OrientMark';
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
  attempt_id?: string | null;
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
  const [shareCopied, setShareCopied] = useState<boolean>(false);
  const [showPreview, setShowPreview] = useState<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);
  const shareTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (queryAttempt) {
      try {
        sessionStorage.setItem(STORAGE_KEYS.attemptId, queryAttempt);
      } catch {
        // ignore storage errors
      }
      flushPendingOnboardingEvents('', queryAttempt);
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
        const reasonText = (
          data.reason ||
          data.error ||
          data.message ||
          ''
        ).trim();
        const isRedeemed =
          Boolean(data.redeemed ?? nested?.redeemed) ||
          res.status === 409 ||
          /redeem|already used/i.test(reasonText);

        if (!res.ok && !isRedeemed && discount === 0) {
          throw new Error(
            reasonText || `We couldn't find code ${queryCode}.`
          );
        }

        if (data.valid === false && !isRedeemed && discount === 0) {
          throw new Error(reasonText || `Code ${queryCode} is not valid.`);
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
          email_status: nested?.email_status ?? 'sent',
          email: data.email || email || undefined,
        };

        if (!cancelled) {
          const hydratedAttemptId =
            typeof data.attempt_id === 'string' ? data.attempt_id.trim() : '';
          if (hydratedAttemptId) {
            try {
              sessionStorage.setItem(STORAGE_KEYS.attemptId, hydratedAttemptId);
            } catch {
              // ignore storage errors
            }
            flushPendingOnboardingEvents('', hydratedAttemptId);
          }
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
    let copiedOk = false;
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(offer.code);
        copiedOk = true;
      } catch {
        // Fall through to legacy selection copy
      }
    }

    if (!copiedOk && document.body) {
      const el = document.createElement('textarea');
      el.value = offer.code;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      try {
        el.focus();
        el.select();
        copiedOk = document.execCommand('copy');
      } catch {
        copiedOk = false;
      } finally {
        document.body.removeChild(el);
      }
    }

    if (!copiedOk) return;

    trackOnboardingEvent('offer_code_copied');
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => setCopied(false), 2000);
  }

  async function handleCopyShareLink() {
    const shareUrl = `${window.location.origin}/?utm_source=referral&utm_medium=offer_share&utm_campaign=partner_invite&ad_id=offer_share`;

    function markShared() {
      trackOnboardingEvent('partner_link_shared', { surface: 'offer' });
      setShareCopied(true);
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
      shareTimerRef.current = window.setTimeout(
        () => setShareCopied(false),
        2000
      );
    }

    const isTouchDevice =
      (typeof window.matchMedia === 'function' &&
        window.matchMedia('(pointer: coarse)').matches) ||
      (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0);

    if (
      isTouchDevice &&
      typeof navigator !== 'undefined' &&
      typeof navigator.share === 'function'
    ) {
      try {
        await navigator.share({
          title: 'Orient 45-Second Sleep Check',
          text: 'Check if overnight bed heat is behind your wake-ups (45s quiz).',
          url: shareUrl,
        });
        markShared();
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        // Fall through to clipboard copy if Web Share API fails
      }
    }

    let copiedOk = false;
    if (
      typeof navigator !== 'undefined' &&
      navigator.clipboard &&
      typeof navigator.clipboard.writeText === 'function'
    ) {
      try {
        await navigator.clipboard.writeText(shareUrl);
        copiedOk = true;
      } catch {
        // Fall through to legacy selection copy
      }
    }

    if (!copiedOk && document.body) {
      const el = document.createElement('textarea');
      el.value = shareUrl;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      try {
        el.focus();
        el.select();
        copiedOk = document.execCommand('copy');
      } catch {
        copiedOk = false;
      } finally {
        document.body.removeChild(el);
      }
    }

    if (copiedOk) {
      markShared();
    }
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
          <Link to="/" className="os-brand-mark" aria-label="Orient Sleep home">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Code</span>
          </Link>
          <Link to="/result" className="os-team-link">
            ← Profile
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        {hydrating && (
          <div className="os-surface-card" style={{ textAlign: 'center' }}>
            <p className="os-eyebrow">LOADING CODE…</p>
          </div>
        )}

        {!hydrating && !offer && (
          <div className="os-surface-card">
            <p className="os-eyebrow">SINGLE-USE CODE</p>
            <h1 className="os-serif-md">
              {lookupError
                ? 'Could not load code.'
                : 'Take the 45-second quiz for your code.'}
            </h1>
            {lookupError && (
              <div className="os-banner os-banner-error" role="alert">
                {lookupError}
              </div>
            )}
            <Link to="/quiz" className="os-btn-primary">
              Start Quiz →
            </Link>
          </div>
        )}

        {!hydrating && offer && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {offer.is_retake_return && (
              <div className="os-banner os-banner-info" role="status">
                <span>
                  Same email — original code &amp; price stay locked.
                </span>
              </div>
            )}

            <section
              className="os-code-vault"
              aria-label="Single-use discount code"
              style={{ padding: '20px 22px', gap: 14 }}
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
                    Redeemed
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
                <button
                  type="button"
                  className={`os-copy-btn ${copied ? 'is-copied' : ''}`}
                  onClick={handleCopyCode}
                >
                  {copied ? 'Copied ✓' : 'Copy'}
                </button>
              </div>

              <p
                style={{
                  margin: 0,
                  fontSize: 13,
                  color: 'var(--ink-on-dark-muted)',
                }}
              >
                {offer.redeemed
                  ? 'Already redeemed on a completed order.'
                  : 'Auto-applied at checkout.'}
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
                  Share 45s check with a partner
                </span>
                <button
                  type="button"
                  className={`os-copy-btn ${shareCopied ? 'is-copied' : ''}`}
                  style={{ padding: '5px 11px', fontSize: 12 }}
                  onClick={handleCopyShareLink}
                >
                  {shareCopied ? 'Copied ✓' : 'Copy link'}
                </button>
              </div>
            </section>

            <section
              className="os-surface-card"
              style={{ marginTop: 0, padding: '20px 22px', gap: 14 }}
            >
              {offer.redeemed ? (
                <>
                  <p className="os-eyebrow">CODE STATUS</p>
                  <div className="os-banner os-banner-warn" role="status">
                    Code <strong className="mono">{offer.code}</strong> is single-use
                    and already redeemed.
                  </div>
                  <div className="os-price-rows">
                    <div className="os-price-row">
                      <span>$25 Sleep Test Kit</span>
                      <span className="mono">
                        {formatDollars(offer.list_price_cents)}
                      </span>
                    </div>
                    <div className="os-price-row">
                      <span>
                        Code <span className="mono">({offer.code})</span>
                      </span>
                      <span style={{ color: 'var(--ink-muted)', fontWeight: 500 }}>
                        Already redeemed
                      </span>
                    </div>
                  </div>
                  {hasStoredReceiptForCode(offer.code) ? (
                    <Link to="/receipt" className="os-btn-primary">
                      View Receipt →
                    </Link>
                  ) : (
                    <Link to="/" className="os-btn-secondary">
                      Back to Orient →
                    </Link>
                  )}
                </>
              ) : (
                <>
                  <p className="os-eyebrow">ORDER</p>

                  <div className="os-price-rows">
                    <div className="os-price-row">
                      <span>$25 kit</span>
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
                      <span>Total</span>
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
                    Checkout ({formatDollars(offer.final_price_cents)}) →
                  </button>

                  <p
                    style={{
                      margin: 0,
                      fontSize: 12.5,
                      lineHeight: 1.5,
                      color: 'var(--ink-muted)',
                    }}
                  >
                    Stripe test mode · No charge
                  </p>
                </>
              )}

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
                      ? `Email preview${email ? ` · ${email}` : ''}`
                      : isEmailFailed
                      ? `Email delivery failed${email ? ` (${email})` : ''}`
                      : `Email: ${offer.email_status}`}
                  </span>
                </div>

                {!isEmailSent && (
                  <button
                    type="button"
                    className="os-btn-secondary"
                    style={{ minHeight: 34, padding: '6px 12px', fontSize: 12.5 }}
                    onClick={() => setShowPreview((prev) => !prev)}
                  >
                    {showPreview ? 'Hide Email' : 'Preview Email'}
                  </button>
                )}
              </div>

              {isEmailFailed && (
                <div
                  className="os-banner os-banner-error"
                  role="alert"
                  style={{ border: '1px solid rgba(153, 62, 75, 0.24)' }}
                >
                  {offer.redeemed ? (
                    <>
                      <strong>
                        Email delivery failed{email ? ` (${email})` : ''}
                      </strong>{' '}
                      — a local copy is available below.
                    </>
                  ) : (
                    <>
                      <strong>
                        Email delivery failed{email ? ` (${email})` : ''}
                      </strong>{' '}
                      — code <strong className="mono">{offer.code}</strong>{' '}
                      still works right now.
                    </>
                  )}
                </div>
              )}

              {showPreview && !isEmailSent && (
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
                    <span>To: {email || 'guest@example.com'}</span>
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
                        srcDoc={emailPreviewHtml}
                        sandbox=""
                        title="Email preview"
                        className="os-email-preview-iframe"
                      />
                      <div className="os-email-preview-foot">
                        <span>
                          Resume:{' '}
                          <Link to={resumeHref} className="mono">
                            {resumeHref}
                          </Link>
                        </span>
                        {offer.unsubscribe_token && (
                          <Link to={`/unsubscribe/${offer.unsubscribe_token}`}>
                            Unsubscribe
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
                            {brief?.headline || 'Your sleep profile & code'}
                          </p>
                          <p style={{ margin: 0, color: 'var(--ink-secondary)' }}>
                            {offer.redeemed ? (
                              <>
                                Code <strong className="mono">{offer.code}</strong>{' '}
                                has already been redeemed on a completed Orient
                                One-Night Thermal Sleep Test order.
                              </>
                            ) : (
                              <>
                                <strong className="mono">{offer.code}</strong>:{' '}
                                <strong>{formatDollars(offer.discount_cents)}</strong>{' '}
                                off $25 kit (
                                <strong>
                                  {formatDollars(offer.final_price_cents)}
                                </strong>{' '}
                                total).
                              </>
                            )}
                          </p>
                          <p style={{ margin: 0, fontSize: 12.5, color: 'var(--ink-muted)' }}>
                            Resume:{' '}
                            <Link to={resumeHref} className="mono">
                              {resumeHref}
                            </Link>
                          </p>
                          {offer.unsubscribe_token && (
                            <p style={{ margin: 0, fontSize: 12, color: 'var(--ink-muted)' }}>
                              <Link to={`/unsubscribe/${offer.unsubscribe_token}`}>
                                Unsubscribe from 48h reminder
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
