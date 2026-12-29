import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { session } from '../api/session';
import { api } from '../api/client';
import { flushPendingOnboardingEvents, recordLandingView } from '../api/track';
import { OrientDesktopPreview } from '../components/OrientDesktopPreview';
import { OrientMark } from '../components/OrientMark';
import '../styles/consumer.css';

interface AttributionPayload {
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_content: string | null;
  ad_id: string | null;
  referrer: string | null;
}

interface StartVisitResponse {
  visitor_id: string;
  attempt_id: string;
}

const STORAGE_KEYS = {
  visitorId: 'orient_sleep_visitor_id',
  attemptId: 'orient_sleep_attempt_id',
  attribution: 'orient_sleep_attribution',
  answers: 'orient_sleep_answers',
  pendingAnswers: 'orient_sleep_pending_answers',
  branchKey: 'orient_sleep_branch_key',
  step: 'orient_sleep_step',
  brief: 'orient_sleep_brief',
  offer: 'orient_sleep_offer',
  receipt: 'orient_sleep_receipt',
  schemaCache: 'orient_sleep_schema_cache',
};

const TEST_STEPS = [
  {
    num: '01',
    title: 'Wear the patch',
    description: 'A wearable sensor patch tracks body-temperature patterns for one night.',
  },
  {
    num: '02',
    title: 'Read the report',
    description: 'It lines temperature changes up with wake-ups.',
  },
  {
    num: '03',
    title: 'Talk it through',
    description: 'An advisor call goes through the report with you.',
  },
] as const;

const QUIZ_VS_TEST = [
  {
    metric: 'Based on',
    quiz: 'Your 7 answers',
    test: 'One night with a sensor patch',
  },
  {
    metric: 'Shows',
    quiz: 'A likely pattern',
    test: 'Changes near wake-ups',
  },
  {
    metric: 'Price',
    quiz: 'Free',
    test: '$25 (demo, no charge)',
  },
] as const;

const FAQS = [
  {
    q: 'What is in the $25 test?',
    a: 'A one-night wearable sensor patch, a report on your body-temperature patterns, and an advisor call to go through it.',
  },
  {
    q: 'Does it prove heat is the reason I wake up?',
    a: 'No. A temperature change can line up with a wake-up without being the reason for it.',
  },
  {
    q: 'Is this a medical test?',
    a: 'No. It is not a sleep apnea test, not a diagnosis of any sleep disorder, and not medical advice.',
  },
  {
    q: 'Will I be charged or sent a patch?',
    a: 'No. This is a test-mode demo. No card is charged, nothing ships, and no call is booked.',
  },
] as const;

const TRACKED_ATTRIBUTION_KEYS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'ad_id',
] as const;

function normalizeAttributionValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function readAttributionFromLocation(
  search: string = window.location.search
): AttributionPayload | null {
  const params = new URLSearchParams(search);
  const utm_source = params.get('utm_source')?.trim() || null;
  const utm_medium = params.get('utm_medium')?.trim() || null;
  const utm_campaign = params.get('utm_campaign')?.trim() || null;
  const utm_content = params.get('utm_content')?.trim() || null;
  const ad_id =
    params.get('ad_id')?.trim() || params.get('ad')?.trim() || null;
  const referrer = document.referrer?.trim() || null;

  if (utm_source || utm_medium || utm_campaign || utm_content || ad_id) {
    return {
      utm_source,
      utm_medium,
      utm_campaign,
      utm_content,
      ad_id,
      referrer,
    };
  }
  return null;
}

function readStoredAttribution(): AttributionPayload | null {
  try {
    const raw = session.getItem(STORAGE_KEYS.attribution);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Partial<Record<keyof AttributionPayload, unknown>>;
    return {
      utm_source: normalizeAttributionValue(record.utm_source),
      utm_medium: normalizeAttributionValue(record.utm_medium),
      utm_campaign: normalizeAttributionValue(record.utm_campaign),
      utm_content: normalizeAttributionValue(record.utm_content),
      ad_id: normalizeAttributionValue(record.ad_id),
      referrer: normalizeAttributionValue(record.referrer),
    };
  } catch {
    return null;
  }
}

function hasDifferentTrackedAttribution(
  stored: AttributionPayload | null,
  incoming: AttributionPayload
): boolean {
  if (!stored) return true;
  return TRACKED_ATTRIBUTION_KEYS.some(
    (key) => stored[key] !== incoming[key]
  );
}

function getStoredAttribution(): AttributionPayload {
  const stored = readStoredAttribution();
  if (stored) {
    return stored;
  }
  return {
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    ad_id: null,
    referrer: document.referrer?.trim() || null,
  };
}

function resolveIntentPill(attribution: AttributionPayload | null): string | null {
  if (!attribution) return null;
  const source = attribution.utm_source?.toLowerCase() ?? '';
  const campaign = attribution.utm_campaign ?? '';

  if (source === 'referral') {
    return 'Shared by a partner · 45-second sleep check';
  }
  if (/3am|wake/i.test(campaign)) {
    return 'Waking at 3 AM? See what your answers suggest';
  }
  if (/wearable|oura|whoop/i.test(campaign)) {
    return 'Have a wearable? Look at overnight temperature';
  }
  if (/sleep-disruption/i.test(campaign)) {
    return 'Broken sleep? See what your answers suggest';
  }
  if (/cooler-nights/i.test(campaign)) {
    return 'Too warm at night? Map when it happens';
  }
  if (/menopause/i.test(campaign)) {
    return 'Night sweats? Map when they happen';
  }
  return null;
}

let schemaPrefetch: Promise<void> | undefined;

async function prefetchSchema() {
  try {
    if (session.getItem(STORAGE_KEYS.schemaCache)) return;
    const schema = await api.getQuizSchema();
    if (!schema || typeof schema !== 'object') return;
    session.setItem(STORAGE_KEYS.schemaCache, JSON.stringify(schema));
  } catch {
    // Silent prefetch; QuizPage fetches directly if cache is absent
  }
}

export function LandingPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const navigationType = useNavigationType();
  const visitPending = useRef(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const intentPill = useMemo(() => {
    const active =
      readAttributionFromLocation(location.search) ?? readStoredAttribution();
    return resolveIntentPill(active);
  }, [location.search]);

  useEffect(() => {
    const incoming = readAttributionFromLocation(location.search);
    if (incoming) {
      const stored = readStoredAttribution();
      if (hasDifferentTrackedAttribution(stored, incoming)) {
        session.removeItem(STORAGE_KEYS.visitorId);
        session.removeItem(STORAGE_KEYS.attemptId);
        session.removeItem(STORAGE_KEYS.answers);
        session.removeItem(STORAGE_KEYS.pendingAnswers);
        session.removeItem(STORAGE_KEYS.branchKey);
        session.removeItem(STORAGE_KEYS.step);
        session.removeItem(STORAGE_KEYS.brief);
        session.removeItem(STORAGE_KEYS.offer);
        session.removeItem(STORAGE_KEYS.receipt);
        session.setItem(
          STORAGE_KEYS.attribution,
          JSON.stringify(incoming)
        );
      }
    } else if (!readStoredAttribution()) {
      session.setItem(
        STORAGE_KEYS.attribution,
        JSON.stringify({
          utm_source: null,
          utm_medium: null,
          utm_campaign: null,
          utm_content: null,
          ad_id: null,
          referrer: document.referrer?.trim() || null,
        })
      );
    }
    const current = readStoredAttribution();
    recordLandingView(current?.utm_source ?? null, JSON.stringify(current));
  }, [location.search]);

  // The router keeps the previous page's scroll position, so set it on arrival
  useEffect(() => {
    const target = location.hash && document.getElementById(location.hash.slice(1));
    if (target) {
      target.scrollIntoView({ behavior: 'instant' });
    } else if (navigationType === 'PUSH') {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }, []);

  useEffect(() => {
    schemaPrefetch ??= prefetchSchema().finally(() => {
      schemaPrefetch = undefined;
    });
  }, []);

  async function handleStartAudit() {
    if (visitPending.current) return;
    visitPending.current = true;
    setStarting(true);
    setError(null);

    try {
      const existingVisitor = session.getItem(STORAGE_KEYS.visitorId);
      const attribution = getStoredAttribution();

      const res = await fetch('/api/visit/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          visitor_id: existingVisitor || null,
          attribution,
        }),
      });

      if (!res.ok) {
        throw new Error(`Unable to start quiz (${res.status})`);
      }

      const data = (await res.json()) as StartVisitResponse;
      session.setItem(STORAGE_KEYS.visitorId, data.visitor_id);
      session.setItem(STORAGE_KEYS.attemptId, data.attempt_id);
      session.removeItem(STORAGE_KEYS.answers);
      session.removeItem(STORAGE_KEYS.pendingAnswers);
      session.removeItem(STORAGE_KEYS.branchKey);
      session.setItem(STORAGE_KEYS.step, '0');
      session.removeItem(STORAGE_KEYS.brief);
      session.removeItem(STORAGE_KEYS.offer);
      session.removeItem(STORAGE_KEYS.receipt);
      flushPendingOnboardingEvents(data.visitor_id, data.attempt_id);

      // Navigate first, so Back still returns to this scroll position
      navigate('/quiz');
      window.scrollTo({ top: 0, behavior: 'instant' });
    } catch {
      setError('The quiz did not start. Please try again.');
      visitPending.current = false;
      setStarting(false);
    }
  }

  return (
    <div className="cos-page">
      <header className="cos-header">
        <div className="cos-header-inner">
          <Link
            to="/"
            className="cos-brand"
            aria-label="Orient Sleep home"
            onClick={() => window.scrollTo({ top: 0 })}
          >
            <OrientMark size={19} />
            <span className="cos-wordmark">orient</span>
          </Link>

          <nav className="cos-nav" aria-label="Primary navigation">
            <a href="#how-it-works">How It Works</a>
            <a href="#compare">Quiz vs. Test</a>
            <a href="#faq">FAQ</a>
          </nav>

          <div className="cos-header-actions">
            <Link to="/team" className="cos-btn-silver">
              Team Studio
            </Link>
            <button
              type="button"
              className="cos-btn-ink-nav"
              onClick={handleStartAudit}
              disabled={starting}
            >
              {starting ? 'Starting…' : 'Take the Quiz'}
            </button>
          </div>
        </div>
      </header>

      <main className="cos-main">
        <section className="cos-hero">
          {intentPill && (
            <div className="cos-intent-pill">
              <svg width="6" height="6" viewBox="0 0 6 6" fill="none" aria-hidden="true">
                <circle cx="3" cy="3" r="3" fill="currentColor" />
              </svg>
              <span>{intentPill}</span>
            </div>
          )}
          <h1 className="cos-hero-h1">
            See your temperature patterns through one night.
          </h1>
          <p className="cos-hero-sub">
            A $25 test: a wearable sensor patch, a report that lines temperature changes up with wake-ups, and an advisor call. Demo: no charge, nothing ships.
          </p>

          <div className="cos-hero-actions">
            <button
              type="button"
              className="cos-btn-dark"
              onClick={handleStartAudit}
              disabled={starting}
            >
              <OrientMark size={14} />
              <span>{starting ? 'Starting Quiz…' : 'Take the 45-Second Quiz'}</span>
            </button>
            <a href="#how-it-works" className="cos-btn-silver-lg">
              How It Works
            </a>
          </div>
        </section>

        <section className="cos-stage-section" aria-label="Example overnight report">
          <div className="cos-stage-backdrop">
            <OrientDesktopPreview
              onStartQuiz={handleStartAudit}
              starting={starting}
            />
          </div>
        </section>

        <section id="how-it-works" className="cos-section">
          <div className="cos-workflow-grid">
            <div>
              <p className="cos-eyebrow">
                How It Works · Demo, nothing ships
              </p>
              <h2 className="cos-heading">
                $25 once. One night.
              </h2>
            </div>

            <div className="cos-step-list">
              {TEST_STEPS.map((step) => (
                <article key={step.num} className="cos-step-row">
                  <span className="cos-step-idx mono">{step.num}</span>
                  <div className="cos-step-body">
                    <h3>{step.title}</h3>
                    <p>{step.description}</p>
                  </div>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section id="compare" className="cos-section">
          <p className="cos-eyebrow">
            Quiz vs. Test
          </p>
          <h2 className="cos-heading">
            The quiz estimates. The patch tracks.
          </h2>

          <div className="cos-table-wrap">
            <table className="cos-table">
              <thead>
                <tr>
                  <th scope="col">Compare</th>
                  <th scope="col">Quiz</th>
                  <th scope="col">One-night test</th>
                </tr>
              </thead>
              <tbody>
                {QUIZ_VS_TEST.map((row) => (
                  <tr key={row.metric}>
                    <th scope="row" className="cos-td-metric">{row.metric}</th>
                    <td className="cos-td-other">{row.quiz}</td>
                    <td className="cos-td-orient">{row.test}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section id="faq" className="cos-section">
          <div className="cos-workflow-grid">
            <div>
              <p className="cos-eyebrow">
                FAQ
              </p>
              <h2 className="cos-heading">Straight answers.</h2>
            </div>

            <div className="cos-faq-list">
              {FAQS.map((item) => (
                <details key={item.q} className="cos-faq-item" open>
                  <summary className="cos-faq-summary">
                    <span>{item.q}</span>
                    <span className="cos-faq-plus" aria-hidden="true" />
                  </summary>
                  <p className="cos-faq-answer">{item.a}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        <section className="cos-closing">
          <h2 className="cos-heading">
            45-second quiz. Instant discount code.
          </h2>
          <div className="cos-hero-actions">
            <button
              type="button"
              className="cos-btn-dark"
              onClick={handleStartAudit}
              disabled={starting}
            >
              <OrientMark size={14} />
              <span>{starting ? 'Starting Quiz…' : 'Take the 45-Second Quiz'}</span>
            </button>
          </div>
        </section>
      </main>

      {error && (
        <p role="alert" className="cos-error-note">
          {error}
        </p>
      )}

      <footer className="cos-footer">
        <div className="cos-footer-inner">
          <div className="cos-footer-brand">
            <OrientMark size={16} />
            <span className="cos-wordmark" style={{ fontSize: 16 }}>orient</span>
            <span className="cos-footer-copy">Test-mode demo · $25 Sleep Test</span>
          </div>
          <div className="cos-footer-links">
            <a href="#how-it-works">How It Works</a>
            <a href="#compare">Quiz vs. Test</a>
            <a href="#faq">FAQ</a>
            <Link to="/team">Team Studio</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
