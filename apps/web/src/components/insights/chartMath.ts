/** Geometry and axis helpers ported from Cosene Insights (`insights/shared.tsx`). */

export type AxisUnit = '$' | '%' | 'count';
type Point = readonly [number, number];

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function monotoneSpline(pts: readonly Point[]): string {
  const n = pts.length;
  if (n === 0) return '';
  const at = (i: number) => pts[i]!;
  if (n <= 2) return pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x},${y}`).join(' ');

  const dx: number[] = [];
  const m: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dxi = at(i + 1)[0] - at(i)[0];
    dx.push(dxi);
    m.push(dxi === 0 ? 0 : (at(i + 1)[1] - at(i)[1]) / dxi);
  }
  const t = pts.map((_, i) => {
    if (i === 0) return m[0]!;
    if (i === n - 1) return m[n - 2]!;
    return m[i - 1]! * m[i]! <= 0 ? 0 : (m[i - 1]! + m[i]!) / 2;
  });
  for (let i = 0; i < n - 1; i++) {
    if (m[i] === 0) {
      t[i] = 0;
      t[i + 1] = 0;
      continue;
    }
    const a = t[i]! / m[i]!;
    const b = t[i + 1]! / m[i]!;
    const s = a * a + b * b;
    if (s > 9) {
      const k = 3 / Math.sqrt(s);
      t[i] = k * a * m[i]!;
      t[i + 1] = k * b * m[i]!;
    }
  }
  let d = `M${at(0)[0].toFixed(1)},${at(0)[1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i]! / 3;
    const [x0, y0] = at(i);
    const [x1, y1] = at(i + 1);
    d += ` C${(x0 + h).toFixed(1)},${(y0 + t[i]! * h).toFixed(1)} ${(x1 - h).toFixed(1)},${(y1 - t[i + 1]! * h).toFixed(1)} ${x1.toFixed(1)},${y1.toFixed(1)}`;
  }
  return d;
}

/** Bar rounded at its value end. `h` is negative for a bar hanging below the baseline. */
export function roundedBarPath(x: number, base: number, w: number, h: number, rInput = 3): string {
  if (h === 0 || w <= 0) return '';
  const r = Math.min(rInput, w / 2, Math.abs(h));
  const end = base - h;
  const inner = end + Math.sign(h) * r;
  return `M${x},${base} V${inner} Q${x},${end} ${x + r},${end} H${x + w - r} Q${x + w},${end} ${x + w},${inner} V${base} Z`;
}

export function pickNiceAxisStep(span: number, targetIntervals: number, integerOnly = false): number {
  const raw = Math.max(1e-6, span) / Math.max(1, targetIntervals);
  const exp = 10 ** Math.floor(Math.log10(raw));
  const frac = raw / exp;
  // A 2.5 step has no whole-number form below ten, so counts go straight to 5.
  const quarter = !integerOnly || exp >= 10;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : quarter && frac <= 2.5 ? 2.5 : frac <= 5 ? 5 : 10;
  const step = Number((nice * exp).toPrecision(6));
  return integerOnly ? Math.max(1, step) : step;
}

/** Axis that always contains zero and ends on labeled gridlines, so shapes stay proportional. */
export function buildAxis(values: readonly number[], unit: AxisUnit, cap?: number) {
  const max = Math.max(0, ...values);
  const min = Math.min(0, ...values);
  const fixed = cap !== undefined && max <= cap ? cap : undefined;
  const span = (fixed ?? max) - min;
  const step = span > 0 ? pickNiceAxisStep(span * (fixed ? 1 : 1.08), 4, unit === 'count') : 1;
  const above = (v: number) => Math.ceil(v / step - 1e-9);
  const lo = Math.floor((min * 1.04) / step + 1e-9);
  // A share never needs headroom past 100%.
  const top = unit === '%' && max <= 100 ? Math.min(above(max * 1.04), above(100)) : above(max * 1.04);
  const hi = fixed ? above(fixed) : Math.max(lo + 1, top);
  const ticks = Array.from({ length: hi - lo + 1 }, (_, i) => Number(((lo + i) * step).toPrecision(6)));
  return {
    ticks,
    step,
    yAt: (v: number, y: number, height: number) => y + (1 - (v / step - lo) / (hi - lo)) * height,
  };
}

/** Percent axis between two multiples of 25, for lines that all sit far above zero. Both ends get a gridline. */
export function buildWindow(lo: number, hi: number) {
  const step = [5, 10, 25].find((s) => (hi - lo) / s <= 5) ?? 25;
  const ticks = Array.from({ length: (hi - lo) / step + 1 }, (_, i) => lo + i * step);
  return { ticks, step, yAt: (v: number, y: number, height: number) => y + (1 - (v - lo) / (hi - lo)) * height };
}

const SCALES = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']] as const;

/** Exact tick text: a tick never rounds to a number its gridline is not on. */
export function formatAxisTick(value: number, unit: AxisUnit, step: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  const [scale, suffix] = SCALES.find(([size]) => abs >= size && (unit === 'count' || abs >= 1e4)) ?? [1, ''];
  const scaled = Number((abs / scale).toPrecision(6));
  if (unit === '$') {
    const decimals = String(step).split('.')[1]?.length ?? 0;
    return `${sign}$${scale === 1 && decimals ? scaled.toFixed(Math.max(2, decimals)) : scaled.toLocaleString('en-US')}${suffix}`;
  }
  return sign + scaled.toLocaleString('en-US', { maximumFractionDigits: 6 }) + suffix + (unit === '%' ? '%' : '');
}
