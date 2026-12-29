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
            <OrientMark size={18} />
            <span className="cos-wordmark">orient</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Preferences</span>
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        <section className="os-surface-card" style={{ gap: 16 }}>
          {status === 'loading' && (
            <>
              <p className="os-eyebrow">EMAIL PREFERENCES</p>
              <h1 className="os-serif-md">Checking link…</h1>
            </>
          )}

          {status === 'confirm' && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <p className="os-eyebrow">48H REMINDERS</p>
                <h1 className="os-serif-lg" style={{ textWrap: 'balance' }}>Stop 48h code reminders?</h1>
                {email && (
                  <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
                    <span className="mono" style={{ overflowWrap: 'anywhere' }}>{email}</span>
                    {' · '}Your single-use code stays valid.
                  </p>
                )}
              </div>

              {submitError && (
                <div className="os-banner os-banner-error" role="alert">
                  {submitError}
                </div>
              )}

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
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

              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <p className="os-eyebrow">
                  {alreadyUnsubscribed ? 'ALREADY UNSUBSCRIBED' : 'UNSUBSCRIBED'}
                </p>
                <h1 className="os-serif-lg" style={{ textWrap: 'balance' }}>
                  {alreadyUnsubscribed ? 'Already unsubscribed.' : 'Unsubscribed.'}
                </h1>
                <p style={{ margin: 0, fontSize: 13.5, color: 'var(--ink-secondary)' }}>
                  {email ? (
                    <>
                      No 48h reminders to{' '}
                      <span className="mono" style={{ overflowWrap: 'anywhere' }}>{email}</span>.
                      Code still valid.
                    </>
                  ) : (
                    'No 48h reminders will be sent. Your code stays valid.'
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
