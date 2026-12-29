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

const PRESS_LOGOS = [
  { name: 'TechCrunch', style: 'sans' },
  { name: 'New York Magazine', style: 'serif' },
  { name: 'the Strategist', style: 'italic' },
  { name: "Tom's Guide", style: 'sans' },
  { name: 'Apartment Therapy', style: 'serif' },
  { name: 'Yahoo Tech', style: 'sans' },
  { name: 'Gizmodo', style: 'mono' },
  { name: "Reader's Digest", style: 'serif' },
] as const;

const TEST_STEPS = [
  {
    num: 'STEP 01',
    title: 'Wear the wire-free 1-night underarm patch',
    description:
      'Tap to activate before lights out and press the featherweight, breathable adhesive sensor onto your ribcage just below your underarm. No wrist straps, bedside hubs, wires, or anything to mail back.',
  },
  {
    num: 'STEP 02',
    title: 'Get your next-morning Temperature Sleep Report',
    description:
      'Review your complete overnight core-proxy thermal curve overlaid against sleep interruptions—mapping your pre-sleep 1°C drop, deep-sleep trough, and every heat rebound lining up with wake-ups.',
  },
  {
    num: 'STEP 03',
    title: 'Walk through it on a 30-min 1:1 Orient Sleep Advisor call',
    description:
      'Review your graph minute by minute with a dedicated human Orient Sleep Advisor. Know with clarity whether temperature is the culprit—and if you choose the Orient Sleep System, it arrives pre-programmed to your body.',
  },
] as const;

const PATCH_VS_WEARABLES = [
  {
    metric: 'Sensor location',
    orient: 'Core-proxy underarm adhesive patch anchored against your torso',
    wearable: 'Peripheral finger or wrist skin (Oura, Whoop, Apple Watch)',
  },
  {
    metric: 'Blanket & movement distortion',
    orient: 'Sealed beneath the arm—immune to hand movement outside covers',
    wearable: 'Swings sharply whenever a hand slips outside the duvet or onto a pillow',
  },
  {
    metric: 'Overnight resolution',
    orient: 'Continuous minute-by-minute curve mapping exact 2–4 AM thermal rebounds',
    wearable: 'Collapsed into a single nightly average or readiness delta',
  },
  {
    metric: 'Cost & expert review',
    orient: '$25 once (before Night Audit credit) + 30-min 1:1 Orient Sleep Advisor call',
    wearable: '$300–$450 device + recurring monthly subscription · app dashboard only',
  },
] as const;

const NIGHT_SCHEDULE = [
  {
    time: '10:30 PM',
    temp: '66°F',
    phase: 'Fall asleep faster',
    detail: 'Already cool when you get in—accelerating your natural pre-sleep 1°C core drop.',
  },
  {
    time: '11:30 PM',
    temp: '64°F',
    phase: 'Sleep deeper',
    detail: 'Slightly cooler once asleep to anchor restorative slow-wave deep sleep.',
  },
  {
    time: '3:00 AM',
    temp: '64°F',
    phase: 'Stay asleep',
    detail: 'Steady all night during REM—when active sweating pauses—so trapped heat never builds up.',
  },
  {
    time: '6:45 AM',
    temp: '75°F',
    phase: 'Wake up gently',
    detail: 'Warms gradually before your alarm to ease you into morning without grogginess.',
  },
] as const;

const ZONE_PRESETS = [
  { id: 'couples', label: 'Couples Split', left: 64, right: 78 },
  { id: 'hot', label: 'Hot Sleeper', left: 56, right: 72 },
  { id: 'flash', label: 'Hot Flash Relief', left: 51, right: 74 },
  { id: 'cozy', label: 'Cozy Pre-Warm', left: 94, right: 86 },
] as const;

const SYSTEM_PILLARS = [
  {
    tag: 'CONTROL TOWER · 24" × 9"',
    title: 'Whisper-quiet oak-topped tower',
    body: 'Ribbed architectural housing with a natural oak lid that blends beside your bed like furniture—not a plastic hub. Plugs into one standard outlet; top off water once or twice a year.',
  },
  {
    tag: 'SMART COVER · 10"–18" FIT',
    title: 'Fits over the mattress you own',
    body: 'Breathable 60% polyester / 40% bamboo knit stretches like a fitted sheet across Full, Queen, King, and Cal King beds with undetectable anti-leak tubing and a hydro-protective base.',
  },
  {
    tag: 'ZERO LOCK-IN · OFFLINE READY',
    title: 'No subscription required. Works offline.',
    body: 'Dual-zone 50°F–113°F cooling & heating, nightly schedules, bedtime auto on/off, Quiet Mode, and Hot Flash Relief are yours for good—even without Wi-Fi or an annual plan.',
  },
] as const;

const SLEEPER_PROFILES = [
  {
    tag: 'DOWN TO 50°F',
    title: 'Hot sleepers',
    headline: 'Stop waking up sweating',
    body: 'Orient cools your side as low as 50°F and holds it there all night—clearing trapped mattress heat without touching your partner’s side.',
  },
  {
    tag: 'UP TO 113°F',
    title: 'Cold sleepers',
    headline: 'Get into a bed that’s already warm',
    body: 'Pre-heat your side up to 113°F before bedtime and keep steady warmth through winter nights without piling on heavy blankets.',
  },
  {
    tag: 'DUAL-ZONE',
    title: 'Couples',
    headline: 'Two sides, two temperatures',
    body: '64°F on your side, 78°F on theirs. Independent water zones end thermostat negotiations and cover-stealing for good.',
  },
  {
    tag: '1-TAP RELIEF',
    title: 'Menopause',
    headline: 'Cool a hot flash in seconds',
    body: 'When a night sweat or hot flash hits, drop your mattress surface rapidly in a tap—then ease smoothly back to your schedule.',
  },
  {
    tag: 'DEEP RECOVERY',
    title: 'Athletes',
    headline: 'Recover while you sleep',
    body: 'Sustaining a deeper overnight thermal trough protects slow-wave deep sleep—when physical repair and HRV recovery peak.',
  },
  {
    tag: '2–4 AM STABILITY',
    title: 'Disrupted sleepers',
    headline: 'Stop waking up at 3 AM',
    body: 'Your body surfaces when microclimate heat spikes during REM. Active water circulation holds your target temperature steady till dawn.',
  },
] as const;

const CLINICAL_QUOTES = [
  {
    role: 'Clinical Psychologist & Sleep Specialist',
    name: 'Dr. Michael Breus, Ph.D.',
    quote:
      'After decades of research, I can tell you the fastest path to better sleep isn’t a supplement or a routine. It’s understanding what your body temperature is doing between midnight and 5 AM.',
  },
  {
    role: 'Orthopedic Surgeon & Sports Medicine',
    name: 'Dr. Vonda Wright, MD',
    quote:
      'Temperature isn’t a small detail of sleep—it’s one of the few things about it we can actually control. When my body stopped regulating heat the way it used to, fixing that one variable changed everything else.',
  },
  {
    role: 'OB-GYN & Lifestyle Medicine Physician',
    name: 'Dr. Jennifer Ashton, MD',
    quote:
      'Sleep has a PR problem in the US: people think of it like it’s a luxury, but in reality, it is a medical necessity. It is on par with food and fitness as being foundational for our health and well-being.',
  },
] as const;

const VERIFIED_REVIEWS = [
  {
    initials: 'MC',
    name: 'Magdalena C.',
    title: 'Finally saw why I was waking at 2:45 AM',
    quote:
      'Seeing the heat spike on my morning report explained years of tossing and turning. My advisor walked through every hour calmly and showed me the exact drop I needed before bed.',
  },
  {
    initials: 'LR',
    name: 'Lenorris R.',
    title: 'Zero pressure on the 30-min advisor call',
    quote:
      'The one-night underarm patch was effortless—forgot I was wearing it within minutes. Our Sleep Advisor answered every question thoroughly and left zero room for guesswork.',
  },
  {
    initials: 'DK',
    name: 'Devon K.',
    title: 'Solved a 14-degree couples temperature gap',
    quote:
      'We started with two $25 thermal tests before upgrading to the Orient Sleep System. Knowing my side actually spiked at 3 AM while my partner ran cool made the decision obvious.',
  },
] as const;

const COMPARISON_ROWS = [
  {
    label: 'Queen price (Year 1)',
    orient: '$2,495',
    orientSub: 'No required subscription',
    eight: '$3,098+',
    eightSub: 'Incl. required Autopilot',
    chili: '$2,998',
    chiliSub: 'Requires two separate docks',
    bedjet: '$1,549',
    bedjetSub: 'Dual-zone air bundle',
  },
  {
    label: 'Required subscription',
    orient: 'None · Works offline',
    orientSub: 'All core controls included',
    eight: 'Required ($199–$399/yr)',
    eightSub: '12-month commitment',
    chili: 'None',
    chiliSub: 'Manual / app controls',
    bedjet: 'None',
    bedjetSub: 'Remote / app controls',
  },
  {
    label: 'Temperature range',
    orient: '50°F–113°F (water)',
    orientSub: '63° active thermal range',
    eight: '55°F–110°F (water)',
    eightSub: '55° range',
    chili: '55°F–115°F (water)',
    chiliSub: '60° range',
    bedjet: '66°F–109°F (air)',
    bedjetSub: 'Cools with room air only',
  },
  {
    label: 'Acoustics & design',
    orient: 'Silent oak-topped tower',
    orientSub: '24" × 9" furniture profile',
    eight: 'Plastic bedside hub',
    eightSub: 'Matte black chassis',
    chili: 'Two plastic docks',
    chiliSub: 'Under-bed placement',
    bedjet: 'Two floor air blowers',
    bedjetSub: 'Air hose at foot of bed',
  },
  {
    label: 'Test before buying',
    orient: '$25 1-Night Thermal Patch',
    orientSub: 'Report + 30-min advisor',
    eight: 'Not offered',
    eightSub: 'Full upfront purchase',
    chili: 'Not offered',
    chiliSub: 'Full upfront purchase',
    bedjet: 'Not offered',
    bedjetSub: 'Full upfront purchase',
  },
] as const;

const FAQS = [
  {
    q: 'Is Orient a mattress?',
    a: 'No. The Orient Sleep System pairs a thin Smart Cover (fits mattresses 10"–18" deep) with a whisper-quiet bedside Control Tower. It transforms the mattress you already own in under 15 minutes.',
  },
  {
    q: 'Does the Orient Sleep System work without a subscription or Wi-Fi?',
    a: 'Yes. Dual-zone 50°F–113°F cooling and heating, nightly temperature schedules, bedtime auto on/off, Quiet Mode, Hot Flash Relief, offline schedule playback, and the 2-year warranty are all included with zero required subscription.',
  },
  {
    q: 'How does the $25 Sleep Disruption Test work?',
    a: 'Start with our 45-second Night Audit to unlock a personal credit toward the $25 test kit. Wear the thin, wire-free adhesive sensor below your underarm for one normal night, scan it in the morning for your continuous core-proxy Temperature Sleep Report, and review it line-by-line on a complimentary 30-minute 1:1 Orient Sleep Advisor call. Nothing to charge or mail back.',
  },
  {
    q: 'How is the underarm thermal patch different from a ring or smartwatch?',
    a: 'Rings and watches estimate peripheral skin temperature on your hand, which swings whenever your arm slips outside the duvet. Orient’s calibrated adhesive patch sits near your core on the upper ribcage to map continuous core-proxy temperature shifts directly against your wake-ups.',
  },
  {
    q: 'Is this a sleep apnea or medical diagnostic test?',
    a: 'No. Both the 45-second Night Audit and the 1-night Sleep Disruption Test provide educational sleep-environment and thermoregulation insights. They do not diagnose sleep apnea or replace a clinical medical evaluation.',
  },
  {
    q: 'What are shipping, returns, and warranty terms for the Sleep System?',
    a: 'The Orient Sleep System ($2,495) includes free shipping, a 30-night risk-free trial with free returns, a 2-year limited warranty, and 24/7 human support.',
  },
  {
    q: 'Can I apply my Sleep Disruption Test toward the full Sleep System?',
    a: 'Yes. Many customers start with the $25 one-night Sleep Disruption Test to confirm whether overnight heat spikes or 3 AM temperature drift are waking them up, then review the results 1:1 with an Orient Sleep Advisor before deciding on the full dual-zone Sleep System.',
  },
] as const;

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

function zoneTone(tempF: number): { label: string; color: string; tint: string } {
  if (tempF <= 68) {
    return {
      label: 'Active Cooling',
      color: '#4a8bc7',
      tint: 'rgba(74, 139, 199, 0.24)',
    };
  }
  if (tempF >= 78) {
    return {
      label: 'Active Warming',
      color: '#d47e52',
      tint: 'rgba(212, 126, 82, 0.25)',
    };
  }
  return {
    label: 'Neutral Hold',
    color: '#6b7d8e',
    tint: 'rgba(123, 139, 156, 0.16)',
  };
}

export function LandingPage() {
  const navigate = useNavigate();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [heroProfile, setHeroProfile] = useState<ThermalCurveProfile>('hero');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Interactive Dual-Zone Control Tower preview state
  const [leftTemp, setLeftTemp] = useState<number>(64);
  const [rightTemp, setRightTemp] = useState<number>(78);
  const [activePhaseIdx, setActivePhaseIdx] = useState<number>(2);
  const [studyMode, setStudyMode] = useState<'with' | 'without'>('with');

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
    setMobileMenuOpen(false);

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

  function adjustTemp(side: 'left' | 'right', delta: number) {
    if (side === 'left') {
      setLeftTemp((t) => Math.max(50, Math.min(113, t + delta)));
    } else {
      setRightTemp((t) => Math.max(50, Math.min(113, t + delta)));
    }
  }

  const leftTone = zoneTone(leftTemp);
  const rightTone = zoneTone(rightTemp);
  const studyStats =
    studyMode === 'with'
      ? [
          { value: '26%', label: 'fewer wake-ups after falling asleep' },
          { value: '19%', label: 'more REM sleep' },
          { value: '13%', label: 'more deep sleep' },
        ]
      : [
          { value: '5%', label: 'baseline variance without active cooling' },
          { value: '4%', label: 'baseline REM change on passive bedding' },
          { value: '3%', label: 'baseline deep sleep change overnight' },
        ];

  return (
    <div className="os-page">
      {/* Glacier-Blue Storefront Announcement Ribbon */}
      <div className="os-promo-ribbon">
        <div className="os-container os-promo-ribbon-inner">
          <button
            type="button"
            className="os-promo-cta"
            onClick={handleStartAudit}
            disabled={starting}
          >
            <span>
              <strong>$25 Overnight Thermal Sleep Test</strong> · Take the
              45-second Night Audit to unlock a private credit →
            </span>
          </button>
          <span className="os-promo-mode-pill">HSA/FSA Eligible</span>
        </div>
      </div>

      {/* Sticky Editorial Storefront Header */}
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

          <nav className="os-store-nav" aria-label="Primary storefront navigation">
            <a href="#sleep-test">Sleep Test ($25)</a>
            <a href="#system">Sleep System</a>
            <a href="#science">Science</a>
            <a href="#compare">Compare</a>
            <a href="#faq">FAQ</a>
          </nav>

          <div className="os-store-header-actions">
            <button
              type="button"
              className="os-header-audit-btn"
              onClick={handleStartAudit}
              disabled={starting}
            >
              {starting ? 'Starting…' : 'Night Audit'}
            </button>
            <button
              type="button"
              className="os-menu-toggle"
              aria-label="Toggle storefront navigation"
              aria-expanded={mobileMenuOpen}
              onClick={() => setMobileMenuOpen((v) => !v)}
            >
              <span />
              <span />
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <div className="os-mobile-drawer">
            <div className="os-container os-mobile-drawer-inner">
              <a href="#sleep-test" onClick={() => setMobileMenuOpen(false)}>
                $25 Sleep Disruption Test
              </a>
              <a href="#system" onClick={() => setMobileMenuOpen(false)}>
                The Orient Sleep System ($2,495)
              </a>
              <a href="#science" onClick={() => setMobileMenuOpen(false)}>
                Clinical Science &amp; Reviews
              </a>
              <a href="#compare" onClick={() => setMobileMenuOpen(false)}>
                Compare Side by Side
              </a>
              <a href="#faq" onClick={() => setMobileMenuOpen(false)}>
                Before You Decide (FAQ)
              </a>
              <button
                type="button"
                className="os-btn-primary"
                onClick={handleStartAudit}
                disabled={starting}
              >
                {starting
                  ? 'Preparing your Night Audit…'
                  : 'Start the 45-Second Night Audit →'}
              </button>
            </div>
          </div>
        )}
      </header>

      <main>
        {/* HERO — The Orient Sleep System + Live Thermal Trace + $25 Night Audit Wedge */}
        <section className="os-hero os-store-hero">
          <div className="os-container">
            <div className="os-hero-grid os-store-hero-grid">
              <div className="os-hero-copy">
                <p className="os-eyebrow">
                  THE ORIENT SLEEP SYSTEM · $2,495 · NO SUBSCRIPTION REQUIRED
                </p>
                <h1 className="os-serif-xl os-store-h1">
                  The Orient <br />
                  <span className="os-italic">Sleep System.</span>
                </h1>
                <p className="os-hero-lead">
                  Orient silently cools or heats each side of your bed from{' '}
                  <strong>50°F to 113°F</strong>. Fits over the mattress you
                  already own, works offline, and never requires a subscription.
                  Unsure if temperature is waking you at 3 AM? Start with our
                  45-second Night Audit and $25 one-night thermal test.
                </p>

                <div className="os-hero-cta-wrap">
                  <div className="os-hero-cta-row">
                    <button
                      type="button"
                      className="os-btn-primary"
                      onClick={handleStartAudit}
                      disabled={starting}
                    >
                      {starting
                        ? 'Preparing your Night Audit…'
                        : 'Start the 45-Second Night Audit →'}
                    </button>
                    <a href="#system" className="os-btn-secondary os-hero-secondary-btn">
                      See how it works
                    </a>
                  </div>

                  <div className="os-trust-strip" aria-label="Orient Sleep guarantees">
                    <span>✓ Free shipping</span>
                    <span>✓ 30-night trial</span>
                    <span>✓ 2-year warranty</span>
                    <span>✓ Works offline</span>
                  </div>
                </div>

                {error && (
                  <div className="os-banner os-banner-error" role="alert">
                    {error}
                  </div>
                )}
              </div>

              <div className="os-hero-visual">
                {/* Live dual-zone readout strip matching Orion's storefront hero */}
                <div className="os-hero-zone-bar" aria-label="Dual-zone live preview">
                  <span className="os-zone-chip os-zone-chip-cool">
                    <span className="os-zone-chip-temp tabular">{leftTemp}°F</span>
                    <span>You · Cooling</span>
                  </span>
                  <span className="os-zone-chip os-zone-chip-warm">
                    <span className="os-zone-chip-temp tabular">{rightTemp}°F</span>
                    <span>Partner · Warming</span>
                  </span>
                  <span className="os-zone-chip-range mono">50°–113°F</span>
                </div>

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

                {/* Docked Night Audit Wedge Card (modeled on Orion's translucent hero invitation) */}
                <aside className="os-wedge-card" aria-label="Overnight Thermal Sleep Test offer">
                  <div className="os-wedge-card-top">
                    <span className="os-eyebrow">
                      45-SECOND NIGHT AUDIT · $25 AT-HOME THERMAL TEST
                    </span>
                    <span className="os-pill-emerald">7 adaptive taps</span>
                  </div>
                  <h2 className="os-wedge-title">
                    Find out if temperature is waking you at 3 AM.
                  </h2>
                  <p className="os-wedge-copy">
                    Get an instant personalized Sleep Brief and unlock a private
                    credit toward our wire-free 1-night underarm thermal patch +
                    30-min Sleep Advisor call.
                  </p>
                  <div className="os-wedge-actions">
                    <button
                      type="button"
                      className="os-btn-primary os-wedge-btn"
                      onClick={handleStartAudit}
                      disabled={starting}
                    >
                      {starting
                        ? 'Preparing Audit…'
                        : 'Find My Sleep Profile →'}
                    </button>
                    <span className="os-wedge-meta mono">
                      Instant Sleep Brief · Non-diagnostic
                    </span>
                  </div>
                </aside>
              </div>
            </div>
          </div>
        </section>

        {/* PRESS RECOGNITION STRIP */}
        <section className="os-press-band" aria-label="Press recognition">
          <div className="os-container">
            <p className="os-press-label">FEATURED IN</p>
            <div className="os-press-grid">
              {PRESS_LOGOS.map((item) => (
                <span
                  key={item.name}
                  className={`os-press-wordmark os-press-${item.style}`}
                >
                  {item.name}
                </span>
              ))}
            </div>
          </div>
        </section>

        {/* PRIMARY CONVERSION WEDGE — $25 SLEEP DISRUPTION TEST */}
        <section id="sleep-test" className="os-section os-section-mist">
          <div className="os-container">
            <div className="os-test-spotlight">
              <div className="os-test-spotlight-copy">
                <p className="os-eyebrow">
                  START WITH ONE NIGHT · $25 AT-HOME THERMAL KIT
                </p>
                <h2 className="os-serif-lg">
                  Find your ideal sleep temperature first,{' '}
                  <span className="os-italic">then decide.</span>
                </h2>
                <p className="os-section-sub">
                  Healthy deep sleep rides a ~1°C core temperature drop. Before
                  committing to a $2,495 Sleep System, wear our wire-free
                  underarm adhesive patch for one normal night to see whether
                  thermal rebounds are actually breaking your sleep architecture.
                </p>

                <div className="os-test-perks">
                  <span>✓ 1-night wire-free underarm patch</span>
                  <span>✓ Next-morning Temperature Sleep Report</span>
                  <span>✓ 30-min 1:1 Orient Sleep Advisor call</span>
                  <span>✓ No subscription · Nothing to mail back</span>
                </div>
              </div>

              <div className="os-kit-card">
                <div className="os-kit-visual" aria-hidden="true">
                  <svg viewBox="0 0 320 148" className="os-kit-svg">
                    <defs>
                      <linearGradient id="osPatchBg" x1="0%" y1="0%" x2="100%" y2="100%">
                        <stop offset="0%" stopColor="#141d29" />
                        <stop offset="100%" stopColor="#0d1117" />
                      </linearGradient>
                      <linearGradient id="osPatchGlow" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#4a8bc7" />
                        <stop offset="100%" stopColor="#d47e52" />
                      </linearGradient>
                    </defs>
                    <rect x="0" y="0" width="320" height="148" rx="14" fill="url(#osPatchBg)" />
                    {/* Subtle contour rings */}
                    <circle cx="116" cy="74" r="54" fill="none" stroke="rgba(74,139,199,0.16)" strokeWidth="1" />
                    <circle cx="116" cy="74" r="38" fill="none" stroke="rgba(74,139,199,0.24)" strokeWidth="1" strokeDasharray="3 3" />
                    {/* Breathable oval adhesive patch */}
                    <rect x="70" y="48" width="92" height="52" rx="26" fill="#f2efe9" stroke="#d5cfc3" strokeWidth="1.5" />
                    <rect x="86" y="59" width="60" height="30" rx="15" fill="#e6e1d6" stroke="#c8c0b0" strokeWidth="1" />
                    <circle cx="116" cy="74" r="7" fill="url(#osPatchGlow)" />
                    <circle cx="116" cy="74" r="2.5" fill="#ffffff" />
                    {/* Sensor readout pill */}
                    <rect x="184" y="34" width="116" height="80" rx="10" fill="rgba(255,255,255,0.06)" stroke="rgba(255,255,255,0.12)" />
                    <text x="196" y="54" fill="#9aa3b2" fontSize="8.5" fontFamily="JetBrains Mono, monospace">CORE-PROXY PATCH</text>
                    <text x="196" y="75" fill="#f2efe9" fontSize="16" fontFamily="JetBrains Mono, monospace" fontWeight="600">0.05°C</text>
                    <text x="196" y="90" fill="#8cbce8" fontSize="8.5" fontFamily="Inter, sans-serif">Continuous sampling</text>
                    <text x="196" y="103" fill="#e6a17b" fontSize="8.5" fontFamily="Inter, sans-serif">Wire-free · NFC scan</text>
                  </svg>
                </div>

                <div className="os-kit-card-body">
                  <div className="os-kit-price-row">
                    <div>
                      <span className="os-kit-title">Orient Sleep Disruption Test</span>
                      <span className="os-kit-sub">
                        One-time payment · HSA/FSA eligible
                      </span>
                    </div>
                    <div className="os-kit-price">
                      <span className="os-kit-strike mono">$100</span>
                      <span className="os-kit-sale mono">$25</span>
                    </div>
                  </div>
                  <p className="os-kit-credit-note">
                    Complete the 45-second Night Audit to unlock a private
                    single-use credit toward your $25 kit.
                  </p>
                  <button
                    type="button"
                    className="os-btn-primary"
                    onClick={handleStartAudit}
                    disabled={starting}
                  >
                    {starting
                      ? 'Starting Night Audit…'
                      : 'Take the Night Audit & Unlock Credit →'}
                  </button>
                </div>
              </div>
            </div>

            <div className="os-steps-grid os-steps-grid-spaced">
              {TEST_STEPS.map((step) => (
                <article key={step.num} className="os-step-card">
                  <span className="os-step-num">{step.num}</span>
                  <h3 className="os-step-title">{step.title}</h3>
                  <p className="os-step-desc">{step.description}</p>
                </article>
              ))}
            </div>

            {/* Why Oura / Whoop / Apple Watch can't measure this */}
            <div className="os-mini-compare">
              <div className="os-mini-compare-head">
                <p className="os-eyebrow">
                  CORE-PROXY PHYSICS · WHY RINGS &amp; WATCHES MISS THIS
                </p>
                <h3 className="os-serif-md">
                  Why Oura, Whoop &amp; Apple Watch can’t measure your 3 AM
                  thermal curve.
                </h3>
                <p className="os-section-sub">
                  Rings and wrist wearables sample peripheral finger or wrist
                  skin temperature—which swings every time your hand slips
                  outside the covers—forcing them to collapse the night into a
                  single nightly average. Orient’s wire-free underarm adhesive
                  patch stays sealed against your torso to chart a continuous
                  minute-by-minute overnight curve.
                </p>
              </div>

              <div className="os-table-scroll">
                <table className="os-compare-table os-compare-table-compact">
                  <thead>
                    <tr>
                      <th scope="col">Comparison</th>
                      <th scope="col" className="is-orient">
                        Orient Underarm Patch ($25)
                      </th>
                      <th scope="col">Oura / Whoop / Apple Watch</th>
                    </tr>
                  </thead>
                  <tbody>
                    {PATCH_VS_WEARABLES.map((row) => (
                      <tr key={row.metric}>
                        <th scope="row">{row.metric}</th>
                        <td className="is-orient">
                          <strong>{row.orient}</strong>
                        </td>
                        <td>{row.wearable}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>

        {/* HOW THE ORIENT SLEEP SYSTEM WORKS — INTERACTIVE DUAL-ZONE HARDWARE */}
        <section id="system" className="os-section">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">
                HOW THE ORIENT SLEEP SYSTEM WORKS · $2,495
              </p>
              <h2 className="os-serif-lg">
                Cooler for deep sleep. Warmer before you wake.
              </h2>
              <p className="os-section-sub">
                Your body cools down to fall asleep and warms up to wake. Orient
                circulates temperature-controlled water (50°F to 113°F) through
                a thin mattress cover—independently for each sleeper, silently,
                offline, and with zero required subscription.
              </p>
            </div>

            <div className="os-system-playground">
              {/* Left: Architectural Bed + Oak Control Tower Interactive Visual */}
              <div className="os-hardware-panel">
                <div className="os-hardware-header">
                  <span className="os-eyebrow">
                    INTERACTIVE DUAL-ZONE PREVIEW · 50°F – 113°F
                  </span>
                  <span className="os-pill-neutral">Silent · Works Offline</span>
                </div>

                <div className="os-hardware-stage">
                  <svg
                    viewBox="0 0 460 226"
                    className="os-hardware-svg"
                    role="img"
                    aria-label={`Orient Sleep System with Your Side at ${leftTemp} degrees and Partner Side at ${rightTemp} degrees`}
                  >
                    {/* Subtle room floor horizon */}
                    <line
                      x1="18"
                      y1="202"
                      x2="442"
                      y2="202"
                      stroke="#dedad0"
                      strokeWidth="1.2"
                    />

                    {/* Oak-Topped Ribbed Cylindrical Control Tower (24" x 9") */}
                    <g>
                      {/* Shadow */}
                      <ellipse cx="64" cy="202" rx="34" ry="6" fill="rgba(20,23,28,0.09)" />
                      {/* Ribbed cylindrical tower body */}
                      <rect
                        x="36"
                        y="76"
                        width="56"
                        height="124"
                        rx="10"
                        fill="#ece8df"
                        stroke="#cfc9bc"
                        strokeWidth="1.3"
                      />
                      {/* Architectural vertical flutes */}
                      {[44, 52, 60, 68, 76, 84].map((x) => (
                        <line
                          key={x}
                          x1={x}
                          y1="84"
                          x2={x}
                          y2="194"
                          stroke="#dcd6ca"
                          strokeWidth="1.2"
                        />
                      ))}
                      {/* Light Natural Oak Lid */}
                      <rect
                        x="34"
                        y="67"
                        width="60"
                        height="12"
                        rx="5"
                        fill="#d5bc96"
                        stroke="#b89d74"
                        strokeWidth="1.1"
                      />
                      {/* Quiet status LED */}
                      <circle cx="64" cy="100" r="2.8" fill={leftTone.color} />
                      {/* Braided thermal water tube into mattress */}
                      <path
                        d="M 92 178 C 110 178, 114 156, 134 156"
                        fill="none"
                        stroke="#a8a296"
                        strokeWidth="4"
                        strokeLinecap="round"
                      />
                      <text
                        x="64"
                        y="218"
                        textAnchor="middle"
                        fill="#6d7480"
                        fontSize="9.5"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        TOWER · 24"×9"
                      </text>
                    </g>

                    {/* Minimalist Bed Frame & Dual-Zone Smart Cover */}
                    <g>
                      {/* Headboard */}
                      <rect
                        x="132"
                        y="36"
                        width="296"
                        height="58"
                        rx="10"
                        fill="#e6e1d7"
                        stroke="#d1cbc0"
                        strokeWidth="1.2"
                      />
                      {/* Pillows */}
                      <rect
                        x="152"
                        y="56"
                        width="116"
                        height="34"
                        rx="12"
                        fill="#ffffff"
                        stroke="#dcd7cd"
                        strokeWidth="1.2"
                      />
                      <rect
                        x="292"
                        y="56"
                        width="116"
                        height="34"
                        rx="12"
                        fill="#ffffff"
                        stroke="#dcd7cd"
                        strokeWidth="1.2"
                      />
                      {/* Mattress base */}
                      <rect
                        x="132"
                        y="90"
                        width="296"
                        height="98"
                        rx="14"
                        fill="#ffffff"
                        stroke="#cfc9bc"
                        strokeWidth="1.4"
                      />
                      {/* Left Zone Active Thermal Cover */}
                      <rect
                        x="136"
                        y="94"
                        width="142"
                        height="76"
                        rx="10"
                        fill={leftTone.tint}
                        stroke={leftTone.color}
                        strokeOpacity="0.45"
                        strokeWidth="1.2"
                      />
                      {/* Right Zone Active Thermal Cover */}
                      <rect
                        x="282"
                        y="94"
                        width="142"
                        height="76"
                        rx="10"
                        fill={rightTone.tint}
                        stroke={rightTone.color}
                        strokeOpacity="0.45"
                        strokeWidth="1.2"
                      />
                      {/* Subtle micro-tubing lines */}
                      {[110, 126, 142, 156].map((y) => (
                        <g key={y}>
                          <line
                            x1="150"
                            y1={y}
                            x2="264"
                            y2={y}
                            stroke={leftTone.color}
                            strokeOpacity="0.22"
                            strokeWidth="1.5"
                            strokeDasharray="4 4"
                          />
                          <line
                            x1="296"
                            y1={y}
                            x2="410"
                            y2={y}
                            stroke={rightTone.color}
                            strokeOpacity="0.22"
                            strokeWidth="1.5"
                            strokeDasharray="4 4"
                          />
                        </g>
                      ))}
                      {/* Live Zone Readouts inside mattress */}
                      <text
                        x="207"
                        y="128"
                        textAnchor="middle"
                        fill="#14171c"
                        fontSize="24"
                        fontFamily="JetBrains Mono, monospace"
                        fontWeight="600"
                      >
                        {leftTemp}°F
                      </text>
                      <text
                        x="207"
                        y="148"
                        textAnchor="middle"
                        fill="#3f4754"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        YOU · {leftTone.label.toUpperCase()}
                      </text>

                      <text
                        x="353"
                        y="128"
                        textAnchor="middle"
                        fill="#14171c"
                        fontSize="24"
                        fontFamily="JetBrains Mono, monospace"
                        fontWeight="600"
                      >
                        {rightTemp}°F
                      </text>
                      <text
                        x="353"
                        y="148"
                        textAnchor="middle"
                        fill="#3f4754"
                        fontSize="10"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        PARTNER · {rightTone.label.toUpperCase()}
                      </text>

                      {/* Bed legs */}
                      <rect x="148" y="188" width="12" height="14" rx="3" fill="#c2b7a5" />
                      <rect x="400" y="188" width="12" height="14" rx="3" fill="#c2b7a5" />
                      <text
                        x="280"
                        y="218"
                        textAnchor="middle"
                        fill="#6d7480"
                        fontSize="9.5"
                        fontFamily="JetBrains Mono, monospace"
                      >
                        SMART COVER · FITS 10"–18" MATTRESSES · FULL / QUEEN / KING / CAL KING
                      </text>
                    </g>
                  </svg>
                </div>

                {/* Live Temperature Steppers */}
                <div className="os-zone-controls">
                  <div className="os-zone-ctrl-card">
                    <span className="os-zone-ctrl-label">Your side</span>
                    <div className="os-zone-stepper">
                      <button
                        type="button"
                        aria-label="Decrease your side temperature"
                        onClick={() => adjustTemp('left', -2)}
                      >
                        −
                      </button>
                      <span className="mono tabular">{leftTemp}°F</span>
                      <button
                        type="button"
                        aria-label="Increase your side temperature"
                        onClick={() => adjustTemp('left', 2)}
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="os-zone-ctrl-card">
                    <span className="os-zone-ctrl-label">Partner side</span>
                    <div className="os-zone-stepper">
                      <button
                        type="button"
                        aria-label="Decrease partner side temperature"
                        onClick={() => adjustTemp('right', -2)}
                      >
                        −
                      </button>
                      <span className="mono tabular">{rightTemp}°F</span>
                      <button
                        type="button"
                        aria-label="Increase partner side temperature"
                        onClick={() => adjustTemp('right', 2)}
                      >
                        +
                      </button>
                    </div>
                  </div>
                </div>

                <div className="os-preset-row" role="group" aria-label="Temperature presets">
                  {ZONE_PRESETS.map((preset) => {
                    const isActive =
                      leftTemp === preset.left && rightTemp === preset.right;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={isActive}
                        className={`os-trace-pill ${isActive ? 'is-active' : ''}`}
                        onClick={() => {
                          setLeftTemp(preset.left);
                          setRightTemp(preset.right);
                        }}
                      >
                        <span>{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Right: Overnight Circadian Temperature Schedule */}
              <div className="os-schedule-panel">
                <p className="os-eyebrow">AUTOPILOT THERMAL SCHEDULE</p>
                <h3 className="os-serif-md">
                  Temperature shifts automatically through every sleep stage.
                </h3>
                <div className="os-schedule-list">
                  {NIGHT_SCHEDULE.map((slot, idx) => {
                    const active = idx === activePhaseIdx;
                    return (
                      <button
                        key={slot.time}
                        type="button"
                        aria-pressed={active}
                        className={`os-schedule-item ${active ? 'is-active' : ''}`}
                        onClick={() => setActivePhaseIdx(idx)}
                      >
                        <div className="os-schedule-meta mono">
                          <span>{slot.time}</span>
                          <span className="os-schedule-temp">{slot.temp}</span>
                        </div>
                        <div className="os-schedule-copy">
                          <strong>{slot.phase}</strong>
                          <span>{slot.detail}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
                <div className="os-system-spec-foot">
                  <span className="mono">$2,495 Queen</span>
                  <span aria-hidden="true">·</span>
                  <span>15-min setup</span>
                  <span aria-hidden="true">·</span>
                  <span>No subscription</span>
                </div>
              </div>
            </div>

            {/* 3-Column Hardware Architecture Pillars */}
            <div className="os-steps-grid os-steps-grid-spaced">
              {SYSTEM_PILLARS.map((pillar) => (
                <article key={pillar.title} className="os-step-card">
                  <span className="os-step-num">{pillar.tag}</span>
                  <h3 className="os-step-title">{pillar.title}</h3>
                  <p className="os-step-desc">{pillar.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* BUILT FOR THE WAY YOU ACTUALLY SLEEP (6 Categories from Orion) */}
        <section className="os-section os-section-surface">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">BUILT FOR THE WAY YOU ACTUALLY SLEEP</p>
              <h2 className="os-serif-lg">
                Designed around real bedroom disruptions.
              </h2>
              <p className="os-section-sub">
                Whether you kick off the covers at 2 AM, share a bed with an
                opposite sleeper, or want deeper recovery after training—your
                side adapts independently.
              </p>
            </div>

            <div className="os-sleeper-grid">
              {SLEEPER_PROFILES.map((item) => (
                <article key={item.title} className="os-persona-card">
                  <div className="os-persona-head">
                    <span className="os-persona-tag">{item.tag}</span>
                    <span className="os-persona-cat">{item.title}</span>
                  </div>
                  <h3 className="os-persona-title">{item.headline}</h3>
                  <p className="os-persona-body">{item.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* CLINICAL SCIENCE, OUTCOMES & VERIFIED REVIEWS */}
        <section id="science" className="os-section">
          <div className="os-container">
            {/* Internal Study Outcomes Band (Obsidian with With/Without Toggle) */}
            <div className="os-outcomes-band">
              <div className="os-outcomes-top">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <p className="os-eyebrow os-eyebrow-dark">
                    CLINICAL THERMAL OUTCOMES
                  </p>
                  <h2 className="os-serif-lg" style={{ color: 'var(--ink-on-dark)' }}>
                    What changes when you sleep on Orient.
                  </h2>
                </div>

                <div
                  className="os-segmented-dark"
                  role="group"
                  aria-label="Compare sleep outcomes with or without Orient"
                >
                  <button
                    type="button"
                    aria-pressed={studyMode === 'with'}
                    className={studyMode === 'with' ? 'is-active' : ''}
                    onClick={() => setStudyMode('with')}
                  >
                    With Orient
                  </button>
                  <button
                    type="button"
                    aria-pressed={studyMode === 'without'}
                    className={studyMode === 'without' ? 'is-active' : ''}
                    onClick={() => setStudyMode('without')}
                  >
                    Without Orient
                  </button>
                </div>
              </div>

              <div className="os-outcomes-grid">
                {studyStats.map((stat) => (
                  <div key={stat.label} className="os-outcome-card">
                    <span className="os-outcome-value tabular">{stat.value}</span>
                    <span className="os-outcome-label">{stat.label}</span>
                  </div>
                ))}
              </div>

              <p className="os-outcomes-footnote">
                *Based on internal active-thermoregulation study benchmarks
                among the lowest-performing sleepers. Educational sleep-environment
                data; non-diagnostic.
              </p>
            </div>

            {/* Sleep Researchers Agree */}
            <div className="os-science-voices">
              <div className="os-section-head">
                <p className="os-eyebrow">GUIDED BY SLEEP SCIENCE</p>
                <h2 className="os-serif-lg">
                  Sleep researchers agree: temperature is the part of sleep you
                  can control.
                </h2>
              </div>

              <div className="os-quotes-grid">
                {CLINICAL_QUOTES.map((q) => (
                  <figure key={q.name} className="os-quote-card">
                    <span className="os-quote-role">{q.role}</span>
                    <blockquote className="os-quote-text">“{q.quote}”</blockquote>
                    <figcaption className="os-quote-author">{q.name}</figcaption>
                  </figure>
                ))}
              </div>
            </div>

            {/* Verified 4.8★ Sleep Disruption Test Reviews */}
            <div className="os-reviews-block">
              <div className="os-reviews-head">
                <div>
                  <p className="os-eyebrow">REAL RESULTS FROM REAL SLEEPERS</p>
                  <h3 className="os-serif-md" style={{ marginTop: 8 }}>
                    4.8 ★ rating across 250+ Sleep Disruption Tests.
                  </h3>
                </div>
                <button
                  type="button"
                  className="os-btn-secondary"
                  onClick={handleStartAudit}
                  disabled={starting}
                >
                  Start My 45-Second Audit →
                </button>
              </div>

              <div className="os-reviews-grid">
                {VERIFIED_REVIEWS.map((rev) => (
                  <article key={rev.name} className="os-review-card">
                    <div className="os-review-top">
                      <span className="os-review-avatar" aria-hidden="true">
                        {rev.initials}
                      </span>
                      <div>
                        <strong className="os-review-name">{rev.name}</strong>
                        <span className="os-review-stars" aria-label="5 out of 5 stars">
                          ★★★★★ · Verified Sleep Test
                        </span>
                      </div>
                    </div>
                    <h4 className="os-review-title">{rev.title}</h4>
                    <p className="os-review-body">“{rev.quote}”</p>
                  </article>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* ORIENT SIDE-BY-SIDE COMPARISON */}
        <section id="compare" className="os-section os-section-surface">
          <div className="os-container">
            <div className="os-section-head">
              <p className="os-eyebrow">WHY ORIENT</p>
              <h2 className="os-serif-lg">
                Orient side by side with other cooling systems.
              </h2>
              <p className="os-section-sub">
                Wider active water range, whisper-quiet architectural design,
                offline reliability, zero mandatory subscription—and a $25
                one-night test so you can verify your temperature profile first.
              </p>
            </div>

            <div className="os-table-scroll">
              <table className="os-compare-table">
                <thead>
                  <tr>
                    <th scope="col">Feature</th>
                    <th scope="col" className="is-orient">
                      Orient Sleep
                    </th>
                    <th scope="col">Eight Sleep Pod 6</th>
                    <th scope="col">Chilipad 2.0</th>
                    <th scope="col">BedJet 3</th>
                  </tr>
                </thead>
                <tbody>
                  {COMPARISON_ROWS.map((row) => (
                    <tr key={row.label}>
                      <th scope="row">{row.label}</th>
                      <td className="is-orient">
                        <strong>{row.orient}</strong>
                        <span className="os-td-sub">{row.orientSub}</span>
                      </td>
                      <td>
                        <span>{row.eight}</span>
                        <span className="os-td-sub">{row.eightSub}</span>
                      </td>
                      <td>
                        <span>{row.chili}</span>
                        <span className="os-td-sub">{row.chiliSub}</span>
                      </td>
                      <td>
                        <span>{row.bedjet}</span>
                        <span className="os-td-sub">{row.bedjetSub}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* BEFORE YOU DECIDE — FAQ ACCORDION */}
        <section id="faq" className="os-section">
          <div className="os-container">
            <div className="os-faq-layout">
              <div className="os-faq-intro">
                <p className="os-eyebrow">BEFORE YOU DECIDE</p>
                <h2 className="os-serif-lg">Common questions.</h2>
                <p className="os-section-sub">
                  Straight answers on how the Orient Sleep System and the $25
                  one-night patch test work.
                </p>
              </div>

              <div className="os-faq-list">
                {FAQS.map((item, idx) => (
                  <details
                    key={item.q}
                    className="os-faq-item"
                    open={idx === 0 || idx === 2}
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

        {/* FINAL CONVERSION BAND */}
        <section className="os-section">
          <div className="os-container">
            <div className="os-cta-band">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <p className="os-eyebrow os-eyebrow-dark">
                  45-SECOND ADAPTIVE NIGHT AUDIT
                </p>
                <h2
                  className="os-serif-lg"
                  style={{ color: 'var(--ink-on-dark)' }}
                >
                  See what your 3 AM pattern points to tonight.
                </h2>
                <p>
                  Answer seven adaptive taps tailored to your primary
                  disruption. Get an instant Sleep Brief and unlock a personal
                  credit toward the $25 Orient Sleep Disruption Test.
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
          <div className="os-footer-top">
            <div className="os-footer-brand">
              <div className="os-brand-mark">
                <span className="os-brand-dot" aria-hidden="true" />
                <span className="os-store-wordmark">Orient Sleep</span>
              </div>
              <p className="os-footer-tagline">
                Dual-zone active bed cooling &amp; heating (50°F–113°F) and
                one-night core-proxy thermal sleep testing.
              </p>
            </div>

            <nav className="os-footer-links" aria-label="Footer navigation">
              <a href="#sleep-test">Sleep Test ($25)</a>
              <a href="#system">Sleep System ($2,495)</a>
              <a href="#science">Clinical Science</a>
              <a href="#compare">Compare</a>
              <a href="#faq">FAQ</a>
              <Link to="/team">Team Insights →</Link>
            </nav>
          </div>

          <div className="os-footer-inner os-footer-bottom">
            <span>
              © 2026 Orient Sleep · Overnight Thermal Sleep Test &amp; Active
              Sleep System
            </span>
            <span>Wellness &amp; sleep-environment insight · Non-diagnostic</span>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default LandingPage;
