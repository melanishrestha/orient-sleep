import { useId } from 'react';
import type { CSSProperties } from 'react';
import '../styles/consumer.css';

const TABULAR_NUMS_STYLE: CSSProperties = {
  fontVariantNumeric: 'tabular-nums',
};

export type ThermalCurveProfile =
  | 'hero'
  | 'heat_spike'
  | 'rem_3am'
  | 'delayed_onset'
  | 'flat_recovery';

interface ThermalCurveSvgProps {
  profile?: string;
  theme?: 'dark' | 'light';
  animated?: boolean;
  className?: string;
}

interface ProfileSpec {
  title: string;
  path: string;
  areaPath: string;
  markerX: number;
  markerY: number;
  windowStartX: number;
  windowWidth: number;
  annotation: string;
  metric: string;
  calloutText: string;
  calloutAlign: 'left' | 'right';
}

const IDEAL_PATH =
  'M 48 64 C 86 68, 110 128, 156 140 C 206 151, 262 149, 314 136 C 358 125, 386 96, 416 74';

const PROFILES: Record<ThermalCurveProfile, ProfileSpec> = {
  hero: {
    title: 'CORE-PROXY THERMAL TRACE · 10 PM – 6 AM',
    path: 'M 48 64 C 84 68, 108 126, 154 138 C 194 148, 228 142, 254 118 C 270 103, 279 84, 289 84 C 302 84, 314 112, 336 122 C 364 134, 390 100, 416 74',
    areaPath:
      'M 48 64 C 84 68, 108 126, 154 138 C 194 148, 228 142, 254 118 C 270 103, 279 84, 289 84 C 302 84, 314 112, 336 122 C 364 134, 390 100, 416 74 L 416 164 L 48 164 Z',
    markerX: 289,
    markerY: 84,
    windowStartX: 258,
    windowWidth: 62,
    annotation: '3:14 AM · Thermal wake-up window',
    metric: '+0.6°C rebound',
    calloutText: '3:14 AM',
    calloutAlign: 'left',
  },
  heat_spike: {
    title: 'HEAT-TRAP SIGNATURE · 10 PM – 6 AM',
    path: 'M 48 62 C 80 68, 106 116, 142 126 C 172 134, 192 104, 210 78 C 216 69, 221 64, 228 65 C 244 68, 258 106, 284 114 C 322 125, 368 108, 416 72',
    areaPath:
      'M 48 62 C 80 68, 106 116, 142 126 C 172 134, 192 104, 210 78 C 216 69, 221 64, 228 65 C 244 68, 258 106, 284 114 C 322 125, 368 108, 416 72 L 416 164 L 48 164 Z',
    markerX: 224,
    markerY: 65,
    windowStartX: 194,
    windowWidth: 64,
    annotation: '1:48 AM · Trapped mattress heat spike',
    metric: '+0.8°C microclimate rise',
    calloutText: '1:48 AM',
    calloutAlign: 'right',
  },
  rem_3am: {
    title: 'REM THERMAL DRIFT · 10 PM – 6 AM',
    path: 'M 48 64 C 86 68, 112 130, 158 140 C 204 150, 238 144, 260 116 C 272 100, 280 78, 289 78 C 301 78, 314 108, 336 122 C 364 138, 388 102, 416 74',
    areaPath:
      'M 48 64 C 86 68, 112 130, 158 140 C 204 150, 238 144, 260 116 C 272 100, 280 78, 289 78 C 301 78, 314 108, 336 122 C 364 138, 388 102, 416 74 L 416 164 L 48 164 Z',
    markerX: 289,
    markerY: 78,
    windowStartX: 258,
    windowWidth: 62,
    annotation: '3:14 AM · Thermal wake-up window',
    metric: 'REM cooling pause',
    calloutText: '3:14 AM',
    calloutAlign: 'left',
  },
  delayed_onset: {
    title: 'DELAYED CORE COOLING · 10 PM – 6 AM',
    path: 'M 48 56 C 78 55, 106 58, 129 63 C 162 70, 184 126, 224 136 C 266 146, 304 140, 344 122 C 374 108, 396 90, 416 76',
    areaPath:
      'M 48 56 C 78 55, 106 58, 129 63 C 162 70, 184 126, 224 136 C 266 146, 304 140, 344 122 C 374 108, 396 90, 416 76 L 416 164 L 48 164 Z',
    markerX: 129,
    markerY: 63,
    windowStartX: 78,
    windowWidth: 74,
    annotation: '11:45 PM · Delayed 1°C core drop',
    metric: '+65 min onset lag',
    calloutText: '11:45 PM',
    calloutAlign: 'right',
  },
  flat_recovery: {
    title: 'SHALLOW THERMAL TROUGH · 10 PM – 6 AM',
    path: 'M 48 68 C 88 74, 118 108, 160 112 C 192 115, 212 104, 234 110 C 256 116, 270 100, 288 104 C 308 108, 326 114, 356 108 C 382 103, 398 96, 416 90',
    areaPath:
      'M 48 68 C 88 74, 118 108, 160 112 C 192 115, 212 104, 234 110 C 256 116, 270 100, 288 104 C 308 108, 326 114, 356 108 C 382 103, 398 96, 416 90 L 416 164 L 48 164 Z',
    markerX: 288,
    markerY: 104,
    windowStartX: 236,
    windowWidth: 96,
    annotation: '3:10 AM · Silent micro-arousal band',
    metric: 'Shallow -0.4°C trough',
    calloutText: '3:10 AM',
    calloutAlign: 'left',
  },
};

const TIME_TICKS = [
  { x: 48, label: '10 PM' },
  { x: 140, label: '12 AM' },
  { x: 232, label: '2 AM' },
  { x: 324, label: '4 AM' },
  { x: 416, label: '6 AM' },
];

function normalizeProfile(profile?: string): ThermalCurveProfile {
  if (
    profile === 'hero' ||
    profile === 'heat_spike' ||
    profile === 'rem_3am' ||
    profile === 'delayed_onset' ||
    profile === 'flat_recovery'
  ) {
    return profile;
  }
  return 'hero';
}

export function ThermalCurveSvg({
  profile = 'hero',
  theme = 'dark',
  animated = true,
  className = '',
}: ThermalCurveSvgProps) {
  const uid = useId().replace(/:/g, '');
  const activeProfile = normalizeProfile(profile);
  const spec = PROFILES[activeProfile];
  const isDark = theme === 'dark';

  const strokeGradId = `os-stroke-${uid}`;
  const areaGradId = `os-area-${uid}`;
  const windowGradId = `os-win-${uid}`;
  const glowId = `os-glow-${uid}`;

  const gridStroke = isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(10, 10, 10, 0.09)';
  const axisText = isDark ? 'rgba(247, 247, 247, 0.78)' : '#44444b';
  const headerMutedText = isDark ? 'rgba(247, 247, 247, 0.72)' : '#44444b';
  const bandFill = isDark ? 'rgba(74, 139, 199, 0.11)' : 'rgba(74, 139, 199, 0.08)';
  const bandLabelFill = isDark ? 'rgba(154, 204, 245, 0.84)' : '#284f83';
  const idealStroke = isDark ? 'rgba(108, 168, 224, 0.56)' : 'rgba(40, 79, 131, 0.52)';
  const calloutFill = isDark ? '#141821' : '#ffffff';
  const calloutStroke = isDark ? 'rgba(224, 134, 89, 0.75)' : 'rgba(168, 74, 28, 0.58)';
  const calloutTextColor = isDark ? '#f7f7f7' : '#0a0a0a';
  const guideStroke = isDark ? 'rgba(224, 134, 89, 0.55)' : 'rgba(168, 74, 28, 0.45)';
  const markerRingStroke = isDark ? '#0b0d12' : '#ffffff';
  const metricTextColor = isDark ? '#e08659' : 'var(--accent-ember)';

  // Align the warm ember gradient stop dynamically to the actual disruption hour
  const peakPct = Math.max(14, Math.min(86, Math.round(((spec.markerX - 48) / 368) * 100)));
  const prePeakPct = Math.max(4, peakPct - 18);
  const postPeakPct = Math.min(96, peakPct + 20);

  const labelBoxWidth = 72;
  const labelBoxHeight = 22;
  const labelBoxX =
    spec.calloutAlign === 'right'
      ? Math.min(spec.markerX + 14, 416 - labelBoxWidth)
      : Math.max(spec.markerX - labelBoxWidth - 14, 52);
  const labelBoxY = Math.max(spec.markerY - 32, 16);
  const stemStartX =
    spec.calloutAlign === 'right' ? labelBoxX : labelBoxX + labelBoxWidth;
  const stemStartY = labelBoxY + labelBoxHeight / 2;

  return (
    <div
      className={`os-curve-frame ${isDark ? 'os-curve-frame-dark' : 'os-curve-frame-light'} ${className}`.trim()}
      role="img"
      aria-label={`Overnight core-proxy temperature curve from 10 PM to 6 AM showing ${spec.annotation}`}
    >
      <div className="os-curve-header">
        <span className="os-curve-title" style={{ color: headerMutedText }}>
          {spec.title}
        </span>
        <span className="os-curve-legend" style={{ color: headerMutedText }}>
          <span className="os-curve-legend-item">
            <span className="os-curve-swatch-actual" aria-hidden="true" />
            Core-proxy
          </span>
          <span className="os-curve-legend-item">
            <span className="os-curve-swatch-ideal" aria-hidden="true" />
            Ideal -1°C
          </span>
        </span>
      </div>

      <svg
        viewBox="0 0 440 198"
        className="os-curve-svg"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <linearGradient id={strokeGradId} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#4A8BC7" />
            <stop offset={`${prePeakPct}%`} stopColor="#5CA2DF" />
            <stop offset={`${peakPct}%`} stopColor="#E08659" />
            <stop offset={`${postPeakPct}%`} stopColor="#5CA2DF" />
            <stop offset="100%" stopColor="#4A8BC7" />
          </linearGradient>

          <linearGradient id={areaGradId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#D47E52" stopOpacity={isDark ? '0.2' : '0.14'} />
            <stop offset="58%" stopColor="#4A8BC7" stopOpacity={isDark ? '0.09' : '0.05'} />
            <stop offset="100%" stopColor="#4A8BC7" stopOpacity="0" />
          </linearGradient>

          <linearGradient id={windowGradId} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#D47E52" stopOpacity={isDark ? '0.24' : '0.17'} />
            <stop offset="100%" stopColor="#D47E52" stopOpacity="0.01" />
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
          height="32"
          rx="4"
          fill={bandFill}
        />
        <text
          x="56"
          y="151.5"
          textAnchor="start"
          fill={bandLabelFill}
          fontSize="8.5"
          fontFamily="var(--font-mono)"
          fontWeight="500"
          letterSpacing="0.09em"
        >
          DEEP COOLING ZONE
        </text>

        {/* Subtle ember disruption window highlight */}
        <rect
          x={spec.windowStartX}
          y="22"
          width={spec.windowWidth}
          height="142"
          rx="6"
          fill={`url(#${windowGradId})`}
        />

        {/* Horizontal grid lines */}
        <line x1="48" y1="64" x2="416" y2="64" stroke={gridStroke} strokeWidth="1" />
        <line x1="48" y1="104" x2="416" y2="104" stroke={gridStroke} strokeWidth="1" />
        <line x1="48" y1="142" x2="416" y2="142" stroke={gridStroke} strokeWidth="1" />
        <line x1="48" y1="164" x2="416" y2="164" stroke={gridStroke} strokeWidth="1" />

        {/* Y-axis temperature reference labels */}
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
          Base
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
          -1.0°
        </text>

        {/* Soft area wash under curve */}
        <path d={spec.areaPath} fill={`url(#${areaGradId})`} />

        {/* Ideal 1°C circadian cooling baseline */}
        <path
          d={IDEAL_PATH}
          fill="none"
          stroke={idealStroke}
          strokeWidth="1.5"
          strokeDasharray="4 4"
          strokeLinecap="round"
        />

        {/* Primary measured thermal trace */}
        <path
          key={activeProfile}
          d={spec.path}
          pathLength={1}
          fill="none"
          stroke={`url(#${strokeGradId})`}
          strokeWidth="2.9"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={animated ? 'os-curve-path-animated' : undefined}
        />

        {/* Vertical guide drop from disruption peak */}
        <line
          x1={spec.markerX}
          y1={spec.markerY + 6}
          x2={spec.markerX}
          y2="164"
          stroke={guideStroke}
          strokeWidth="1"
          strokeDasharray="2 3"
        />

        {/* Sightline connector from callout pill to peak */}
        <line
          x1={stemStartX}
          y1={stemStartY}
          x2={spec.markerX}
          y2={spec.markerY}
          stroke={guideStroke}
          strokeWidth="1"
        />

        {/* Glowing ember disruption marker */}
        <circle
          cx={spec.markerX}
          cy={spec.markerY}
          r="9"
          fill="rgba(212, 126, 82, 0.36)"
          className={animated ? 'os-curve-pulse-ring' : undefined}
        />
        <circle
          cx={spec.markerX}
          cy={spec.markerY}
          r="4.6"
          fill="#E08659"
          stroke={markerRingStroke}
          strokeWidth="1.8"
          filter={`url(#${glowId})`}
        />

        {/* Inline time pill near peak */}
        <g>
          <rect
            x={labelBoxX}
            y={labelBoxY}
            width={labelBoxWidth}
            height={labelBoxHeight}
            rx={labelBoxHeight / 2}
            fill={calloutFill}
            stroke={calloutStroke}
            strokeWidth="1"
          />
          <text
            x={labelBoxX + labelBoxWidth / 2}
            y={labelBoxY + 14.5}
            textAnchor="middle"
            fill={calloutTextColor}
            fontSize="10"
            fontFamily="var(--font-mono)"
            fontWeight="600"
            letterSpacing="0.01em"
            style={TABULAR_NUMS_STYLE}
          >
            {spec.calloutText}
          </text>
        </g>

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

      <div className="os-curve-callout">
        <span
          className="os-curve-badge"
          style={{ color: calloutTextColor, ...TABULAR_NUMS_STYLE }}
        >
          <span className="os-curve-badge-dot" aria-hidden="true" />
          {spec.annotation}
        </span>
        <span
          className="os-curve-metric"
          style={{ color: metricTextColor, ...TABULAR_NUMS_STYLE }}
        >
          {spec.metric}
        </span>
      </div>
    </div>
  );
}

export default ThermalCurveSvg;
