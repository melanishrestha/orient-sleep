import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ThermalCurveSvg } from '../components/ThermalCurveSvg';
import type { ThermalCurveProfile } from '../components/ThermalCurveSvg';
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
};

const TRACE_TABS: ReadonlyArray<{ id: ThermalCurveProfile; label: string }> = [
  { id: 'hero', label: '3:14 AM Spike' },
  { id: 'heat_spike', label: 'Heat Trap' },
  { id: 'delayed_onset', label: 'Slow Drop' },
  { id: 'flat_recovery', label: 'Shallow Trough' },
];

const KIT_STEPS = [
  {
    num: '01',
    title: 'One-night underarm patch',
    description:
      'Press the wire-free, breathable sensor below your underarm before bed. No rings, straps, or hubs to mail back.',
  },
  {
    num: '02',
    title: 'Next-morning thermal curve',
    description:
      'See your minute-by-minute core-proxy temperature trace lined up directly against your 2–4 AM wake-ups.',
  },
  {
    num: '03',
    title: '30-min 1:1 Sleep Advisor call',
    description:
      'Review your graph line by line with a human Sleep Advisor so you know whether heat is actually waking you up.',
  },
] as const;

const PATCH_VS_WEARABLES = [
  {
    metric: 'Sensor placement',
    orient: 'Underarm torso patch anchored inside your bed microclimate',
    wearable: 'Finger or wrist skin (Oura, Whoop, Apple Watch)',
  },
  {
    metric: 'Blanket distortion',
    orient: 'Immune to hands moving outside the duvet',
    wearable: 'Swings sharply whenever hands slip out of covers',
  },
  {
    metric: 'Overnight data',
    orient: 'Continuous minute-by-minute curve across 2–4 AM REM',
    wearable: 'Single nightly average delta',
  },
  {
    metric: 'Price & review',
    orient: '$25 once (before quiz credit) + 30-min human review',
    wearable: '$300–$450 device + monthly subscription · app only',
  },
] as const;

const FAQS = [
  {
    q: 'What comes in the $25 Sleep Test kit?',
    a: 'One wire-free adhesive underarm temperature patch, your next-morning minute-by-minute thermal graph, and a 30-minute 1:1 call with an Orient Sleep Advisor.',
  },
  {
    q: 'Why not just use an Oura Ring, Whoop, or Apple Watch?',
    a: 'Rings and watches measure peripheral extremity skin temperature, which drops whenever a hand slips outside your covers—so they only show one nightly average. Our torso patch stays inside the bed microclimate and captures a continuous minute-by-minute curve.',
  },
  {
    q: 'How does the 45-second quiz credit work?',
    a: 'Answer seven quick questions about your sleep pattern and enter your email. We send your personal single-use credit immediately and pre-apply it toward your $25 kit at checkout.',
  },
  {
    q: 'Is this a medical diagnosis?',
    a: 'No. The Orient Sleep Test provides non-diagnostic sleep-environment and thermal insights. If you experience persistent daytime fatigue or suspect a medical condition, share your findings with a clinician.',
  },
] as const;

function readAttributionFromLocation(): AttributionPayload | null {
  const params = new URLSearchParams(window.location.search);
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

function getStoredAttribution(): AttributionPayload {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.attribution);
    if (raw) {
      return JSON.parse(raw) as AttributionPayload;
    }
  } catch {
    // Fallback to fresh referrer capture.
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

export function LandingPage() {
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [heroProfile, setHeroProfile] = useState<ThermalCurveProfile>('hero');

  useEffect(() => {
    const incoming = readAttributionFromLocation();
    if (incoming) {
      sessionStorage.setItem(STORAGE_KEYS.attribution, JSON.stringify(incoming));
    } else if (!sessionStorage.getItem(STORAGE_KEYS.attribution)) {
      sessionStorage.setItem(
        STORAGE_KEYS.attribution,
        JSON.stringify({
          utm_source: null,
          utm_medium: null,
          utm_campaign: null,
          utm_content: null,
          ad_id: null,
          referrer: document.referrer || null,
        })
      );
    }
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
          <h1 className="cos-hero-h1">
            Orient is the one-night
            <br />
            at-home thermal sleep test
            <br />
            for 3 AM wake-ups.
          </h1>
          <p className="cos-hero-sub">
            Wear one wire-free underarm patch tonight, inspect your minute-by-minute
            temperature curve tomorrow morning, and review it 1:1 with a Sleep Advisor.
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
              What’s Inside ($25)
            </a>
            <a href="#compare" className="cos-action-link">
              <span>Compare vs. Wearables</span>
              <span aria-hidden="true">→</span>
            </a>
          </div>

          {error && (
            <p role="alert" className="cos-error-note">
              {error}
            </p>
          )}
        </section>

        {/* Exact cosene.ai Metallic Gradient Stage + Floating Studio Showcase Window */}
        <section className="cos-stage-section" aria-label="Sample overnight thermal trace">
          <div className="cos-stage-backdrop">
            <div className="cos-stage-window">
              <div className="cos-stage-chrome">
                <div className="cos-chrome-left">
                  <span className="cos-win-dots" aria-hidden="true">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="cos-chrome-title mono">
                    ORIENT OVERNIGHT TRACE · $25 ONE-NIGHT PATCH
                  </span>
                </div>

                <div
                  className="cos-trace-tabs"
                  role="tablist"
                  aria-label="Sample overnight patterns"
                >
                  {TRACE_TABS.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-selected={heroProfile === tab.id}
                      className={`cos-trace-tab ${heroProfile === tab.id ? 'is-active' : ''}`}
                      onClick={() => setHeroProfile(tab.id)}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="cos-stage-canvas">
                <ThermalCurveSvg profile={heroProfile} theme="dark" animated />
              </div>

              <div className="cos-stage-specs mono">
                <div>
                  <span>SENSOR</span>
                  <strong>1-night wire-free underarm patch</strong>
                </div>
                <div>
                  <span>OUTPUT</span>
                  <strong>Minute-by-minute overnight curve</strong>
                </div>
                <div>
                  <span>REVIEW</span>
                  <strong>30-min 1:1 Sleep Advisor call</strong>
                </div>
                <div>
                  <span>PRICE</span>
                  <strong>$25 once (before quiz credit)</strong>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Exact cosene.ai Two-Tone Statement Band */}
        <section className="cos-section cos-statement-wrap">
          <h2 className="cos-statement">
            <span className="cos-ink-lead">A clearer answer than a ring or watch.</span>{' '}
            <span className="cos-ink-dim">
              Built around an adhesive underarm sensor anchored inside your bed
              microclimate, Orient captures continuous overnight thermal drift and pairs
              your graph with a Sleep Advisor—without subscriptions or return shipping.
            </span>
          </h2>
        </section>

        {/* Exact cosene.ai Asymmetric 2-Column Numbered Workflow (01 / 02 / 03) */}
        <section id="how-it-works" className="cos-section cos-workflow-section">
          <div className="cos-workflow-grid">
            <div className="cos-workflow-left">
              <p className="cos-eyebrow">
                <span className="cos-eyebrow-sq" aria-hidden="true" />
                How Orient Works
              </p>
              <h2 className="cos-heading-grad">
                Everything you need to test overnight heat, in one $25 kit.
              </h2>
              <p className="cos-lead">
                Take the 45-second quiz to unlock a personal credit toward your kit, wear
                the patch for one night, and get a straight answer the next morning.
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
            Why an Underarm Patch
          </p>
          <h2 className="cos-heading-grad" style={{ maxWidth: 680 }}>
            Why wrist and ring trackers miss 3 AM heat spikes.
          </h2>

          <div className="cos-table-wrap">
            <table className="cos-table">
              <thead>
                <tr>
                  <th>Measure</th>
                  <th>Orient $25 Patch Test</th>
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
                Common Questions
              </p>
              <h2 className="cos-heading-grad">Straight answers before you test.</h2>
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
            45-Second Sleep Quiz
          </p>
          <h2 className="cos-heading-grad">
            Unlock your personal credit toward the $25 test.
          </h2>
          <p className="cos-hero-sub" style={{ marginTop: 10 }}>
            Seven quick taps tailored to your sleep pattern. Get an instant Sleep Brief
            and your single-use code by email.
          </p>
          <div className="cos-hero-actions" style={{ marginTop: 22 }}>
            <button
              type="button"
              className="cos-btn-dark"
              onClick={handleStartAudit}
              disabled={starting}
            >
              <span>{starting ? 'Starting Quiz…' : 'Start the 45-Second Quiz'}</span>
            </button>
            <Link to="/team" className="cos-btn-silver-lg">
              Open Team Insights Studio
            </Link>
          </div>
        </section>
      </main>

      <footer className="cos-footer">
        <div className="cos-footer-inner">
          <div className="cos-footer-brand">
            <span className="cos-wordmark" style={{ fontSize: 17 }}>orient</span>
            <span className="cos-footer-copy">© 2026 Orient Sleep · Non-diagnostic wellness insight</span>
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
