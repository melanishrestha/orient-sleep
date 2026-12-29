import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { OrientDesktopPreview } from '../components/OrientDesktopPreview';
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
  step: 'orient_sleep_step',
  brief: 'orient_sleep_brief',
  schemaCache: 'orient_sleep_schema_cache',
};

const KIT_STEPS = [
  {
    num: '01',
    title: 'Stick on the patch',
    description:
      'Thin, wire-free underarm patch at bedtime. No hub, no charger, nothing to return.',
  },
  {
    num: '02',
    title: 'Read your curve',
    description:
      'Wake up to a minute-by-minute graph pinpointing every overnight heat spike.',
  },
  {
    num: '03',
    title: '30-min Advisor call',
    description:
      'Review your curve 1:1 with a Sleep Advisor and leave with one clear fix.',
  },
] as const;

const PATCH_VS_WEARABLES = [
  {
    metric: 'Placement',
    orient: 'Underarm patch, inside the covers',
    wearable: 'Finger or wrist, exposed to room air',
  },
  {
    metric: 'Hand movement',
    orient: 'Unaffected all night',
    wearable: 'Drops when a hand slips outside',
  },
  {
    metric: 'Nightly data',
    orient: 'Minute-by-minute temperature graph',
    wearable: 'One overnight average',
  },
  {
    metric: 'Cost & review',
    orient: '$25 once (less with quiz code) + 30-min Advisor call',
    wearable: '$300–$450 + monthly fees · app only',
  },
] as const;

const FAQS = [
  {
    q: 'What comes in the $25 kit?',
    a: 'One stick-on patch, next-morning minute-by-minute graph, and a 30-min 1:1 Sleep Advisor call. Nothing to charge or return.',
  },
  {
    q: 'Why not use my Oura Ring, Whoop, or Apple Watch?',
    a: 'Hands leave the blanket and skew wrist or ring data into one rough average. Our underarm patch stays covered and logs every minute.',
  },
  {
    q: 'How does the 45-second quiz code work?',
    a: 'Answer 7 questions and enter your email for an instant Sleep Brief plus a single-use code pre-applied to your $25 kit.',
  },
  {
    q: 'Is this a medical test?',
    a: 'No. It shows whether overnight heat lines up with wake-ups—not a medical diagnosis. Share your graph with a doctor if needed.',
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
    const raw = sessionStorage.getItem(STORAGE_KEYS.attribution);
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
    return 'Waking at 3 AM? See if bed heat is the cause';
  }
  if (/wearable|oura|whoop/i.test(campaign)) {
    return 'Wearable missing it? Measure overnight core heat';
  }
  return null;
}

export function LandingPage() {
  const location = useLocation();
  const navigate = useNavigate();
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
        sessionStorage.removeItem(STORAGE_KEYS.visitorId);
        sessionStorage.removeItem(STORAGE_KEYS.attemptId);
        sessionStorage.removeItem(STORAGE_KEYS.answers);
        sessionStorage.removeItem(STORAGE_KEYS.step);
        sessionStorage.removeItem(STORAGE_KEYS.brief);
        sessionStorage.setItem(
          STORAGE_KEYS.attribution,
          JSON.stringify(incoming)
        );
      }
    } else if (!readStoredAttribution()) {
      sessionStorage.setItem(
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
  }, [location.search]);

  useEffect(() => {
    try {
      if (sessionStorage.getItem(STORAGE_KEYS.schemaCache)) {
        return;
      }
    } catch {
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    void (async () => {
      try {
        const res = await fetch('/api/quiz/schema', {
          signal: controller.signal,
        });
        if (!res.ok || cancelled) return;
        const text = await res.text();
        if (!text || cancelled) return;
        const parsed: unknown = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object' || cancelled) return;
        sessionStorage.setItem(STORAGE_KEYS.schemaCache, text);
      } catch {
        // Silent prefetch; QuizPage fetches directly if cache is absent
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, []);

  async function handleStartAudit() {
    if (starting) return;
    setStarting(true);
    setError(null);

    try {
      const existingVisitor = sessionStorage.getItem(STORAGE_KEYS.visitorId);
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
        const text = await res.text();
        throw new Error(text || `Unable to start quiz (${res.status})`);
      }

      const data = (await res.json()) as StartVisitResponse;
      sessionStorage.setItem(STORAGE_KEYS.visitorId, data.visitor_id);
      sessionStorage.setItem(STORAGE_KEYS.attemptId, data.attempt_id);
      sessionStorage.removeItem(STORAGE_KEYS.answers);
      sessionStorage.setItem(STORAGE_KEYS.step, '0');
      sessionStorage.removeItem(STORAGE_KEYS.brief);

      navigate('/quiz');
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Could not start the quiz. Please try again.'
      );
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="cos-page">
      <header className="cos-header">
        <div className="cos-header-inner">
          <Link to="/" className="cos-brand" aria-label="Orient Sleep home">
            <svg width="20" height="14" viewBox="0 0 22 15" fill="none" aria-hidden="true">
              <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="#0a0a0a" strokeWidth="2.2" />
              <circle cx="11" cy="7.5" r="2" fill="#0a0a0a" />
            </svg>
            <span className="cos-wordmark">orient</span>
          </Link>

          <nav className="cos-nav" aria-label="Primary navigation">
            <a href="#how-it-works">How It Works</a>
            <a href="#compare">vs. Wearables</a>
            <a href="#faq">FAQ</a>
            <Link to="/team">Insights</Link>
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
        {/* Exact cosene.ai White Architectural Hero */}
        <section className="cos-hero">
          {intentPill && (
            <div className="cos-intent-pill">
              <svg width="6" height="6" viewBox="0 0 6 6" fill="none" aria-hidden="true">
                <circle cx="3" cy="3" r="3" fill="currentColor" />
              </svg>
              <span>{intentPill}</span>
            </div>
          )}
          <h1 className="cos-hero-h1" style={{ maxWidth: 780 }}>
            Orient is the $25 overnight sleep test that shows if heat is waking you up.
          </h1>
          <p className="cos-hero-sub">
            Stick on one patch tonight. Get your minute-by-minute temperature graph
            and a 30-min Advisor call tomorrow.
          </p>

          <div className="cos-hero-actions">
            <button
              type="button"
              className="cos-btn-dark"
              onClick={handleStartAudit}
              disabled={starting}
            >
              <svg width="14" height="10" viewBox="0 0 22 15" fill="none" aria-hidden="true">
                <ellipse cx="11" cy="7.5" rx="8.5" ry="5.5" stroke="currentColor" strokeWidth="2.3" />
                <circle cx="11" cy="7.5" r="2" fill="currentColor" />
              </svg>
              <span>{starting ? 'Starting Quiz…' : 'Take the 45-Second Quiz'}</span>
            </button>
            <a href="#how-it-works" className="cos-btn-silver-lg">
              What's Inside ($25)
            </a>
            <a href="#compare" className="cos-action-link">
              <span>vs. Wearables</span>
              <span aria-hidden="true">→</span>
            </a>
          </div>

          {error && (
            <p role="alert" className="cos-error-note">
              {error}
            </p>
          )}
        </section>

        {/* Exact cosene.ai Metallic Gradient Stage + Interactive Desktop Preview */}
        <section className="cos-stage-section" aria-label="Orient Sleep preview">
          <div className="cos-stage-backdrop">
            <OrientDesktopPreview
              onStartQuiz={handleStartAudit}
              starting={starting}
            />
          </div>
        </section>

        {/* Exact cosene.ai Two-Tone Statement Band */}
        <section className="cos-section cos-statement-wrap">
          <h2 className="cos-statement">
            <span className="cos-ink-lead">Stop guessing why you wake up at 3 AM.</span>{' '}
            <span className="cos-ink-dim">
              Rings and watches misread the second a hand leaves the covers. Orient sticks
              under your arm for one night—real curve, $25 once.
            </span>
          </h2>
        </section>

        {/* Exact cosene.ai Asymmetric 2-Column Numbered Workflow (01 / 02 / 03) */}
        <section id="how-it-works" className="cos-section cos-workflow-section">
          <div className="cos-workflow-grid">
            <div className="cos-workflow-left">
              <p className="cos-eyebrow">
                <span className="cos-eyebrow-sq" aria-hidden="true" />
                How It Works
              </p>
              <h2 className="cos-heading-grad">
                One $25 kit. One night to know.
              </h2>
              <p className="cos-lead">
                Take the 45-second quiz for a kit code, test one night, get your answer tomorrow.
              </p>
            </div>

            <div className="cos-step-list">
              {KIT_STEPS.map((step) => (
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

        {/* Exact cosene.ai Minimal Hairline Spec Matrix */}
        <section id="compare" className="cos-section">
          <p className="cos-eyebrow">
            <span className="cos-eyebrow-sq" aria-hidden="true" />
            vs. Wearables
          </p>
          <h2 className="cos-heading-grad" style={{ maxWidth: 680 }}>
            Why rings and watches miss 3 AM heat spikes.
          </h2>

          <div className="cos-table-wrap">
            <table className="cos-table">
              <thead>
                <tr>
                  <th>Measure</th>
                  <th>Orient ($25 once)</th>
                  <th>Oura / Whoop / Apple Watch</th>
                </tr>
              </thead>
              <tbody>
                {PATCH_VS_WEARABLES.map((row) => (
                  <tr key={row.metric}>
                    <td className="cos-td-metric">{row.metric}</td>
                    <td className="cos-td-orient">{row.orient}</td>
                    <td className="cos-td-other">{row.wearable}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        {/* Exact cosene.ai 2-Column Hairline FAQ */}
        <section id="faq" className="cos-section">
          <div className="cos-workflow-grid">
            <div className="cos-workflow-left">
              <p className="cos-eyebrow">
                <span className="cos-eyebrow-sq" aria-hidden="true" />
                FAQ
              </p>
              <h2 className="cos-heading-grad">Straight answers.</h2>
            </div>

            <div className="cos-faq-list">
              {FAQS.map((item, idx) => (
                <details key={item.q} className="cos-faq-item" open={idx === 0}>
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

        {/* Exact cosene.ai Closing Editorial CTA Band */}
        <section className="cos-closing">
          <p className="cos-eyebrow">
            <span className="cos-eyebrow-sq" aria-hidden="true" />
            45-Second Quiz
          </p>
          <h2 className="cos-heading-grad">
            Take the quiz. Get your $25 kit code.
          </h2>
          <p className="cos-hero-sub" style={{ marginTop: 10 }}>
            7 quick questions. Instant Sleep Brief plus a single-use code applied at checkout.
          </p>
          <div className="cos-hero-actions" style={{ marginTop: 22 }}>
            <button
              type="button"
              className="cos-btn-dark"
              onClick={handleStartAudit}
              disabled={starting}
            >
              <span>{starting ? 'Starting Quiz…' : 'Take the 45-Second Quiz'}</span>
            </button>
            <Link to="/team" className="cos-btn-silver-lg">
              Team Insights Studio
            </Link>
          </div>
        </section>
      </main>

      <footer className="cos-footer">
        <div className="cos-footer-inner">
          <div className="cos-footer-brand">
            <span className="cos-wordmark" style={{ fontSize: 17 }}>orient</span>
            <span className="cos-footer-copy">© 2026 Orient Sleep · Not a medical device</span>
          </div>
          <div className="cos-footer-links">
            <a href="#how-it-works">How It Works</a>
            <a href="#compare">vs. Wearables</a>
            <a href="#faq">FAQ</a>
            <Link to="/team">Team Studio →</Link>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default LandingPage;
