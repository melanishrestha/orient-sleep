import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { OrientMark } from '../components/OrientMark';
import '../styles/consumer.css';

interface UnsubscribeResponse {
  ok?: boolean;
  unsubscribed?: boolean;
  already_unsubscribed?: boolean;
  unsubscribed_at?: number | null;
  email?: string;
}

export function UnsubscribePage() {
  const { token } = useParams<{ token: string }>();
  const [status, setStatus] = useState<'loading' | 'confirm' | 'done' | 'error'>('loading');
  const [email, setEmail] = useState<string | null>(null);
  const [alreadyUnsubscribed, setAlreadyUnsubscribed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(false);
  const [badLink, setBadLink] = useState(false);
  const [checkCount, setCheckCount] = useState(0);

  // Buttons vanish when the state changes, so hand focus to the new heading
  const headingRef = useRef<HTMLHeadingElement>(null);
  const actedRef = useRef(false);
  useEffect(() => {
    if (actedRef.current) headingRef.current?.focus();
  }, [status]);

  const mountedRef = useRef(true);
  const activeTokenRef = useRef<string | undefined>(token);
  activeTokenRef.current = token;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!token) {
      setEmail(null);
      setAlreadyUnsubscribed(false);
      setSubmitting(false);
      setSubmitError(false);
      setStatus('error');
      setBadLink(true);
      return;
    }

    let cancelled = false;
    setStatus('loading');
    setEmail(null);
    setAlreadyUnsubscribed(false);
    setSubmitting(false);
    setSubmitError(false);

    fetch(`/api/unsubscribe/${encodeURIComponent(token)}`, {
      method: 'GET',
    })
      .then(async (res) => {
        let data: UnsubscribeResponse = {};
        try {
          data = (await res.json()) as UnsubscribeResponse;
        } catch {
          // ignore empty body
        }

        if (cancelled) return;
        if (!res.ok || !data.ok) {
          setBadLink(res.status === 400 || res.status === 404);
          setStatus('error');
          return;
        }

        setEmail(data.email ?? null);
        if (data.unsubscribed || data.already_unsubscribed) {
          setAlreadyUnsubscribed(true);
          setStatus('done');
        } else {
          setStatus('confirm');
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBadLink(false);
          setStatus('error');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token, checkCount]);

  async function handleConfirmUnsubscribe(): Promise<void> {
    if (!token || submitting) return;
    const targetToken = token;

    actedRef.current = true;
    setSubmitting(true);
    setSubmitError(false);

    try {
      const res = await fetch(
        `/api/unsubscribe/${encodeURIComponent(targetToken)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        }
      );

      let data: UnsubscribeResponse = {};
      try {
        data = (await res.json()) as UnsubscribeResponse;
      } catch {
        // ignore empty body
      }

      if (!res.ok || !data.ok) throw new Error();

      if (mountedRef.current && activeTokenRef.current === targetToken) {
        if (data.email) {
          setEmail(data.email);
        }
        setAlreadyUnsubscribed(Boolean(data.already_unsubscribed));
        setStatus('done');
      }
    } catch {
      if (mountedRef.current && activeTokenRef.current === targetToken) setSubmitError(true);
    } finally {
      if (mountedRef.current && activeTokenRef.current === targetToken) {
        setSubmitting(false);
      }
    }
  }

  // Break a long address before the @ instead of mid-word
  const at = email?.lastIndexOf('@') ?? -1;
  const address = email && <>{email.slice(0, Math.max(at, 0))}<wbr />{email.slice(Math.max(at, 0))}</>;

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" style={{ minHeight: 44 }}>
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Preferences</span>
          </Link>
        </div>
      </header>

      <main className="os-container-brief os-calm">
        <section className="os-surface-card">
          {status === 'loading' && (
            <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1} role="status">
              One moment…
            </h1>
          )}

          {status === 'confirm' && (
            <>
              <div className="os-message">
                <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1}>Stop reminder emails?</h1>
                {address && <p className="mono">{address}</p>}
              </div>
              {submitError && (
                <div className="os-banner os-banner-error" role="alert">
                  That didn’t go through. Try again.
                </div>
              )}
              <div className="os-actions-stack">
                <button
                  type="button"
                  className="os-btn-primary"
                  onClick={() => void handleConfirmUnsubscribe()}
                  disabled={submitting}
                >
                  {submitting ? 'Unsubscribing…' : 'Unsubscribe'}
                </button>
                <Link to="/" className="os-btn-ghost">Keep Them</Link>
              </div>
            </>
          )}

          {status === 'done' && (
            <>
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
              <div className="os-message">
                <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1}>
                  {alreadyUnsubscribed ? 'Already unsubscribed.' : 'You’re unsubscribed.'}
                </h1>
                {address && <p className="mono">{address}</p>}
                <p>No more reminders. Your discount code isn’t affected.</p>
              </div>
              <Link to="/" className="os-btn-secondary">Back to Orient</Link>
            </>
          )}

          {status === 'error' && (
            <>
              <div className="os-message" role="alert">
                <h1 className="os-serif-lg" ref={headingRef} tabIndex={-1}>
                  {badLink ? 'This link isn’t valid.' : 'We couldn’t load this page.'}
                </h1>
                <p>
                  {badLink
                    ? 'Open it again from your email.'
                    : 'Try again in a moment.'}
                </p>
              </div>
              <div className="os-actions-stack">
                {!badLink && (
                  <button
                    type="button"
                    className="os-btn-primary"
                    onClick={() => {
                      actedRef.current = true;
                      setCheckCount((n) => n + 1);
                    }}
                  >
                    Try Again
                  </button>
                )}
                <Link to="/" className="os-btn-secondary">Back to Orient</Link>
              </div>
            </>
          )}
        </section>
      </main>
    </div>
  );
}

export default UnsubscribePage;
