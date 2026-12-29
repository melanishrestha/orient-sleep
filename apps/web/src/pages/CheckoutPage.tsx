import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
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
  error?: string;
}

/** Both server modes are test-only. "off" is anything this page does not recognise. */
type CheckoutMode = 'stripe-test' | 'test_builtin' | 'off';

type CodeProblem = { kind: 'used' | 'error'; text: string };

const STORAGE_KEYS = {
  attemptId: 'orient_sleep_attempt_id',
  offer: 'orient_sleep_offer',
  receipt: 'orient_sleep_receipt',
};

const LIST_PRICE_DEFAULT = 2500;
const REQUEST_TIMEOUT_MS = 15000;
const TEST_CARD = '4242 4242 4242 4242';

const CODE_USED = 'This code has already been used.';
const CODE_NOT_FOUND = "We can't find that code. Check the spelling.";

function normalizeCode(value: string): string {
  return value
    .replace(/\s+/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .toUpperCase();
}

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function readStored(key: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(key) || 'null');
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function storedCode(key: string): string {
  const code = readStored(key)?.code;
  return typeof code === 'string' ? code : '';
}

function readAttemptId(): string {
  try {
    return sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';
  } catch {
    return '';
  }
}

function store(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

async function postJson<T>(path: string, body: unknown, signal: AbortSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort);
  const timer = window.setTimeout(abort, REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as Partial<T>;
    return { ok: res.ok, status: res.status, data };
  } finally {
    window.clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function fetchCheckoutMode(): Promise<CheckoutMode> {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return 'stripe-test';
    const { checkout_mode: mode } = (await res.json()) as { checkout_mode?: unknown };
    return mode === 'stripe-test' || mode === 'test_builtin' ? mode : 'off';
  } catch {
    // The server still refuses the wrong route, so its default is a safe guess
    return 'stripe-test';
  }
}

export function CheckoutPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [codeInput, setCodeInput] = useState(() =>
    normalizeCode(searchParams.get('code') || storedCode(STORAGE_KEYS.offer))
  );
  const code = normalizeCode(codeInput);
  const [offer, setOffer] = useState<AppliedOffer | null>(null);
  const [applying, setApplying] = useState(Boolean(code));
  const [codeProblem, setCodeProblem] = useState<CodeProblem | null>(null);

  const [mode, setMode] = useState<CheckoutMode>('stripe-test');
  const modeRequest = useRef<Promise<CheckoutMode> | null>(null);
  const [paying, setPaying] = useState(false);
  const [payFailed, setPayFailed] = useState<string | null>(null);
  const [canceled, setCanceled] = useState(searchParams.get('canceled') === '1');

  const pendingRequest = useRef<AbortController | null>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const checkoutViewed = useRef(false);

  async function applyCode() {
    if (!code) {
      setCodeProblem({ kind: 'error', text: 'Enter your code.' });
      codeField.current?.focus();
      return;
    }

    setApplying(true);
    setCodeProblem(null);
    setPayFailed(null);
    const controller = new AbortController();
    pendingRequest.current = controller;

    try {
      const { ok, status, data } = await postJson<ApplyResponse>(
        '/api/checkout/apply',
        { attempt_id: readAttemptId(), code },
        controller.signal
      );
      if (controller.signal.aborted) return;
      if (!ok) {
        setCodeProblem({
          kind: 'error',
          text:
            status === 429
              ? 'Too many tries. Wait a minute, then try again.'
              : "We couldn't check that code. Try again.",
        });
        return;
      }
      if (!data.valid || data.redeemed) {
        setCodeProblem(
          data.redeemed
            ? { kind: 'used', text: CODE_USED }
            : { kind: 'error', text: CODE_NOT_FOUND }
        );
        return;
      }

      const { code: confirmedCode, list_price_cents, discount_cents, final_price_cents } = data;
      if (
        confirmedCode !== code ||
        !Number.isSafeInteger(list_price_cents) ||
        !Number.isSafeInteger(discount_cents) ||
        !Number.isSafeInteger(final_price_cents) ||
        final_price_cents !== list_price_cents! - discount_cents!
      ) {
        throw new Error();
      }
      // Only a live code may resume its visit: a used one would lock the quiz
      const resolvedAttemptId = data.attempt_id?.trim();
      if (resolvedAttemptId) store(STORAGE_KEYS.attemptId, resolvedAttemptId);
      setOffer(data as ApplyResponse);
      setCodeInput(confirmedCode);
      if (confirmedCode !== searchParams.get('code')) {
        const next = new URLSearchParams(searchParams);
        next.set('code', confirmedCode);
        setSearchParams(next, { replace: true });
      }
    } catch {
      if (controller.signal.aborted) return;
      setCodeProblem({ kind: 'error', text: "We couldn't check that code. Try again." });
    } finally {
      if (!controller.signal.aborted) setApplying(false);
    }
  }

  useEffect(() => {
    window.scrollTo(0, 0);

    const queryAttempt = searchParams.get('attempt')?.trim();
    if (queryAttempt) store(STORAGE_KEYS.attemptId, queryAttempt);

    const markCheckoutViewed = () => {
      if (checkoutViewed.current) return;
      checkoutViewed.current = true;
      trackOnboardingEvent('checkout_page_viewed');
    };
    if (code) {
      void applyCode().finally(markCheckoutViewed);
    } else {
      markCheckoutViewed();
    }

    let mounted = true;
    modeRequest.current = fetchCheckoutMode();
    void modeRequest.current.then((next) => {
      if (mounted) setMode(next);
    });

    // Back from Stripe can restore this page exactly as it was left: mid-payment
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setPaying(false);
    };
    window.addEventListener('pageshow', onPageShow);

    return () => {
      mounted = false;
      window.removeEventListener('pageshow', onPageShow);
      pendingRequest.current?.abort();
    };
    // Run once on mount for the prefilled code, view tracking and checkout mode
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleCodeChange(value: string) {
    setCodeInput(value);
    setCodeProblem(null);
    setPayFailed(null);
    setCanceled(false);
    if (offer && normalizeCode(value) !== offer.code) setOffer(null);
  }

  function handleApplySubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!applying && !paying && !offer) void applyCode();
  }

  async function handlePay() {
    if (paying || applying || !offer) return;
    setPaying(true);
    setPayFailed(null);
    setCanceled(false);
    const controller = new AbortController();
    pendingRequest.current = controller;
    const body = { attempt_id: readAttemptId(), code: offer.code };

    try {
      const activeMode = (await modeRequest.current) ?? mode;
      if (controller.signal.aborted) return;
      if (activeMode === 'off') {
        setPaying(false);
        return;
      }

      let status: number;
      if (activeMode === 'test_builtin') {
        const result = await postJson<{ ok: boolean; order_id: string; code: string }>(
          '/api/checkout/complete',
          { ...body, test_card_last4: '4242' },
          controller.signal
        );
        if (controller.signal.aborted) return;
        if (result.ok && result.data.ok && result.data.order_id) {
          store(STORAGE_KEYS.receipt, JSON.stringify(result.data));
          const saved = readStored(STORAGE_KEYS.offer);
          if (saved?.code === offer.code) {
            store(STORAGE_KEYS.offer, JSON.stringify({ ...saved, redeemed: true }));
          }
          navigate('/receipt');
          return;
        }
        status = result.status;
      } else {
        const result = await postJson<{ url: string; session_id: string }>(
          '/api/checkout/stripe-session',
          body,
          controller.signal
        );
        if (controller.signal.aborted) return;
        // Only ever leave for a Stripe test session
        if (result.ok && result.data.url && result.data.session_id?.startsWith('cs_test_')) {
          window.location.assign(result.data.url);
          return;
        }
        status = result.status;
      }

      setPaying(false);
      if (status === 409 || status === 404) {
        setOffer(null);
        setCodeProblem(
          status === 409
            ? { kind: 'used', text: CODE_USED }
            : { kind: 'error', text: CODE_NOT_FOUND }
        );
        codeField.current?.focus();
        return;
      }
      setPayFailed(
        status === 429
          ? 'Too many tries. Wait a minute, then try again.'
          : "Payment didn't open. No charge, and your code still works."
      );
    } catch {
      if (controller.signal.aborted) return;
      setPaying(false);
      setPayFailed("We couldn't connect. Check your internet, then try again.");
    }
  }

  const listPriceCents = offer?.list_price_cents ?? LIST_PRICE_DEFAULT;
  const hasReceipt =
    codeProblem?.kind === 'used' && storedCode(STORAGE_KEYS.receipt).toUpperCase() === code;
  const offerPath =
    offer && storedCode(STORAGE_KEYS.offer) !== offer.code
      ? `/offer?code=${encodeURIComponent(offer.code)}`
      : '/offer';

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
          <Link to={offerPath} className="os-team-link" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
            ← Offer
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        <div className="os-checkout-head">
          <h1 className="os-serif-lg">Checkout</h1>
          <span className="os-pill-neutral os-checkout-test">Test mode · no charge</span>
        </div>

        <section className="os-surface-card os-checkout-card" aria-label="Your order">
          <div className="os-price-row os-checkout-item">
            <span>
              <strong>Sleep test kit</strong>
              <small>One-night patch, heat curve, 30-min call</small>
            </span>
            <span className="mono">{formatDollars(listPriceCents)}</span>
          </div>

          <form onSubmit={handleApplySubmit} className="os-inline-form">
            <input
              ref={codeField}
              type="text"
              aria-label="Discount code"
              aria-invalid={codeProblem ? true : undefined}
              aria-describedby="os-code-status"
              className="os-input os-input-mono"
              placeholder="ORION-XXXXXX"
              value={codeInput}
              maxLength={40}
              readOnly={applying || paying}
              onChange={(e) => handleCodeChange(e.target.value)}
              autoCapitalize="characters"
              autoComplete="off"
              autoCorrect="off"
              enterKeyHint="go"
              spellCheck={false}
            />
            <button
              type="submit"
              className={`os-apply-btn ${offer ? 'is-applied' : ''}`}
              aria-disabled={applying || paying || Boolean(offer)}
            >
              {applying ? 'Checking…' : offer ? 'Applied ✓' : 'Apply'}
            </button>
          </form>

          <div id="os-code-status" className="os-code-status" role="status">
            {codeProblem ? (
              <div
                className={`os-banner ${
                  codeProblem.kind === 'used' ? 'os-banner-warn' : 'os-banner-error'
                }`}
              >
                {codeProblem.text}
                {hasReceipt && (
                  <Link to="/receipt" className="os-checkout-link">
                    See receipt
                  </Link>
                )}
              </div>
            ) : !code ? (
              <Link to="/quiz" className="os-checkout-link">
                No code? Take the 45-second quiz →
              </Link>
            ) : null}
          </div>

          <div className="os-price-divider" />

          <div className="os-price-rows" aria-live="polite" aria-busy={applying}>
            {offer && offer.discount_cents > 0 && (
              <div className="os-price-row os-price-row-discount os-price-row-pulse">
                <span>Your discount</span>
                <span className="mono">-{formatDollars(offer.discount_cents)}</span>
              </div>
            )}
            <div className="os-price-row os-price-row-total">
              <span>Total</span>
              <span className="mono">
                {applying ? '…' : formatDollars(offer?.final_price_cents ?? listPriceCents)}
              </span>
            </div>
          </div>

          {payFailed ? (
            <div className="os-banner os-banner-warn" role="alert">
              {payFailed}
            </div>
          ) : canceled && offer ? (
            <div className="os-banner os-banner-info" role="status">
              Payment canceled. Your code still works.
            </div>
          ) : null}

          {mode === 'off' ? (
            <div className="os-banner os-banner-info" role="status">
              Checkout is closed right now. Your code still works.
            </div>
          ) : (
            <button
              type="button"
              className="os-btn-primary"
              onClick={() => void handlePay()}
              disabled={!offer}
              aria-disabled={paying}
            >
              {paying
                ? mode === 'stripe-test'
                  ? 'Opening Stripe…'
                  : 'Paying…'
                : payFailed
                  ? 'Try again'
                  : offer
                    ? `Pay ${formatDollars(offer.final_price_cents)} (test)`
                    : 'Pay'}
            </button>
          )}

          {mode !== 'off' && (
            <p className="os-checkout-note">
              {mode === 'stripe-test' ? (
                <>
                  Test card <span className="mono">{TEST_CARD}</span>, any future date and CVC. Nothing ships.
                </>
              ) : (
                'Simulated payment, no card needed. Nothing ships.'
              )}
            </p>
          )}
        </section>
      </main>
    </div>
  );
}

export default CheckoutPage;
