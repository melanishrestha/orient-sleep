import type { CSSProperties } from 'react';
import type { Metric } from './metrics';

/** One card of selectable metric tiles, ported from Cosene `VolumeTile`. */
export function MetricTiles({ metrics, selected, onSelect }: {
  metrics: Metric[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <section className="ix-tiles" aria-label="Metrics">
      {metrics.map(({ id, label, color, icon, value, note, delta, tone, chart }) => (
        <button
          key={id}
          type="button"
          className="ix-tile"
          data-metric={id}
          style={{ '--metric-color': color } as CSSProperties}
          disabled={!chart}
          aria-pressed={selected === id}
          aria-controls={chart ? 'ix-chart' : undefined}
          onClick={() => onSelect(id)}
        >
          <span className="ix-tile-name">
            <svg viewBox="0 0 16 16" fill="none" stroke={color} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {icon}
            </svg>
            {label}
          </span>
          <span className="ix-tile-reading">
            <span className="ix-tile-value" data-tone={value === 'n/a' ? 'none' : tone}>{value}</span>
            {delta && (
              <span className="ix-delta" data-tone={delta.sign === 'up' ? 'good' : 'bad'} title={delta.title}>
                <i data-sign={delta.sign} aria-hidden="true" />{delta.sign === 'down' && '-'}{delta.text}
              </span>
            )}
            {note && <span className="ix-delta">{note}</span>}
          </span>
        </button>
      ))}
    </section>
  );
}
