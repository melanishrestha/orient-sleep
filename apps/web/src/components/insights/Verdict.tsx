import { useState, type ReactNode } from 'react';
import type { TeamReport, VerdictOverall } from '../../api/types';
import { Details } from '../../pages/team/Plain';
import { fmtInt } from '../../pages/team/shared';
import { ConfidenceWhisker } from '../ConfidenceWhisker';
import { RankedBars } from './RankedBars';
import type { useVerdict, Evidence, VerdictLine, VerdictLists } from './verdictData';

type Tone = 'good' | 'bad' | 'open' | 'mixed' | 'wait';

const STATUS: Record<VerdictOverall, { label: string; tone: Tone }> = {
  working: { label: 'Working', tone: 'good' },
  mixed: { label: 'Mixed', tone: 'mixed' },
  not_working: { label: 'Not working', tone: 'bad' },
  too_early: { label: 'Too early to tell', tone: 'wait' },
};

/** Each state has its own shape, so it reads without colour. */
const SHAPES: Record<Tone, ReactNode> = {
  good: <path d="m4 8.4 2.7 2.7L12 5.4" />,
  bad: <path d="m4.8 4.8 6.4 6.4m0-6.4-6.4 6.4" />,
  open: <path d="M6 6.2a2 2 0 1 1 2.9 1.8c-.6.3-.9.7-.9 1.3m0 2.3v.1" />,
  mixed: <path d="M3 9.2c1.6-3.4 3.4-3.4 5-1.2s3.4 2.2 5-1.2" />,
  wait: <path d="M8 4.8V8l2.2 1.4M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0Z" />,
};

function Mark({ tone, children }: { tone: Tone | 'next'; children?: ReactNode }) {
  return (
    <span className="vd-mark" data-mark={tone} aria-hidden="true">
      {tone === 'next' ? children : (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          {SHAPES[tone]}
        </svg>
      )}
    </span>
  );
}

function Proof({ evidence: { notes, bars, points, rows, method }, label }: { evidence: Evidence; label: string }) {
  return (
    <div className="vd-evidence">
      {bars.length > 0
        ? <RankedBars rows={bars} label={label} />
        : points && <ConfidenceWhisker {...points} />}
      {notes.map((note) => <p key={note}>{note}</p>)}
      {rows.length > 0 && <Details context={label} rows={rows} note={method} />}
    </div>
  );
}

interface Entry { line: VerdictLine; mark: ReactNode; said?: string }

function Group({ title, entries, preview = entries }: { title: string; entries: Entry[]; preview?: Entry[] }) {
  const [all, setAll] = useState(false);
  return (
    <section aria-label={title}>
      <h3>{title}</h3>
      {entries.length === 0 && <p className="vd-none">Nothing yet</p>}
      <ul>
        {(all ? entries : preview).map(({ line, mark, said }) => {
          const row = <>{mark}<span>{said && <span className="ci-sr-only">{said}: </span>}{line.text}</span></>;
          const { notes, bars, points, rows } = line.evidence;
          return (
            <li key={line.id}>
              {notes.length + bars.length + rows.length > 0 || points ? (
                <details className="vd-item">
                  <summary>{row}</summary>
                  <Proof evidence={line.evidence} label={line.text} />
                </details>
              ) : <p className="vd-plain">{row}</p>}
            </li>
          );
        })}
      </ul>
      {entries.length > preview.length && (
        <button type="button" className="ci-btn-silver ci-btn-xs" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? 'Show fewer' : `Show all ${fmtInt(entries.length)}`}
        </button>
      )}
    </section>
  );
}

function Groups({ lists: { working, notWorking, uncertain, next }, simulated }: { lists: VerdictLists; simulated: boolean }) {
  const entries = (lines: VerdictLine[], tone: Tone, said?: string): Entry[] =>
    lines.map((line) => ({ line, mark: <Mark tone={tone} />, said }));
  const [good, bad, open] = [entries(working, 'good'), entries(notWorking, 'bad', 'Not working'), entries(uncertain, 'open', 'Uncertain')];
  const steps = next.map((line, i): Entry => ({ line, mark: <Mark tone="next">{i + 1}</Mark> }));
  return (
    <div className="vd-groups">
      <Group title="What’s Working" entries={good} preview={good.slice(0, 3)} />
      <Group title="Not Working or Uncertain" entries={[...bad, ...open]} preview={[...bad.slice(0, 2), ...open.slice(0, 2)]} />
      {/* Advice drawn from made-up visitors is a rehearsal, never an instruction for the live funnel */}
      <Group title={simulated ? 'What To Do Next (Simulated)' : 'What To Do Next'} entries={steps} />
    </div>
  );
}

/** The page's lead: the product agent's answer, then what it rests on. `fallback` is read from the report on screen. */
export function Verdict({ rep, fallback, verdict }: {
  rep: TeamReport;
  fallback: VerdictLists;
  verdict: ReturnType<typeof useVerdict>;
}) {
  const { view, error, busy, retry } = verdict;
  const status = view && STATUS[view.overall];
  const simulated = rep.scope === 'synthetic';
  const source = view?.source ?? (error ? 'rules' : null);

  return (
    <section className="ix-section vd" aria-label="Is it working?" aria-busy={busy} data-overall={view?.overall}>
      <div className="ix-head">
        <h2>Is it working?</h2>
        {simulated && <span className="ix-fake">FAKE</span>}
        <span className="ix-reading">{view?.scopeLabel ?? (simulated ? 'Simulated data' : 'Live data')}</span>
        {source && <span className="ci-pill ci-pill-neutral">{source === 'claude' ? 'Claude' : 'Auto summary, no AI'}</span>}
      </div>

      {!view && !error && <div className="vd-loading ci-loading">Loading…</div>}

      {error && (
        <div className="ci-toast" data-tone="error" role="alert">
          <span>No readout. {error}</span>
          <button type="button" className="ci-btn-silver ci-btn-xs" aria-disabled={busy} onClick={() => { if (!busy) retry(); }}>
            {busy ? 'Trying…' : 'Retry'}
          </button>
        </div>
      )}

      {view && status && (
        <div className="vd-status">
          <Mark tone={status.tone} />
          <div>
            <strong>{status.label}</strong>
            <p>{view.reason}</p>
          </div>
        </div>
      )}

      {view?.pending && (
        view.pending.more.length > 0 ? (
          <details className="vd-item vd-pending" open={view.overall === 'too_early'}>
            <summary><Mark tone="wait" /><span>{view.pending.sentence}</span></summary>
            <ul>
              {view.pending.more.map(({ text, on }) => <li key={text}><span>{text}</span>{on && <strong>{on}</strong>}</li>)}
            </ul>
          </details>
        ) : <p className="vd-pending"><Mark tone="wait" /><span>{view.pending.sentence}</span></p>
      )}

      {(view || error) && <Groups lists={view ?? fallback} simulated={rep.scope === 'synthetic'} />}
    </section>
  );
}
