import type { FunnelStage } from '../../api/types';
import { fmtInt, fmtPct, mediaQuery } from '../../pages/team/shared';
import { RankedBars } from './RankedBars';

export const useStacked = mediaQuery('(max-width: 640px)');
const W = 600;
const H = 100;

/** Stepped funnel silhouette, geometry ported from Cosene `insights/retention.tsx`. */
function funnelPath(heights: number[]) {
  const col = W / heights.length;
  let d = `M0,${heights[0]}`;
  for (let i = 0; i < heights.length - 1; i++) {
    const x = (i + 1) * col;
    const y = heights[i]!;
    const next = heights[i + 1]!;
    const diff = next - y;
    if (Math.abs(diff) < 0.5) {
      d += ` L${x},${next}`;
      continue;
    }
    const dir = Math.sign(diff);
    const r = Math.min(4.5, Math.abs(diff) / 2, col * 0.14);
    d += ` L${x - r},${y} Q${x},${y} ${x},${y + dir * r} L${x},${next - dir * r} Q${x},${next} ${x + r},${next}`;
  }
  return `${d} L${W},${heights.at(-1)} L${W},${H} L0,${H} Z`;
}

export function FunnelShape({ stages, leakLabel, picked, onPick }: {
  stages: FunnelStage[];
  leakLabel?: string;
  picked?: number;
  onPick?: (index: number) => void;
}) {
  const stacked = useStacked();
  const first = stages[0]?.count ?? 0;
  const columns = stages.map((stage, i) => {
    const prev = stages[i - 1];
    return {
      ...stage,
      // The report withholds a share of fewer than 20 people, so it is never worked out again here
      rate: !prev ? null : stage.step_conversion_pct != null ? fmtPct(stage.step_conversion_pct / 100, 0) : 'n/a',
      hot: Boolean(prev && leakLabel === `${prev.label} → ${stage.label}`),
    };
  });

  if (stacked) {
    return (
      <RankedBars
        label="Funnel"
        picked={picked}
        onPick={onPick}
        rows={columns.map((c) => ({ label: c.label, value: c.count, note: c.rate ?? undefined, hot: c.hot ? 'Biggest drop' : undefined }))}
      />
    );
  }
  return (
    <div className="ix-funnel" data-pick={onPick ? true : undefined}>
      <ol style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))` }}>
        {columns.map((c, i) => (
          <li key={c.stage_key} data-hot={c.hot || undefined}>
            {onPick && <button type="button" aria-pressed={picked === i} aria-label={c.label} onClick={() => onPick(i)} />}
            <span className="ix-funnel-label">{c.label}{c.hot && <small className="ix-marker">Biggest drop</small>}</span>
            <span className="ix-tile-reading">
              <span className="ix-tile-value">{fmtInt(c.count)}</span>
              {c.rate && <span className="ix-delta" data-tone={c.hot ? 'bad' : undefined} title="Conversion from the previous stage">{c.rate}</span>}
            </span>
          </li>
        ))}
      </ol>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="ix-funnel-fill" x1="0" x2="1" y1="0" y2="0.3">
            <stop offset="0%" stopColor="#a89eea" />
            <stop offset="56%" stopColor="#afbdf2" />
            <stop offset="100%" stopColor="#badedc" />
          </linearGradient>
        </defs>
        <path d={funnelPath(stages.map((s) => H - Math.min(1, s.count / Math.max(1, first)) * (H - 4)))} fill="url(#ix-funnel-fill)" stroke="#334155" vectorEffect="non-scaling-stroke" />
      </svg>
    </div>
  );
}
