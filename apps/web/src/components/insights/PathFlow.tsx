import type { OnboardingReport } from '../../api/types';
import { BRANCH_LABELS, fmtInt, fmtPct, fmtPeople } from '../../pages/team/shared';
import { HoverTips, useWidth, type Tip } from './HoverTips';
import { BRANCH_COLORS } from './onboardingMetrics';

type Paths = OnboardingReport['paths'];
interface FlowNode { id: string; column: number; label: string; count: number }
interface FlowLink { from: string; to: string; count: number }
interface Placed extends FlowNode { x: number; y: number; h: number; color: string; gone: boolean }

const LEFT = '#ed636e';
const WAITING = '#a6a8b2';
const STAGE_COLORS: Record<string, string> = {
  start: '#526a86', finished: '#526a86', claimed: '#526a86', bought: '#16a34a', other: WAITING, offer_under_7_days: WAITING,
};
/** Short names, so every label fits beside its bar. */
const NAMES: Record<string, string> = {
  ...BRANCH_LABELS,
  finished: 'Finished', left_later: 'Left later', no_claim: 'No claim', claimed: 'Claimed',
  bought: 'Bought', offer_under_7_days: 'Still deciding',
};
const STAGES = ['Start', 'Q1', 'Q2', 'Quiz', 'Offer', 'Purchase'];
const BAR = 9;

const isGone = (id: string) => /^(left|no_claim|did_not_buy)/.test(id);

const merge = (links: FlowLink[], name: (id: string) => string) => {
  const sums = new Map<string, FlowLink>();
  for (const link of links) {
    const [from, to] = [name(link.from), name(link.to)];
    if (from === to) continue;
    const key = `${from}>${to}`;
    const seen = sums.get(key);
    if (seen) seen.count += link.count;
    else sums.set(key, { from, to, count: link.count });
  }
  return [...sums.values()];
};

const truncateLabel = (s: string, narrow: boolean) => narrow && s.length > 13 ? s.slice(0, 12) + '…' : s;

/** Narrow screens skip the start and the Q2 answers. Merged counts are plain sums. */
function simplify({ nodes, links }: Paths, narrow: boolean) {
  const name = (id: string) => {
    if (id.endsWith(':left_at_q2')) return narrow ? 'left_later' : 'left_at_q2';
    return narrow ? id.split(':')[0]! : id;
  };
  const kept = new Map<string, FlowNode>();
  for (const node of nodes) {
    if (narrow && (node.column === 0 || (node.column === 2 && !isGone(name(node.id))))) continue;
    const id = name(node.id);
    const seen = kept.get(id);
    if (seen) seen.count += node.count;
    else {
      const column = narrow ? { 1: 0, 2: 1, 3: 1, 4: 2, 5: 3 }[node.column]! : node.column;
      const rawLabel = narrow && id === 'left_later' ? 'Left quiz' : NAMES[id] ?? node.label;
      kept.set(id, { id, column, count: node.count, label: truncateLabel(rawLabel, narrow) });
    }
  }
  return { nodes: [...kept.values()], links: merge(links, name).filter((l) => kept.has(l.from) && kept.has(l.to)) };
}

/** Everyone's route from the first question to the purchase. Widths are people, and people who leave fall to the bottom. */
export function PathFlow({ paths }: { paths: Paths }) {
  const [ref, width] = useWidth<HTMLDivElement>();
  return <div ref={ref}>{width > 0 && <Flow paths={paths} width={width} />}</div>;
}

function Flow({ paths, width }: { paths: Paths; width: number }) {
  const narrow = width < 700;
  const { nodes, links } = simplify(paths, narrow);
  const height = narrow ? 340 : 480;
  const top = 26;
  const stages = narrow ? ['Q1', 'Quiz', 'Offer', 'Purchase'] : STAGES;
  const room = narrow ? 76 : 104;
  // On a phone the first column holds the longest names, so it gets the widest gap.
  const first = Math.max(80, (width - room - BAR) / 3);
  const step = narrow ? (width - room - BAR - first) / 2 : (width - room - BAR) / (stages.length - 1);
  const xOf = (c: number) => (narrow && c > 0 ? first + (c - 1) * step : c * step);
  const columns = stages.map((_, c) => nodes.filter((n) => n.column === c));
  const gapOf = (c: number) => (columns[c]!.length > 10 ? 9.5 : 16);
  const scale = Math.min(...columns.map((list, c) =>
    (height - top - gapOf(c) * Math.max(0, list.length - 1)) / Math.max(1, list.reduce((sum, n) => sum + n.count, 0))));

  const placed = new Map<string, Placed>();
  columns.forEach((list, c) => {
    const gone = (n: FlowNode) => isGone(n.id) || n.id === 'other' || n.id === 'offer_under_7_days';
    const put = (n: FlowNode, y: number) => placed.set(n.id, {
      ...n, y, x: xOf(c), h: Math.max(1.5, n.count * scale), gone: isGone(n.id),
      color: isGone(n.id) ? LEFT : STAGE_COLORS[n.id] ?? BRANCH_COLORS[n.id.split(':')[0]!] ?? WAITING,
    });
    let y = top;
    for (const n of list.filter((n) => !gone(n))) { put(n, y); y += n.count * scale + gapOf(c); }
    let floor = height;
    for (const n of list.filter(gone).reverse()) { floor -= Math.max(1.5, n.count * scale); put(n, floor); floor -= gapOf(c); }
  });

  // Ribbons leave and arrive in the order of the bars they connect, so they cross as little as possible.
  const out = new Map<string, number>();
  const into = new Map<string, number>();
  const take = (used: Map<string, number>, id: string, h: number) => {
    const from = used.get(id) ?? 0;
    used.set(id, from + h);
    return placed.get(id)!.y + from;
  };
  const byBars = [...links].sort((a, b) =>
    placed.get(a.from)!.y - placed.get(b.from)!.y || placed.get(a.to)!.y - placed.get(b.to)!.y);
  const starts = new Map(byBars.map((l) => [l, take(out, l.from, l.count * scale)]));
  const ends = new Map(byBars.map((l) => [l, take(into, l.to, l.count * scale)]));

  const tips: Record<string, Tip> = {};
  for (const n of placed.values()) {
    const next = links.filter((l) => l.from === n.id && !isGone(l.to) && l.to !== 'offer_under_7_days').reduce((sum, l) => sum + l.count, 0);
    tips[n.id] = {
      head: n.label,
      note: fmtPeople(n.count),
      rows: n.id === 'start' ? [] : n.id === 'other' ? [{ label: 'Too few alike to draw', value: '' }] : [
        { label: 'Of everyone', value: fmtPct(n.count / Math.max(1, paths.n)), color: n.color },
        ...(next > 0 ? [{ label: n.id === 'claimed' ? 'Bought' : 'Went on', value: fmtPct(next / n.count) }] : []),
      ],
    };
  }
  const linkKey = (l: FlowLink) => `${l.from}>${l.to}`;
  for (const l of links) {
    const [from, to] = [placed.get(l.from)!, placed.get(l.to)!];
    tips[linkKey(l)] = {
      head: `${from.label} → ${to.label}`,
      note: fmtPeople(l.count),
      rows: [{ label: `Of ${from.label}`, value: fmtPct(l.count / Math.max(1, from.count)), color: to.gone ? LEFT : from.color }],
    };
  }

  const bought = placed.get('bought');
  const summary = `Paths. ${fmtPeople(paths.n)} started, ${['finished', 'claimed', 'bought']
    .map((id) => `${fmtInt(placed.get(id)?.count ?? 0)} ${NAMES[id]!.toLowerCase()}`).join(', ')}. Use the arrow keys to read each step.`;

  return (
    <HoverTips className={narrow ? 'ix-flow ix-flow-narrow' : 'ix-flow'} label={summary} tips={tips} stops={[...placed.keys()]}>
      {(active) => {
        const lit = (l: FlowLink) => active === null || active === linkKey(l) || active === l.from || active === l.to;
        return (
          <svg width={width} height={height} aria-hidden="true">
            {stages.map((s, c) => <text key={s} className="ix-flow-stage" x={xOf(c)} y={11}>{s}</text>)}
            {byBars.map((l) => {
              const [a, b] = [placed.get(l.from)!, placed.get(l.to)!];
              const [x0, x1] = [a.x + BAR + 1, b.x - 1];
              const mid = (x0 + x1) / 2;
              const [y0, y1, h] = [starts.get(l)!, ends.get(l)!, Math.max(0.75, l.count * scale)];
              return (
                <path
                  key={linkKey(l)}
                  data-tip={linkKey(l)}
                  className="ix-fade"
                  d={`M${x0},${y0}C${mid},${y0} ${mid},${y1} ${x1},${y1}V${y1 + h}C${mid},${y1 + h} ${mid},${y0 + h} ${x0},${y0 + h}Z`}
                  fill={b.gone ? LEFT : b.id === 'bought' ? b.color : b.id === 'offer_under_7_days' || b.id === 'other' ? WAITING : a.id === 'start' ? b.color : a.color}
                  opacity={active === null ? 0.3 : lit(l) ? 0.52 : 0.1}
                />
              );
            })}
            {[...placed.values()].map((n) => (
              <g key={n.id} data-tip={n.id}>
                <rect x={n.x} y={n.y} width={BAR} height={n.h} stroke="#334155" rx={Math.min(3, n.h / 2)} fill={n.color} />
                <text x={n.x + BAR + 5} y={n.y + n.h / 2} dominantBaseline="central" data-on={n === bought || active === n.id || undefined}>
                  {n.label}
                  {n.h >= 30 && <tspan className="ix-flow-count" x={n.x + BAR + 5} dy={15}>{fmtInt(n.count)}</tspan>}
                </text>
              </g>
            ))}
          </svg>
        );
      }}
    </HoverTips>
  );
}
