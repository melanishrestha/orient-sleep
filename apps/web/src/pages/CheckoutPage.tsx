import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import type { OfferSummary } from '../api/types';
import '../styles/consumer.css';

interface StoredOffer extends OfferSummary {
  email?: string;
}

interface ApplyResponse {
  valid?: boolean;
  ok?: boolean;
  code?: string;
  list_price_cents?: number;
  discount_cents?: number;
  final_price_cents?: number;
  redeemed?: boolean;
  reason?: string;
  error?: string;
  message?: string;
  offer?: Partial<OfferSummary>;
}

interface CompleteResponse {
  ok?: boolean;
  status?: string;
  declined?: boolean;
  reason?: string;
  error?: string;
  message?: string;
  order_id?: string;
  id?: string;
  gross_cents?: number;
  list_price_cents?: number;
  discount_cents?: number;
  net_cents?: number;
  final_price_cents?: number;
  code?: string;
  email?: string;
  payment_ref?: string;
  payment_mode?: string;
  purchased_at?: number;
  attribution?: {
    utm_source?: string | null;
    utm_medium?: string | null;
    utm_campaign?: string | null;
    utm_content?: string | null;
    ad_id?: string | null;
  };
  order?: {
    id?: string;
    order_id?: string;
    gross_cents?: number;
    discount_cents?: number;
    net_cents?: number;
    payment_ref?: string;
    payment_mode?: string;
    purchased_at?: number;
    email?: string;
  };
}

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
  attribution: {
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    utm_content: string;
    ad_id: string;
  };
}

interface CodeFeedback {
  kind: 'success' | 'warn' | 'error';
  text: string;
}

const STORAGE_KEYS = {
  attemptId: 'orient_sleep_attempt_id',
  attribution: 'orient_sleep_attribution',
  email: 'orient_sleep_email',
  offer: 'orient_sleep_offer',
  receipt: 'orient_sleep_receipt',
};

const LIST_PRICE_DEFAULT = 2500;
const CARD_SUCCESS = '4242 4242 4242 4242';
const CARD_DECLINE = '4000 0000 0000 0002';

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatCardDisplay(raw: string): string {
  const digits = raw.replace(/\D/g, '').slice(0, 16);
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}

function loadStoredOffer(): StoredOffer | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.offer);
    return raw ? (JSON.parse(raw) as StoredOffer) : null;
  } catch {
    return null;
  }
}

function loadStoredAttribution() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.attribution);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, string | null | undefined>;
      return {
        utm_source: parsed.utm_source || 'direct',
        utm_medium: parsed.utm_medium || '',
        utm_campaign: parsed.utm_campaign || '',
        utm_content: parsed.utm_content || '',
        ad_id: parsed.ad_id || '',
      };
    }
  } catch {
    // ignore
  }
  return {
    utm_source: 'direct',
    utm_medium: '',
    utm_campaign: '',
    utm_content: '',
    ad_id: '',
  };
}

export function CheckoutPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const initialOffer = loadStoredOffer();
  const queryCode = searchParams.get('code')?.trim().toUpperCase() || '';
  const initialCode = queryCode || initialOffer?.code || '';
  const matchingInitialOffer =
    initialOffer &&
    !initialOffer.redeemed &&
    (!queryCode || initialOffer.code.toUpperCase() === queryCode)
      ? initialOffer
      : null;

  const [codeInput, setCodeInput] = useState<string>(initialCode);
  const [appliedCode, setAppliedCode] = useState<string>(
    matchingInitialOffer ? matchingInitialOffer.code : ''
  );
  const [listPriceCents, setListPriceCents] = useState<number>(
    matchingInitialOffer?.list_price_cents ?? LIST_PRICE_DEFAULT
  );
  const [discountCents, setDiscountCents] = useState<number>(
    matchingInitialOffer ? matchingInitialOffer.discount_cents : 0
  );
  const [finalPriceCents, setFinalPriceCents] = useState<number>(
    matchingInitialOffer
      ? matchingInitialOffer.final_price_cents
      : LIST_PRICE_DEFAULT
  );

  const [applying, setApplying] = useState<boolean>(false);
  const [codeFeedback, setCodeFeedback] = useState<CodeFeedback | null>(null);
  const [applyPulseKey, setApplyPulseKey] = useState<number>(0);

  const [cardNumber, setCardNumber] = useState<string>(CARD_SUCCESS);
  const [paying, setPaying] = useState<boolean>(false);
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [declinedPreserved, setDeclinedPreserved] = useState<{
    reason: string;
    code: string;
  } | null>(null);

  const applyCode = useCallback(async (rawCode: string) => {
    const normalized = rawCode.replace(/\s+/g, '').toUpperCase();
    setCodeInput(normalized);

    if (!normalized) {
      setAppliedCode('');
      setDiscountCents(0);
      setFinalPriceCents(listPriceCents);
      setCodeFeedback({
        kind: 'error',
        text: 'Enter a code, then click Apply.',
      });
      return;
    }

    setApplying(true);
    setCodeFeedback(null);
    setPaymentError(null);
    setDeclinedPreserved(null);

    try {
      const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';
      const res = await fetch('/api/checkout/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attempt_id: attemptId,
          code: normalized,
        }),
      });

      let data: ApplyResponse = {};
      try {
        data = (await res.json()) as ApplyResponse;
      } catch {
        // non-json error
      }

      const nested = data.offer;
      const isRedeemed = Boolean(data.redeemed ?? nested?.redeemed);
      const reasonText = (data.reason || data.error || data.message || '').trim();
      const looksUsed =
        isRedeemed ||
        /redeem|already used|used/i.test(reasonText) ||
        res.status === 409;

      if (looksUsed) {
        setAppliedCode('');
        setDiscountCents(0);
        setFinalPriceCents(listPriceCents);
        setCodeFeedback({
          kind: 'warn',
          text: reasonText || `${normalized} was already used (single-use).`,
        });
        return;
      }

      const isValid =
        res.ok && data.valid !== false && data.ok !== false;

      if (!isValid) {
        setAppliedCode('');
        setDiscountCents(0);
        setFinalPriceCents(listPriceCents);
        setCodeFeedback({
          kind: 'error',
          text: reasonText || `${normalized} not found. Check spelling.`,
        });
        return;
      }

      const listPrice =
        data.list_price_cents ?? nested?.list_price_cents ?? LIST_PRICE_DEFAULT;
      const discount = data.discount_cents ?? nested?.discount_cents ?? 0;
      const finalPrice =
        data.final_price_cents ??
        nested?.final_price_cents ??
        Math.max(0, listPrice - discount);
      const confirmedCode = data.code ?? nested?.code ?? normalized;

      setListPriceCents(listPrice);
      setDiscountCents(discount);
      setFinalPriceCents(finalPrice);
      setAppliedCode(confirmedCode);
      setCodeInput(confirmedCode);
      setApplyPulseKey((k) => k + 1);
      setCodeFeedback({
        kind: 'success',
        text: `✓ ${confirmedCode} applied${
          discount > 0 ? ` (-${formatDollars(discount)})` : ''
        } · Unused until paid.`,
      });
    } catch (err) {
      setCodeFeedback({
        kind: 'error',
        text:
          err instanceof Error
            ? err.message
            : 'Could not verify code. Try again.',
      });
    } finally {
      setApplying(false);
    }
  }, [listPriceCents]);

  const [checkoutMode, setCheckoutMode] = useState<
    'loading' | 'stripe-test' | 'test_builtin'
  >('loading');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/config')
      .then((r) => (r.ok ? r.json() : null))
      .then((cfg: { checkout_mode?: string } | null) => {
        if (cancelled) return;
        setCheckoutMode(
          cfg?.checkout_mode === 'test_builtin' ? 'test_builtin' : 'stripe-test'
        );
      })
      .catch(() => {
        if (!cancelled) setCheckoutMode('stripe-test');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (initialCode) {
      void applyCode(initialCode);
    }
    if (searchParams.get('canceled') === '1') {
      setPaymentError(
        'Checkout canceled. No charge — your code is still valid.'
      );
    }
    // Run once on mount for prefilled code
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function handleApplySubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void applyCode(codeInput);
  }

  async function handleCompleteCheckout(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (paying || applying) return;

    const normalizedInput = codeInput.replace(/\s+/g, '').toUpperCase();
    if (!normalizedInput) {
      setPaymentError(
        'Enter your discount code and click Apply before checking out.'
      );
      return;
    }

    if (!appliedCode || normalizedInput !== appliedCode) {
      setCodeFeedback({
        kind: 'warn',
        text: `Code ${normalizedInput} isn’t applied yet. Click Apply to verify it and update your total.`,
      });
      setPaymentError(
        `Click Apply to verify ${normalizedInput} before checking out.`
      );
      return;
    }

    const activeCode = appliedCode;

    const attemptId = sessionStorage.getItem(STORAGE_KEYS.attemptId) || '';

    if (checkoutMode === 'stripe-test') {
      setPaying(true);
      setPaymentError(null);
      setDeclinedPreserved(null);
      try {
        const res = await fetch('/api/checkout/stripe-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ attempt_id: attemptId, code: activeCode }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          url?: string;
          error?: string;
        };
        if (!res.ok || !data.url) {
          setPaymentError(
            data.error || `Could not start Stripe test checkout (${res.status}).`
          );
          return;
        }
        window.location.assign(data.url);
        return;
      } catch (err) {
        setPaymentError(
          err instanceof Error
            ? err.message
            : 'Could not reach Stripe test checkout. Try again.'
        );
      } finally {
        setPaying(false);
      }
      return;
    }

    const digits = cardNumber.replace(/\D/g, '');
    if (digits.length < 4) {
      setPaymentError('Select a test card above.');
      return;
    }

    const last4 = digits.slice(-4);

    setPaying(true);
    setPaymentError(null);
    setDeclinedPreserved(null);

    try {
      const res = await fetch('/api/checkout/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          attempt_id: attemptId,
          code: activeCode,
          test_card_last4: last4,
        }),
      });

      let data: CompleteResponse = {};
      try {
        data = (await res.json()) as CompleteResponse;
      } catch {
        // non-json response
      }

      const isDeclined =
        !res.ok ||
        data.ok === false ||
        data.declined === true ||
        data.status === 'declined';

      if (isDeclined) {
        const msg =
          (data as { decline_reason?: string }).decline_reason ||
          data.reason ||
          data.error ||
          data.message ||
          'Test card declined.';
        const isAlreadyUsed = /redeem|already used|used/i.test(msg) || res.status === 409;
        if (isAlreadyUsed) {
          setPaymentError(msg);
        } else {
          setDeclinedPreserved({ reason: msg, code: activeCode });
        }
        return;
      }

      const ord = data.order;
      const storedAttr = loadStoredAttribution();
      const storedEmail =
        data.email ||
        ord?.email ||
        initialOffer?.email ||
        sessionStorage.getItem(STORAGE_KEYS.email) ||
        '';

      const receipt: StoredReceipt = {
        order_id: data.order_id || ord?.order_id || ord?.id || data.id || 'ORD-TEST',
        gross_cents:
          data.gross_cents ??
          ord?.gross_cents ??
          data.list_price_cents ??
          listPriceCents,
        discount_cents:
          data.discount_cents ?? ord?.discount_cents ?? discountCents,
        net_cents:
          data.net_cents ??
          ord?.net_cents ??
          data.final_price_cents ??
          finalPriceCents,
        code: data.code || activeCode,
        email: storedEmail,
        payment_ref: data.payment_ref || ord?.payment_ref || 'test_sim',
        payment_mode: data.payment_mode || ord?.payment_mode || 'test_builtin',
        purchased_at: data.purchased_at || ord?.purchased_at || Date.now(),
        attribution: {
          utm_source: data.attribution?.utm_source || storedAttr.utm_source || 'direct',
          utm_medium: data.attribution?.utm_medium || storedAttr.utm_medium || '',
          utm_campaign: data.attribution?.utm_campaign || storedAttr.utm_campaign || '',
          utm_content: data.attribution?.utm_content || storedAttr.utm_content || '',
          ad_id: data.attribution?.ad_id || storedAttr.ad_id || '',
        },
      };

      sessionStorage.setItem(STORAGE_KEYS.receipt, JSON.stringify(receipt));
      if (storedEmail) {
        sessionStorage.setItem(STORAGE_KEYS.email, storedEmail);
      }

      if (initialOffer && initialOffer.code === receipt.code) {
        sessionStorage.setItem(
          STORAGE_KEYS.offer,
          JSON.stringify({ ...initialOffer, redeemed: true })
        );
      }

      navigate('/receipt');
    } catch (err) {
      setPaymentError(
        err instanceof Error
          ? err.message
          : 'Test checkout failed. No charge — your code is still valid.'
      );
    } finally {
      setPaying(false);
    }
  }

  const digits = cardNumber.replace(/\D/g, '');
  const isSuccessChip = digits.endsWith('4242');
  const isDeclineChip = digits.endsWith('0002') || digits.startsWith('4000');
  const normalizedCodeInput = codeInput.replace(/\s+/g, '').toUpperCase();
  const isCurrentCodeApplied =
    Boolean(appliedCode) && normalizedCodeInput === appliedCode;
  const hasUnappliedCode =
    Boolean(normalizedCodeInput) && !isCurrentCodeApplied && !applying;

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" aria-label="Orient Sleep home">
            <svg width="20" height="14" viewBox="0 0 22 15" fill="none" aria-hidden="true">
              <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="#0a0a0a" strokeWidth="2.2" />
              <circle cx="11" cy="7.5" r="2" fill="#0a0a0a" />
            </svg>
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep" aria-hidden="true">·</span>
            <span className="os-brand-sub">Checkout</span>
          </Link>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <Link to="/offer" className="os-team-link">
              ← Offer
            </Link>
            <span className="os-pill-neutral" style={{ whiteSpace: 'nowrap' }}>
              Test mode
            </span>
          </div>
        </div>
      </header>

      <main className="os-container-brief">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <div>
            <p className="os-eyebrow">ORIENT $25 SLEEP TEST</p>
            <h1 className="os-serif-lg" style={{ marginTop: 8 }}>
              Test checkout.
            </h1>
            <p
              style={{
                margin: '8px 0 0',
                fontSize: 14,
                lineHeight: 1.5,
                color: 'var(--ink-secondary)',
              }}
            >
              Single-use code redeems only on payment.
            </p>
          </div>

          {/* Order Summary */}
          <section className="os-surface-card" style={{ marginTop: 0 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              <strong style={{ fontSize: 15.5 }}>
                Orient $25 Sleep Test Kit
              </strong>
              <span style={{ fontSize: 13.5, color: 'var(--ink-secondary)' }}>
                1-night patch · Thermal curve · 30-min advisor call
              </span>
            </div>

            <div className="os-price-divider" />

            <div className="os-price-rows">
              <div className="os-price-row">
                <span>Test kit (one-time)</span>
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
                    Discount <span className="mono">({appliedCode})</span>
                  </span>
                  <span className="mono">-{formatDollars(discountCents)}</span>
                </div>
              )}
              <div className="os-price-divider" />
              <div className="os-price-row os-price-row-total">
                <span>Total (test mode)</span>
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
                onChange={(e) => {
                  const nextCode = e.target.value
                    .replace(/\s+/g, '')
                    .toUpperCase();
                  setCodeInput(nextCode);
                  if (appliedCode && nextCode !== appliedCode) {
                    setAppliedCode('');
                    setDiscountCents(0);
                    setFinalPriceCents(listPriceCents);
                    setDeclinedPreserved(null);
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
                onBlur={() =>
                  setCodeInput((v) => v.replace(/\s+/g, '').toUpperCase())
                }
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
              />
              <button
                type="submit"
                className={`os-apply-btn ${isCurrentCodeApplied ? 'is-applied' : ''}`}
                disabled={applying}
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
                Code <strong className="mono">{normalizedCodeInput}</strong>{' '}
                isn&rsquo;t applied yet. Click <strong>Apply</strong> to verify
                it and update your total.
              </div>
            ) : null}
          </section>

          {/* Payment Section: Official Stripe Test Checkout or Built-in Simulator */}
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
              <p className="os-eyebrow">
                {checkoutMode === 'loading'
                  ? 'LOADING'
                  : checkoutMode === 'stripe-test'
                    ? 'STRIPE TEST CHECKOUT'
                    : 'TEST CARD SIMULATOR'}
              </p>
              <span className="os-pill-neutral">No real charge</span>
            </div>

            {checkoutMode === 'loading' ? (
              <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-muted)' }}>
                Loading checkout…
              </p>
            ) : checkoutMode === 'stripe-test' ? (
              <form
                onSubmit={handleCompleteCheckout}
                style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
              >
                <p style={{ margin: 0, fontSize: 14, lineHeight: 1.55, color: 'var(--ink-secondary)' }}>
                  Use test card <strong className="mono">4242 4242 4242 4242</strong>{' '}
                  (any future expiry &amp; CVC). No real card charged. Nothing ships.
                  Canceling keeps your code unused.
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
                    : `Continue to Stripe Test (${formatDollars(finalPriceCents)}) →`}
                </button>
              </form>
            ) : (
              <>
                <div className="os-card-chips" role="group" aria-label="Test card presets">
                  <button
                    type="button"
                    aria-pressed={isSuccessChip}
                    className={`os-card-chip os-card-chip-approve ${isSuccessChip ? 'is-active' : ''}`}
                    onClick={() => {
                      setCardNumber(CARD_SUCCESS);
                      setPaymentError(null);
                      setDeclinedPreserved(null);
                    }}
                  >
                    <span className="os-card-chip-top">
                      <span className="os-card-chip-pill os-card-chip-pill-approve">
                        4242 · Approve
                      </span>
                      {isSuccessChip && (
                        <span className="os-card-chip-check" style={{ color: 'var(--accent-emerald)' }}>
                          ✓ Selected
                        </span>
                      )}
                    </span>
                    <span className="os-card-chip-num">{CARD_SUCCESS}</span>
                    <span className="os-card-chip-note">
                      Approves &amp; redeems code
                    </span>
                  </button>

                  <button
                    type="button"
                    aria-pressed={isDeclineChip}
                    className={`os-card-chip os-card-chip-decline ${isDeclineChip ? 'is-active' : ''}`}
                    onClick={() => {
                      setCardNumber(CARD_DECLINE);
                      setPaymentError(null);
                      setDeclinedPreserved(null);
                    }}
                  >
                    <span className="os-card-chip-top">
                      <span className="os-card-chip-pill os-card-chip-pill-decline">
                        4000 · Decline
                      </span>
                      {isDeclineChip && (
                        <span className="os-card-chip-check" style={{ color: 'var(--status-amber-ink)' }}>
                          ✓ Selected
                        </span>
                      )}
                    </span>
                    <span className="os-card-chip-num">{CARD_DECLINE}</span>
                    <span className="os-card-chip-note">
                      Declines · code stays unused
                    </span>
                  </button>
                </div>

                <form
                  onSubmit={handleCompleteCheckout}
                  style={{ display: 'flex', flexDirection: 'column', gap: 14 }}
                >
                  <div className="os-field">
                    <label htmlFor="os-card-number" className="os-label">
                      Card number
                    </label>
                    <input
                      id="os-card-number"
                      type="text"
                      inputMode="numeric"
                      className="os-input os-input-mono"
                      value={cardNumber}
                      onChange={(e) => {
                        setCardNumber(formatCardDisplay(e.target.value));
                        if (paymentError) setPaymentError(null);
                        if (declinedPreserved) setDeclinedPreserved(null);
                      }}
                      maxLength={19}
                    />
                  </div>

                  <div className="os-card-split">
                    <div className="os-field">
                      <label htmlFor="os-card-exp" className="os-label">
                        Expiry
                      </label>
                      <input
                        id="os-card-exp"
                        type="text"
                        className="os-input os-input-mono"
                        defaultValue="12 / 28"
                        readOnly
                      />
                    </div>
                    <div className="os-field">
                      <label htmlFor="os-card-cvc" className="os-label">
                        CVC
                      </label>
                      <input
                        id="os-card-cvc"
                        type="text"
                        className="os-input os-input-mono"
                        defaultValue="424"
                        readOnly
                      />
                    </div>
                  </div>

                  {declinedPreserved && (
                    <div className="os-decline-shield" role="alert">
                      <div className="os-decline-shield-head">
                        <span className="os-decline-shield-title">
                          Card declined — {declinedPreserved.reason}
                        </span>
                        <span className="os-pill-emerald">
                          ✓ Code {declinedPreserved.code} still valid
                        </span>
                      </div>
                      <p className="os-decline-shield-body">
                        <strong className="mono">{declinedPreserved.code}</strong>
                        {discountCents > 0 ? (
                          <> (<strong>-{formatDollars(discountCents)}</strong>)</>
                        ) : null}{' '}
                        was <strong>not redeemed</strong>. Switch to{' '}
                        <strong className="mono">4242</strong> to finish.
                      </p>
                      <button
                        type="button"
                        className="os-decline-shield-cta"
                        onClick={() => {
                          setCardNumber(CARD_SUCCESS);
                          setDeclinedPreserved(null);
                        }}
                      >
                        Use 4242 · Approve →
                      </button>
                    </div>
                  )}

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
                      ? 'Processing…'
                      : isDeclineChip
                        ? `Test decline (${formatDollars(finalPriceCents)} · code stays valid) →`
                        : `Pay ${formatDollars(finalPriceCents)} (test mode) →`}
                  </button>
                </form>
              </>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}

export default CheckoutPage;
