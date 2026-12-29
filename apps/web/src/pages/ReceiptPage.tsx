import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { trackOnboardingEvent } from '../api/track';
import { OrientMark } from '../components/OrientMark';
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
  error?: string;
  message?: string;
}

type StripeFetchState =
  | { kind: 'idle' }
  | {
      kind: 'loading';
      sessionId: string;
      attempt: number;
      paymentStatus: string | null;
    }
  | {
      kind: 'resolved';
      sessionId: string;
      receipt: StoredReceipt;
    }
  | {
      kind: 'error';
      sessionId: string;
      message: string;
      isPendingTimeout: boolean;
      canRetry: boolean;
    };

const MAX_STRIPE_POLL_ATTEMPTS = 5;
const STRIPE_POLL_DELAY_MS = 1200;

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
  'orient_sleep_branch_key',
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

function loadStoredReceipt(): StoredReceipt | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.receipt);
    return raw ? (JSON.parse(raw) as StoredReceipt) : null;
  } catch {
    return null;
  }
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
    if (!storedCode || !targetCode || storedCode === targetCode) {
      sessionStorage.setItem(
        STORAGE_KEYS.offer,
        JSON.stringify({ ...record, redeemed: true })
      );
    }
  } catch {
    // ignore storage or JSON parse errors
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    let timer = 0;
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    timer = window.setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function ReceiptPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const sessionId = searchParams.get('session_id')?.trim() || '';
  const hasSessionId = sessionId.length > 0;

  const [storedReceipt, setStoredReceipt] = useState<StoredReceipt | null>(() =>
    hasSessionId ? null : loadStoredReceipt()
  );
  const [retryNonce, setRetryNonce] = useState<number>(0);
  const [stripeState, setStripeState] = useState<StripeFetchState>(() => {
    if (!hasSessionId) {
      return { kind: 'idle' };
    }
    if (!sessionId.startsWith('cs_test_')) {
      return {
        kind: 'error',
        sessionId,
        message:
          'Invalid Stripe test session ID. Expected a cs_test_... checkout session.',
        isPendingTimeout: false,
        canRetry: false,
      };
    }
    return {
      kind: 'loading',
      sessionId,
      attempt: 1,
      paymentStatus: null,
    };
  });

  useEffect(() => {
    if (!sessionId) {
      setStripeState((prev) =>
        prev.kind === 'idle' ? prev : { kind: 'idle' }
      );
      const latest = loadStoredReceipt();
      setStoredReceipt((prev) =>
        prev?.order_id === latest?.order_id &&
        prev?.payment_ref === latest?.payment_ref
          ? prev
          : latest
      );
      return;
    }

    if (!sessionId.startsWith('cs_test_')) {
      setStripeState({
        kind: 'error',
        sessionId,
        message:
          'Invalid Stripe test session ID. Expected a cs_test_... checkout session.',
        isPendingTimeout: false,
        canRetry: false,
      });
      return;
    }

    const existingStored = loadStoredReceipt();
    if (existingStored && existingStored.payment_ref !== sessionId) {
      safeRemoveSessionItem(STORAGE_KEYS.receipt);
      setStoredReceipt(null);
    }

    const controller = new AbortController();

    async function pollStripeStatus(): Promise<void> {
      setStripeState({
        kind: 'loading',
        sessionId,
        attempt: 1,
        paymentStatus: null,
      });

      for (let attempt = 1; attempt <= MAX_STRIPE_POLL_ATTEMPTS; attempt += 1) {
        let res: Response;
        try {
          res = await fetch(
            `/api/checkout/stripe-status?session_id=${encodeURIComponent(sessionId)}`,
            {
              cache: 'no-store',
              signal: controller.signal,
            }
          );
        } catch (err: unknown) {
          if (controller.signal.aborted) return;
          const detail =
            err instanceof Error && err.message.trim()
              ? ` (${err.message.trim()})`
              : '';
          setStripeState({
            kind: 'error',
            sessionId,
            message: `Unable to reach Orient Sleep to verify your Stripe test payment${detail}. Please retry.`,
            isPendingTimeout: false,
            canRetry: true,
          });
          return;
        }

        if (controller.signal.aborted) return;

        let data: StripeStatusResponse | null = null;
        try {
          data = (await res.json()) as StripeStatusResponse;
        } catch {
          data = null;
        }

        if (controller.signal.aborted) return;

        if (res.status === 202) {
          const paymentStatus = data?.status?.trim() || 'processing';
          if (attempt < MAX_STRIPE_POLL_ATTEMPTS) {
            setStripeState({
              kind: 'loading',
              sessionId,
              attempt: attempt + 1,
              paymentStatus,
            });
            const shouldContinue = await sleep(
              STRIPE_POLL_DELAY_MS,
              controller.signal
            );
            if (!shouldContinue || controller.signal.aborted) return;
            continue;
          }

          setStripeState({
            kind: 'error',
            sessionId,
            message:
              paymentStatus === 'unpaid'
                ? `Stripe still reports this test checkout as unpaid after ${MAX_STRIPE_POLL_ATTEMPTS} checks. If you just completed payment, retry in a moment — otherwise return to checkout.`
                : `Stripe is still finalizing this test payment (${paymentStatus}) after ${MAX_STRIPE_POLL_ATTEMPTS} checks. Click Retry to check again.`,
            isPendingTimeout: true,
            canRetry: true,
          });
          return;
        }

        if (res.ok && data?.ok && data.receipt) {
          const confirmed = data.receipt;
          safeSetSessionItem(STORAGE_KEYS.receipt, JSON.stringify(confirmed));
          if (confirmed.email) {
            safeSetSessionItem(STORAGE_KEYS.email, confirmed.email);
          }
          markStoredOfferRedeemed(confirmed.code);
          setStoredReceipt(confirmed);
          setStripeState({
            kind: 'resolved',
            sessionId,
            receipt: confirmed,
          });
          return;
        }

        const serverMessage = (data?.error || data?.message || '').trim();
        setStripeState({
          kind: 'error',
          sessionId,
          message:
            serverMessage ||
            `Could not confirm your Stripe test order (HTTP ${res.status}). Please retry.`,
          isPendingTimeout: false,
          canRetry: true,
        });
        return;
      }
    }

    void pollStripeStatus();

    return () => {
      controller.abort();
    };
  }, [sessionId, retryNonce]);

  function handleStartNewVisit() {
    for (const key of SESSION_KEYS) {
      safeRemoveSessionItem(key);
    }
    navigate('/');
  }

  function handleRetryStripeStatus() {
    if (!sessionId || !sessionId.startsWith('cs_test_')) return;
    setStripeState({
      kind: 'loading',
      sessionId,
      attempt: 1,
      paymentStatus: null,
    });
    setRetryNonce((n) => n + 1);
  }

  const matchedStripeState =
    hasSessionId &&
    stripeState.kind !== 'idle' &&
    stripeState.sessionId === sessionId
      ? stripeState
      : null;

  const activeReceipt: StoredReceipt | null = hasSessionId
    ? matchedStripeState?.kind === 'resolved'
      ? matchedStripeState.receipt
      : null
    : storedReceipt;

  const stripeError =
    matchedStripeState?.kind === 'error' ? matchedStripeState : null;

  const stripeLoading = hasSessionId && !activeReceipt && !stripeError;
  const loadingAttempt =
    matchedStripeState?.kind === 'loading' ? matchedStripeState.attempt : 1;
  const loadingPaymentStatus =
    matchedStripeState?.kind === 'loading'
      ? matchedStripeState.paymentStatus
      : null;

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

  const [shareStatus, setShareStatus] = useState<'idle' | 'copied' | 'shared'>(
    'idle'
  );
  const shareTimerRef = useRef<number | null>(null);
  const activeOrderId = activeReceipt?.order_id ?? '';

  useEffect(() => {
    setShareStatus('idle');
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

    function markShared(status: 'copied' | 'shared'): void {
      trackOnboardingEvent('partner_link_shared', { surface: 'receipt' });
      setShareStatus(status);
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
      shareTimerRef.current = window.setTimeout(() => {
        setShareStatus('idle');
        shareTimerRef.current = null;
      }, 2400);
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
        markShared('shared');
        return;
      } catch (err) {
        if (
          err !== null &&
          typeof err === 'object' &&
          'name' in err &&
          (err as { name?: unknown }).name === 'AbortError'
        ) {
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
      markShared('copied');
    }
  }

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Receipt</span>
          </Link>
          <Link to={teamHref} className="os-team-link">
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
            style={{ marginTop: 0, gap: 14 }}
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
                {loadingAttempt > 1 || loadingPaymentStatus
                  ? `Check ${loadingAttempt}/${MAX_STRIPE_POLL_ATTEMPTS}${loadingPaymentStatus ? ` · ${loadingPaymentStatus}` : ''}`
                  : 'Verifying Stripe test session'}
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <p className="os-eyebrow">CONFIRMING TEST ORDER</p>
              <h1 className="os-serif-md">
                {loadingPaymentStatus
                  ? 'Finalizing test payment…'
                  : 'Confirming test order…'}
              </h1>
            </div>
          </section>
        ) : stripeError ? (
          <section
            className="os-surface-card"
            style={{ marginTop: 0, gap: 14 }}
          >
            <p className="os-eyebrow">STRIPE VERIFICATION</p>
            <h1 className="os-serif-md">
              {stripeError.isPendingTimeout
                ? 'Waiting on Stripe confirmation.'
                : 'Order confirmation failed.'}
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
            <div className="os-actions-stack">
              {stripeError.canRetry && (
                <button
                  type="button"
                  className="os-btn-primary"
                  onClick={handleRetryStripeStatus}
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
                style={{ justifyContent: 'center' }}
                onClick={handleStartNewVisit}
              >
                Start a New Visit
              </button>
            </div>
          </section>
        ) : !activeReceipt ? (
          <section className="os-surface-card" style={{ marginTop: 0, gap: 14 }}>
            <p className="os-eyebrow">RECEIPT</p>
            <h1 className="os-serif-md">No test order in this session.</h1>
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
                  style={{ flex: '1 1 170px' }}
                >
                  Inspect in /team →
                </Link>
                <button
                  type="button"
                  className="os-btn-secondary"
                  onClick={() => {
                    void handleSharePartnerLink();
                  }}
                  aria-live="polite"
                  style={{
                    flex: '1 1 170px',
                    minHeight: 46,
                    ...(shareStatus !== 'idle'
                      ? {
                          background: 'var(--status-green-bg)',
                          borderColor: 'rgba(34, 100, 70, 0.3)',
                          color: 'var(--status-green-ink)',
                          boxShadow: 'none',
                        }
                      : {}),
                  }}
                >
                  {shareStatus === 'shared'
                    ? 'Shared ✓'
                    : shareStatus === 'copied'
                      ? 'Copied ✓'
                      : 'Share with a partner'}
                </button>
              </div>
              <button
                type="button"
                className="os-btn-ghost"
                style={{ justifyContent: 'center' }}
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
