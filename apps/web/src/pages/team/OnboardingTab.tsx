import { useState, type ReactNode } from 'react';
import type { TeamReport, VerdictItem } from '../../api/types';
import { ArrivalGrid, ChannelGrid, clock, GapWaits } from '../../components/insights/AfterQuiz';
import { questionEvidence } from '../../components/insights/evidence';
import { MetricChart } from '../../components/insights/MetricChart';
import type { ChartSpec } from '../../components/insights/metrics';
import { MetricTiles } from '../../components/insights/MetricTiles';
import { buildFindings, GAPS, stepTag, survivalChart } from '../../components/insights/onboardingMetrics';
import { PathFlow } from '../../components/insights/PathFlow';
import { QuestionValue } from '../../components/insights/QuestionValue';
import { Details } from './Plain';
import {
  BRANCH_LABELS, channelName, fmtInt, fmtP, fmtPct, fmtPeople, fmtPoints, questionName, TOO_EARLY, useCompactHeader,
} from './shared';

type View = 'channels' | 'after' | 'arrivals';

function Pane({ title, simulated, legend, children }: { title: string; simulated: boolean; legend?: ReactNode; children: ReactNode }) {
  return (
    <section className="ix-section" aria-label={title}>
      <div className="ix-head">
        <h2>{title}</h2>
        {simulated && <span className="ix-fake">Simulated</span>}
        {legend}
      </div>
      {children}
    </section>
  );
}

/** One calm card until there are enough people to say anything: a dot for each person still needed. */
function Waiting({ people, need }: { people: number; need: number }) {
  const missing = need - people;
  return (
    <div className="ix-empty ob-wait" role="status">
      <span className="ob-dots" aria-hidden="true">
        {Array.from({ length: need }, (_, i) => <i key={i} data-in={i < people || undefined} />)}
      </span>
      <strong>{people} of {need} people</strong>
      <span>{missing} more to open this page</span>
    </div>
  );
}

/** The same marks as rows, when a small screen has no room for that many columns. */
const asRows = (chart: ChartSpec): ChartSpec => (chart.kind !== 'bar' || chart.points.length < 6 ? chart : {
  kind: 'rank', title: chart.title,
  rows: chart.points.map((p, i) => {
    const value = chart.series[0]!.values[i]!;
    return { label: p.label, value, text: chart.format(value), color: p.color };
  }),
});

export function OnboardingTab({ rep, items }: { rep: TeamReport; items?: ReadonlyMap<string, VerdictItem> }) {
  const stacked = useCompactHeader();
  const [findingId, setFindingId] = useState('quiz_leak');
  const [view, setView] = useState<View>('channels');
  const { onboarding: ob } = rep;
  const simulated = rep.scope === 'synthetic';
  const need = ob.minimums.group;

  if (ob.basis.people < need) {
    return <div className="ix ob"><Waiting people={ob.basis.people} need={need} /></div>;
  }

  const findings = buildFindings(rep, items?.get('behaviour_signal'));
  const finding = findings.find((f) => f.id === findingId && f.chart) ?? findings.find((f) => f.chart);
  const survival = survivalChart(ob);
  const rated = ob.question_value.some((q) => q.status === 'ready');

  const channels = ob.channels.filter((c) => c.steps.some((s) => s.verdict != null));
  const gaps = ob.gaps.filter((g) => g.moved_on.status === 'ready');
  const { arrivals } = ob;
  const views = ([
    ['channels', 'Channels', channels.length > 0],
    ['after', 'After the quiz', gaps.length > 0],
    ['arrivals', 'Arrival times', arrivals.status === 'ready'],
  ] as const).filter(([, , ready]) => ready);
  const shown = views.find(([id]) => id === view)?.[0] ?? views[0]?.[0];

  return (
    <div className="ix ob">
      <MetricTiles metrics={findings} selected={finding?.id ?? null} onSelect={setFindingId} />

      {finding?.chart && (
        <section className="ix-section" aria-label={finding.chart.title}>
          <MetricChart key={finding.id} metric={finding} chart={stacked ? asRows(finding.chart) : finding.chart} simulated={simulated} />
          <Details context={finding.chart.title} rows={finding.facts} note={finding.caveat} />
        </section>
      )}

      {survival && (
        <section className="ix-section" aria-label={survival.title}>
          <MetricChart id="ob-survival" metric={{ color: '#1b1c22' }} chart={survival} simulated={simulated} />
          <Details context={survival.title}
            rows={ob.survival.flatMap((c): Array<[string, string]> => {
              const line = survival.series.find((s) => s.id === c.branch_key);
              const { count, ci_low: low, ci_high: high } = c.points.at(-1)!.still_in;
              return !line || low == null || high == null ? [] : [[
                `${line.label}, claimed`,
                `${fmtInt(count)} of ${fmtInt(c.starts)} who saw ${c.branch_key === 'all' ? 'Q1' : 'Q2'}, likely ${fmtPct(low, 0)} to ${fmtPct(high, 0)}`,
              ]];
            })}
            note={`Every line starts at 100% on Q2, once people have picked their sleep problem in Q1.${survival.min ? ` The scale starts at ${survival.min}%.` : ''}`}
          />
        </section>
      )}

      {ob.paths.status === 'ready' && (
        <Pane title="Paths" simulated={simulated} legend={(
          <span className="ix-legend">
            <span><i style={{ background: '#ed636e' }} />Left</span>
            <span><i style={{ background: '#16a34a' }} />Bought</span>
          </span>
        )}>
          <PathFlow paths={ob.paths} />
          <Details
            label="Most common paths"
            rows={ob.paths.top_paths.slice(0, 6).map((p) => [
              p.node_ids.filter((id) => id !== 'start').map((id) => BRANCH_LABELS[id] ?? ob.paths.nodes.find((n) => n.id === id)?.label ?? id).join(' → '),
              `${fmtPeople(p.count)} · ${fmtPct(p.share)}`,
            ])}
            note={`Paths with fewer than ${ob.minimums.path} people are grouped as Other paths and stop there, so later totals run slightly low.`}
          />
        </Pane>
      )}

      {rated && (
        <Pane title="Question Value" simulated={simulated} legend={(
          <span className="ix-legend">
            <span><i style={{ background: '#8541c6' }} />Predicts buying</span>
            <span><i />Could be luck</span>
            <span><i style={{ background: '#ed636e' }} />Left here</span>
          </span>
        )}>
          <QuestionValue ob={ob} />
          <Details context="Question Value"
            rows={ob.question_value.map((q) => [
              questionName(q.question),
              q.status === 'pending' ? TOO_EARLY
                : `${questionEvidence(q)} (${fmtP(q.q_value ?? 1, 'q')}) · ${(q.signal_bits ?? 0).toFixed(3)} bits, ${(q.bits_per_minute ?? 0).toFixed(2)} per minute · ${fmtPeople(q.n)}`,
            ])}
            note="The bar is how much an answer tells us about buying for each minute the question takes, after removing what luck alone would show. Random discounts only."
          />
        </Pane>
      )}

      {shown && (
        <Pane title="Channels & Timing" simulated={simulated} legend={(
          <div className="ci-seg ob-views" role="group" aria-label="View">
            {views.map(([id, label]) => (
              <button key={id} type="button" className="ci-seg-btn" aria-pressed={shown === id} onClick={() => setView(id)}>{label}</button>
            ))}
          </div>
        )}>
          {shown === 'channels' && (
            <>
              <p className="ob-key"><b><i data-verdict="higher" />Loses more than the rest</b><b><i data-verdict="lower" />Loses fewer, in points</b></p>
              <ChannelGrid ob={ob} channels={channels} leakItem={items?.get('channel_leak')} />
              <Details context="Channels"
                rows={channels.flatMap((c) => c.steps
                  .filter((s) => (s.verdict === 'higher' || s.verdict === 'lower') && s.vs_others_low_pp != null && s.vs_others_high_pp != null)
                  .map((s): [string, string] => [
                    `${channelName(c.channel)}, ${stepTag(s.step_key)}`,
                    `${fmtPoints(s.vs_others_pp ?? 0)} points, likely ${fmtPoints(s.vs_others_low_pp!)} to ${fmtPoints(s.vs_others_high_pp!)}`,
                  ]))}
                note="Share of people leaving at a step, minus the same share for all other channels. Blank squares could be luck or have too few people."
              />
            </>
          )}
          {shown === 'after' && (
            <>
              <GapWaits gaps={gaps} />
              <Details context="After the quiz" rows={gaps.flatMap((g): Array<[string, string]> => [
                [GAPS[g.key].label, `${fmtInt(g.moved_on.count)} of ${fmtInt(g.moved_on.n)} moved on, likely ${fmtPct(g.moved_on.ci_low ?? 0, 0)} to ${fmtPct(g.moved_on.ci_high ?? 0, 0)}${g.still_open ? ` · ${fmtInt(g.still_open)} still deciding` : ''}`],
              ])} />
            </>
          )}
          {shown === 'arrivals' && (
            <>
              <p className="ob-key">
                Fewer<i data-heat="1" /><i data-heat="2" /><i data-heat="3" />More people starting
                <span>{arrivals.follows_clock && arrivals.busiest_hour != null
                  ? `Busiest around ${clock(arrivals.busiest_hour)} ${arrivals.timezone_label}` : 'No busy hour found'}</span>
              </p>
              <ArrivalGrid arrivals={arrivals} />
              <Details context="Arrival times" rows={[
                ['Do starts follow the clock?', arrivals.follows_clock ? 'Yes, strong evidence' : 'Could be luck'],
                ...(arrivals.pattern_p_value == null ? [] : [['Chance of a pattern this strong by luck', fmtPct(arrivals.pattern_p_value, 0)] as [string, string]]),
                ['People', fmtInt(arrivals.n)],
              ]} note={`Pacific time (${arrivals.timezone_label}).`} />
            </>
          )}
        </Pane>
      )}
    </div>
  );
}
