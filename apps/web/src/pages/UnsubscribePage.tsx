import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import '../styles/consumer.css';

interface UnsubscribeResponse {
  ok?: boolean;
  unsubscribed?: boolean;
  email?: string;
  error?: string;
  message?: string;
}

export function UnsubscribePage() {
  const { token } = useParams<{ token: string }>();
  const [status, setStatus] = useState<'loading' | 'done' | 'error'>('loading');
  const [email, setEmail] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!token) {
      setStatus('error');
      setErrorMessage('This unsubscribe link is missing a valid token.');
      return;
    }

    let cancelled = false;
    setStatus('loading');
    setErrorMessage(null);

    fetch(`/api/unsubscribe/${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
      .then(async (res) => {
        let data: UnsubscribeResponse = {};
        try {
          data = (await res.json()) as UnsubscribeResponse;
        } catch {
          // ignore empty body
        }

        if (!res.ok || data.ok === false) {
          throw new Error(
            data.error ||
              data.message ||
              'We could not match this unsubscribe link.'
          );
        }

        if (!cancelled) {
          setEmail(data.email ?? null);
          setStatus('done');
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMessage(
            err instanceof Error
              ? err.message
              : 'Unable to update your email preferences right now.'
          );
          setStatus('error');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  return (
    <div className="os-page">
      <header className="os-microbar os-microbar-narrow">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <span className="os-brand-dot" aria-hidden="true" />
            <span className="os-brand-name">Orient Sleep</span>
            <span className="os-brand-sep"> · </span>
            <span className="os-brand-sub">Email Preferences</span>
          </Link>
        </div>
      </header>

      <main className="os-container-brief">
        <section className="os-surface-card" style={{ marginTop: 24, gap: 18 }}>
          {status === 'loading' && (
            <>
              <p className="os-eyebrow">UPDATING PREFERENCES</p>
              <h1 className="os-serif-md">
                Updating your reminder preference…
              </h1>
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
                <p className="os-eyebrow">PREFERENCES SAVED</p>
                <h1 className="os-serif-lg">
                  You’ve been unsubscribed from reminders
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
                      We won’t send a 48-hour follow-up reminder to{' '}
                      <span className="mono">{email}</span>. Your personal Sleep
                      Brief and code remain unaffected if you decide to return
                      later.
                    </>
                  ) : (
                    'We won’t send any 48-hour follow-up reminders. Your personal Sleep Brief and code remain unaffected if you decide to return later.'
                  )}
                </p>
              </div>

              <Link to="/" className="os-btn-secondary" style={{ alignSelf: 'flex-start' }}>
                Return to Orient Sleep
              </Link>
            </>
          )}

          {status === 'error' && (
            <>
              <p className="os-eyebrow">UNSUBSCRIBE LINK</p>
              <h1 className="os-serif-md">
                We couldn’t process that unsubscribe link.
              </h1>
              {errorMessage && (
                <div className="os-banner os-banner-error" role="alert">
                  {errorMessage}
                </div>
              )}
              <Link to="/" className="os-btn-secondary" style={{ alignSelf: 'flex-start' }}>
                Return to Orient Sleep
              </Link>
            </>
          )}
        </section>
      </main>
    </div>
  );
}

export default UnsubscribePage;
