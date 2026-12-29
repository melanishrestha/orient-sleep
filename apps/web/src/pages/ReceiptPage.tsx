import { useEffect, useState } from 'react';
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
  attribution: {
    utm_source: string;
    utm_medium: string;
    utm_campaign: string;
    utm_content: string;
    ad_id: string;
  };
}

const SESSION_KEYS = [
  'orient_sleep_visitor_id',
  'orient_sleep_attempt_id',
  'orient_sleep_attribution',
  'orient_sleep_answers',
  'orient_sleep_step',
  'orient_sleep_brief',
  'orient_sleep_email',
  'orient_sleep_offer',
  'orient_sleep_receipt',
];

function formatDollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function loadStoredReceipt(): StoredReceipt | null {
  try {
    const raw = sessionStorage.getItem('orient_sleep_receipt');
    return raw ? (JSON.parse(raw) as StoredReceipt) : null;
  } catch {
    return null;
  }
}

export function ReceiptPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [receipt, setReceipt] = useState<StoredReceipt | null>(() => loadStoredReceipt());

  useEffect(() => {
    const sid = searchParams.get('session_id')?.trim();
    if (!sid || !sid.startsWith('cs_test_')) return;
    let cancelled = false;
    fetch(`/api/checkout/stripe-status?session_id=${encodeURIComponent(sid)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; receipt?: StoredReceipt } | null) => {
        if (!cancelled && data?.ok && data.receipt) {
          sessionStorage.setItem('orient_sleep_receipt', JSON.stringify(data.receipt));
          setReceipt(data.receipt);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [searchParams]);

  function handleStartNewVisit() {
    for (const key of SESSION_KEYS) {
      sessionStorage.removeItem(key);
    }
    navigate('/');
  }

  const teamHref = receipt?.email
    ? `/team?email=${encodeURIComponent(receipt.email)}`
    : '/team';

  const sourceLabel = receipt?.attribution.utm_source || 'direct';
  const campaignLabel = receipt?.attribution.utm_campaign || 'none';
  const adLabel = receipt?.attribution.ad_id || 'none';

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <span className="os-brand-dot" aria-hidden="true" />
            <span className="os-brand-name">Orient Sleep</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Order Receipt</span>
          </Link>
          <Link to={teamHref} className="os-team-link">
            Team Insights →
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        {!receipt ? (
          <div className="os-surface-card">
            <p className="os-eyebrow">RECEIPT</p>
            <h1 className="os-serif-md">No recent test order in this session.</h1>
            <p style={{ margin: 0, color: 'var(--ink-secondary)', fontSize: 14.5 }}>
              Start a fresh Night Audit to walk through the complete storefront,
              personal code, and test-mode checkout flow.
            </p>
            <button
              type="button"
              className="os-btn-primary"
              onClick={handleStartNewVisit}
            >
              Start a New Visit →
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <section
              className="os-surface-card"
              style={{ marginTop: 0, gap: 20 }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <span className="os-receipt-check" aria-hidden="true">
                  <svg
                    width="24"
                    height="24"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <polyline points="20 6 9 17 4 12" />
                  </svg>
                </span>
                <span className="os-pill-emerald">
                  Single-use code redeemed
                </span>
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="os-eyebrow">TEST-MODE CONFIRMATION</p>
                <h1 className="os-serif-lg">
                  Your Sleep Disruption Test is reserved.
                </h1>
                <p
                  style={{
                    margin: 0,
                    fontSize: 14.5,
                    color: 'var(--ink-secondary)',
                    lineHeight: 1.58,
                  }}
                >
                  Your one-night wire-free thermal patch and 30-minute Orient
                  Sleep Advisor review have been recorded in test mode.
                </p>
              </div>

              <div className="os-price-divider" />

              <div className="os-price-rows">
                <div className="os-price-row">
                  <span>Order ID</span>
                  <span className="mono" style={{ color: 'var(--ink-primary)' }}>
                    {receipt.order_id}
                  </span>
                </div>

                {receipt.email && (
                  <div className="os-price-row">
                    <span>Email</span>
                    <span className="mono" style={{ color: 'var(--ink-primary)' }}>
                      {receipt.email}
                    </span>
                  </div>
                )}

                <div className="os-price-row">
                  <span>Test kit list price</span>
                  <span className="mono">
                    {formatDollars(receipt.gross_cents)}
                  </span>
                </div>

                <div className="os-price-row os-price-row-discount">
                  <span>
                    Discount applied{' '}
                    <span className="mono">({receipt.code})</span>
                  </span>
                  <span className="mono">
                    -{formatDollars(receipt.discount_cents)}
                  </span>
                </div>

                <div className="os-price-divider" />

                <div className="os-price-row os-price-row-total">
                  <span>Amount paid</span>
                  <span className="mono">
                    {formatDollars(receipt.net_cents)}
                  </span>
                </div>
              </div>

              <div className="os-price-divider" />

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <p className="os-eyebrow">CAPTURED AD ATTRIBUTION</p>
                <div className="os-attr-strip">
                  <span className="os-pill-neutral">
                    source · {sourceLabel}
                  </span>
                  <span className="os-pill-neutral">
                    campaign · {campaignLabel}
                  </span>
                  <span className="os-pill-neutral">
                    ad · {adLabel}
                  </span>
                </div>
                <p
                  className="mono"
                  style={{
                    margin: 0,
                    fontSize: 11.5,
                    color: 'var(--ink-muted)',
                  }}
                >
                  {sourceLabel} · {campaignLabel} · {adLabel}
                </p>
              </div>

              <div className="os-actions-stack">
                <Link to={teamHref} className="os-btn-primary">
                  Inspect {receipt.email || 'this order'} in Team Insights →
                </Link>
                <button
                  type="button"
                  className="os-btn-secondary"
                  onClick={handleStartNewVisit}
                >
                  Start a New Visit
                </button>
              </div>
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

export default ReceiptPage;
