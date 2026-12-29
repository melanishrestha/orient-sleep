import type { CSSProperties } from 'react';
import { fmtInt } from '../../pages/team/shared';

export interface RankedRow { label: string; value: number; text?: string; note?: string; hot?: boolean }

/** Ranked horizontal bars, ported from Cosene `DistributionRows`. */
export function RankedBars({ rows, label }: { rows: RankedRow[]; label: string }) {
  const largest = Math.max(...rows.map((row) => row.value)) || 1;
  return (
    <ul className="ix-rank" aria-label={label}>
      {rows.map((row) => (
        <li key={row.label} data-hot={row.hot || undefined} style={{ '--share': `${(100 * Math.max(0, row.value)) / largest}%` } as CSSProperties}>
          <span className="ix-rank-label">{row.label}</span>
          <span className="ix-rank-track" aria-hidden="true"><i /></span>
          <span className="ix-rank-value">{row.text ?? fmtInt(row.value)}{row.note && <small>{row.note}</small>}</span>
        </li>
      ))}
    </ul>
  );
}
