import { useId } from 'react';
import type { CSSProperties } from 'react';
import type { NightProfile } from '../api/types';
import '../styles/consumer.css';

const TABULAR_NUMS_STYLE: CSSProperties = {
  fontVariantNumeric: 'tabular-nums',
};

interface ThermalCurveSvgProps {
  night: NightProfile;
}

const X0 = 48;
const X1 = 416;
const SLOTS = 16;
const SLOT_W = (X1 - X0) / SLOTS;
const FLOOR_Y = 164;
/** Drawing height of one heat level. The curve shows shape only, so it carries no degrees. */
const LEVEL_Y = 13;

/** A typical cool night: down after bedtime, back up before morning. */
function idealY(x: number): number {
  return 64 + 78 * Math.sin((Math.PI * (x - X0)) / (X1 - X0)) ** 0.8;
}

/** Smooth path through evenly spaced points. */
function smoothPath(points: ReadonlyArray<readonly [number, number]>): string {
  const at = (i: number) => points[Math.min(points.length - 1, Math.max(0, i))] ?? [0, 0];
  return points
    .map(([x, y], i) => {
      if (i === 0) return `M ${x} ${y.toFixed(1)}`;
      const [px, py] = at(i - 1);
      const c1y = py + (y - at(i - 2)[1]) / 6;
      const c2y = y - (at(i + 1)[1] - py) / 6;
      const dx = (x - px) / 3;
      return `C ${(px + dx).toFixed(1)} ${c1y.toFixed(1)}, ${(x - dx).toFixed(1)} ${c2y.toFixed(1)}, ${x} ${y.toFixed(1)}`;
    })
    .join(' ');
}

const BOUNDARIES = Array.from({ length: SLOTS + 1 }, (_, i) => X0 + i * SLOT_W);
const IDEAL_PATH = smoothPath(BOUNDARIES.map((x) => [x, idealY(x)] as const));

/** Lift the ideal night by each slot's heat level, so the bump sits exactly on the window. */
function nightPoints(night: NightProfile): Array<readonly [number, number]> {
  const level = (i: number) => night.slots[Math.min(SLOTS - 1, Math.max(0, i))]?.level ?? 0;
  return Array.from({ length: SLOTS * 2 + 1 }, (_, i) => {
    const x = X0 + (i * SLOT_W) / 2;
    const slot = Math.floor(i / 2);
    const lift = i % 2 === 1 ? level(slot) : (level(slot - 1) + level(slot)) / 2;
    return [x, idealY(x) - lift * LEVEL_Y] as const;
  });
}

const TIME_TICKS = [
  { x: 48, label: '10 PM' },
  { x: 140, label: '12 AM' },
  { x: 232, label: '2 AM' },
  { x: 324, label: '4 AM' },
  { x: 416, label: '6 AM' },
];

export function ThermalCurveSvg({ night }: ThermalCurveSvgProps) {
  const uid = useId().replace(/:/g, '');
  const strokeGradId = `os-stroke-${uid}`;
  const areaGradId = `os-area-${uid}`;
  const windowGradId = `os-win-${uid}`;
  const glowId = `os-glow-${uid}`;

  const gridStroke = 'rgba(10, 10, 10, 0.09)';
  const axisText = '#44444b';

  const { window: heat, slots } = night;
  const points = nightPoints(night);
  const path = smoothPath(points);
  const marker = heat ? points[heat.peak * 2 + 1] : undefined;

  // Warm the stroke only where the map is warm
  const warm = heat && (slots[heat.peak]?.level ?? 0) >= 3 ? '#E08659' : '#D9A441';
  const pctAt = (slot: number) => `${(slot / SLOTS) * 100}%`;
  const label = heat
    ? `${night.match_sub}, ${night.window_label}.`
    : `${night.match_sub}.`;

  return (
    <div
      className="os-curve-frame os-curve-frame-light"
      role="img"
      aria-label={`Example night from 10 PM to 6 AM, drawn from your answers. ${label}`}
    >
      <div className="os-curve-header">
        <span className="os-curve-title" style={{ color: axisText, textTransform: 'uppercase' }}>
          {night.match_sub}
        </span>
        <span className="os-curve-legend" style={{ color: axisText }}>
          <span className="os-curve-legend-item">
            <span className="os-curve-swatch-actual" aria-hidden="true" />
            Example night
          </span>
          <span className="os-curve-legend-item">
            <span className="os-curve-swatch-ideal" aria-hidden="true" />
            Ideal
          </span>
        </span>
      </div>

      <svg
        viewBox="0 18 440 172"
        className="os-curve-svg"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <linearGradient id={strokeGradId} gradientUnits="userSpaceOnUse" x1={X0} y1="0" x2={X1} y2="0">
            <stop offset="0%" stopColor="#4A8BC7" />
            {heat && (
              <>
                <stop offset={pctAt(Math.max(0, heat.start - 1))} stopColor="#5CA2DF" />
                <stop offset={pctAt(heat.peak + 0.5)} stopColor={warm} />
                <stop offset={pctAt(Math.min(SLOTS, heat.end + 1))} stopColor="#5CA2DF" />
              </>
            )}
            <stop offset="100%" stopColor="#4A8BC7" />
          </linearGradient>

          <linearGradient id={areaGradId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={heat ? warm : '#4A8BC7'} stopOpacity="0.14" />
            <stop offset="58%" stopColor="#4A8BC7" stopOpacity="0.05" />
            <stop offset="100%" stopColor="#4A8BC7" stopOpacity="0" />
          </linearGradient>

          <linearGradient id={windowGradId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor={warm} stopOpacity="0.2" />
            <stop offset="100%" stopColor={warm} stopOpacity="0.01" />
          </linearGradient>

          <filter id={glowId} x="-50%" y="-50%" width="200%" height="200%">
            <feGaussianBlur stdDeviation="3.5" result="blur" />
            <feMerge>
              <feMergeNode in="blur" />
              <feMergeNode in="SourceGraphic" />
            </feMerge>
          </filter>
        </defs>

        {/* Deep sleep target thermal band */}
        <rect
          x="48"
          y="124"
          width="368"
          height="40"
          rx="4"
          fill="rgba(74, 139, 199, 0.08)"
        />
        <text
          x="409"
          y="159"
          textAnchor="end"
          fill="#284f83"
          fontSize="8.5"
          fontFamily="var(--font-mono)"
          fontWeight="500"
        >
          Cool zone
        </text>

        {/* The same window the result page states */}
        {heat && (
          <rect
            x={X0 + heat.start * SLOT_W}
            y="22"
            width={(heat.end - heat.start) * SLOT_W}
            height="142"
            rx="6"
            fill={`url(#${windowGradId})`}
          />
        )}

        {/* Horizontal grid lines */}
        <line x1="48" y1="64" x2="416" y2="64" stroke={gridStroke} strokeWidth="1" />
        <line x1="48" y1="104" x2="416" y2="104" stroke={gridStroke} strokeWidth="1" />
        <line x1="48" y1="142" x2="416" y2="142" stroke={gridStroke} strokeWidth="1" />
        <line x1="48" y1="164" x2="416" y2="164" stroke={gridStroke} strokeWidth="1" />

        {/* Y-axis direction, no figures */}
        <text
          x="40"
          y="67.5"
          textAnchor="end"
          fill={axisText}
          fontSize="10"
          fontFamily="var(--font-mono)"
          fontWeight="500"
          style={TABULAR_NUMS_STYLE}
        >
          Warm
        </text>
        <text
          x="40"
          y="145.5"
          textAnchor="end"
          fill={axisText}
          fontSize="10"
          fontFamily="var(--font-mono)"
          fontWeight="500"
          style={TABULAR_NUMS_STYLE}
        >
          Cool
        </text>

        {/* Soft area wash under curve */}
        <path d={`${path} L ${X1} ${FLOOR_Y} L ${X0} ${FLOOR_Y} Z`} fill={`url(#${areaGradId})`} />

        {/* Ideal cooling baseline */}
        <path
          d={IDEAL_PATH}
          fill="none"
          stroke="rgba(40, 79, 131, 0.52)"
          strokeWidth="1.5"
          strokeDasharray="4 4"
          strokeLinecap="round"
        />

        {/* Example night, inferred from the answers */}
        <path
          d={path}
          pathLength={1}
          fill="none"
          stroke={`url(#${strokeGradId})`}
          strokeWidth="2.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="os-curve-path-animated"
        />

        {marker && (
          <>
            <line
              x1={marker[0]}
              y1={marker[1] + 6}
              x2={marker[0]}
              y2={FLOOR_Y}
              stroke="rgba(168, 74, 28, 0.45)"
              strokeWidth="1"
              strokeDasharray="2 3"
            />
            <circle
              cx={marker[0]}
              cy={marker[1]}
              r="9"
              fill={warm}
              fillOpacity="0.36"
              className="os-curve-pulse-ring"
            />
            <circle
              cx={marker[0]}
              cy={marker[1]}
              r="4.6"
              fill={warm}
              stroke="#ffffff"
              strokeWidth="1.8"
              filter={`url(#${glowId})`}
            />
            {/* Label sits above the peak, with a halo so the grid never cuts through it */}
            <text
              x={marker[0]}
              y={marker[1] - 16}
              textAnchor="middle"
              fill="#0a0a0a"
              stroke="#fbf3ef"
              strokeWidth="3"
              strokeLinejoin="round"
              paintOrder="stroke"
              fontSize="10"
              fontFamily="var(--font-sans)"
              fontWeight="700"
            >
              {night.callout}
            </text>
          </>
        )}

        {/* X-axis mono timestamps */}
        {TIME_TICKS.map((tick) => (
          <g key={tick.label}>
            <line
              x1={tick.x}
              y1="164"
              x2={tick.x}
              y2="169"
              stroke={gridStroke}
              strokeWidth="1"
            />
            <text
              x={tick.x}
              y="185"
              textAnchor="middle"
              fill={axisText}
              fontSize="10"
              fontFamily="var(--font-mono)"
              fontWeight="500"
              style={TABULAR_NUMS_STYLE}
            >
              {tick.label}
            </text>
          </g>
        ))}
      </svg>
    </div>
  );
}

export default ThermalCurveSvg;
