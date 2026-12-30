import type { CSSProperties } from 'react';
import { fmtInt } from '../../pages/team/shared';

export interface RankedRow { id?: string; color?: string; label: string; value: number; text?: string; note?: string; hot?: string }

/** Ranked horizontal bars, ported from Cosene `DistributionRows`. */
export function RankedBars({ rows, label, picked, onPick }: {
  rows: RankedRow[];
  label: string;
  picked?: number;
  onPick?: (index: number) => void;
}) {
  const largest = Math.max(...rows.map((row) => row.value)) || 1;
  // An empty note keeps every value in the same column.
  const noted = rows.some((row) => row.note);
  return (
    <ul className="ix-rank" aria-label={label}>
      {rows.map((row, i) => {
        const cells = (
          <>
            <span className="ix-rank-label">{row.label}{row.hot && <small className="ix-marker">{row.hot}</small>}</span>
            <span className="ix-rank-track" aria-hidden="true"><i /></span>
            <span className="ix-rank-value">{row.text ?? fmtInt(row.value)}{noted && <small>{row.note}</small>}</span>
          </>
        );
        return (
          <li
            key={row.id ?? row.label}
            data-hot={row.hot || undefined}
            style={{
              '--share': `${(100 * Math.max(0, row.value)) / largest}%`,
              ...(row.color && { '--metric-color': row.color }),
            } as CSSProperties}
          >
            {onPick
              ? <button type="button" aria-pressed={picked === i} onClick={() => onPick(i)}>{cells}</button>
              : cells}
          </li>
        );
      })}
    </ul>
  );
}
