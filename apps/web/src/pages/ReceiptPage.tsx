import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { session } from '../api/session';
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
}

interface StripeStatusResponse {
  ok?: boolean;
  status?: 'paid' | 'unpaid' | 'processing';
  session_status?: 'open' | 'complete' | 'expired' | null;
  receipt?: StoredReceipt | null;
}

type Problem = 'invalid' | 'missing' | 'unpaid' | 'expired' | 'processing' | 'unreachable';

type StripeFetchState =
  | { kind: 'idle' }
  | { kind: 'loading'; attempt: number }
  | { kind: 'resolved'; receipt: StoredReceipt }
  | { kind: 'error'; problem: Problem };

const MAX_STRIPE_POLL_ATTEMPTS = 5;
const STRIPE_POLL_DELAY_MS = 1200;
const STRIPE_TIMEOUT_MS = 15000;

const PROBLEMS: Record<Problem, { title: string; text: string; canRetry: boolean }> = {
  invalid: { title: 'This receipt link isn’t valid.', text: 'It may have been cut short.', canRetry: false },
  missing: { title: 'We can’t find this order.', text: 'Your checkout may not have finished.', canRetry: false },
  unpaid: { title: 'Not paid yet.', text: 'Just paid? Check again. If not, return to checkout.', canRetry: true },
  expired: { title: 'This checkout expired.', text: 'No charge was made. Return to checkout.', canRetry: false },
  processing: { title: 'Still confirming.', text: 'This is taking longer than usual.', canRetry: true },
  unreachable: { title: 'We couldn’t check your order.', text: 'Try again in a moment.', canRetry: true },
};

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
  'orient_sleep_pending_answers',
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
    receipt.net_cents === receipt.gross_cents - receipt.discount_cents
  );
}

function initialReceiptState(sessionId: string): StripeFetchState {
  if (sessionId && !/^cs_test_[A-Za-z0-9_]{8,128}$/.test(sessionId)) {
    return { kind: 'error', problem: 'invalid' };
  }
  try {
    const raw = session.getItem(STORAGE_KEYS.receipt);
    const receipt = raw ? JSON.parse(raw) : null;
    if (isReceipt(receipt) && (!sessionId || receipt.payment_ref === sessionId)) {
      return { kind: 'resolved', receipt };
    }
  } catch {
    session.removeItem(STORAGE_KEYS.receipt);
  }
  return sessionId ? { kind: 'loading', attempt: 1 } : { kind: 'idle' };
}

function markStoredOfferRedeemed(redeemedCode: string): void {
  try {
    const raw = session.getItem(STORAGE_KEYS.offer);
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
      session.setItem(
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
  const problem = stripeState.kind === 'error' ? PROBLEMS[stripeState.problem] : null;

  // A retry removes the button that had focus, so hand focus to the new heading
  const headingRef = useRef<HTMLHeadingElement>(null);
  const retriedRef = useRef(false);
  useEffect(() => {
    if (retriedRef.current) headingRef.current?.focus();
  }, [stripeState.kind]);

  useEffect(() => {
    if (!stripeLoading) return;

    const controller = new AbortController();
    const { signal } = controller;
    let nextCheck: number | undefined;
    const deadline = window.setTimeout(() => {
      controller.abort();
      setStripeState({ kind: 'error', problem: 'unreachable' });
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
          if (data.session_status === 'expired') {
            setStripeState({ kind: 'error', problem: 'expired' });
            return;
          }
          if (attempt < MAX_STRIPE_POLL_ATTEMPTS) {
            nextCheck = window.setTimeout(() => {
              setStripeState({ kind: 'loading', attempt: attempt + 1 });
              void pollStripeStatus(attempt + 1);
            }, STRIPE_POLL_DELAY_MS);
            return;
          }
          setStripeState({ kind: 'error', problem: data.status });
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
          session.setItem(STORAGE_KEYS.receipt, JSON.stringify(receipt));
          if (receipt.email) session.setItem(STORAGE_KEYS.email, receipt.email);
          markStoredOfferRedeemed(receipt.code);
          setStripeState({ kind: 'resolved', receipt });
          return;
        }

        const refused = res.status >= 400 && res.status < 500 && res.status !== 429;
        setStripeState({ kind: 'error', problem: refused ? 'missing' : 'unreachable' });
      } catch {
        if (!signal.aborted) {
          setStripeState({ kind: 'error', problem: 'unreachable' });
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
      session.removeItem(key);
    }
    navigate('/');
  }

  const [shareStatus, setShareStatus] = useState<'idle' | 'copied' | 'shared' | 'failed'>('idle');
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

  const shareUrl = `${window.location.origin}/?utm_source=referral&utm_medium=buyer_share&utm_campaign=post_order&ad_id=buyer_share`;

  async function handleSharePartnerLink(): Promise<void> {
    if (!activeReceipt) return;

    function markShared(status: 'copied' | 'shared' | 'failed'): void {
      if (status !== 'failed') trackOnboardingEvent('partner_link_shared', { surface: 'receipt' });
      setShareStatus(status);
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
      if (status === 'failed') return;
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
        el.focus({ preventScroll: true });
        el.select();
        copiedOk = document.execCommand('copy');
      } catch {
        copiedOk = false;
      } finally {
        document.body.removeChild(el);
      }
    }

    markShared(copiedOk ? 'copied' : 'failed');
  }

  return (
    <div className="os-page os-receipt">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" style={{ minHeight: 44 }}>
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Receipt</span>
          </Link>
          <Link to="/team" state={{ email: activeReceipt?.email }} className="os-team-link" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
            Team Insights →
          </Link>
        </div>
      </header>

      <main className={`os-container-brief${activeReceipt ? '' : ' os-calm'}`}>
        {stripeLoading ? (
          <section className="os-surface-card" role="status" aria-busy="true">
            <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1}>Confirming your order…</h1>
            <div className="os-wait" aria-hidden="true">
              {Array.from({ length: MAX_STRIPE_POLL_ATTEMPTS }, (_, i) => (
                <span key={i} className={i < stripeState.attempt ? 'is-on' : undefined} />
              ))}
            </div>
          </section>
        ) : activeReceipt ? (
          <section className="os-surface-card">
            <div className="os-receipt-head">
              <CheckMark />
              <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1}>Test order confirmed.</h1>
            </div>

            <div className="os-receipt-total">
              <span className="mono os-receipt-net">{formatDollars(activeReceipt.net_cents)}</span>
              {activeReceipt.discount_cents > 0 && (
                <>
                  <s className="mono">{formatDollars(activeReceipt.gross_cents)}</s>
                  <span className="os-pill-emerald">
                    -{formatDollars(activeReceipt.discount_cents)}
                  </span>
                </>
              )}
              <span className="os-receipt-note">Test mode. No real charge, nothing ships.</span>
            </div>

            <dl className="os-receipt-facts">
              <div>
                <dt>Item</dt>
                <dd>Overnight Sleep Test</dd>
              </div>
              {activeReceipt.code && (
                <div>
                  <dt>Code used</dt>
                  <dd className="mono">{activeReceipt.code}</dd>
                </div>
              )}
              {activeReceipt.email && (
                <div>
                  <dt>Email</dt>
                  <dd className="mono"><EmailText email={activeReceipt.email} /></dd>
                </div>
              )}
              <div>
                <dt>Order</dt>
                <dd className="mono os-receipt-id">{activeReceipt.order_id}</dd>
              </div>
            </dl>

            <div className="os-actions-stack">
              <button
                type="button"
                className={`os-btn-primary${shareStatus === 'copied' || shareStatus === 'shared' ? ' is-shared' : ''}`}
                onClick={() => void handleSharePartnerLink()}
                aria-live="polite"
              >
                {shareStatus === 'shared'
                  ? 'Shared ✓'
                  : shareStatus === 'copied'
                    ? 'Link copied ✓'
                    : shareStatus === 'failed'
                      ? 'Couldn’t copy. Select the link below.'
                      : 'Share with a partner'}
              </button>
              {shareStatus === 'failed' && (
                <input
                  className="os-input"
                  aria-label="Partner link"
                  readOnly
                  value={shareUrl}
                  onClick={(event) => event.currentTarget.select()}
                />
              )}
              <button type="button" className="os-btn-ghost" onClick={handleStartNewVisit}>
                Start Over
              </button>
            </div>
          </section>
        ) : (
          <section className="os-surface-card">
            <div className="os-message" role={problem ? 'alert' : undefined}>
              <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1}>
                {problem ? problem.title : 'No order here yet.'}
              </h1>
              {problem && <p>{problem.text}</p>}
            </div>
            <div className="os-actions-stack">
              {problem?.canRetry && (
                <button
                  type="button"
                  className="os-btn-primary"
                  onClick={() => {
                    retriedRef.current = true;
                    setStripeState({ kind: 'loading', attempt: 1 });
                  }}
                >
                  Check Again
                </button>
              )}
              <Link
                to="/checkout"
                className={problem?.canRetry ? 'os-btn-secondary' : 'os-btn-primary'}
              >
                Return to Checkout
              </Link>
              <button type="button" className="os-btn-ghost" onClick={handleStartNewVisit}>
                Start Over
              </button>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}

function CheckMark() {
  return (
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
  );
}

/** Lets a long address break before the @ instead of mid-word. */
function EmailText({ email }: { email: string }) {
  const at = email.lastIndexOf('@');
  return at < 0 ? <>{email}</> : <>{email.slice(0, at)}<wbr />{email.slice(at)}</>;
}
