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

const HERO_TRACES: ReadonlyArray<{ id: ThermalCurveProfile; label: string }> = [
  { id: 'hero', label: '3:14 AM Rebound' },
  { id: 'heat_spike', label: '1:48 AM Heat Trap' },
  { id: 'delayed_onset', label: '11:45 PM Delayed Drop' },
  { id: 'flat_recovery', label: 'Shallow Trough' },
];

function readAttributionFromLocation(): AttributionPayload | null {
  const params = new URLSearchParams(window.location.search);
  const utm_source = params.get('utm_source');
  const utm_medium = params.get('utm_medium');
  const utm_campaign = params.get('utm_campaign');
  const utm_content = params.get('utm_content');
  const ad_id = params.get('ad_id') ?? params.get('ad');

  if (!utm_source && !utm_medium && !utm_campaign && !utm_content && !ad_id) {
    return null;
  }

  return {
    utm_source: utm_source || null,
    utm_medium: utm_medium || null,
    utm_campaign: utm_campaign || null,
    utm_content: utm_content || null,
    ad_id: ad_id || null,
    referrer: document.referrer || null,
  };
}

function getStoredAttribution(): AttributionPayload {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.attribution);
    if (raw) {
      return JSON.parse(raw) as AttributionPayload;
    }
  } catch {
    // Ignore malformed storage
  }
  return {
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_content: null,
    ad_id: null,
    referrer: document.referrer || null,
  };
}

const STEPS = [
  {
    num: 'STEP 01',
    title: 'Wear the wire-free 1-night underarm patch',
    description:
      'Apply a featherweight, breathable adhesive sensor beneath your arm before lights out. No wrist straps, bedside hubs, or noisy room estimates—just continuous core-proxy tracking through the night.',
  },
  {
    num: 'STEP 02',
    title: 'Get your next-morning Temperature Sleep Report',
    description:
      'See your complete overnight thermal trace overlaid against your sleep interruptions: your pre-sleep 1°C drop, deep-sleep trough, and any thermal rebounds lining up with wake-ups.',
  },
  {
    num: 'STEP 03',
    title: 'Review line-by-line on a 30-min 1:1 Orion Sleep Advisor call',
    description:
      'Sit down with a dedicated human Orion Sleep Advisor to walk through your graph minute by minute—so you know with clarity whether temperature is the culprit before spending thousands on bedroom gear.',
  },
];

const PERSONAS = [
  {
    tag: 'OVERHEATING',
    title: 'Hot Sleepers',
    body: 'For nights spent kicking covers aside or hunting for the cool corner of the mattress as trapped heat quietly breaks slow-wave recovery.',
  },
  {
    tag: 'CIRCADIAN DRIFT',
    title: '2–4 AM Wake-Ups',
    body: 'During late-night REM cycles, your brain pauses active sweating. Even a subtle warm shift under the duvet can snap you wide awake before dawn.',
  },
  {
    tag: 'SHARED BEDROOMS',
    title: 'Hot & Cold Couples',
    body: 'Replace thermostat debates with real overnight thermal data so you can see how each sleeper’s microclimate shifts hour by hour.',
  },
  {
    tag: 'BEYOND RING SCORES',
    title: 'Wearable Owners',
    body: 'Rings and watches estimate peripheral hand temperature affected by blanket position. See the core-proxy thermal curve they leave out.',
  },
];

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
        throw new Error(text || `Unable to start audit (${res.status})`);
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
          : 'Could not reach the audit service. Please try again.'
      );
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="os-page">
      <header className="os-microbar">
        <div className="os-microbar-inner">
          <Link to="/" className="os-brand-mark">
            <span className="os-brand-dot" aria-hidden="true" />
            <span className="os-brand-name">Orient Sleep</span>
            <span className="os-brand-pill-mobile">Test Mode</span>
            <span className="os-brand-sub-desktop">
              <span className="os-brand-sep"> · </span>
              <span className="os-brand-sub">
                Overnight Thermal Sleep Test (Test-Mode Checkout)
              </span>
            </span>
          </Link>
          <Link to="/team" className="os-team-link">
            Team Insights →
          </Link>
        </div>
      </header>

      <main>
        <section className="os-hero">
          <div className="os-container">
            <div className="os-hero-grid">
              <div className="os-hero-copy">
                <p className="os-eyebrow">
                  OVERNIGHT THERMAL SLEEP TEST · $25 AT-HOME KIT
                </p>
                <h1 className="os-serif-xl">
                  Find out if <span className="os-italic">temperature</span> is
                  waking you at 3 AM.
                </h1>
                <p className="os-hero-lead">
                  Take our 7-tap adaptive Night Audit to map your likely
                  thermoregulation pattern, get a personalized Sleep Brief, and
                  unlock a private credit toward the 1-night thermal patch test.
                </p>

                <div className="os-hero-cta-wrap">
                  <button
                    type="button"
                    className="os-btn-primary"
                    onClick={handleStartAudit}
                    disabled={starting}
                  >
                    {starting
                      ? 'Preparing your Night Audit…'
                      : 'Start the 40-Second Night Audit →'}
                  </button>
                  <div className="os-hero-meta">
                    <span>7 adaptive taps</span>
                    <span aria-hidden="true">·</span>
                    <span>Instant Sleep Brief</span>
                    <span aria-hidden="true">·</span>
                    <span>Non-diagnostic</span>
                  </div>
                </div>

                {error && (
                  <div className="os-banner os-banner-error" role="alert">
                    {error}
                  </div>
                )}
              </div>

              <div className="os-hero-visual">
                <ThermalCurveSvg profile={heroProfile} theme="dark" />
                <div
                  className="os-trace-pills"
                  role="group"
                  aria-label="Preview overnight thermal signatures"
                >
                  {HERO_TRACES.map((trace) => {
                    const active = heroProfile === trace.id;
                    return (
                      <button
                        key={trace.id}
                        type="button"
                        aria-pressed={active}
                        className={`os-trace-pill ${active ? 'is-active' : ''}`}
                        onClick={() => setHeroProfile(trace.id)}
                      >
                        <span className="os-trace-pill-dot" aria-hidden="true" />
                        <span>{trace.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </section>

        <section className="os-section">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">3-STEP SLEEP DISRUPTION TEST</p>
              <h2 className="os-serif-lg">
                One quiet night of data. Zero guesswork in the morning.
              </h2>
              <p className="os-section-sub">
                Healthy deep sleep rides a ~1°C core temperature drop. Our
                one-night test shows whether thermal rebounds are breaking your
                sleep architecture before you buy another mattress or cooling
                topper.
              </p>
            </div>

            <div className="os-steps-grid">
              {STEPS.map((step) => (
                <article key={step.num} className="os-step-card">
                  <span className="os-step-num">{step.num}</span>
                  <h3 className="os-step-title">{step.title}</h3>
                  <p className="os-step-desc">{step.description}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="os-section">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">BUILT FOR HOW YOU ACTUALLY SLEEP</p>
              <h2 className="os-serif-lg">
                Designed around real bedroom disruptions.
              </h2>
            </div>

            <div className="os-persona-grid">
              {PERSONAS.map((item) => (
                <article key={item.title} className="os-persona-card">
                  <span className="os-persona-tag">{item.tag}</span>
                  <h3 className="os-persona-title">{item.title}</h3>
                  <p className="os-persona-body">{item.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="os-section">
          <div className="os-container">
            <div className="os-cta-band">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <p className="os-eyebrow os-eyebrow-dark">
                  45-SECOND ADAPTIVE AUDIT
                </p>
                <h2 className="os-serif-lg" style={{ color: 'var(--ink-on-dark)' }}>
                  See what your 3 AM pattern points to tonight.
                </h2>
                <p>
                  Answer seven quick questions tailored to your primary
                  disruption. Get an instant Sleep Brief and a personal credit
                  toward the $25 Sleep Disruption Test.
                </p>
              </div>
              <button
                type="button"
                className="os-btn-primary os-btn-primary-on-dark"
                onClick={handleStartAudit}
                disabled={starting}
              >
                {starting
                  ? 'Starting Night Audit…'
                  : 'Start the 45-Second Night Audit →'}
              </button>
            </div>
          </div>
        </section>
      </main>

      <footer className="os-footer">
        <div className="os-container">
          <div className="os-footer-inner">
            <span>
              Orient Sleep · Overnight Thermal Sleep Test (Test-Mode Checkout —
              no real card is charged)
            </span>
            <span>Wellness &amp; sleep-environment insight · Non-diagnostic</span>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default LandingPage;
