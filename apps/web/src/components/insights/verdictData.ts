import { useCallback, useEffect, useState } from 'react';
import { ApiError, apiError, errorText } from '../../api/client';
import { session } from '../../api/session';
import type { Scope, TeamReport } from '../../api/types';
import { fmtPct, fmtUsd } from '../../pages/team/shared';
import type { RankedRow } from './RankedBars';

/* The only file that knows the shape of POST /api/team/verdict. The page draws `VerdictView`. */

export type Overall = 'working' | 'mixed' | 'not_working' | 'too_early';
type Unit = 'cents_per_offer' | 'cents_per_visit' | 'share' | 'pp' | 'percent';

/** The fields this page reads from the worker's `TeamVerdictResponse`. */
interface VerdictItem {
  id: string;
  sentence: string;
  caveat: string;
  evidence: 'strong' | 'likely' | 'suggestive' | 'none';
}

interface VerdictStat {
  id: string;
  method: string;
  groups: Array<{ label: string; rate: number | null; mean_cents: number | null }>;
  value: number | null;
  unit: Unit | null;
  range_low: number | null;
  range_high: number | null;
  rows: Array<{ label: string; value: string }>;
}

interface VerdictResponse {
  ok: boolean;
  scope: Scope;
  scope_label: string;
  source: 'claude' | 'rules';
  overall: Overall;
  overall_rule: { text: string };
  working: VerdictItem[];
  not_working: VerdictItem[];
  uncertain: VerdictItem[];
  next: Array<{ id: string; sentence: string; why_item_id: string; expected_effect: { text: string } | null }>;
  pending: {
    offers_waiting: number;
    next_ready_on: string | null;
    all_ready_on: string | null;
    sentence: string;
    questions: Array<{ sentence: string; expected_on: string | null }>;
  };
  details: { stats: VerdictStat[] };
}

export interface Evidence {
  /** Sentences shown above the picture. */
  notes: string[];
  bars: RankedRow[];
  points: { significant: boolean; liftPp: number; lowPp: number; highPp: number } | null;
  rows: Array<[term: string, value: string]>;
  method?: string;
}

export interface VerdictLine {
  id: string;
  text: string;
  evidence: Evidence;
}

export interface VerdictLists {
  working: VerdictLine[];
  notWorking: VerdictLine[];
  uncertain: VerdictLine[];
  next: VerdictLine[];
}

export interface VerdictView extends VerdictLists {
  overall: Overall;
  reason: string;
  scopeLabel: string;
  source: 'claude' | 'rules';
  pending: { sentence: string; more: Array<{ text: string; on: string | null }> } | null;
}

/** A whole UTC day such as "2027-01-03", as "Jan 3". */
const fmtDay = (iso: string | null) =>
  iso && new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function bars({ groups }: VerdictStat): RankedRow[] {
  const read = (pick: (g: VerdictStat['groups'][number]) => number | null, text: (v: number) => string): RankedRow[] => {
    const rows = groups.flatMap((g) => {
      const value = pick(g);
      return value === null ? [] : [{ label: g.label, value, text: text(value) }];
    });
    return rows.length > 1 && rows.every((row) => row.value >= 0) ? rows : [];
  };
  const money = read((g) => g.mean_cents, fmtUsd);
  return money.length ? money : read((g) => g.rate, fmtPct);
}

function toView(data: VerdictResponse): VerdictView {
  const stats = new Map(data.details.stats.map((stat) => [stat.id, stat]));
  const items = new Map([...data.working, ...data.not_working, ...data.uncertain].map((item) => [item.id, item]));
  const evidence = (item: VerdictItem | undefined, notes: string[]): Evidence => {
    const stat = item && stats.get(item.id);
    // Rates already draw as bars unless the claim is about money, so match the picture to the claim's unit.
    const inPoints = stat?.unit === 'pp' && stat.value !== null && stat.range_low !== null && stat.range_high !== null;
    return {
      notes,
      bars: !stat ? [] : bars(stat.unit === 'pp' ? { ...stat, groups: stat.groups.map((g) => ({ ...g, mean_cents: null })) } : stat),
      points: inPoints
        ? {
            significant: item?.evidence === 'strong' || item?.evidence === 'likely',
            liftPp: stat.value!, lowPp: stat.range_low!, highPp: stat.range_high!,
          }
        : null,
      rows: stat?.rows.map((row) => [row.label, row.value]) ?? [],
      method: stat?.method,
    };
  };
  const lines = (list: VerdictItem[]): VerdictLine[] =>
    list.map((item) => ({ id: item.id, text: item.sentence, evidence: evidence(item, [item.caveat]) }));

  const { offers_waiting, sentence, next_ready_on, all_ready_on, questions } = data.pending;
  const waits = questions.map((q) => ({ text: q.sentence, on: fmtDay(q.expected_on) }));
  const ready = offers_waiting > 0
    ? [
        ...(next_ready_on ? [{ text: 'Next ready', on: fmtDay(next_ready_on) }] : []),
        ...(all_ready_on && all_ready_on !== next_ready_on ? [{ text: 'All ready', on: fmtDay(all_ready_on) }] : []),
      ]
    : [];
  const first = offers_waiting > 0 ? sentence : waits.shift()?.text;

  return {
    overall: data.overall,
    reason: data.overall_rule.text,
    scopeLabel: data.scope_label,
    source: data.source,
    working: lines(data.working),
    notWorking: lines(data.not_working),
    uncertain: lines(data.uncertain),
    next: data.next.map((action) => {
      const why = items.get(action.why_item_id);
      const notes = [why?.sentence, action.expected_effect?.text, why?.caveat].filter((note): note is string => !!note);
      return { id: action.id, text: action.sentence, evidence: evidence(why, notes) };
    }),
    pending: first ? { sentence: first, more: [...ready, ...waits] } : null,
  };
}

const OVERALLS: readonly string[] = ['working', 'mixed', 'not_working', 'too_early'] satisfies Overall[];

async function requestVerdict(scope: Scope): Promise<VerdictView> {
  const res = await fetch('/api/team/verdict', {
    method: 'POST',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.getItem('orient_team_key') ?? ''}` },
    body: JSON.stringify({ scope }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!res.ok) throw await apiError(res);
  const data = (await res.json()) as VerdictResponse;
  if (!data.ok || data.scope !== scope || !OVERALLS.includes(data.overall)) throw new Error('Unexpected verdict payload.');
  return toView(data);
}

/** One request per loaded report, so coming back to the tab does not ask the agent again. */
const requests = new WeakMap<TeamReport, Promise<VerdictView>>();

function verdictFor(rep: TeamReport): Promise<VerdictView> {
  let request = requests.get(rep);
  if (!request) {
    request = requestVerdict(rep.scope);
    requests.set(rep, request);
    request.catch(() => requests.delete(rep));
  }
  return request;
}

interface Outcome {
  rep: TeamReport;
  view: VerdictView | null;
  error: string | null;
}

export function useVerdict(rep: TeamReport) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(true);

  useEffect(() => {
    let stale = false;
    const settle = (next: Outcome) => {
      if (stale) return;
      setOutcome(next);
      setBusy(false);
    };
    setBusy(true);
    verdictFor(rep).then(
      (view) => settle({ rep, view, error: null }),
      (err: unknown) => settle({
        rep, view: null,
        // Our own route answering 404 means this server has no verdict yet, not that a page is missing.
        error: err instanceof ApiError && err.status === 404 ? 'Not available right now. Try again later.' : errorText(err, 'Try again.'),
      }),
    );
    return () => { stale = true; };
  }, [rep, attempt]);

  // An outcome for an older report, or the other scope, never reaches the screen.
  const current = outcome?.rep === rep ? outcome : null;
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { view: current?.view ?? null, error: current?.error ?? null, busy, retry };
}
