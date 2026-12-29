import { useId, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { trackOnboardingEvent } from '../api/track';
import { OrientMark } from './OrientMark';
import '../styles/desktop-preview.css';

export interface OrientDesktopPreviewProps {
  onStartQuiz: () => void;
  starting: boolean;
}

type PatternId = 'spike_314' | 'heat_trap' | 'slow_drop' | 'shallow_trough';

interface RawPoint {
  hour: number;
  deltaC: number;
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
  finding: string;
  nextStep: string;
}

const VIEWBOX_W = 880;
const VIEWBOX_H = 228;
const PLOT_LEFT = 54;
const PLOT_RIGHT = 856;
const PLOT_WIDTH = PLOT_RIGHT - PLOT_LEFT;
const PLOT_BOTTOM = 192;
const ZERO_Y = 78;
const PX_PER_DEG = 90;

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
    peakValue: '+0.6°C',
    peakSub: '3:14 AM · REM',
    coolZoneValue: '4h 12m',
    coolZoneSub: 'Target 5h+',
    wakeSpikesValue: '2',
    wakeSpikesSub: '2:55–3:35 AM',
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
    finding: 'Core temp jumped +0.6°C at 3:14 AM during REM.',
    nextStep: 'Confirm bed heat caused the wake-up in one night.',
  },
  heat_trap: {
    id: 'heat_trap',
    tabLabel: 'Heat Trap',
    peakValue: '+0.8°C',
    peakSub: '1:48 AM · covers',
    coolZoneValue: '2h 40m',
    coolZoneSub: 'Cut after midnight',
    wakeSpikesValue: '3',
    wakeSpikesSub: '1:20–4:10 AM',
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
    finding: 'Trapped cover heat spiked +0.8°C by 1:48 AM.',
    nextStep: 'Log one night, then fix bedding or room temp first.',
  },
  slow_drop: {
    id: 'slow_drop',
    tabLabel: 'Slow Drop',
    peakValue: '+65m lag',
    peakSub: '11:45 PM · onset',
    coolZoneValue: '3h 35m',
    coolZoneSub: 'Starts 1:15 AM',
    wakeSpikesValue: '1',
    wakeSpikesSub: 'Late cool-down',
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
    finding: 'Core stayed warm past 11:45 PM, delaying deep sleep.',
    nextStep: 'Measure cooling lag and dial in wind-down timing.',
  },
  shallow_trough: {
    id: 'shallow_trough',
    tabLabel: 'Shallow Trough',
    peakValue: '-0.4°C min',
    peakSub: '3:10 AM · flat',
    coolZoneValue: '0h 50m',
    coolZoneSub: 'Missed -1.0°C',
    wakeSpikesValue: '4',
    wakeSpikesSub: 'Micro-arousals',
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
    finding: 'Never reached -1.0°C cool zone; sleep stayed shallow.',
    nextStep: 'Rule heat in or out before buying gear.',
  },
};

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
  return `${h12}:${String(mins).padStart(2, '0')} ${suffix}`;
}

function formatSignedDelta(deltaC: number): string {
  const rounded = Math.round(deltaC * 10) / 10;
  if (Object.is(rounded, -0) || rounded === 0) return '0.0°C';
  return `${rounded > 0 ? '+' : ''}${rounded.toFixed(1)}°C`;
}

function buildMonotoneSpline(raw: readonly RawPoint[]): SplineData {
  const points: CurvePoint[] = raw.map((p) => ({
    x: hourToX(p.hour),
    y: tempToY(p.deltaC),
  }));
  const n = points.length;
  if (n < 2) {
    return { points, tangents: [0], strokePath: '', areaPath: '' };
  }

  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const h = p1.x - p0.x;
    dx.push(h);
    slopes.push(h === 0 ? 0 : (p1.y - p0.y) / h);
  }

  const tangents: number[] = new Array<number>(n).fill(0);
  tangents[0] = slopes[0] ?? 0;
  tangents[n - 1] = slopes[n - 2] ?? 0;
  for (let i = 1; i < n - 1; i += 1) {
    const s0 = slopes[i - 1] ?? 0;
    const s1 = slopes[i] ?? 0;
    if (s0 * s1 <= 0) {
      tangents[i] = 0;
    } else {
      const h0 = dx[i - 1] ?? 1;
      const h1 = dx[i] ?? 1;
      const w1 = 2 * h1 + h0;
      const w2 = h1 + 2 * h0;
      tangents[i] = (w1 + w2) / (w1 / s0 + w2 / s1);
    }
  }

  const first = points[0]!;
  const last = points[n - 1]!;
  let strokePath = `M ${first.x.toFixed(1)} ${first.y.toFixed(1)}`;
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const h = dx[i] ?? 0;
    const m0 = tangents[i] ?? 0;
    const m1 = tangents[i + 1] ?? 0;
    const cp1x = p0.x + h / 3;
    const cp1y = p0.y + (m0 * h) / 3;
    const cp2x = p1.x - h / 3;
    const cp2y = p1.y - (m1 * h) / 3;
    strokePath += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
  }

  const areaPath = `${strokePath} L ${last.x.toFixed(1)} ${PLOT_BOTTOM} L ${first.x.toFixed(1)} ${PLOT_BOTTOM} Z`;
  return { points, tangents, strokePath, areaPath };
}

function evaluateSplineY(spline: SplineData, targetX: number): number {
  const { points, tangents } = spline;
  const n = points.length;
  if (n === 0) return ZERO_Y;
  const first = points[0]!;
  const last = points[n - 1]!;
  if (targetX <= first.x) return first.y;
  if (targetX >= last.x) return last.y;

  let seg = 0;
  for (let i = 0; i < n - 1; i += 1) {
    const p1 = points[i + 1]!;
    if (targetX <= p1.x) {
      seg = i;
      break;
    }
  }

  const p0 = points[seg]!;
  const p1 = points[seg + 1]!;
  const h = p1.x - p0.x;
  if (h <= 0) return p0.y;
  const t = (targetX - p0.x) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  const m0 = tangents[seg] ?? 0;
  const m1 = tangents[seg + 1] ?? 0;
  return (
    (2 * t3 - 3 * t2 + 1) * p0.y +
    (t3 - 2 * t2 + t) * h * m0 +
    (-2 * t3 + 3 * t2) * p1.y +
    (t3 - t2) * h * m1
  );
}

export function OrientDesktopPreview({
  onStartQuiz,
  starting,
}: OrientDesktopPreviewProps) {
  const uid = useId().replace(/:/g, '');
  const [patternId, setPatternId] = useState<PatternId>('spike_314');
  const [hoverX, setHoverX] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const pattern = PATTERNS[patternId];
  const idealSpline = useMemo(() => buildMonotoneSpline(IDEAL_RAW_POINTS), []);
  const activeSpline = useMemo(
    () => buildMonotoneSpline(pattern.points),
    [pattern.points]
  );

  const markerPoint =
    activeSpline.points[pattern.markerIndex] ??
    activeSpline.points[0] ?? { x: PLOT_LEFT, y: ZERO_Y };

  const winX1 = hourToX(pattern.windowStartHour);
  const winX2 = hourToX(pattern.windowEndHour);
  const winStartPct = (((winX1 - PLOT_LEFT) / PLOT_WIDTH) * 100).toFixed(1);
  const winMidStartPct = (
    ((winX1 + (winX2 - winX1) * 0.18 - PLOT_LEFT) / PLOT_WIDTH) *
    100
  ).toFixed(1);
  const winMidEndPct = (
    ((winX2 - (winX2 - winX1) * 0.18 - PLOT_LEFT) / PLOT_WIDTH) *
    100
  ).toFixed(1);
  const winEndPct = (((winX2 - PLOT_LEFT) / PLOT_WIDTH) * 100).toFixed(1);

  const pillWidth = Math.max(122, pattern.pillText.length * 6.8 + 26);
  const pillHeight = 25;
  const pillX = Math.min(
    PLOT_RIGHT - pillWidth - 4,
    Math.max(PLOT_LEFT + 4, markerPoint.x - pillWidth / 2)
  );
  const pillY = Math.max(12, markerPoint.y - 44);

  const scrub = useMemo(() => {
    if (hoverX === null) return null;
    const clampedX = Math.max(PLOT_LEFT, Math.min(PLOT_RIGHT, hoverX));
    const y = evaluateSplineY(activeSpline, clampedX);
    const hour = xToHour(clampedX);
    const deltaC = yToTemp(y);
    const inSpikeWindow =
      hour >= pattern.windowStartHour && hour <= pattern.windowEndHour;
    return {
      x: clampedX,
      y,
      clock: formatClockFromHour(hour),
      deltaLabel: formatSignedDelta(deltaC),
      inSpikeWindow,
    };
  }, [hoverX, activeSpline, pattern.windowStartHour, pattern.windowEndHour]);

  function handleSvgPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (e.clientX - rect.left) / rect.width;
    const vbX = ratio * VIEWBOX_W;
    if (vbX < PLOT_LEFT - 12 || vbX > PLOT_RIGHT + 12) {
      setHoverX(null);
      return;
    }
    setHoverX(Math.max(PLOT_LEFT, Math.min(PLOT_RIGHT, vbX)));
  }

  const strokeGradId = `orient-stroke-${uid}`;
  const areaGradId = `orient-area-${uid}`;
  const spikeBandId = `orient-band-${uid}`;
  const coolZoneTop = tempToY(-0.72);
  const coolZoneBottom = tempToY(-1.14);

  return (
    <div
      className="or-report"
      role="region"
      aria-label="Sample Orient overnight thermal report"
    >
      <div className="or-report-head">
        <div className="or-report-brand">
          <OrientMark size={17} className="or-report-mark" />
          <span className="or-report-title">Sample Overnight Report</span>
          <span className="or-report-tag">1-NIGHT PATCH · 1-MIN</span>
        </div>

        <div className="or-report-tabs" role="tablist" aria-label="Sample sleep patterns">
          {PATTERN_ORDER.map((pid) => {
            const spec = PATTERNS[pid];
            const selected = patternId === pid;
            return (
              <button
                key={pid}
                type="button"
                role="tab"
                aria-selected={selected}
                className={`or-report-tab ${selected ? 'is-active' : ''}`}
                onClick={() => {
                  setPatternId(pid);
                  setHoverX(null);
                  trackOnboardingEvent('preview_pattern_tapped', { pattern: pid });
                }}
              >
                {spec.tabLabel}
              </button>
            );
          })}
        </div>
      </div>

      <div className="or-report-kpis">
        <div className="or-kpi">
          <span className="or-kpi-label">Peak</span>
          <strong className="or-kpi-val is-warm">{pattern.peakValue}</strong>
          <span className="or-kpi-sub">{pattern.peakSub}</span>
        </div>
        <div className="or-kpi">
          <span className="or-kpi-label">Cool Zone</span>
          <strong className="or-kpi-val is-cool">{pattern.coolZoneValue}</strong>
          <span className="or-kpi-sub">{pattern.coolZoneSub}</span>
        </div>
        <div className="or-kpi">
          <span className="or-kpi-label">Wake Spikes</span>
          <strong className="or-kpi-val">{pattern.wakeSpikesValue}</strong>
          <span className="or-kpi-sub">{pattern.wakeSpikesSub}</span>
        </div>
        <div className="or-kpi">
          <span className="or-kpi-label">Test Kit</span>
          <strong className="or-kpi-val">$25 once</strong>
          <span className="or-kpi-sub">Before quiz credit</span>
        </div>
      </div>

      <div className="or-chart-card">
        <div className="or-chart-bar">
          <span className="or-chart-caption">Core-proxy delta · 10 PM–6 AM</span>
          <div className="or-chart-meta">
            {scrub && (
              <span className={`or-scrub-pill ${scrub.inSpikeWindow ? 'is-warm' : ''}`}>
                {scrub.clock} · {scrub.deltaLabel}
              </span>
            )}
            <div className="or-chart-legend" aria-hidden="true">
              <span><i className="or-sw-cool" />Cool zone</span>
              <span><i className="or-sw-warm" />Heat spike</span>
              <span><i className="or-sw-ideal" />Ideal -1°C</span>
            </div>
          </div>
        </div>

        <svg
          ref={svgRef}
          viewBox={`0 0 ${VIEWBOX_W} ${VIEWBOX_H}`}
          className="or-chart-svg"
          role="img"
          aria-label={`Overnight temperature curve: ${pattern.tabLabel}, ${pattern.pillText}`}
          onPointerMove={handleSvgPointerMove}
          onPointerLeave={() => setHoverX(null)}
        >
          <defs>
            <linearGradient
              id={strokeGradId}
              x1={PLOT_LEFT}
              y1="0"
              x2={PLOT_RIGHT}
              y2="0"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="#1874ce" />
              <stop offset={`${winStartPct}%`} stopColor="#1874ce" />
              <stop offset={`${winMidStartPct}%`} stopColor="#dc4a1f" />
              <stop offset={`${winMidEndPct}%`} stopColor="#dc4a1f" />
              <stop offset={`${winEndPct}%`} stopColor="#1874ce" />
              <stop offset="100%" stopColor="#1874ce" />
            </linearGradient>

            <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#1874ce" stopOpacity="0.1" />
              <stop offset="100%" stopColor="#1874ce" stopOpacity="0" />
            </linearGradient>

            <linearGradient id={spikeBandId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#dc4a1f" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#dc4a1f" stopOpacity="0.015" />
            </linearGradient>
          </defs>

          {Y_TICKS.map((tick) => {
            const y = tempToY(tick.deg);
            return (
              <g key={tick.label}>
                <line
                  x1={PLOT_LEFT}
                  y1={y}
                  x2={PLOT_RIGHT}
                  y2={y}
                  stroke={tick.deg === 0 ? '#e6e6ea' : '#f4f4f6'}
                  strokeWidth="1"
                />
                <text
                  x={PLOT_LEFT - 10}
                  y={y + 3.5}
                  textAnchor="end"
                  fill="#71717a"
                  fontSize="10"
                  fontFamily="var(--font-mono)"
                >
                  {tick.label}
                </text>
              </g>
            );
          })}

          <rect
            x={PLOT_LEFT}
            y={coolZoneTop}
            width={PLOT_WIDTH}
            height={coolZoneBottom - coolZoneTop}
            fill="#1874ce"
            fillOpacity="0.045"
          />
          <text
            x={PLOT_LEFT + 8}
            y={coolZoneBottom - 7}
            fill="#1565b8"
            fillOpacity="0.72"
            fontSize="9"
            fontWeight="600"
            letterSpacing="0.06em"
            fontFamily="var(--font-mono)"
          >
            IDEAL COOL ZONE (-1.0°C)
          </text>

          <rect
            x={winX1}
            y={12}
            width={Math.max(20, winX2 - winX1)}
            height={PLOT_BOTTOM - 12}
            fill={`url(#${spikeBandId})`}
          />

          <path
            d={idealSpline.strokePath}
            fill="none"
            stroke="#94a3b8"
            strokeWidth="1.25"
            strokeDasharray="4 4"
            opacity="0.72"
          />

          <path d={activeSpline.areaPath} fill={`url(#${areaGradId})`} />

          <path
            d={activeSpline.strokePath}
            fill="none"
            stroke={`url(#${strokeGradId})`}
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          <line
            x1={markerPoint.x}
            y1={pillY + pillHeight}
            x2={markerPoint.x}
            y2={markerPoint.y - 5}
            stroke="#dc4a1f"
            strokeWidth="1"
            strokeOpacity="0.5"
          />
          <line
            x1={markerPoint.x}
            y1={markerPoint.y + 6}
            x2={markerPoint.x}
            y2={PLOT_BOTTOM}
            stroke="#dc4a1f"
            strokeWidth="1"
            strokeDasharray="2.5 3"
            strokeOpacity="0.35"
          />

          <circle cx={markerPoint.x} cy={markerPoint.y} r="7.5" fill="#dc4a1f" fillOpacity="0.16" />
          <circle
            cx={markerPoint.x}
            cy={markerPoint.y}
            r="4.2"
            fill="#dc4a1f"
            stroke="#ffffff"
            strokeWidth="2"
          />

          <g>
            <rect
              x={pillX}
              y={pillY}
              width={pillWidth}
              height={pillHeight}
              rx="12.5"
              fill="#ffffff"
              stroke="rgba(220, 74, 31, 0.34)"
              strokeWidth="1"
            />
            <circle cx={pillX + 12} cy={pillY + pillHeight / 2} r="3" fill="#dc4a1f" />
            <text
              x={pillX + 21}
              y={pillY + 16.2}
              fill="#0a0a0a"
              fontSize="10.5"
              fontWeight="600"
              fontFamily="var(--font-mono)"
            >
              {pattern.pillText}
            </text>
          </g>

          {scrub && (
            <g pointerEvents="none">
              <line
                x1={scrub.x}
                y1={12}
                x2={scrub.x}
                y2={PLOT_BOTTOM}
                stroke="#0a0a0a"
                strokeOpacity="0.22"
                strokeWidth="1"
                strokeDasharray="2 2"
              />
              <circle
                cx={scrub.x}
                cy={scrub.y}
                r="4.5"
                fill={scrub.inSpikeWindow ? '#dc4a1f' : '#1874ce'}
                stroke="#ffffff"
                strokeWidth="2"
              />
            </g>
          )}

          {HOUR_TICKS.map((tick) => {
            const x = hourToX(tick.hour);
            return (
              <g key={tick.label}>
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
                  y={PLOT_BOTTOM + 18}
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
        </svg>
      </div>

      <div className="or-report-foot">
        <div className="or-foot-item">
          <span className="or-foot-label">FINDING</span>
          <p className="or-foot-text">{pattern.finding}</p>
        </div>
        <div className="or-foot-item">
          <span className="or-foot-label">NEXT STEP</span>
          <p className="or-foot-text">{pattern.nextStep}</p>
        </div>
        <button
          type="button"
          className="or-foot-cta"
          onClick={onStartQuiz}
          disabled={starting}
        >
          {starting ? 'Starting…' : 'Take 45s Quiz →'}
        </button>
      </div>
    </div>
  );
}

export default OrientDesktopPreview;
