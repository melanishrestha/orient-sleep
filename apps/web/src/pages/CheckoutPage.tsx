import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { trackOnboardingEvent } from '../api/track';
import type { OfferSummary } from '../api/types';
import { OrientMark } from '../components/OrientMark';
import '../styles/consumer.css';

type AppliedOffer = Pick<
  OfferSummary,
  'code' | 'list_price_cents' | 'discount_cents' | 'final_price_cents'
>;

interface ApplyResponse extends AppliedOffer {
  valid: boolean;
  redeemed: boolean;
  attempt_id?: string | null;
  message?: string;
  error?: string;
}

interface CodeFeedback {
  kind: 'success' | 'warn' | 'error';
  text: string;
}

const STORAGE_KEYS = {
  attemptId: 'orient_sleep_attempt_id',
  offer: 'orient_sleep_offer',
};

const LIST_PRICE_DEFAULT = 2500;

function normalizeCode(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function loadStoredCode(): string {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.offer);
    const code = raw && JSON.parse(raw)?.code;
    return typeof code === 'string' ? code : '';
  } catch {
    return '';
  }
}

export function CheckoutPage() {
  const [searchParams, setSearchParams] = useSearchParams();

  const [codeInput, setCodeInput] = useState(() =>
    normalizeCode(searchParams.get('code') || loadStoredCode())
  );
  const [offer, setOffer] = useState<AppliedOffer | null>(null);
  const appliedCode = offer?.code ?? '';
  const listPriceCents = offer?.list_price_cents ?? LIST_PRICE_DEFAULT;
  const discountCents = offer?.discount_cents ?? 0;
  const finalPriceCents = offer?.final_price_cents ?? listPriceCents;
  const [applying, setApplying] = useState(Boolean(codeInput));
  const pendingRequest = useRef<AbortController | null>(null);
  const [codeFeedback, setCodeFeedback] = useState<CodeFeedback | null>(null);
  const [applyPulseKey, setApplyPulseKey] = useState<number>(0);

  const [paying, setPaying] = useState<boolean>(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);

  async function applyCode() {
    if (!codeInput) {
      setOffer(null);
      setApplying(false);
      setCodeFeedback({
        kind: 'error',
        text: 'Enter a code, then click Apply.',
      });
      return;
    }

    setApplying(true);
    setCodeFeedback(null);
    setPaymentError(null);
    const controller = new AbortController();
    pendingRequest.current = controller;

    try {
      const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';
      const res = await fetch('/api/checkout/apply', {
        signal: controller.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attempt_id: attemptId,
          code: codeInput,
        }),
      });

      const data: ApplyResponse = await res.json();
      if (controller.signal.aborted) return;
      const resolvedAttemptId = data.attempt_id?.trim();
      if (resolvedAttemptId) {
        try {
          sessionStorage.setItem(STORAGE_KEYS.attemptId, resolvedAttemptId);
        } catch {
          // ignore storage errors
        }
      }
      if (!res.ok || !data.valid || data.redeemed) {
        setOffer(null);
        setCodeFeedback({
          kind: data.redeemed ? 'warn' : 'error',
          text: data.message || data.error || `${codeInput} not found. Check spelling.`,
        });
        return;
      }

      const { code: confirmedCode, discount_cents: discount } = data;
      if (
        confirmedCode !== codeInput ||
        !Number.isSafeInteger(data.list_price_cents) ||
        !Number.isSafeInteger(discount) ||
        !Number.isSafeInteger(data.final_price_cents) ||
        data.final_price_cents !== data.list_price_cents - discount
      ) {
        throw new Error();
      }
      setOffer(data);
      if (confirmedCode !== searchParams.get('code')) {
        const next = new URLSearchParams(searchParams);
        next.set('code', confirmedCode);
        setSearchParams(next, { replace: true });
      }
      setApplyPulseKey((k) => k + 1);
      setCodeFeedback({
        kind: 'success',
        text: `✓ ${confirmedCode} applied${
          discount > 0 ? ` (-${formatDollars(discount)})` : ''
        } · Unused until paid.`,
      });
    } catch {
      if (controller.signal.aborted) return;
      setOffer(null);
      setCodeFeedback({ kind: 'error', text: 'Could not verify code. Try again.' });
    } finally {
      if (!controller.signal.aborted) setApplying(false);
    }
  }

  const checkoutViewedRef = useRef(false);

  useEffect(() => {
    const queryAttempt = searchParams.get('attempt')?.trim();
    if (queryAttempt) {
      try {
        sessionStorage.setItem(STORAGE_KEYS.attemptId, queryAttempt);
      } catch {
        // ignore storage errors
      }
    }

    const markCheckoutViewed = () => {
      if (checkoutViewedRef.current) return;
      checkoutViewedRef.current = true;
      trackOnboardingEvent('checkout_page_viewed');
    };

    if (codeInput) {
      void applyCode().finally(markCheckoutViewed);
    } else {
      markCheckoutViewed();
    }

    if (searchParams.get('canceled') === '1') {
      setPaymentError(
        'Checkout canceled. No charge — your code is still valid.'
      );
    }
    // Run once on mount for prefilled code & view tracking
    return () => pendingRequest.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleApplySubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!applying && !paying) void applyCode();
  }

  async function handleCompleteCheckout(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (paying || applying) return;

    if (!codeInput) {
      setPaymentError(
        'Enter your discount code and click Apply before checking out.'
      );
      return;
    }

    if (!appliedCode || codeInput !== appliedCode) {
      setPaymentError(
        `Click Apply to verify ${codeInput} before checking out.`
      );
      return;
    }

    setPaying(true);
    setPaymentError(null);
    const controller = new AbortController();
    pendingRequest.current = controller;
    try {
      const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';
      const res = await fetch('/api/checkout/stripe-session', {
        signal: controller.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attempt_id: attemptId, code: appliedCode }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        url?: string;
        error?: string;
      };
      if (controller.signal.aborted) return;
      if (!res.ok || !data.url) {
        setPaymentError(
          data.error || 'Could not start Stripe test checkout.'
        );
        return;
      }
      window.location.assign(data.url);
    } catch {
      if (!controller.signal.aborted) {
        setPaymentError('Could not reach Stripe test checkout. Try again.');
      }
    } finally {
      if (!controller.signal.aborted) setPaying(false);
    }
  }

  const isCurrentCodeApplied =
    Boolean(appliedCode) && codeInput === appliedCode;
  const hasUnappliedCode =
    Boolean(codeInput) && !isCurrentCodeApplied && !applying;

  return (
    <div className="os-page os-checkout">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" style={{ minHeight: 44 }} aria-label="Orient Sleep home">
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep" aria-hidden="true">·</span>
            <span className="os-brand-sub">Checkout</span>
          </Link>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Link to="/offer" className="os-team-link" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
              ← Offer
            </Link>
            <span className="os-pill-neutral" style={{ whiteSpace: 'nowrap' }}>
              Test mode
            </span>
          </div>
        </div>
      </header>

      <main className="os-container-brief">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div>
            <p className="os-eyebrow">$25 SLEEP TEST</p>
            <h1 className="os-serif-lg" style={{ marginTop: 6 }}>
              Test checkout
            </h1>
          </div>

          {/* Order Summary */}
          <section className="os-surface-card" style={{ marginTop: 0 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <strong style={{ fontSize: 15.5 }}>
                Orient $25 Sleep Test Kit
              </strong>
              <span style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>
                1-night patch + curve + 30m call
              </span>
            </div>

            <div className="os-price-divider" />

            <div className="os-price-rows">
              <div className="os-price-row">
                <span>$25 kit (one-time)</span>
                <span className="mono">{formatDollars(listPriceCents)}</span>
              </div>
              {discountCents > 0 && appliedCode && (
                <div
                  key={applyPulseKey}
                  className={`os-price-row os-price-row-discount ${
                    applyPulseKey > 0 ? 'os-price-row-pulse' : ''
                  }`.trim()}
                >
                  <span>
                    Code <span className="mono">({appliedCode})</span>
                  </span>
                  <span className="mono">-{formatDollars(discountCents)}</span>
                </div>
              )}
              <div className="os-price-divider" />
              <div className="os-price-row os-price-row-total">
                <span>Total (test)</span>
                <span className="mono">{formatDollars(finalPriceCents)}</span>
              </div>
            </div>
          </section>

          {/* Editable Discount Code */}
          <section className="os-surface-card" style={{ marginTop: 0 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <p className="os-eyebrow">SINGLE-USE CODE</p>
              {isCurrentCodeApplied ? (
                <span className="os-pill-emerald">✓ Applied · Unused</span>
              ) : hasUnappliedCode ? (
                <span
                  className="os-pill-neutral"
                  style={{
                    background: 'var(--status-amber-bg)',
                    borderColor: 'rgba(129, 80, 22, 0.25)',
                    color: 'var(--status-amber-ink)',
                  }}
                >
                  Not yet applied
                </span>
              ) : null}
            </div>
            <form onSubmit={handleApplySubmit} className="os-inline-form">
              <input
                type="text"
                aria-label="Discount code"
                className="os-input os-input-mono"
                placeholder="ORION-XXXXXX"
                value={codeInput}
                readOnly={applying || paying}
                onChange={(e) => {
                  const nextCode = normalizeCode(e.target.value);
                  setCodeInput(nextCode);
                  if (appliedCode && nextCode !== appliedCode) {
                    setOffer(null);
                    setCodeFeedback(
                      nextCode
                        ? null
                        : {
                            kind: 'warn',
                            text: 'Code cleared. Enter a code and click Apply before checking out.',
                          }
                    );
                  } else if (codeFeedback) {
                    setCodeFeedback(null);
                  }
                  if (paymentError) setPaymentError(null);
                }}
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className={`os-apply-btn ${isCurrentCodeApplied ? 'is-applied' : ''}`}
                disabled={applying || paying}
              >
                {applying
                  ? 'Checking…'
                  : isCurrentCodeApplied
                    ? 'Applied ✓'
                    : 'Apply'}
              </button>
            </form>

            {codeFeedback ? (
              <div
                className={`os-banner ${
                  codeFeedback.kind === 'success'
                    ? 'os-banner-success'
                    : codeFeedback.kind === 'warn'
                    ? 'os-banner-warn'
                    : 'os-banner-error'
                }`}
                role="status"
              >
                {codeFeedback.text}
              </div>
            ) : hasUnappliedCode ? (
              <div className="os-banner os-banner-warn" role="status">
                Code <strong className="mono">{codeInput}</strong>{' '}
                isn&rsquo;t applied yet. Click <strong>Apply</strong> to verify
                it and update your total.
              </div>
            ) : null}
          </section>

          <section className="os-surface-card" style={{ marginTop: 0 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <p className="os-eyebrow">STRIPE TEST</p>
              <span className="os-pill-neutral">No real charge</span>
            </div>

            <form
              onSubmit={handleCompleteCheckout}
              style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
            >
              <p style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, color: 'var(--ink-secondary)' }}>
                Test card <strong className="mono">4242 4242 4242 4242</strong> (any
                future exp &amp; CVC) · No real charge · Nothing ships.
              </p>

              {paymentError && (
                <div className="os-banner os-banner-error" role="alert">
                  {paymentError}
                </div>
              )}

              <button
                type="submit"
                className="os-btn-primary"
                disabled={paying || applying}
              >
                {paying
                  ? 'Opening Stripe…'
                  : `Pay ${formatDollars(finalPriceCents)} (Test) →`}
              </button>
            </form>
          </section>
        </div>
      </main>
    </div>
  );
}

export default CheckoutPage;
