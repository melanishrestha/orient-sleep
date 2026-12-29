import { useId, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import '../styles/desktop-preview.css';

export interface OrientDesktopPreviewProps {
  onStartQuiz: () => void;
  starting: boolean;
}

type DesktopViewId = 'trace' | 'brief' | 'advisor' | 'wearables';
type PatternId = 'spike_314' | 'heat_trap' | 'slow_drop' | 'shallow_trough';

interface RawPoint {
  hour: number; // Hours after 10:00 PM (0 = 10 PM, 8 = 6 AM)
  deltaC: number; // Core-proxy delta in °C from bedtime baseline
}

interface CurvePoint {
  x: number;
  y: number;
}

interface SplineData {
  points: readonly CurvePoint[];
  tangents: readonly number[];
  strokePath: string;
  areaPath: string;
}

interface PatternSpec {
  id: PatternId;
  tabLabel: string;
  traceSubtitle: string;
  peakValue: string;
  peakSub: string;
  coolZoneValue: string;
  coolZoneSub: string;
  wakeSpikesValue: string;
  wakeSpikesSub: string;
  points: readonly RawPoint[];
  markerIndex: number;
  windowStartHour: number;
  windowEndHour: number;
  pillText: string;
  whatHappened: string;
  whatToDoNext: string;
  briefHeadline: string;
  briefBreakdown: string;
  briefTonightCheck: string;
  briefAdvisorQuestion: string;
}

const VIEWBOX_W = 760;
const VIEWBOX_H = 224;
const PLOT_LEFT = 54;
const PLOT_RIGHT = 736;
const PLOT_WIDTH = PLOT_RIGHT - PLOT_LEFT;
const PLOT_BOTTOM = 188;
const ZERO_Y = 78; // 0.0°C bedtime baseline
const PX_PER_DEG = 88; // 0.5°C = 44px

const Y_TICKS: ReadonlyArray<{ deg: number; label: string }> = [
  { deg: 0.5, label: '+0.5°' },
  { deg: 0.0, label: '0.0°' },
  { deg: -0.5, label: '-0.5°' },
  { deg: -1.0, label: '-1.0°' },
];

const HOUR_TICKS: ReadonlyArray<{ hour: number; label: string }> = [
  { hour: 0, label: '10 PM' },
  { hour: 1, label: '11 PM' },
  { hour: 2, label: '12 AM' },
  { hour: 3, label: '1 AM' },
  { hour: 4, label: '2 AM' },
  { hour: 5, label: '3 AM' },
  { hour: 6, label: '4 AM' },
  { hour: 7, label: '5 AM' },
  { hour: 8, label: '6 AM' },
];

const IDEAL_RAW_POINTS: readonly RawPoint[] = [
  { hour: 0.0, deltaC: 0.0 },
  { hour: 0.85, deltaC: -0.32 },
  { hour: 1.85, deltaC: -0.8 },
  { hour: 3.0, deltaC: -0.98 },
  { hour: 4.5, deltaC: -1.02 },
  { hour: 5.8, deltaC: -0.92 },
  { hour: 6.95, deltaC: -0.58 },
  { hour: 8.0, deltaC: -0.1 },
];

const PATTERN_ORDER: readonly PatternId[] = [
  'spike_314',
  'heat_trap',
  'slow_drop',
  'shallow_trough',
];

const PATTERNS: Record<PatternId, PatternSpec> = {
  spike_314: {
    id: 'spike_314',
    tabLabel: '3:14 AM Spike',
    traceSubtitle: 'Underarm core-proxy curve · 1-min resolution',
    peakValue: '+0.6°C',
    peakSub: '@ 3:14 AM · REM rebound',
    coolZoneValue: '4h 12m',
    coolZoneSub: 'Target: 5h+ cool trough',
    wakeSpikesValue: '2',
    wakeSpikesSub: '2:55 – 3:35 AM window',
    points: [
      { hour: 0.0, deltaC: 0.0 },
      { hour: 0.9, deltaC: -0.36 },
      { hour: 1.9, deltaC: -0.82 },
      { hour: 3.0, deltaC: -0.96 },
      { hour: 3.9, deltaC: -0.9 },
      { hour: 4.65, deltaC: -0.52 },
      { hour: 5.23, deltaC: -0.32 },
      { hour: 5.95, deltaC: -0.74 },
      { hour: 6.6, deltaC: -0.78 },
      { hour: 7.3, deltaC: -0.46 },
      { hour: 8.0, deltaC: -0.1 },
    ],
    markerIndex: 6,
    windowStartHour: 4.45,
    windowEndHour: 5.9,
    pillText: '3:14 AM · +0.6°C',
    whatHappened:
      'Cooled normally past midnight, then jumped +0.6°C at 3:14 AM during REM.',
    whatToDoNext:
      'Wear the $25 patch one night to prove bed heat sparked that wake-up.',
    briefHeadline: 'Your 3 AM wake-ups match a mid-REM heat rebound.',
    briefBreakdown:
      'REM slows cooling; trapped cover heat jumps +0.6°C around 3 AM and wakes you.',
    briefTonightCheck:
      'Cool your bedroom 2°F tonight and note if your 3:14 AM wake-up shifts.',
    briefAdvisorQuestion:
      'Did heat rise before my 3:14 AM wake-up, or did something else wake me?',
  },
  heat_trap: {
    id: 'heat_trap',
    tabLabel: 'Heat Trap',
    traceSubtitle: 'Underarm core-proxy curve · microclimate buildup',
    peakValue: '+0.8°C',
    peakSub: '@ 1:48 AM · cover buildup',
    coolZoneValue: '2h 40m',
    coolZoneSub: 'Cut short after midnight',
    wakeSpikesValue: '3',
    wakeSpikesSub: '1:20 – 4:10 AM window',
    points: [
      { hour: 0.0, deltaC: 0.02 },
      { hour: 0.95, deltaC: -0.38 },
      { hour: 1.95, deltaC: -0.72 },
      { hour: 2.8, deltaC: -0.66 },
      { hour: 3.8, deltaC: 0.08 },
      { hour: 4.65, deltaC: -0.48 },
      { hour: 5.4, deltaC: -0.56 },
      { hour: 6.15, deltaC: -0.26 },
      { hour: 7.0, deltaC: -0.48 },
      { hour: 8.0, deltaC: -0.06 },
    ],
    markerIndex: 4,
    windowStartHour: 3.1,
    windowEndHour: 4.55,
    pillText: '1:48 AM · +0.8°C',
    whatHappened:
      'Body heat pooled under your covers, spiking bed temp +0.8°C by 1:48 AM.',
    whatToDoNext:
      'Log one night on the $25 patch, then pick the fix with your Advisor.',
    briefHeadline: 'Trapped bed heat pulls you out of deep sleep before 2 AM.',
    briefBreakdown:
      'You fall asleep cool, then trapped cover heat spikes +0.8°C before 2 AM.',
    briefTonightCheck:
      'Use a lighter top layer tonight and see if you sleep past 2:30 AM.',
    briefAdvisorQuestion:
      'Is trapped bedding heat causing my 1:48 AM spike, or room drift?',
  },
  slow_drop: {
    id: 'slow_drop',
    tabLabel: 'Slow Drop',
    traceSubtitle: 'Underarm core-proxy curve · delayed cooling onset',
    peakValue: '+65m lag',
    peakSub: '@ 11:45 PM · slow cool-down',
    coolZoneValue: '3h 35m',
    coolZoneSub: 'Cool zone starts 1:15 AM',
    wakeSpikesValue: '1',
    wakeSpikesSub: 'Delayed sleep onset',
    points: [
      { hour: 0.0, deltaC: 0.08 },
      { hour: 0.85, deltaC: 0.1 },
      { hour: 1.75, deltaC: 0.04 },
      { hour: 2.55, deltaC: -0.4 },
      { hour: 3.35, deltaC: -0.84 },
      { hour: 4.45, deltaC: -0.96 },
      { hour: 5.55, deltaC: -0.9 },
      { hour: 6.7, deltaC: -0.62 },
      { hour: 8.0, deltaC: -0.14 },
    ],
    markerIndex: 2,
    windowStartHour: 0.5,
    windowEndHour: 2.35,
    pillText: '11:45 PM · +65m lag',
    whatHappened:
      'Core temp stayed warm past 11:45 PM, delaying your -1.0°C deep-sleep drop.',
    whatToDoNext:
      'Confirm late cooling lag with the $25 patch, then tune wind-down on your call.',
    briefHeadline: 'Your core takes an extra hour to reach deep-sleep cooling.',
    briefBreakdown:
      'Deep sleep needs a -1°C drop; staying warm past 11:45 PM delays restorative sleep.',
    briefTonightCheck:
      'Shower warm 75 minutes before bed so core temp drops faster at lights out.',
    briefAdvisorQuestion:
      'How fast did I cool after lights out, and what closes that 65-minute lag?',
  },
  shallow_trough: {
    id: 'shallow_trough',
    tabLabel: 'Shallow Trough',
    traceSubtitle: 'Underarm core-proxy curve · flat recovery profile',
    peakValue: '-0.4°C min',
    peakSub: '@ 3:10 AM · shallow band',
    coolZoneValue: '0h 50m',
    coolZoneSub: 'Never reached -1.0°C',
    wakeSpikesValue: '4',
    wakeSpikesSub: 'Silent micro-arousals',
    points: [
      { hour: 0.0, deltaC: -0.04 },
      { hour: 1.0, deltaC: -0.26 },
      { hour: 2.0, deltaC: -0.42 },
      { hour: 2.9, deltaC: -0.34 },
      { hour: 3.7, deltaC: -0.44 },
      { hour: 4.45, deltaC: -0.3 },
      { hour: 5.17, deltaC: -0.24 },
      { hour: 6.0, deltaC: -0.4 },
      { hour: 6.95, deltaC: -0.34 },
      { hour: 8.0, deltaC: -0.16 },
    ],
    markerIndex: 6,
    windowStartHour: 4.15,
    windowEndHour: 5.95,
    pillText: '3:10 AM · -0.4°C',
    whatHappened:
      'Never reached a -1.0°C cool trough; small heat ripples kept sleep shallow.',
    whatToDoNext:
      'One night with the $25 patch shows if flat cooling causes your morning fatigue.',
    briefHeadline: 'You slept 8 hours without dropping into the cool zone.',
    briefBreakdown:
      'Your curve hovered at -0.4°C with 3 AM bumps, never reaching a cool trough.',
    briefTonightCheck:
      'Keep the room cool and ditch heavy covers so core temp drops past midnight.',
    briefAdvisorQuestion:
      'Is room heat flattening my curve, or should I rule out non-thermal fatigue?',
  },
};

const ADVISOR_STEPS = [
  {
    num: '01',
    time: '0–10 min',
    title: 'Read your curve',
    description:
      'Match your 10 PM–6 AM curve to the exact minutes you woke up.',
  },
  {
    num: '02',
    time: '10–20 min',
    title: 'Heat, room, or stress',
    description:
      'Separate trapped bed heat from room drift, evening habits, or non-thermal wake-ups.',
  },
  {
    num: '03',
    time: '20–30 min',
    title: 'Exact next step',
    description:
      'Leave with what to change first, and what not to buy. $25 once.',
  },
] as const;

const WEARABLE_ROWS = [
  {
    measure: 'Sensor placement',
    orient: 'Underarm patch inside your bed microclimate',
    wearable: 'Finger or wrist exposed to room air',
  },
  {
    measure: 'Blanket movement',
    orient: 'Stays accurate all night under covers',
    wearable: 'Drops whenever a hand slips outside covers',
  },
  {
    measure: 'Overnight detail',
    orient: 'Minute-by-minute curve across 2–4 AM spikes',
    wearable: 'Single nightly average temperature delta',
  },
  {
    measure: 'Cost & review',
    orient: '$25 once (less quiz credit) + 30-min Advisor call',
    wearable: '$300–$450 hardware · app score only',
  },
] as const;

function hourToX(hour: number): number {
  return PLOT_LEFT + (hour / 8) * PLOT_WIDTH;
}

function xToHour(x: number): number {
  return Math.max(0, Math.min(8, ((x - PLOT_LEFT) / PLOT_WIDTH) * 8));
}

function tempToY(deltaC: number): number {
  return ZERO_Y - deltaC * PX_PER_DEG;
}

function yToTemp(y: number): number {
  return (ZERO_Y - y) / PX_PER_DEG;
}

function formatClockFromHour(hourOffset: number): string {
  const totalMinutes = Math.round(hourOffset * 60);
  const clockMinutes = (22 * 60 + totalMinutes) % (24 * 60);
  const h24 = Math.floor(clockMinutes / 60);
  const mins = clockMinutes % 60;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const mm = String(mins).padStart(2, '0');
  return `${h12}:${mm} ${suffix}`;
}

function formatSignedTemp(deltaC: number): string {
  const rounded = Math.round(deltaC * 10) / 10;
  if (Math.abs(rounded) < 0.05) {
    return '0.0°C';
  }
  const sign = rounded > 0 ? '+' : '';
  return `${sign}${rounded.toFixed(1)}°C`;
}

/**
 * Fritsch-Carlson monotone cubic Hermite spline.
 * Prevents overshoot at spike peaks and ensures exact alignment between
 * the rendered SVG cubic Bezier path and interactive hover evaluation.
 */
function buildSpline(rawPoints: readonly RawPoint[]): SplineData {
  const points: CurvePoint[] = rawPoints.map((pt) => ({
    x: hourToX(pt.hour),
    y: tempToY(pt.deltaC),
  }));

  const n = points.length;
  if (n === 0) {
    return { points: [], tangents: [], strokePath: '', areaPath: '' };
  }
  if (n === 1) {
    const p = points[0];
    const move = p ? `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}` : '';
    return { points, tangents: [0], strokePath: move, areaPath: '' };
  }

  const deltas: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    if (p0 && p1 && p1.x !== p0.x) {
      deltas.push((p1.y - p0.y) / (p1.x - p0.x));
    } else {
      deltas.push(0);
    }
  }

  const tangents: number[] = new Array<number>(n).fill(0);
  tangents[0] = deltas[0] ?? 0;
  tangents[n - 1] = deltas[n - 2] ?? 0;

  for (let i = 1; i < n - 1; i += 1) {
    const dPrev = deltas[i - 1] ?? 0;
    const dNext = deltas[i] ?? 0;
    if (dPrev * dNext <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (dPrev + dNext) / 2;
    }
  }

  for (let i = 0; i < n - 1; i += 1) {
    const d = deltas[i] ?? 0;
    if (Math.abs(d) < 1e-9) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
    } else {
      const a = (tangents[i] ?? 0) / d;
      const b = (tangents[i + 1] ?? 0) / d;
      const hypot = Math.hypot(a, b);
      if (hypot > 3) {
        const scale = 3 / hypot;
        tangents[i] = scale * a * d;
        tangents[i + 1] = scale * b * d;
      }
    }
  }

  const first = points[0];
  const last = points[n - 1];
  if (!first || !last) {
    return { points, tangents, strokePath: '', areaPath: '' };
  }

  const cmds: string[] = [`M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    if (!p0 || !p1) continue;
    const dx = p1.x - p0.x;
    const m0 = tangents[i] ?? 0;
    const m1 = tangents[i + 1] ?? 0;
    const cp1x = p0.x + dx / 3;
    const cp1y = p0.y + (m0 * dx) / 3;
    const cp2x = p1.x - dx / 3;
    const cp2y = p1.y - (m1 * dx) / 3;
    cmds.push(
      `C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`
    );
  }

  const strokePath = cmds.join(' ');
  const areaPath = `${strokePath} L ${last.x.toFixed(1)} ${PLOT_BOTTOM.toFixed(1)} L ${first.x.toFixed(1)} ${PLOT_BOTTOM.toFixed(1)} Z`;

  return { points, tangents, strokePath, areaPath };
}

function evaluateSplineY(spline: SplineData, targetX: number): number {
  const { points, tangents } = spline;
  const n = points.length;
  const first = points[0];
  const last = points[n - 1];
  if (!first || !last) return ZERO_Y;
  if (targetX <= first.x) return first.y;
  if (targetX >= last.x) return last.y;

  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    if (!p0 || !p1) continue;
    if (targetX >= p0.x && targetX <= p1.x) {
      const dx = p1.x - p0.x;
      if (dx <= 0) return p0.y;
      const t = (targetX - p0.x) / dx;
      const t2 = t * t;
      const t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      const m0 = tangents[i] ?? 0;
      const m1 = tangents[i + 1] ?? 0;
      return h00 * p0.y + h10 * dx * m0 + h01 * p1.y + h11 * dx * m1;
    }
  }

  return last.y;
}

const IDEAL_SPLINE = buildSpline(IDEAL_RAW_POINTS);

const VIEW_TITLES: Record<DesktopViewId, { title: string; badge: string }> = {
  trace: { title: 'Overnight Trace', badge: 'SAMPLE NIGHT' },
  brief: { title: 'Sleep Brief', badge: '45S QUIZ OUTPUT' },
  advisor: { title: 'Advisor Call', badge: '30-MIN 1:1' },
  wearables: { title: 'vs. Wearables', badge: 'UNDERARM PATCH' },
};

/* Crisp 14px studio icons matching Cosene desktop navigation */

function IconTrace() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M1.5 9.5h2.7l2-5 2.4 7 2-3.5h3.9"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function IconBrief() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2.75"
        y="2"
        width="10.5"
        height="12"
        rx="1.6"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M5.25 5.6h5.5M5.25 8.2h5.5M5.25 10.8h3.4"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconAdvisor() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3 8.2a5 5 0 0 1 10 0v2.6a1.4 1.4 0 0 1-1.4 1.4H11V8.6h2M3 8.6h2v3.6H4.4A1.4 1.4 0 0 1 3 10.8V8.2Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M11 12.2v.4a1.6 1.6 0 0 1-1.6 1.6H8"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconCompare() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect
        x="2"
        y="2.5"
        width="12"
        height="11"
        rx="1.5"
        stroke="currentColor"
        strokeWidth="1.4"
      />
      <path
        d="M7.5 2.5v11M2 6.2h12"
        stroke="currentColor"
        strokeWidth="1.35"
      />
    </svg>
  );
}

function PatternKpiStrip({ pattern }: { pattern: PatternSpec }) {
  return (
    <div className="cos-desk-kpis">
      <div className="cos-desk-kpi">
        <span className="cos-desk-kpi-label">Peak Rebound</span>
        <span className="cos-desk-kpi-val is-warm">{pattern.peakValue}</span>
        <span className="cos-desk-kpi-sub">{pattern.peakSub}</span>
      </div>

      <div className="cos-desk-kpi">
        <span className="cos-desk-kpi-label">Cool Zone</span>
        <span className="cos-desk-kpi-val is-cool">{pattern.coolZoneValue}</span>
        <span className="cos-desk-kpi-sub">{pattern.coolZoneSub}</span>
      </div>

      <div className="cos-desk-kpi">
        <span className="cos-desk-kpi-label">Wake Spikes</span>
        <span className="cos-desk-kpi-val">{pattern.wakeSpikesValue}</span>
        <span className="cos-desk-kpi-sub">{pattern.wakeSpikesSub}</span>
      </div>

      <div className="cos-desk-kpi">
        <span className="cos-desk-kpi-label">Kit Cost</span>
        <span className="cos-desk-kpi-val">$25 once</span>
        <span className="cos-desk-kpi-sub">Before quiz credit</span>
      </div>
    </div>
  );
}

export function OrientDesktopPreview({
  onStartQuiz,
  starting,
}: OrientDesktopPreviewProps) {
  const uid = useId().replace(/:/g, '');
  const svgRef = useRef<SVGSVGElement | null>(null);

  const [activeView, setActiveView] = useState<DesktopViewId>('trace');
  const [activePattern, setActivePattern] = useState<PatternId>('spike_314');
  const [hoverX, setHoverX] = useState<number | null>(null);

  const pattern = PATTERNS[activePattern];
  const viewMeta = VIEW_TITLES[activeView];

  const spline = useMemo(() => buildSpline(pattern.points), [pattern]);

  const markerPoint = spline.points[pattern.markerIndex] ?? {
    x: hourToX(5.23),
    y: tempToY(-0.32),
  };

  const windowStartX = hourToX(pattern.windowStartHour);
  const windowEndX = hourToX(pattern.windowEndHour);
  const windowWidth = Math.max(24, windowEndX - windowStartX);

  const windowStartPct = Math.max(
    4,
    Math.min(92, ((windowStartX - PLOT_LEFT) / PLOT_WIDTH) * 100)
  );
  const windowEndPct = Math.max(
    windowStartPct + 4,
    Math.min(96, ((windowEndX - PLOT_LEFT) / PLOT_WIDTH) * 100)
  );
  const peakPct = Math.max(
    windowStartPct,
    Math.min(windowEndPct, ((markerPoint.x - PLOT_LEFT) / PLOT_WIDTH) * 100)
  );
  const leadCoolPct = Math.max(0, windowStartPct - 6);
  const trailCoolPct = Math.min(100, windowEndPct + 6);

  // Spike callout pill coordinates (clamped cleanly inside viewBox)
  const pillW = Math.max(128, Math.round(pattern.pillText.length * 6.3 + 30));
  const pillH = 23;
  const pillX = Math.max(
    PLOT_LEFT + 6,
    Math.min(PLOT_RIGHT - pillW - 6, markerPoint.x - pillW / 2)
  );
  const pillY = Math.max(16, markerPoint.y - 46);
  const stemTopY = pillY + pillH;

  // Interactive hover telemetry point along the spline
  const hoverSample = useMemo(() => {
    if (hoverX === null) return null;
    const clampedX = Math.max(PLOT_LEFT, Math.min(PLOT_RIGHT, hoverX));
    const y = evaluateSplineY(spline, clampedX);
    const hour = xToHour(clampedX);
    const deltaC = yToTemp(y);
    const isWarm = clampedX >= windowStartX && clampedX <= windowEndX;
    return {
      x: clampedX,
      y,
      timeLabel: formatClockFromHour(hour),
      tempLabel: formatSignedTemp(deltaC),
      isWarm,
    };
  }, [hoverX, spline, windowStartX, windowEndX]);

  function handleChartPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    const el = svgRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const scaledX = ((e.clientX - rect.left) / rect.width) * VIEWBOX_W;
    if (scaledX < PLOT_LEFT - 12 || scaledX > PLOT_RIGHT + 12) {
      setHoverX(null);
      return;
    }
    setHoverX(Math.max(PLOT_LEFT, Math.min(PLOT_RIGHT, scaledX)));
  }

  function handlePatternSelect(nextPattern: PatternId) {
    setActivePattern(nextPattern);
    setHoverX(null);
  }

  const strokeGradId = `desk-stroke-${uid}`;
  const areaGradId = `desk-area-${uid}`;
  const windowGradId = `desk-win-${uid}`;

  const coolBandY = tempToY(-0.72);
  const coolBandH = tempToY(-1.12) - coolBandY;

  return (
    <div className="cos-desk-win" aria-label="Orient Sleep desktop workspace preview">
      {/* Left macOS Studio Sidebar */}
      <aside className="cos-desk-sidebar" aria-label="Workspace sections">
        <div className="cos-desk-sidebar-head">
          <div className="cos-desk-head-left">
            <span className="cos-desk-dots" aria-hidden="true">
              <i className="cos-desk-dot-r" />
              <i className="cos-desk-dot-y" />
              <i className="cos-desk-dot-g" />
            </span>
            <span className="cos-desk-brand">
              <svg
                width="16"
                height="11"
                viewBox="0 0 22 15"
                fill="none"
                aria-hidden="true"
              >
                <ellipse
                  cx="11"
                  cy="7.5"
                  rx="8.5"
                  ry="5.5"
                  stroke="#0a0a0a"
                  strokeWidth="2.3"
                />
                <circle cx="11" cy="7.5" r="2.1" fill="#0a0a0a" />
              </svg>
              <span>orient</span>
            </span>
          </div>

          <div className="cos-desk-mobile-cta">
            <span className="cos-desk-kit-pill">
              <span className="cos-desk-kit-dot" aria-hidden="true" />
              $25 Kit
            </span>
            <button
              type="button"
              className="cos-desk-cta-btn"
              onClick={onStartQuiz}
              disabled={starting}
            >
              {starting ? 'Starting…' : '45s Quiz →'}
            </button>
          </div>
        </div>

        <nav className="cos-desk-nav" aria-label="Workspace views">
          <div className="cos-desk-nav-group">
            <button
              type="button"
              className={`cos-desk-nav-btn ${activeView === 'trace' ? 'is-active' : ''}`}
              aria-current={activeView === 'trace' ? 'page' : undefined}
              onClick={() => setActiveView('trace')}
            >
              <IconTrace />
              <span>Overnight Trace</span>
            </button>
            <button
              type="button"
              className={`cos-desk-nav-btn ${activeView === 'brief' ? 'is-active' : ''}`}
              aria-current={activeView === 'brief' ? 'page' : undefined}
              onClick={() => setActiveView('brief')}
            >
              <IconBrief />
              <span>Sleep Brief</span>
            </button>
          </div>

          <div className="cos-desk-nav-group">
            <span className="cos-desk-nav-label">YOUR KIT</span>
            <button
              type="button"
              className={`cos-desk-nav-btn ${activeView === 'advisor' ? 'is-active' : ''}`}
              aria-current={activeView === 'advisor' ? 'page' : undefined}
              onClick={() => setActiveView('advisor')}
            >
              <IconAdvisor />
              <span>Advisor Call</span>
            </button>
            <button
              type="button"
              className={`cos-desk-nav-btn ${activeView === 'wearables' ? 'is-active' : ''}`}
              aria-current={activeView === 'wearables' ? 'page' : undefined}
              onClick={() => setActiveView('wearables')}
            >
              <IconCompare />
              <span>vs. Wearables</span>
            </button>
          </div>
        </nav>

        <div className="cos-desk-sidebar-foot">
          <span className="cos-desk-kit-pill">
            <span className="cos-desk-kit-dot" aria-hidden="true" />
            $25 One-Night Kit
          </span>
          <p className="cos-desk-kit-sub">
            Patch + overnight curve + 30-min Advisor call.
          </p>
          <button
            type="button"
            className="cos-desk-cta-btn cos-desk-cta-full"
            onClick={onStartQuiz}
            disabled={starting}
          >
            {starting ? 'Starting Quiz…' : 'Take 45s Quiz →'}
          </button>
        </div>
      </aside>

      {/* Main White Studio Canvas */}
      <div className="cos-desk-main">
        <div className="cos-desk-topbar">
          <div className="cos-desk-topbar-left">
            <h2 className="cos-desk-view-title">{viewMeta.title}</h2>
            <span className="cos-desk-view-badge">{viewMeta.badge}</span>
          </div>

          {activeView === 'trace' || activeView === 'brief' ? (
            <div
              className="cos-desk-seg"
              role="tablist"
              aria-label="Overnight thermal patterns"
            >
              {PATTERN_ORDER.map((id) => {
                const item = PATTERNS[id];
                const isSelected = activePattern === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    className={`cos-desk-seg-btn ${isSelected ? 'is-active' : ''}`}
                    onClick={() => handlePatternSelect(id)}
                  >
                    {item.tabLabel}
                  </button>
                );
              })}
            </div>
          ) : (
            <button
              type="button"
              className="cos-desk-cta-btn"
              onClick={onStartQuiz}
              disabled={starting}
            >
              {starting ? 'Starting…' : 'Take 45s Quiz →'}
            </button>
          )}
        </div>

        <div className="cos-desk-body">
          {/* VIEW 1: OVERNIGHT TRACE */}
          {activeView === 'trace' && (
            <>
              <PatternKpiStrip pattern={pattern} />

              <div className="cos-desk-chart-card">
                <div className="cos-desk-chart-head">
                  <span className="cos-desk-chart-title">
                    {pattern.traceSubtitle}
                  </span>
                  <div className="cos-desk-chart-meta">
                    {hoverSample ? (
                      <span
                        className={`cos-desk-hover-readout ${hoverSample.isWarm ? 'is-warm' : ''}`}
                      >
                        {hoverSample.timeLabel} · {hoverSample.tempLabel}
                      </span>
                    ) : (
                      <div className="cos-desk-chart-legend">
                        <span className="cos-desk-legend-item">
                          <span className="cos-desk-swatch-cool" />
                          Cool zone
                        </span>
                        <span className="cos-desk-legend-item">
                          <span className="cos-desk-swatch-warm" />
                          Heat spike
                        </span>
                        <span className="cos-desk-legend-item">
                          <span className="cos-desk-swatch-ideal" />
                          Ideal -1°C
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                <svg
                  ref={svgRef}
                  viewBox={`0 0 ${VIEWBOX_W} ${VIEWBOX_H}`}
                  className="cos-desk-chart-svg"
                  role="img"
                  aria-label={`Overnight core-proxy temperature curve from 10 PM to 6 AM showing ${pattern.tabLabel}: ${pattern.peakValue} ${pattern.peakSub}`}
                  onPointerMove={handleChartPointerMove}
                  onPointerLeave={() => setHoverX(null)}
                >
                  <defs>
                    <linearGradient
                      id={strokeGradId}
                      gradientUnits="userSpaceOnUse"
                      x1={PLOT_LEFT}
                      y1="0"
                      x2={PLOT_RIGHT}
                      y2="0"
                    >
                      <stop offset="0%" stopColor="#1874ce" />
                      <stop offset={`${leadCoolPct.toFixed(1)}%`} stopColor="#1874ce" />
                      <stop offset={`${windowStartPct.toFixed(1)}%`} stopColor="#dc4a1f" />
                      <stop offset={`${peakPct.toFixed(1)}%`} stopColor="#dc4a1f" />
                      <stop offset={`${windowEndPct.toFixed(1)}%`} stopColor="#dc4a1f" />
                      <stop offset={`${trailCoolPct.toFixed(1)}%`} stopColor="#1874ce" />
                      <stop offset="100%" stopColor="#1874ce" />
                    </linearGradient>

                    <linearGradient
                      id={areaGradId}
                      x1="0%"
                      y1="0%"
                      x2="0%"
                      y2="100%"
                    >
                      <stop offset="0%" stopColor="#1874ce" stopOpacity="0.11" />
                      <stop offset="100%" stopColor="#1874ce" stopOpacity="0.01" />
                    </linearGradient>

                    <linearGradient
                      id={windowGradId}
                      x1="0%"
                      y1="0%"
                      x2="0%"
                      y2="100%"
                    >
                      <stop offset="0%" stopColor="#dc4a1f" stopOpacity="0.12" />
                      <stop offset="100%" stopColor="#dc4a1f" stopOpacity="0.01" />
                    </linearGradient>
                  </defs>

                  {/* Cool target band near -1.0°C */}
                  <rect
                    x={PLOT_LEFT}
                    y={coolBandY}
                    width={PLOT_WIDTH}
                    height={coolBandH}
                    rx="3"
                    fill="rgba(24, 116, 206, 0.045)"
                  />
                  <text
                    x={PLOT_LEFT + 8}
                    y={coolBandY + coolBandH - 7}
                    fill="rgba(24, 116, 206, 0.65)"
                    fontSize="8.5"
                    fontFamily="var(--font-mono)"
                    letterSpacing="0.07em"
                  >
                    IDEAL COOL ZONE (-1.0°C)
                  </text>

                  {/* Subtle horizontal gridlines */}
                  {Y_TICKS.map((tick) => {
                    const y = tempToY(tick.deg);
                    return (
                      <g key={tick.label}>
                        <line
                          x1={PLOT_LEFT}
                          y1={y}
                          x2={PLOT_RIGHT}
                          y2={y}
                          stroke={tick.deg === 0 ? '#ebebf0' : '#f4f4f6'}
                          strokeWidth="1"
                        />
                        <text
                          x={PLOT_LEFT - 10}
                          y={y + 3.5}
                          textAnchor="end"
                          fill="#8a8a8a"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {tick.label}
                        </text>
                      </g>
                    );
                  })}

                  {/* Bottom axis baseline */}
                  <line
                    x1={PLOT_LEFT}
                    y1={PLOT_BOTTOM}
                    x2={PLOT_RIGHT}
                    y2={PLOT_BOTTOM}
                    stroke="#ececef"
                    strokeWidth="1"
                  />

                  {/* Subtle vertical hourly guides + 10 PM – 6 AM labels */}
                  {HOUR_TICKS.map((tick) => {
                    const x = hourToX(tick.hour);
                    return (
                      <g key={tick.label}>
                        <line
                          x1={x}
                          y1="20"
                          x2={x}
                          y2={PLOT_BOTTOM}
                          stroke="#f4f4f6"
                          strokeWidth="1"
                        />
                        <line
                          x1={x}
                          y1={PLOT_BOTTOM}
                          x2={x}
                          y2={PLOT_BOTTOM + 4}
                          stroke="#d4d4d8"
                          strokeWidth="1"
                        />
                        <text
                          x={x}
                          y="208"
                          textAnchor="middle"
                          fill="#71717a"
                          fontSize="10"
                          fontFamily="var(--font-mono)"
                        >
                          {tick.label}
                        </text>
                      </g>
                    );
                  })}

                  {/* Warm highlight window behind disruption peak */}
                  <rect
                    x={windowStartX}
                    y="18"
                    width={windowWidth}
                    height={PLOT_BOTTOM - 18}
                    rx="4"
                    fill={`url(#${windowGradId})`}
                  />

                  {/* Soft wash under measured curve */}
                  <path d={spline.areaPath} fill={`url(#${areaGradId})`} />

                  {/* Dashed ideal -1°C circadian baseline */}
                  <path
                    d={IDEAL_SPLINE.strokePath}
                    fill="none"
                    stroke="#94a3b8"
                    strokeOpacity="0.65"
                    strokeWidth="1.4"
                    strokeDasharray="4 4"
                    strokeLinecap="round"
                  />

                  {/* Measured curve: #1874ce cool blue -> #dc4a1f warm orange at spike */}
                  <path
                    d={spline.strokePath}
                    fill="none"
                    stroke={`url(#${strokeGradId})`}
                    strokeWidth="2.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />

                  {/* Vertical dotted drop from spike peak */}
                  <line
                    x1={markerPoint.x}
                    y1={markerPoint.y + 6}
                    x2={markerPoint.x}
                    y2={PLOT_BOTTOM}
                    stroke="#dc4a1f"
                    strokeOpacity="0.38"
                    strokeWidth="1"
                    strokeDasharray="2 3"
                  />

                  {/* Spike peak marker */}
                  <circle
                    cx={markerPoint.x}
                    cy={markerPoint.y}
                    r="8.5"
                    fill="rgba(220, 74, 31, 0.14)"
                  />
                  <circle
                    cx={markerPoint.x}
                    cy={markerPoint.y}
                    r="4.2"
                    fill="#dc4a1f"
                    stroke="#ffffff"
                    strokeWidth="1.8"
                  />

                  {/* Callout pill pinned to spike timestamp */}
                  <line
                    x1={markerPoint.x}
                    y1={stemTopY}
                    x2={markerPoint.x}
                    y2={markerPoint.y - 6}
                    stroke="rgba(220, 74, 31, 0.45)"
                    strokeWidth="1"
                  />
                  <g>
                    <rect
                      x={pillX}
                      y={pillY}
                      width={pillW}
                      height={pillH}
                      rx="11.5"
                      fill="#ffffff"
                      stroke="rgba(220, 74, 31, 0.42)"
                      strokeWidth="1"
                    />
                    <circle
                      cx={pillX + 12}
                      cy={pillY + pillH / 2}
                      r="3"
                      fill="#dc4a1f"
                    />
                    <text
                      x={pillX + 21}
                      y={pillY + 15}
                      fill="#18181b"
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                      fontWeight="600"
                    >
                      {pattern.pillText}
                    </text>
                  </g>

                  {/* Interactive crosshair & tracking dot on pointer hover */}
                  {hoverSample && (
                    <g pointerEvents="none">
                      <line
                        x1={hoverSample.x}
                        y1="18"
                        x2={hoverSample.x}
                        y2={PLOT_BOTTOM}
                        stroke="#a1a1aa"
                        strokeWidth="1"
                        strokeDasharray="2 2"
                      />
                      <circle
                        cx={hoverSample.x}
                        cy={hoverSample.y}
                        r="4.5"
                        fill={hoverSample.isWarm ? '#dc4a1f' : '#1874ce'}
                        stroke="#ffffff"
                        strokeWidth="2"
                      />
                    </g>
                  )}
                </svg>
              </div>

              <div className="cos-desk-takeaways">
                <div className="cos-desk-takeaway">
                  <span className="cos-desk-takeaway-label">What happened</span>
                  <p className="cos-desk-takeaway-text">
                    {pattern.whatHappened}
                  </p>
                </div>
                <div className="cos-desk-takeaway">
                  <span className="cos-desk-takeaway-label">
                    What to do next
                  </span>
                  <p className="cos-desk-takeaway-text">
                    {pattern.whatToDoNext}
                  </p>
                </div>
              </div>
            </>
          )}

          {/* VIEW 2: SLEEP BRIEF */}
          {activeView === 'brief' && (
            <div className="cos-desk-brief">
              <PatternKpiStrip pattern={pattern} />

              <div className="cos-desk-brief-hero">
                <span className="cos-desk-brief-kicker">
                  Sample · {pattern.tabLabel}
                </span>
                <h3 className="cos-desk-brief-headline">
                  {pattern.briefHeadline}
                </h3>
              </div>

              <div className="cos-desk-brief-breakdown">
                <span className="cos-desk-takeaway-label">
                  Plain-English Breakdown
                </span>
                <p className="cos-desk-brief-copy">{pattern.briefBreakdown}</p>
              </div>

              <div className="cos-desk-brief-grid">
                <div className="cos-desk-brief-card">
                  <span className="cos-desk-brief-card-label">
                    Tonight’s 1-Night Check
                  </span>
                  <p className="cos-desk-brief-card-text">
                    {pattern.briefTonightCheck}
                  </p>
                </div>

                <div className="cos-desk-brief-card cos-desk-brief-card-warm">
                  <span className="cos-desk-brief-card-label">
                    Question for Your Advisor
                  </span>
                  <p className="cos-desk-brief-quote">
                    “{pattern.briefAdvisorQuestion}”
                  </p>
                </div>
              </div>

              <div className="cos-desk-footbar">
                <p className="cos-desk-footbar-copy">
                  <strong>7 quick answers.</strong> Instant brief + personal
                  credit toward the $25 kit.
                </p>
                <button
                  type="button"
                  className="cos-desk-cta-btn"
                  onClick={onStartQuiz}
                  disabled={starting}
                >
                  {starting ? 'Starting…' : 'Generate yours in 45s →'}
                </button>
              </div>
            </div>
          )}

          {/* VIEW 3: ADVISOR CALL */}
          {activeView === 'advisor' && (
            <div className="cos-desk-call">
              <div className="cos-desk-call-intro">
                <div>
                  <h3 className="cos-desk-call-intro-title">
                    30-minute 1:1 Sleep Advisor review
                  </h3>
                  <p className="cos-desk-call-intro-sub">
                    Walk through your overnight curve 1:1 and leave with one
                    straight answer.
                  </p>
                </div>
                <span className="cos-desk-call-pill">Included in $25 kit</span>
              </div>

              <div className="cos-desk-call-steps">
                {ADVISOR_STEPS.map((step) => (
                  <article key={step.num} className="cos-desk-call-step">
                    <div className="cos-desk-call-step-head">
                      <span className="cos-desk-call-time">{step.time}</span>
                      <span className="cos-desk-call-num">{step.num}</span>
                    </div>
                    <h4 className="cos-desk-call-title">{step.title}</h4>
                    <p className="cos-desk-call-desc">{step.description}</p>
                  </article>
                ))}
              </div>

              <div className="cos-desk-footbar">
                <p className="cos-desk-footbar-copy">
                  <strong>One patch, one night, one 30-min call.</strong> $25
                  once, nothing to mail back.
                </p>
                <button
                  type="button"
                  className="cos-desk-cta-btn"
                  onClick={onStartQuiz}
                  disabled={starting}
                >
                  {starting ? 'Starting…' : 'Take 45s Quiz →'}
                </button>
              </div>
            </div>
          )}

          {/* VIEW 4: VS. WEARABLES */}
          {activeView === 'wearables' && (
            <div className="cos-desk-compare">
              <p className="cos-desk-compare-lead">
                Rings and watches average exposed hand skin. Orient tracks
                underarm bed heat minute-by-minute.
              </p>

              <div className="cos-desk-table-scroll">
                <table className="cos-desk-table">
                  <thead>
                    <tr>
                      <th>Measure</th>
                      <th className="cos-desk-th-orient">Orient $25 Patch</th>
                      <th>Oura / Whoop / Apple Watch</th>
                    </tr>
                  </thead>
                  <tbody>
                    {WEARABLE_ROWS.map((row) => (
                      <tr key={row.measure}>
                        <td className="cos-desk-td-measure">{row.measure}</td>
                        <td className="cos-desk-td-orient">
                          <span className="cos-desk-td-orient-inner">
                            <span
                              className="cos-desk-check-dot"
                              aria-hidden="true"
                            />
                            <span>{row.orient}</span>
                          </span>
                        </td>
                        <td className="cos-desk-td-other">{row.wearable}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="cos-desk-footbar">
                <p className="cos-desk-footbar-copy">
                  <strong>Nothing to charge or wear nightly.</strong> One $25
                  patch maps tonight’s heat.
                </p>
                <button
                  type="button"
                  className="cos-desk-cta-btn"
                  onClick={onStartQuiz}
                  disabled={starting}
                >
                  {starting ? 'Starting…' : 'Take 45s Quiz →'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default OrientDesktopPreview;
