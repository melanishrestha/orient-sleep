import type { ReactNode } from 'react';
import { Meter } from './Meter';
import { MIN_SAMPLE, missingPeople, needMore, TOO_EARLY } from './shared';

/** One tap-to-open home for a card's exact statistics. */
export function Details({ rows, note, context, label = 'Details' }: {
  rows: Array<[term: string, value: ReactNode]>;
  note?: string;
  label?: string;
  context?: string;
}) {
  return (
    <details className="ci-more">
      <summary>{label}{context && <span className="ci-sr-only"> for {context}</span>}</summary>
      <dl>
        {rows.map(([term, value], i) => <div key={`${term}-${i}`}><dt>{term}</dt><dd>{value}</dd></div>)}
      </dl>
      {note && <p>{note}</p>}
    </details>
  );
}

/** The "not enough data" state: how far along, and how many more people it takes.
 *  `short` drops the lead-in where a heading already says there is not enough data. */
export function NeedMore({ counts, need = MIN_SAMPLE, short = false }: { counts: number[]; need?: number; short?: boolean }) {
  const total = counts.length * need;
  const text = needMore(counts, need);
  return (
    <span className="ci-need">
      <Meter value={total - missingPeople(counts, need)} max={total} tone="muted" />
      <span>{short ? text.replace(`${TOO_EARLY} · `, '') : text}</span>
    </span>
  );
}
