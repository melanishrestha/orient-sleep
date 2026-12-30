import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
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
  leadLabel: string;
  leadValue: string;
  leadSub: string;
  coolZoneValue: string;
  coolZoneSub: string;
  spikesValue: string;
  spikesSub: string;
  points: readonly RawPoint[];
  markerIndex: number;
  windowStartHour: number;
  windowEndHour: number;
  pillText: string;
  finding: string;
  nextStep: string;
}

interface ChartGeometry {
  viewBoxW: number;
  viewBoxH: number;
  plotLeft: number;
  plotRight: number;
  plotWidth: number;
  plotBottom: number;
  zeroY: number;
  pxPerDeg: number;
  tickStep: number;
}

const PLOT_LEFT = 50;
const RIGHT_MARGIN = 24;
const LABEL_FONT_SIZE = 12;
const PILL_HEIGHT = 28;
const PILL_CHAR_WIDTH = 7.2;
// At or below this change from bedtime counts as the cool zone.
const COOL_ZONE_TOP = -0.7;
const COOL_ZONE_BOTTOM = -1.15;

// One viewBox unit is one CSS pixel, so labels stay readable at every width.
function chartGeometry(width: number): ChartGeometry {
  const plotRight = width - RIGHT_MARGIN;
  const plotWidth = plotRight - PLOT_LEFT;
  return {
    viewBoxW: width,
    viewBoxH: 224,
    plotLeft: PLOT_LEFT,
    plotRight,
    plotWidth,
    plotBottom: 196,
    zeroY: 80,
    pxPerDeg: 90,
    tickStep: plotWidth < 200 ? 4 : plotWidth < 420 ? 2 : 1,
  };
}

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

// Every number in a tile or callout is read off that pattern's own curve.
const PATTERNS: Record<PatternId, PatternSpec> = {
  spike_314: {
    id: 'spike_314',
    tabLabel: '3:14 AM Rise',
    leadLabel: 'Biggest Rise',
    leadValue: '+0.6°C',
    leadSub: 'Since 1 AM',
    coolZoneValue: '3h 49m',
    coolZoneSub: 'Reference 5h',
    spikesValue: '1',
    spikesSub: '3:14 AM',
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
    pillText: '3:14 AM · up 0.6°C',
    finding: 'Temperature rose 0.6°C by 3:14 AM.',
    nextStep: 'Compare with wake-up times.',
  },
  heat_trap: {
    id: 'heat_trap',
    tabLabel: 'Two Rises',
    leadLabel: 'Biggest Rise',
    leadValue: '+0.8°C',
    leadSub: 'Since midnight',
    coolZoneValue: '0h 39m',
    coolZoneSub: 'Until 12:25 AM',
    spikesValue: '2',
    spikesSub: '1:48, 4:09 AM',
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
    pillText: '1:48 AM · up 0.8°C',
    finding: 'Temperature rose until 1:48 AM.',
    nextStep: 'Compare with room temperature.',
  },
  slow_drop: {
    id: 'slow_drop',
    tabLabel: 'Slow Drop',
    leadLabel: 'Cooling Lag',
    leadValue: '1h 27m',
    leadSub: 'Behind reference',
    coolZoneValue: '3h 25m',
    coolZoneSub: 'From 1:01 AM',
    spikesValue: '0',
    spikesSub: 'Just slow to cool',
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
    pillText: '11:45 PM · warm',
    finding: 'Still at bedtime temperature at 11:45 PM.',
    nextStep: 'Compare with time to fall asleep.',
  },
  shallow_trough: {
    id: 'shallow_trough',
    tabLabel: 'Shallow Trough',
    leadLabel: 'Lowest',
    leadValue: '-0.4°C',
    leadSub: 'Reference -1.0°C',
    coolZoneValue: '0h',
    coolZoneSub: 'Never reached',
    spikesValue: '2',
    spikesSub: 'Both small',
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
    markerIndex: 4,
    windowStartHour: 1.6,
    windowEndHour: 6.6,
    pillText: '1:42 AM · -0.4°C',
    finding: 'Dropped only 0.4°C all night.',
    nextStep: 'Compare with a second night.',
  },
};

function hourToX(hour: number, geom: ChartGeometry): number {
  return geom.plotLeft + (hour / 8) * geom.plotWidth;
}

function xToHour(x: number, geom: ChartGeometry): number {
  return Math.max(0, Math.min(8, ((x - geom.plotLeft) / geom.plotWidth) * 8));
}

function tempToY(deltaC: number, geom: ChartGeometry): number {
  return geom.zeroY - deltaC * geom.pxPerDeg;
}

function yToTemp(y: number, geom: ChartGeometry): number {
  return (geom.zeroY - y) / geom.pxPerDeg;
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

function buildMonotoneSpline(raw: readonly RawPoint[], geom: ChartGeometry): SplineData {
  const points: CurvePoint[] = raw.map((p) => ({
    x: hourToX(p.hour, geom),
    y: tempToY(p.deltaC, geom),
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

  const areaPath = `${strokePath} L ${last.x.toFixed(1)} ${geom.plotBottom} L ${first.x.toFixed(1)} ${geom.plotBottom} Z`;
  return { points, tangents, strokePath, areaPath };
}

function evaluateSplineY(spline: SplineData, targetX: number, fallbackY: number): number {
  const { points, tangents } = spline;
  const n = points.length;
  if (n === 0) return fallbackY;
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
  const [hoverHour, setHoverHour] = useState<number | null>(null);
  const [chartWidth, setChartWidth] = useState(880);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const isScrubbingRef = useRef(false);

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const measure = () => {
      const width = svg.clientWidth;
      if (width > PLOT_LEFT + RIGHT_MARGIN) setChartWidth(width);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    return () => observer.disconnect();
  }, []);

  const geom = useMemo(() => chartGeometry(chartWidth), [chartWidth]);
  const visibleHourTicks = HOUR_TICKS.filter((t) => t.hour % geom.tickStep === 0);

  const pattern = PATTERNS[patternId];
  const idealSpline = useMemo(
    () => buildMonotoneSpline(IDEAL_RAW_POINTS, geom),
    [geom]
  );
  const activeSpline = useMemo(
    () => buildMonotoneSpline(pattern.points, geom),
    [pattern.points, geom]
  );

  const markerPoint =
    activeSpline.points[pattern.markerIndex] ??
    activeSpline.points[0] ?? { x: geom.plotLeft, y: geom.zeroY };

  const winX1 = hourToX(pattern.windowStartHour, geom);
  const winX2 = hourToX(pattern.windowEndHour, geom);
  const winStartPct = (((winX1 - geom.plotLeft) / geom.plotWidth) * 100).toFixed(1);
  const winMidStartPct = (
    ((winX1 + (winX2 - winX1) * 0.18 - geom.plotLeft) / geom.plotWidth) *
    100
  ).toFixed(1);
  const winMidEndPct = (
    ((winX2 - (winX2 - winX1) * 0.18 - geom.plotLeft) / geom.plotWidth) *
    100
  ).toFixed(1);
  const winEndPct = (((winX2 - geom.plotLeft) / geom.plotWidth) * 100).toFixed(1);

  const pillWidth = pattern.pillText.length * PILL_CHAR_WIDTH + 24;
  const pillX = Math.min(
    geom.plotRight - pillWidth - 2,
    Math.max(geom.plotLeft + 4, markerPoint.x - pillWidth / 2)
  );
  // Sit above everything drawn across the callout's width, not just its own point.
  let highestY = markerPoint.y;
  for (let i = 0; i <= 24; i += 1) {
    const x = pillX + (pillWidth * i) / 24;
    highestY = Math.min(
      highestY,
      evaluateSplineY(activeSpline, x, geom.zeroY),
      evaluateSplineY(idealSpline, x, geom.zeroY)
    );
  }
  const pillY = Math.max(4, highestY - PILL_HEIGHT - 14);

  const scrub = useMemo(() => {
    if (hoverHour === null) return null;
    const clampedX = hourToX(hoverHour, geom);
    const y = evaluateSplineY(activeSpline, clampedX, geom.zeroY);
    const deltaC = yToTemp(y, geom);
    const inSpikeWindow =
      hoverHour >= pattern.windowStartHour && hoverHour <= pattern.windowEndHour;
    return {
      x: clampedX,
      y,
      clock: formatClockFromHour(hoverHour),
      deltaLabel: formatSignedDelta(deltaC),
      inSpikeWindow,
    };
  }, [hoverHour, geom, activeSpline, pattern.windowStartHour, pattern.windowEndHour]);

  function selectPattern(next: PatternId) {
    setPatternId(next);
    setHoverHour(null);
    trackOnboardingEvent('preview_pattern_tapped', { pattern: next });
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const count = PATTERN_ORDER.length;
    const current = PATTERN_ORDER.indexOf(patternId);
    let target: number;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') target = (current + 1) % count;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') target = (current + count - 1) % count;
    else if (e.key === 'Home') target = 0;
    else if (e.key === 'End') target = count - 1;
    else return;
    e.preventDefault();
    selectPattern(PATTERN_ORDER[target]!);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[target]?.focus();
  }

  function updateScrubFromClientX(clientX: number, clearIfOutside: boolean) {
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (clientX - rect.left) / rect.width;
    const vbX = ratio * geom.viewBoxW;
    if (clearIfOutside && (vbX < geom.plotLeft - 12 || vbX > geom.plotRight + 12)) {
      setHoverHour(null);
      return;
    }
    setHoverHour(xToHour(vbX, geom));
  }

  function handleSvgPointerDown(e: ReactPointerEvent<SVGSVGElement>) {
    isScrubbingRef.current = true;
    if (
      e.pointerType !== 'mouse' &&
      typeof e.currentTarget.setPointerCapture === 'function'
    ) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore unsupported pointer capture
      }
    }
    updateScrubFromClientX(e.clientX, false);
  }

  function handleSvgPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    if (e.pointerType !== 'mouse' && !isScrubbingRef.current) return;
    updateScrubFromClientX(e.clientX, e.pointerType === 'mouse');
  }

  function handleSvgPointerUp(e: ReactPointerEvent<SVGSVGElement>) {
    isScrubbingRef.current = false;
    if (
      typeof e.currentTarget.hasPointerCapture === 'function' &&
      e.currentTarget.hasPointerCapture(e.pointerId)
    ) {
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        // ignore unsupported pointer capture release
      }
    }
  }

  // The browser took the touch over for scrolling, so it was never a reading.
  function handleSvgPointerCancel() {
    isScrubbingRef.current = false;
    setHoverHour(null);
  }

  function handleSvgPointerLeave(e: ReactPointerEvent<SVGSVGElement>) {
    isScrubbingRef.current = false;
    if (e.pointerType === 'mouse') {
      setHoverHour(null);
    }
  }

  const panelId = `orient-panel-${uid}`;
  const strokeGradId = `orient-stroke-${uid}`;
  const areaGradId = `orient-area-${uid}`;
  const spikeBandId = `orient-band-${uid}`;
  const coolZoneTop = tempToY(COOL_ZONE_TOP, geom);
  const coolZoneBottom = tempToY(COOL_ZONE_BOTTOM, geom);

  return (
    <div
      className="or-report"
      role="region"
      aria-label="Example overnight temperature report, not real data"
    >
      <div className="or-report-head">
        <div className="or-report-brand">
          <OrientMark size={17} className="or-report-mark" />
          <span className="or-report-title">Example report · not a real person’s data</span>
        </div>

        <div
          className="or-report-tabs"
          role="tablist"
          aria-label="Example temperature patterns"
          onKeyDown={handleTabKeyDown}
        >
          {PATTERN_ORDER.map((pid) => {
            const spec = PATTERNS[pid];
            const selected = patternId === pid;
            return (
              <button
                key={pid}
                type="button"
                role="tab"
                id={`orient-tab-${uid}-${pid}`}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                className={`or-report-tab ${selected ? 'is-active' : ''}`}
                onClick={() => selectPattern(pid)}
              >
                {spec.tabLabel}
              </button>
            );
          })}
        </div>
      </div>

      <div
        className="or-report-panel"
        role="tabpanel"
        id={panelId}
        aria-labelledby={`orient-tab-${uid}-${patternId}`}
      >
        <div className="or-report-kpis">
          <div className="or-kpi">
            <span className="or-kpi-label">{pattern.leadLabel}</span>
            <strong className="or-kpi-val is-warm">{pattern.leadValue}</strong>
            <span className="or-kpi-sub">{pattern.leadSub}</span>
          </div>
          <div className="or-kpi">
            <span className="or-kpi-label">Cool Zone</span>
            <strong className="or-kpi-val is-cool">{pattern.coolZoneValue}</strong>
            <span className="or-kpi-sub">{pattern.coolZoneSub}</span>
          </div>
          <div className="or-kpi">
            <span className="or-kpi-label">Temp Rises</span>
            <strong className="or-kpi-val">{pattern.spikesValue}</strong>
            <span className="or-kpi-sub">{pattern.spikesSub}</span>
          </div>
          <div className="or-kpi">
            <span className="or-kpi-label">Sleep Test</span>
            <strong className="or-kpi-val">$25 once</strong>
            <span className="or-kpi-sub">Demo, no charge</span>
          </div>
        </div>

        <div className="or-chart-card">
          <div className="or-chart-bar">
            {scrub ? (
              <span className={`or-scrub-pill ${scrub.inSpikeWindow ? 'is-warm' : ''}`}>
                {scrub.clock} · {scrub.deltaLabel}
              </span>
            ) : (
              <span className="or-chart-caption">Example temperatures and markers</span>
            )}
            <div className="or-chart-legend" aria-hidden="true">
              <span><i className="or-sw-cool" />Cool zone</span>
              <span><i className="or-sw-warm" />Warmer</span>
              <span><i className="or-sw-ideal" />Reference</span>
            </div>
          </div>

          <svg
            ref={svgRef}
            viewBox={`0 0 ${geom.viewBoxW} ${geom.viewBoxH}`}
            className="or-chart-svg"
            role="img"
            aria-label={`Example overnight temperature curve: ${pattern.tabLabel}, ${pattern.pillText}`}
            onPointerDown={handleSvgPointerDown}
            onPointerMove={handleSvgPointerMove}
            onPointerUp={handleSvgPointerUp}
            onPointerCancel={handleSvgPointerCancel}
            onPointerLeave={handleSvgPointerLeave}
          >
            <defs>
              <linearGradient
                id={strokeGradId}
                x1={geom.plotLeft}
                y1="0"
                x2={geom.plotRight}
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
              const y = tempToY(tick.deg, geom);
              return (
                <g key={tick.label}>
                  <line
                    x1={geom.plotLeft}
                    y1={y}
                    x2={geom.plotRight}
                    y2={y}
                    stroke="var(--color-hairline-soft)"
                    strokeWidth="1"
                    shapeRendering="crispEdges"
                  />
                  <text
                    x={geom.plotLeft - 8}
                    y={y + LABEL_FONT_SIZE * 0.35}
                    textAnchor="end"
                    fill="var(--color-muted)"
                    fontSize={LABEL_FONT_SIZE}
                    fontFamily="var(--font-mono)"
                  >
                    {tick.label}
                  </text>
                </g>
              );
            })}

            <rect
              x={geom.plotLeft}
              y={coolZoneTop}
              width={geom.plotWidth}
              height={coolZoneBottom - coolZoneTop}
              fill="#1874ce"
              fillOpacity="0.1"
              shapeRendering="crispEdges"
            />
            <rect
              x={winX1}
              y={10}
              width={winX2 - winX1}
              height={geom.plotBottom - 10}
              fill={`url(#${spikeBandId})`}
              shapeRendering="crispEdges"
            />

            <path
              d={idealSpline.strokePath}
              fill="none"
              stroke="var(--color-muted)"
              strokeWidth="1.25"
              strokeDasharray="4 4"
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
              y1={pillY + PILL_HEIGHT}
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
              y2={geom.plotBottom}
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

            {scrub && (
              <g pointerEvents="none">
                <line
                  x1={scrub.x}
                  y1={10}
                  x2={scrub.x}
                  y2={geom.plotBottom}
                  stroke="#0a0a0a"
                  strokeOpacity="0.22"
                  strokeWidth="1"
                  strokeDasharray="2 2"
                />
                <circle
                  cx={scrub.x}
                  cy={scrub.y}
                  r="4.8"
                  fill={scrub.inSpikeWindow ? '#dc4a1f' : '#1874ce'}
                  stroke="#ffffff"
                  strokeWidth="2"
                />
              </g>
            )}

            <rect
              x={pillX}
              y={pillY}
              width={pillWidth}
              height={PILL_HEIGHT}
              rx={PILL_HEIGHT / 2}
              fill="#ffffff"
              stroke="rgba(220, 74, 31, 0.34)"
              strokeWidth="1"
            />
            <text
              x={pillX + pillWidth / 2}
              y={pillY + PILL_HEIGHT / 2 + LABEL_FONT_SIZE * 0.35}
              textAnchor="middle"
              fill="#0a0a0a"
              fontSize={LABEL_FONT_SIZE}
              fontWeight="600"
              fontFamily="var(--font-mono)"
            >
              {pattern.pillText}
            </text>

            {visibleHourTicks.map((tick) => {
              const x = hourToX(tick.hour, geom);
              return (
                <g key={tick.label}>
                  <line
                    x1={x}
                    y1={geom.plotBottom}
                    x2={x}
                    y2={geom.plotBottom + 4}
                    stroke="var(--color-hairline-soft)"
                    strokeWidth="1"
                    shapeRendering="crispEdges"
                  />
                  <text
                    x={x}
                    y={geom.plotBottom + 22}
                    textAnchor="middle"
                    fill="var(--color-muted)"
                    fontSize={LABEL_FONT_SIZE}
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
            {starting ? 'Starting…' : 'Take the Quiz →'}
          </button>
        </div>
      </div>
    </div>
  );
}
