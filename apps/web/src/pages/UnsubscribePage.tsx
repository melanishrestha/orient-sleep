import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import '../styles/consumer.css';

interface UnsubscribeResponse {
  ok?: boolean;
  unsubscribed?: boolean;
  already_unsubscribed?: boolean;
  unsubscribed_at?: number | null;
  email?: string;
  error?: string;
  message?: string;
}

export function UnsubscribePage() {
  const { token } = useParams<{ token: string }>();
  const [status, setStatus] = useState<'loading' | 'confirm' | 'done' | 'error'>('loading');
  const [email, setEmail] = useState<string | null>(null);
  const [alreadyUnsubscribed, setAlreadyUnsubscribed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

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
      setSubmitError(null);
      setStatus('error');
      setErrorMessage('This unsubscribe link is missing a valid token.');
      return;
    }

    let cancelled = false;
    setStatus('loading');
    setEmail(null);
    setAlreadyUnsubscribed(false);
    setSubmitting(false);
    setSubmitError(null);
    setErrorMessage(null);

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

        if (!res.ok || !data.ok) {
          throw new Error(
            data.error ||
              data.message ||
              'We could not match this unsubscribe link.'
          );
        }

        if (!cancelled) {
          setEmail(data.email ?? null);
          if (data.unsubscribed || data.already_unsubscribed) {
            setAlreadyUnsubscribed(true);
            setStatus('done');
          } else {
            setStatus('confirm');
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(
            err instanceof Error && !(err instanceof TypeError)
              ? err.message
              : 'Unable to check your email preferences right now.'
          );
          setStatus('error');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  async function handleConfirmUnsubscribe(): Promise<void> {
    if (!token || submitting) return;
    const targetToken = token;

    setSubmitting(true);
    setSubmitError(null);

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

      if (!res.ok || !data.ok) {
        throw new Error(
          data.error ||
            data.message ||
            'Unable to update your email preferences right now.'
        );
      }

      if (mountedRef.current && activeTokenRef.current === targetToken) {
        if (data.email) {
          setEmail(data.email);
        }
        setAlreadyUnsubscribed(Boolean(data.already_unsubscribed));
        setStatus('done');
      }
    } catch (err) {
      if (mountedRef.current && activeTokenRef.current === targetToken) {
        setSubmitError(
          err instanceof Error && !(err instanceof TypeError)
            ? err.message
            : 'Unable to update your email preferences right now.'
        );
      }
    } finally {
      if (mountedRef.current && activeTokenRef.current === targetToken) {
        setSubmitting(false);
      }
    }
  }

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark" style={{ minHeight: 44 }}>
            <svg width="20" height="14" viewBox="0 0 22 15" fill="none" aria-hidden="true">
              <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="#0a0a0a" strokeWidth="2.2" />
              <circle cx="11" cy="7.5" r="2" fill="#0a0a0a" />
            </svg>
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Email Preferences</span>
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        <section className="os-surface-card" style={{ gap: 18 }}>
          {status === 'loading' && (
            <>
              <p className="os-eyebrow">EMAIL PREFERENCES</p>
              <h1 className="os-serif-md">
                Checking your email preferences…
              </h1>
            </>
          )}

          {status === 'confirm' && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="os-eyebrow">EMAIL PREFERENCES</p>
                <h1 className="os-serif-lg" style={{ textWrap: 'balance' }}>
                  Unsubscribe from <span style={{ whiteSpace: 'nowrap' }}>48-hour</span> reminders?
                </h1>
                <p
                  style={{
                    margin: 0,
                    fontSize: 14.5,
                    color: 'var(--ink-secondary)',
                    lineHeight: 1.6,
                  }}
                >
                  {email ? (
                    <>
                      Confirm below to stop the 48-hour reminder for{' '}
                      <span className="mono" style={{ overflowWrap: 'anywhere' }}>
                        {email}
                      </span>
                      . Your Sleep Brief and single-use code still work if you
                      come back later.
                    </>
                  ) : (
                    'Confirm below to stop 48-hour reminders. Your Sleep Brief and single-use code still work if you come back later.'
                  )}
                </p>
              </div>

              {submitError && (
                <div className="os-banner os-banner-error" role="alert">
                  {submitError}
                </div>
              )}

              <div
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <button
                  type="button"
                  className="os-btn-primary"
                  style={{ flex: '1 1 auto' }}
                  onClick={handleConfirmUnsubscribe}
                  disabled={submitting}
                >
                  {submitting ? 'Unsubscribing…' : 'Confirm Unsubscribe'}
                </button>
                <Link to="/" className="os-btn-secondary" style={{ flex: '1 1 auto' }}>
                  Back to Orient
                </Link>
              </div>
            </>
          )}

          {status === 'done' && (
            <>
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

              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="os-eyebrow">
                  {alreadyUnsubscribed ? 'ALREADY UNSUBSCRIBED' : 'UNSUBSCRIBED'}
                </p>
                <h1 className="os-serif-lg" style={{ textWrap: 'balance' }}>
                  {alreadyUnsubscribed
                    ? 'You’re already unsubscribed.'
                    : 'You’re unsubscribed from reminders.'}
                </h1>
                <p
                  style={{
                    margin: 0,
                    fontSize: 14.5,
                    color: 'var(--ink-secondary)',
                    lineHeight: 1.6,
                  }}
                >
                  {email ? (
                    <>
                      We won’t send a 48-hour reminder to{' '}
                      <span className="mono" style={{ overflowWrap: 'anywhere' }}>
                        {email}
                      </span>
                      . Your Sleep Brief and single-use code still work if you
                      come back later.
                    </>
                  ) : (
                    'We won’t send 48-hour reminders. Your Sleep Brief and single-use code still work if you come back later.'
                  )}
                </p>
              </div>

              <Link to="/" className="os-btn-secondary" style={{ alignSelf: 'flex-start' }}>
                Back to Orient
              </Link>
            </>
          )}

          {status === 'error' && (
            <>
              <p className="os-eyebrow">UNSUBSCRIBE LINK</p>
              <h1 className="os-serif-md">
                Could not verify this unsubscribe link.
              </h1>
              {errorMessage && (
                <div className="os-banner os-banner-error" role="alert">
                  {errorMessage}
                </div>
              )}
              <Link to="/" className="os-btn-secondary" style={{ alignSelf: 'flex-start' }}>
                Back to Orient
              </Link>
            </>
          )}
        </section>
      </main>
    </div>
  );
}

export default UnsubscribePage;
