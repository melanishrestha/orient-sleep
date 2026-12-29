import type { CSSProperties } from 'react';
import type { IntentSignalRow } from '../../api/types';
import { BRANCH_LABELS, fmtPoints } from '../../pages/team/shared';
import { pickNiceAxisStep } from './chartMath';

const signed = (v: number, digits = 1) => `${v > 0 ? '+' : ''}${v.toFixed(digits)}`;
export const signalKey = (row: IntentSignalRow) => `${row.question_key}-${row.branch_key}-${row.answer_index}`;

/** Diverging lift bars around zero with their 95% interval. Callers pass only sample-gated rows. */
export function SignalBars({ rows }: { rows: IntentSignalRow[] }) {
  const bounds = rows.flatMap((r) => [r.lift_pp, r.ci_low_pp, r.ci_high_pp, 0]);
  const min = Math.min(...bounds);
  const max = Math.max(...bounds);
  const step = pickNiceAxisStep(max - min, 5);
  const lo = min - (max - min) * 0.02;
  const span = (max - min) * 1.04 || 1;
  const at = (v: number) => (100 * (v - lo)) / span;
  const ticks: number[] = [];
  for (let t = Math.ceil(min / step) * step; t <= max; t += step) ticks.push(t);

  return (
    <div className="ix-signals">
      <ul>
        {rows.map((row) => {
          const up = row.lift_pp >= 0;
          const tone = !row.fdr_significant ? undefined : up ? 'good' : 'bad';
          const question = row.step_index === 1
            ? `Q2 ${BRANCH_LABELS[row.branch_key] ?? row.branch_key}`
            : `Q${row.step_index + 1}`;
          const ci = `95% CI ${signed(row.ci_low_pp)} to ${signed(row.ci_high_pp)} pp`;
          return (
            <li key={signalKey(row)} data-tone={tone} title={`${ci}${row.step_index === 1 ? ' (within-branch)' : ''} · n=${row.mature_random_n}`}>
              <span className="ix-signal-name">{row.short_tag}<small>{question}</small></span>
              <span
                className="ix-signal-track"
                role="img"
                aria-label={`${row.fdr_significant ? 'Strong evidence' : 'Could be luck'}, likely range ${fmtPoints(row.ci_low_pp)} to ${fmtPoints(row.ci_high_pp)} points`}
                style={{
                  '--zero': `${at(0)}%`,
                  '--from': `${at(Math.min(0, row.lift_pp))}%`,
                  '--size': `${(100 * Math.abs(row.lift_pp)) / span}%`,
                  '--lo': `${at(row.ci_low_pp)}%`,
                  '--ci': `${(100 * (row.ci_high_pp - row.ci_low_pp)) / span}%`,
                } as CSSProperties}
              >
                {ticks.map((t) => <u key={t} style={{ left: `${at(t)}%` }} data-zero={Math.abs(t) < 1e-6 || undefined} />)}
                <i data-up={up || undefined} />
                <b />
              </span>
              <span className="ix-signal-value">{fmtPoints(row.lift_pp)}</span>
            </li>
          );
        })}
      </ul>
      <div className="ix-signal-axis" aria-hidden="true">
        <span>{ticks.map((t) => <em key={t} style={{ left: `${at(t)}%` }}>{Math.abs(t) < 1e-6 ? '0' : signed(t, 0)}</em>)}</span>
      </div>
    </div>
  );
}
