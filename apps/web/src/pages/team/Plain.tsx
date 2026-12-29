import type { ReactNode } from 'react';
import { Meter } from './Meter';
import { MIN_SAMPLE, missingPeople, needMore } from './shared';

/** One tap-to-open home for a card's exact statistics. */
export function Details({ rows, note, label = 'Details' }: {
  rows: Array<[term: string, value: ReactNode]>;
  note?: string;
  label?: string;
}) {
  return (
    <details className="ci-more">
      <summary>{label}</summary>
      <dl>
        {rows.map(([term, value], i) => <div key={`${term}-${i}`}><dt>{term}</dt><dd>{value}</dd></div>)}
      </dl>
      {note && <p>{note}</p>}
    </details>
  );
}

/** The "not enough data" state: how far along, and how many more people it takes. */
export function NeedMore({ counts, need = MIN_SAMPLE }: { counts: number[]; need?: number }) {
  const total = counts.length * need;
  return (
    <span className="ci-need">
      <Meter value={total - missingPeople(counts, need)} max={total} tone="muted" />
      <span>{needMore(counts, need)}</span>
    </span>
  );
}
