import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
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
  email_preview_subject?: string | null;
}

interface ApplyLookupResponse {
  valid?: boolean;
  attempt_id?: string | null;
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

// The site refuses to be framed, so links in the preview must open a new tab.
const previewHead = `<base target="_blank"><style>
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

function formatWholeDollars(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : formatDollars(cents);
}

function loadStoredOffer(): StoredOffer | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.offer);
    const offer = raw ? (JSON.parse(raw) as StoredOffer | null) : null;
    return offer?.code &&
      Number.isSafeInteger(offer.list_price_cents) &&
      Number.isSafeInteger(offer.discount_cents) &&
      Number.isSafeInteger(offer.final_price_cents)
      ? offer
      : null;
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

type CopyStatus = 'idle' | 'copied' | 'shared' | 'failed';

const COPY_STATUS_LABELS = {
  copied: 'Copied ✓',
  shared: 'Shared ✓',
  failed: 'Copy failed',
};

function canShareNatively(): boolean {
  return (
    typeof navigator.share === 'function' &&
    (window.matchMedia?.('(pointer: coarse)').matches || navigator.maxTouchPoints > 0)
  );
}

function CopyButton({
  label,
  value,
  share = false,
  onSuccess,
  onFailure,
}: {
  label: string;
  value: string;
  share?: boolean;
  onSuccess: () => void;
  onFailure: () => void;
}) {
  const [status, setStatus] = useState<CopyStatus>('idle');
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  function finish(next: CopyStatus) {
    if (next === 'failed') onFailure();
    else onSuccess();
    setStatus(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus('idle'), 2000);
  }

  async function copy() {
    if (share) {
      try {
        await navigator.share({
          title: 'Orient 45-Second Sleep Check',
          text: 'Check if overnight bed heat is behind your wake-ups (45s quiz).',
          url: value,
        });
        finish('shared');
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
        // Fall through to clipboard copy if Web Share API fails
      }
    }

    let success = false;
    try {
      await navigator.clipboard.writeText(value);
      success = true;
    } catch {
      const el = document.createElement('textarea');
      const focused = document.activeElement;
      el.value = value;
      el.setAttribute('readonly', '');
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      try {
        el.focus();
        el.select();
        success = document.execCommand('copy');
      } catch {
        success = false;
      } finally {
        el.remove();
        if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
      }
    }
    finish(success ? 'copied' : 'failed');
  }

  return (
    <button
      type="button"
      className={`os-copy-btn ${
        status === 'failed' ? 'is-failed' : status === 'idle' ? '' : 'is-copied'
      }`}
      aria-live="polite"
      onClick={copy}
    >
      {status === 'idle' ? label : COPY_STATUS_LABELS[status]}
    </button>
  );
}

export function OfferPage() {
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
    kind: 'unknown' | 'unreachable';
  } | null>(null);
  const lookupError = lookupFailure?.code === queryCode ? lookupFailure.kind : null;
  const [lookupTry, setLookupTry] = useState(0);
  const hydrating = Boolean(queryCode && !offer && !lookupError);
  const [showPreview, setShowPreview] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const codeRef = useRef<HTMLSpanElement>(null);
  const [canShare] = useState(canShareNatively);

  useEffect(() => {
    window.scrollTo(0, 0);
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
        if (!res.ok) throw new Error();
        const data = (await res.json()) as ApplyLookupResponse;

        const nested = data.offer;
        const listPrice = data.list_price_cents ?? nested?.list_price_cents;
        const discount = data.discount_cents ?? nested?.discount_cents;
        const finalPrice = data.final_price_cents ?? nested?.final_price_cents;
        const code = data.code ?? nested?.code;
        const isRedeemed = data.redeemed ?? nested?.redeemed ?? false;

        if (!data.valid && !isRedeemed) {
          if (!cancelled) setLookupFailure({ code: queryCode, kind: 'unknown' });
          return;
        }
        if (
          code?.toUpperCase() !== queryCode ||
          typeof listPrice !== 'number' ||
          typeof discount !== 'number' ||
          typeof finalPrice !== 'number'
        ) {
          throw new Error();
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
            sessionStorage.setItem(STORAGE_KEYS.email, data.email);
          }
          sessionStorage.setItem(STORAGE_KEYS.offer, JSON.stringify(hydrated));
        }
      })
      .catch(() => {
        if (!cancelled) setLookupFailure({ code: queryCode, kind: 'unreachable' });
      });

    return () => {
      cancelled = true;
    };
  }, [queryCode, queryAttempt, offer, lookupTry]);

  const emailStatus = offer?.email_status?.toLowerCase();
  const isEmailSent = emailStatus === 'sent';
  const isEmailFailed = emailStatus === 'failed' || emailStatus === 'error';
  const emailPreviewHtml = isEmailSent ? '' : offer?.email_preview_html?.trim() || '';

  const activeAttemptId =
    queryAttempt || sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';
  const partnerLink = `${window.location.origin}/?utm_source=referral&utm_medium=offer_share&utm_campaign=partner_invite&ad_id=offer_share`;

  function selectCode() {
    if (codeRef.current) window.getSelection()?.selectAllChildren(codeRef.current);
  }

  return (
    <div className="os-page os-offer-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" aria-label="Orient Sleep home">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Code</span>
          </Link>
          {(brief || activeAttemptId) && (
            <Link to="/result" className="os-team-link">
              ← Profile
            </Link>
          )}
        </div>
      </header>

      <main className="os-container-brief">
        {hydrating && (
          <div className="os-surface-card" role="status">
            <p className="os-eyebrow">Loading code…</p>
          </div>
        )}

        {!hydrating && !offer && (
          <div className="os-surface-card" role={lookupError ? 'alert' : undefined}>
            <h1 className="os-serif-md">
              {lookupError === 'unknown'
                ? 'Code not found.'
                : lookupError === 'unreachable'
                  ? 'Could not load your code.'
                  : 'Take the 45-second quiz for your code.'}
            </h1>
            {lookupError === 'unknown' && (
              <p className="os-offer-note">
                Check the spelling: <span className="mono">{queryCode}</span>
              </p>
            )}
            {lookupError === 'unreachable' ? (
              <button
                type="button"
                className="os-btn-primary"
                onClick={() => {
                  setLookupFailure(null);
                  setLookupTry((n) => n + 1);
                }}
              >
                Try again
              </button>
            ) : (
              <Link to="/quiz" className="os-btn-primary">
                Start Quiz →
              </Link>
            )}
          </div>
        )}

        {!hydrating && offer && (
          <>
            {offer.is_retake_return && !offer.redeemed && (
              <div className="os-banner os-banner-info" role="status">
                Welcome back. Same code, same price.
              </div>
            )}

            <section className="os-code-vault" aria-label="Single-use discount code">
              <p className="os-eyebrow">Single-use code</p>

              <h1 className="os-serif-lg">
                {offer.redeemed
                  ? 'Code already used.'
                  : offer.discount_cents > 0
                    ? `${formatWholeDollars(offer.discount_cents)} off your ${formatWholeDollars(offer.list_price_cents)} kit.`
                    : `Your ${formatWholeDollars(offer.list_price_cents)} kit code.`}
              </h1>

              <div className="os-code-row">
                <span className="os-code-value" ref={codeRef}>
                  {offer.code}
                </span>
                {!offer.redeemed && (
                  <CopyButton
                    label="Copy"
                    value={offer.code}
                    onSuccess={() => trackOnboardingEvent('offer_code_copied')}
                    onFailure={selectCode}
                  />
                )}
              </div>

              {offer.redeemed &&
                (hasStoredReceiptForCode(offer.code) ? (
                  <Link to="/receipt" className="os-btn-primary">
                    View Receipt →
                  </Link>
                ) : (
                  <Link to="/" className="os-btn-secondary">
                    Back to Orient →
                  </Link>
                ))}

              <div className="os-share-row">
                {showLink ? (
                  <span className="os-share-link">{partnerLink}</span>
                ) : (
                  <span>Share the quiz with a partner</span>
                )}
                <CopyButton
                  label={canShare ? 'Share' : 'Copy link'}
                  share={canShare}
                  value={partnerLink}
                  onSuccess={() => {
                    setShowLink(false);
                    trackOnboardingEvent('partner_link_shared', { surface: 'offer' });
                  }}
                  onFailure={() => setShowLink(true)}
                />
              </div>
            </section>

            {!offer.redeemed && (
              <section className="os-surface-card" aria-label="Order">
                <div className="os-price-rows">
                  <div className="os-price-row">
                    <span>Sleep test kit</span>
                    <span className="mono">{formatDollars(offer.list_price_cents)}</span>
                  </div>
                  <div className="os-price-row os-price-row-discount">
                    <span>Your code</span>
                    <span className="mono">-{formatDollars(offer.discount_cents)}</span>
                  </div>
                  <div className="os-price-divider" />
                  <div className="os-price-row os-price-row-total">
                    <span>Total</span>
                    <span className="mono">{formatDollars(offer.final_price_cents)}</span>
                  </div>
                </div>

                <Link
                  to={`/checkout?code=${encodeURIComponent(offer.code)}`}
                  className="os-btn-primary"
                >
                  Checkout →
                </Link>

                <p className="os-offer-note">Stripe test mode · No charge</p>

                {(isEmailSent || isEmailFailed || emailPreviewHtml) && (
                  <div className="os-email-status-bar">
                    <div className="os-email-status-left">
                      <span
                        className={`os-status-led os-status-led-${
                          isEmailSent ? 'sent' : isEmailFailed ? 'failed' : 'preview'
                        }`}
                        aria-hidden="true"
                      />
                      <span>
                        {isEmailSent
                          ? `Sent to ${email || 'your email'}`
                          : isEmailFailed
                            ? 'Email failed. Your code still works.'
                            : 'Email preview'}
                      </span>
                    </div>

                    {emailPreviewHtml && (
                      <button
                        type="button"
                        aria-expanded={showPreview}
                        className="os-btn-secondary"
                        onClick={() => setShowPreview((prev) => !prev)}
                      >
                        {showPreview ? 'Hide Email' : 'Preview Email'}
                      </button>
                    )}
                  </div>
                )}

                {showPreview && emailPreviewHtml && (
                  <div className="os-email-preview-box">
                    <div className="os-email-preview-meta">
                      <span>From: Orient Sleep &lt;noreply@orientsleep.com&gt;</span>
                      {email && <span>To: {email}</span>}
                      {offer.email_preview_subject && (
                        <span>Subject: {offer.email_preview_subject}</span>
                      )}
                    </div>
                    <iframe
                      srcDoc={emailPreviewHtml.replace('</head>', `${previewHead}</head>`)}
                      sandbox="allow-popups allow-popups-to-escape-sandbox"
                      title="Email preview"
                      className="os-email-preview-iframe"
                    />
                  </div>
                )}
              </section>
            )}
          </>
        )}
      </main>
    </div>
  );
}

export default OfferPage;
