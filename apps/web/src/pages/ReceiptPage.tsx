import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import '../styles/consumer.css';

interface StoredReceipt {
  order_id: string;
  gross_cents: number;
  discount_cents: number;
  net_cents: number;
  code: string;
  email: string;
  payment_ref: string;
  payment_mode: string;
  purchased_at: number;
  attribution?: {
    utm_source?: string;
    utm_medium?: string;
    utm_campaign?: string;
    utm_content?: string;
    ad_id?: string;
  };
}

interface StripeStatusResponse {
  ok?: boolean;
  status?: string;
  receipt?: StoredReceipt | null;
}

type StripeFetchState =
  | { kind: 'idle' }
  | { kind: 'loading'; attempt: number }
  | { kind: 'resolved'; receipt: StoredReceipt }
  | { kind: 'error'; message: string; isPendingTimeout?: boolean; canRetry: boolean };

const MAX_STRIPE_POLL_ATTEMPTS = 5;
const STRIPE_POLL_DELAY_MS = 1200;
const STRIPE_TIMEOUT_MS = 15000;
const NETWORK_ERROR = 'Unable to reach Orient Sleep to verify your Stripe test payment. Please retry.';

const STORAGE_KEYS = {
  email: 'orient_sleep_email',
  offer: 'orient_sleep_offer',
  receipt: 'orient_sleep_receipt',
} as const;

const SESSION_KEYS = [
  'orient_sleep_visitor_id',
  'orient_sleep_attempt_id',
  'orient_sleep_attribution',
  'orient_sleep_answers',
  'orient_sleep_step',
  'orient_sleep_brief',
  STORAGE_KEYS.email,
  STORAGE_KEYS.offer,
  STORAGE_KEYS.receipt,
];

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatShortOrder(orderId: string): string {
  const cleaned = orderId
    .trim()
    .replace(/^ord[-_]/i, '')
    .replace(/[^a-zA-Z0-9]/g, '');
  return (cleaned.slice(0, 8) || 'anon').toLowerCase();
}

function safeSetSessionItem(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

function safeRemoveSessionItem(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

function isReceipt(receipt: StoredReceipt | null | undefined): receipt is StoredReceipt {
  return Boolean(
    receipt &&
    typeof receipt.order_id === 'string' && receipt.order_id.trim() &&
    typeof receipt.code === 'string' &&
    typeof receipt.email === 'string' &&
    typeof receipt.payment_ref === 'string' &&
    Number.isSafeInteger(receipt.gross_cents) &&
    Number.isSafeInteger(receipt.discount_cents) &&
    Number.isSafeInteger(receipt.net_cents) &&
    receipt.net_cents === receipt.gross_cents - receipt.discount_cents &&
    [receipt.attribution?.utm_source, receipt.attribution?.utm_campaign, receipt.attribution?.ad_id]
      .every((value) => value == null || typeof value === 'string')
  );
}

function initialReceiptState(sessionId: string): StripeFetchState {
  if (sessionId && !/^cs_test_[A-Za-z0-9_]{8,128}$/.test(sessionId)) {
    return { kind: 'error', message: 'Invalid Stripe test session ID.', canRetry: false };
  }
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.receipt);
    const receipt = raw ? JSON.parse(raw) : null;
    if (isReceipt(receipt) && (!sessionId || receipt.payment_ref === sessionId)) {
      return { kind: 'resolved', receipt };
    }
  } catch {
    safeRemoveSessionItem(STORAGE_KEYS.receipt);
  }
  return sessionId ? { kind: 'loading', attempt: 1 } : { kind: 'idle' };
}

function markStoredOfferRedeemed(redeemedCode: string): void {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.offer);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const record = parsed as Record<string, unknown>;
    const storedCode =
      typeof record['code'] === 'string'
        ? record['code'].trim().toUpperCase()
        : '';
    const targetCode = redeemedCode.trim().toUpperCase();
    if (storedCode && storedCode === targetCode) {
      sessionStorage.setItem(
        STORAGE_KEYS.offer,
        JSON.stringify({ ...record, redeemed: true })
      );
    }
  } catch {
    // ignore storage or JSON parse errors
  }
}

export function ReceiptPage() {
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get('session_id')?.trim() || '';
  return <Receipt key={sessionId} sessionId={sessionId} />;
}

function Receipt({ sessionId }: { sessionId: string }) {
  const navigate = useNavigate();
  const [stripeState, setStripeState] = useState(() => initialReceiptState(sessionId));
  const stripeLoading = stripeState.kind === 'loading';
  const activeReceipt = stripeState.kind === 'resolved' ? stripeState.receipt : null;
  const stripeError = stripeState.kind === 'error' ? stripeState : null;

  useEffect(() => {
    if (!stripeLoading) return;

    const controller = new AbortController();
    const { signal } = controller;
    let nextCheck: number | undefined;
    const deadline = window.setTimeout(() => {
      controller.abort();
      setStripeState({ kind: 'error', message: NETWORK_ERROR, canRetry: true });
    }, STRIPE_TIMEOUT_MS);

    async function pollStripeStatus(attempt: number): Promise<void> {
      if (signal.aborted) return;
      try {
        const res = await fetch(
          `/api/checkout/stripe-status?session_id=${encodeURIComponent(sessionId)}`,
          { cache: 'no-store', signal }
        );
        const data: StripeStatusResponse | null = await res.json().catch(() => null);
        if (signal.aborted) return;

        if (res.status === 202 && (data?.status === 'unpaid' || data?.status === 'processing')) {
          if (attempt < MAX_STRIPE_POLL_ATTEMPTS) {
            nextCheck = window.setTimeout(() => {
              setStripeState({ kind: 'loading', attempt: attempt + 1 });
              void pollStripeStatus(attempt + 1);
            }, STRIPE_POLL_DELAY_MS);
            return;
          }
          setStripeState({
            kind: 'error',
            message: data.status === 'unpaid'
              ? 'Stripe still reports this test checkout as unpaid. If you just completed payment, retry in a moment — otherwise return to checkout.'
              : 'Stripe is still finalizing this test payment. Click Retry to check again.',
            isPendingTimeout: true,
            canRetry: true,
          });
          return;
        }

        const receipt = data?.receipt;
        if (
          res.ok &&
          data?.ok &&
          data.status === 'paid' &&
          isReceipt(receipt) &&
          receipt.payment_ref === sessionId
        ) {
          safeSetSessionItem(STORAGE_KEYS.receipt, JSON.stringify(receipt));
          if (receipt.email) safeSetSessionItem(STORAGE_KEYS.email, receipt.email);
          markStoredOfferRedeemed(receipt.code);
          setStripeState({ kind: 'resolved', receipt });
          return;
        }

        setStripeState({
          kind: 'error',
          message: 'Please retry.',
          canRetry: true,
        });
      } catch {
        if (!signal.aborted) {
          setStripeState({ kind: 'error', message: NETWORK_ERROR, canRetry: true });
        }
      }
    }

    void pollStripeStatus(1);
    return () => {
      controller.abort();
      window.clearTimeout(nextCheck);
      window.clearTimeout(deadline);
    };
  }, [sessionId, stripeLoading]);

  function handleStartNewVisit() {
    for (const key of SESSION_KEYS) {
      safeRemoveSessionItem(key);
    }
    navigate('/');
  }

  const teamHref = activeReceipt?.email
    ? `/team?email=${encodeURIComponent(activeReceipt.email)}`
    : '/team';

  const rawSource = activeReceipt?.attribution?.utm_source?.trim() || '';
  const sourceLabel = rawSource && rawSource !== 'none' ? rawSource : 'direct';
  const campaignLabel = activeReceipt?.attribution?.utm_campaign?.trim() || '';
  const adLabel = activeReceipt?.attribution?.ad_id?.trim() || '';
  const attributionPill = [sourceLabel, campaignLabel, adLabel]
    .filter((part) => part.length > 0 && part !== 'none')
    .join(' · ');

  const [shareCopied, setShareCopied] = useState<boolean>(false);
  const shareTimerRef = useRef<number | null>(null);
  const activeOrderId = activeReceipt?.order_id ?? '';

  useEffect(() => {
    setShareCopied(false);
    return () => {
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
        shareTimerRef.current = null;
      }
    };
  }, [activeOrderId]);

  async function handleSharePartnerLink(): Promise<void> {
    if (!activeReceipt) return;
    const shortOrder = formatShortOrder(activeReceipt.order_id);
    const shareUrl = `${window.location.origin}/?utm_source=referral&utm_medium=buyer_share&utm_campaign=post_order&ad_id=buyer_${shortOrder}`;
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(shareUrl);
    } catch {
      try {
        const el = document.createElement('textarea');
        el.value = shareUrl;
        el.setAttribute('readonly', '');
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        document.execCommand('copy');
        document.body.removeChild(el);
      } catch {
        // ignore fallback copy errors
      }
    }
    setShareCopied(true);
    if (shareTimerRef.current !== null) {
      window.clearTimeout(shareTimerRef.current);
    }
    shareTimerRef.current = window.setTimeout(() => {
      setShareCopied(false);
      shareTimerRef.current = null;
    }, 2400);
  }

  return (
    <div className="os-page os-receipt">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" style={{ minHeight: 44 }}>
            <svg width="20" height="14" viewBox="0 0 22 15" fill="none" aria-hidden="true">
              <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="#0a0a0a" strokeWidth="2.2" />
              <circle cx="11" cy="7.5" r="2" fill="#0a0a0a" />
            </svg>
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Receipt</span>
          </Link>
          <Link to={teamHref} className="os-team-link" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
            Team Insights →
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        {stripeLoading ? (
          <section
            className="os-surface-card"
            role="status"
            aria-live="polite"
            aria-busy="true"
            style={{ marginTop: 0, gap: 16 }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <span
                className="os-pill-neutral"
                style={{
                  background: 'var(--status-blue-bg)',
                  borderColor: 'transparent',
                  color: 'var(--status-blue-ink)',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: 'var(--report-blue)',
                  }}
                />
                {stripeState.attempt > 1
                  ? `Finalizing payment · Check ${stripeState.attempt} of ${MAX_STRIPE_POLL_ATTEMPTS}`
                  : 'Verifying Stripe test session'}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p className="os-eyebrow">CONFIRMING TEST ORDER</p>
              <h1 className="os-serif-md">
                {stripeState.attempt > 1
                  ? 'Finalizing your Stripe test payment…'
                  : 'Confirming your Stripe test order…'}
              </h1>
              <p
                style={{
                  margin: 0,
                  color: 'var(--ink-secondary)',
                  fontSize: 14.5,
                  lineHeight: 1.58,
                }}
              >
                Checking your Stripe test payment and recording your single-use code.
              </p>
            </div>
          </section>
        ) : stripeError ? (
          <section
            className="os-surface-card"
            style={{ marginTop: 0, gap: 16 }}
          >
            <p className="os-eyebrow">STRIPE VERIFICATION</p>
            <h1 className="os-serif-md">
              {stripeError.isPendingTimeout
                ? 'Still waiting on Stripe test confirmation.'
                : 'Could not confirm your Stripe test order.'}
            </h1>
            <div
              className={
                stripeError.isPendingTimeout
                  ? 'os-banner os-banner-warn'
                  : 'os-banner os-banner-error'
              }
              role="alert"
            >
              {stripeError.message}
            </div>
            {stripeError.canRetry && (
              <p
                style={{
                  margin: 0,
                  color: 'var(--ink-secondary)',
                  fontSize: 13.5,
                  lineHeight: 1.55,
                }}
              >
                If your test payment went through, retrying loads your receipt
                without charging you again.
              </p>
            )}
            <div className="os-actions-stack">
              {stripeError.canRetry && (
                <button
                  type="button"
                  className="os-btn-primary"
                  onClick={() => setStripeState({ kind: 'loading', attempt: 1 })}
                >
                  Retry Verification →
                </button>
              )}
              <Link to="/checkout" className="os-btn-secondary">
                Return to Checkout
              </Link>
              <button
                type="button"
                className="os-btn-ghost"
                onClick={handleStartNewVisit}
              >
                Start a New Visit
              </button>
            </div>
          </section>
        ) : !activeReceipt ? (
          <section className="os-surface-card" style={{ marginTop: 0 }}>
            <p className="os-eyebrow">RECEIPT</p>
            <h1 className="os-serif-md">No test order in this session.</h1>
            <p style={{ margin: 0, color: 'var(--ink-secondary)', fontSize: 14 }}>
              Finish the 45-second quiz to unlock a $25 kit test checkout.
            </p>
            <Link to="/checkout" className="os-btn-secondary">
              Return to Checkout
            </Link>
            <button
              type="button"
              className="os-btn-primary"
              onClick={handleStartNewVisit}
            >
              Start a New Visit →
            </button>
          </section>
        ) : (
          <section
            className="os-surface-card"
            style={{ marginTop: 0, gap: 18 }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                <span className="os-receipt-check" aria-hidden="true">
                  <svg
                    width="22"
                    height="22"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.3"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <p className="os-eyebrow">TEST ORDER CONFIRMED</p>
                  <h1 className="os-serif-md">Sleep Test Kit reserved.</h1>
                </div>
              </div>
              <span className="os-pill-emerald">
                {activeReceipt.code ? 'Code redeemed' : 'No real charge'}
              </span>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'flex-end',
                justifyContent: 'space-between',
                gap: 16,
                flexWrap: 'wrap',
                padding: '14px 16px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-zinc-50)',
                border: '1px solid var(--border-stone)',
              }}
            >
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <span className="os-eyebrow">$25 KIT · NET PAID (TEST)</span>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'baseline',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <span
                    className="mono"
                    style={{
                      fontSize: 'clamp(1.6rem, 3vw, 2rem)',
                      fontWeight: 600,
                      lineHeight: 1.05,
                      letterSpacing: '-0.03em',
                      color: 'var(--ink-primary)',
                    }}
                  >
                    {formatDollars(activeReceipt.net_cents)}
                  </span>
                  {activeReceipt.discount_cents > 0 && (
                    <>
                      <span
                        className="mono"
                        style={{
                          fontSize: 13.5,
                          color: 'var(--ink-muted)',
                          textDecoration: 'line-through',
                        }}
                      >
                        {formatDollars(activeReceipt.gross_cents)}
                      </span>
                      <span className="os-pill-emerald">
                        -{formatDollars(activeReceipt.discount_cents)}
                      </span>
                    </>
                  )}
                </div>
              </div>

              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 3,
                }}
              >
                <span className="os-eyebrow">ORDER ID</span>
                <span
                  className="mono"
                  style={{
                    fontSize: 13,
                    fontWeight: 600,
                    color: 'var(--ink-primary)',
                    overflowWrap: 'anywhere',
                  }}
                >
                  {activeReceipt.order_id}
                </span>
              </div>
            </div>

            <div className="os-price-rows">
              {activeReceipt.code ? (
                <div className="os-price-row os-price-row-discount">
                  <span>Applied code</span>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <span className="os-pill-emerald">{activeReceipt.code}</span>
                    {activeReceipt.discount_cents > 0 && (
                      <span className="mono">
                        -{formatDollars(activeReceipt.discount_cents)}
                      </span>
                    )}
                  </span>
                </div>
              ) : activeReceipt.discount_cents > 0 ? (
                <div className="os-price-row os-price-row-discount">
                  <span>Discount</span>
                  <span className="mono">
                    -{formatDollars(activeReceipt.discount_cents)}
                  </span>
                </div>
              ) : (
                <div className="os-price-row">
                  <span>Applied code</span>
                  <span className="mono">None</span>
                </div>
              )}

              {activeReceipt.email && (
                <div className="os-price-row">
                  <span>Email</span>
                  <span className="mono" style={{ color: 'var(--ink-primary)' }}>
                    {activeReceipt.email}
                  </span>
                </div>
              )}

              <div className="os-price-row">
                <span>Ad attribution</span>
                <span
                  className="os-pill-neutral"
                  style={{ maxWidth: '100%', overflowWrap: 'anywhere' }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: '50%',
                      background: 'var(--report-blue)',
                      flexShrink: 0,
                    }}
                  />
                  {attributionPill}
                </span>
              </div>

              <div className="os-price-row">
                <span>Mode</span>
                <span className="mono">Test mode · No real charge</span>
              </div>
            </div>

            <div className="os-price-divider" />

            <div className="os-actions-stack">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'stretch',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <Link
                  to={teamHref}
                  className="os-btn-primary"
                  style={{ flex: '1 1 220px' }}
                >
                  Inspect Live Trace in /team →
                </Link>
                <button
                  type="button"
                  className="os-btn-secondary"
                  onClick={() => {
                    void handleSharePartnerLink();
                  }}
                  aria-live="polite"
                  style={{
                    flex: '1 1 200px',
                    minHeight: 46,
                    ...(shareCopied
                      ? {
                          background: 'var(--status-green-bg)',
                          borderColor: 'rgba(34, 100, 70, 0.3)',
                          color: 'var(--status-green-ink)',
                          boxShadow: 'none',
                        }
                      : {}),
                  }}
                >
                  {shareCopied
                    ? 'Partner Link Copied ✓'
                    : 'Share Partner Link ($0 CAC)'}
                </button>
              </div>
              <button
                type="button"
                className="os-btn-ghost"
                onClick={handleStartNewVisit}
              >
                Start a New Visit
              </button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

export default ReceiptPage;
