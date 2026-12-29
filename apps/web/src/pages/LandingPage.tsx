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
    <div className="os-page">
      <header className="os-microbar os-store-header">
        <div className="os-microbar-inner os-store-header-inner">
          <Link to="/" className="os-brand-mark os-store-brand">
            <span className="os-brand-dot" aria-hidden="true" />
            <span className="os-store-wordmark">Orient</span>
            <span className="os-brand-sub-desktop">
              <span className="os-brand-sep"> · </span>
              <span className="os-brand-sub">Sleep</span>
            </span>
          </Link>

          <nav className="os-store-nav" aria-label="Primary navigation">
            <a href="#how-it-works">How It Works</a>
            <a href="#compare">vs. Wearables</a>
            <a href="#faq">FAQ</a>
          </nav>

          <div className="os-store-header-actions">
            <button
              type="button"
              className="os-header-audit-btn"
              onClick={handleStartAudit}
              disabled={starting}
            >
              {starting ? 'Starting…' : 'Take the Quiz'}
            </button>
          </div>
        </div>
      </header>

      <main>
        {/* Minimal Luxury Hero — 100% focused on the $25 At-Home Sleep Test */}
        <section className="os-hero-dark">
          <div className="os-container">
            <div className="os-hero-grid" style={{ alignItems: 'start' }}>
              <div className="os-hero-copy">
                <p className="os-eyebrow os-eyebrow-dark">
                  AT-HOME OVERNIGHT SLEEP TEST · $25
                </p>
                <h1 className="os-serif-xl" style={{ marginTop: 0 }}>
                  Find out if heat is waking you at 3 AM.
                </h1>
                <p className="os-hero-sub">
                  A wire-free one-night underarm temperature patch and a
                  30-minute Sleep Advisor call. Take our 45-second quiz to
                  unlock a personal credit toward your $25 kit.
                </p>

                <div className="os-hero-actions">
                  <button
                    type="button"
                    className="os-btn-primary os-btn-primary-on-dark"
                    onClick={handleStartAudit}
                    disabled={starting}
                  >
                    {starting
                      ? 'Starting Quiz…'
                      : 'Take the 45-Second Quiz & Unlock Credit →'}
                  </button>
                  <a href="#how-it-works" className="os-btn-ghost-dark">
                    See what’s inside ($25)
                  </a>
                </div>

                {error && (
                  <p
                    role="alert"
                    style={{
                      margin: '12px 0 0',
                      color: '#fca5a5',
                      fontSize: 13.5,
                    }}
                  >
                    {error}
                  </p>
                )}

                <div
                  className="os-hero-trust-row"
                  style={{ marginTop: 22 }}
                >
                  <span>1-night wire-free patch</span>
                  <span>Minute-by-minute curve</span>
                  <span>30-min Sleep Advisor call</span>
                  <span>No subscription</span>
                </div>
              </div>

              <div className="os-hero-visual">
                <div className="os-curve-card">
                  <div className="os-curve-card-header">
                    <span className="os-eyebrow os-eyebrow-dark">
                      SAMPLE OVERNIGHT TRACE
                    </span>
                    <span className="os-badge-mono">1-NIGHT PATCH</span>
                  </div>

                  <ThermalCurveSvg
                    profile={heroProfile}
                    theme="dark"
                    animated
                  />

                  <div
                    className="os-trace-pills"
                    role="tablist"
                    aria-label="Sample overnight patterns"
                  >
                    {TRACE_TABS.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={heroProfile === tab.id}
                        className={`os-trace-pill ${
                          heroProfile === tab.id ? 'is-active' : ''
                        }`}
                        onClick={() => setHeroProfile(tab.id)}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* What's Inside the $25 Kit */}
        <section id="how-it-works" className="os-section">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">THE $25 AT-HOME KIT</p>
              <h2 className="os-serif-lg">One night. Clear answers.</h2>
            </div>

            <div className="os-steps-grid">
              {KIT_STEPS.map((step) => (
                <article key={step.num} className="os-step-card">
                  <span className="os-step-num mono">{step.num}</span>
                  <h3>{step.title}</h3>
                  <p>{step.description}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* Compact Comparison vs. Finger / Wrist Wearables */}
        <section id="compare" className="os-section os-section-tinted">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">WHY AN UNDERARM PATCH</p>
              <h2 className="os-serif-lg">
                Why wrist and ring trackers miss 3 AM heat spikes.
              </h2>
            </div>

            <div className="os-compare-wrap">
              <table className="os-compare-table">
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
                      <td className="os-compare-metric">{row.metric}</td>
                      <td className="os-compare-orient">{row.orient}</td>
                      <td className="os-compare-other">{row.wearable}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* Short 4-Item FAQ */}
        <section id="faq" className="os-section">
          <div className="os-container">
            <div className="os-faq-layout">
              <div className="os-faq-intro">
                <p className="os-eyebrow">FAQ</p>
                <h2 className="os-serif-lg">Common questions.</h2>
              </div>

              <div className="os-faq-list">
                {FAQS.map((item, idx) => (
                  <details
                    key={item.q}
                    className="os-faq-item"
                    open={idx === 0}
                  >
                    <summary className="os-faq-summary">
                      <span>{item.q}</span>
                      <span className="os-faq-plus" aria-hidden="true" />
                    </summary>
                    <p className="os-faq-answer">{item.a}</p>
                  </details>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Clean Final CTA Band */}
        <section className="os-section">
          <div className="os-container">
            <div className="os-cta-band">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <p className="os-eyebrow os-eyebrow-dark">
                  45-SECOND SLEEP QUIZ
                </p>
                <h2
                  className="os-serif-lg"
                  style={{ color: 'var(--ink-on-dark)' }}
                >
                  Unlock your personal credit toward the $25 test.
                </h2>
                <p>
                  Seven quick taps tailored to your sleep pattern. Get your
                  instant Sleep Brief and single-use code.
                </p>
              </div>
              <button
                type="button"
                className="os-btn-primary os-btn-primary-on-dark"
                onClick={handleStartAudit}
                disabled={starting}
              >
                {starting
                  ? 'Starting Quiz…'
                  : 'Start the 45-Second Quiz →'}
              </button>
            </div>
          </div>
        </section>
      </main>

      <footer className="os-footer">
        <div className="os-container">
          <div className="os-footer-inner os-footer-bottom">
            <span>© 2026 Orient Sleep · At-Home Overnight Sleep Test</span>
            <div style={{ display: 'flex', gap: 18, alignItems: 'center' }}>
              <span>Wellness insight · Non-diagnostic</span>
              <Link to="/team">Team Insights →</Link>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default LandingPage;
