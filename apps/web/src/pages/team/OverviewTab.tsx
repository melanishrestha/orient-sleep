import { useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { AdAttributionRow, IntentSignalRow, Scope, TeamReport, TeamTab } from '../../api/types';
import { ConfidenceWhisker } from '../../components/ConfidenceWhisker';
import { answerEvidence, decided, evidenceLabel } from '../../components/insights/evidence';
import { FunnelShape } from '../../components/insights/FunnelShape';
import { MetricChart } from '../../components/insights/MetricChart';
import { buildMetrics } from '../../components/insights/metrics';
import { MetricTiles } from '../../components/insights/MetricTiles';
import { SignalBars, signalKey } from '../../components/insights/SignalBars';
import { Verdict } from '../../components/insights/Verdict';
import type { Evidence, useVerdict, VerdictLists } from '../../components/insights/verdictData';
import { Details, NeedMore } from './Plain';
import {
  adVerdict,
  BRANCH_LABELS,
  channelName,
  displayTag,
  fmtInt,
  fmtP,
  fmtPeople,
  fmtPoints,
  fmtRate,
  fmtUsd,
  hasSample,
  needMore,
  onboardingFindings,
  RANDOM_GROUP,
  TOO_EARLY,
  topPaidAd,
  worstQuestion,
  type IntentSort,
} from './shared';

const PREVIEW_ROWS = 8;
const questionKey = (row: IntentSignalRow) => `${row.question_key}:${row.branch_key}`;
interface Props {
  rep: TeamReport;
  scope: Scope;
  verdict: ReturnType<typeof useVerdict>;
  setTab: (tab: TeamTab) => void;
  qFilter: string;
  setQFilter: (filter: string) => void;
  onlyMisleading: boolean;
  setOnlyMisleading: Dispatch<SetStateAction<boolean>>;
  intentSort: IntentSort;
  setIntentSort: (sort: IntentSort) => void;
  busyAction: boolean;
  refreshing: boolean;
  handleSimulateStep: () => Promise<void>;
  handleManualRefit: () => Promise<void>;
}

export function OverviewTab({
  rep,
  scope,
  verdict,
  setTab,
  qFilter,
  setQFilter,
  onlyMisleading,
  setOnlyMisleading,
  intentSort,
  setIntentSort,
  busyAction,
  refreshing,
  handleSimulateStep,
  handleManualRefit,
}: Props) {
  // At the last batch the next step starts over with the smallest simulation, so the button says so.
  const simulationFull = Boolean(rep.simulation && rep.simulation.batches >= rep.simulation.max_batches);
  // aria-disabled, not disabled: the button keeps focus, so it can be pressed again from the keyboard.
  const blocked = busyAction || refreshing;
  const [expanded, setExpanded] = useState(false);
  const firstFilter = useRef<HTMLSelectElement>(null);
  const signalsPane = useRef<HTMLElement>(null);
  const [metricId, setMetricId] = useState('profit');
  const [showStats, setShowStats] = useState(false);
  const { intent_leaderboard: signals, kpis, bandit_comparison: comparison } = rep;
  const { random_holdout: holdout } = comparison;

  const strength = answerEvidence(rep.proof, verdict.view?.items);
  const isDecided = (row: IntentSignalRow) => decided(strength(row));
  const questionGroups = new Map<string, { label: string; n: number }>();
  for (const row of signals) {
    const key = questionKey(row);
    const group = questionGroups.get(key);
    if (group) {
      group.n += row.mature_random_n;
    } else {
      const label = row.step_index === 1
        ? `Q2 (${BRANCH_LABELS[row.branch_key] ?? row.branch_key})`
        : `Q${row.step_index + 1} · ${row.question_title}`;
      questionGroups.set(key, { label, n: row.mature_random_n });
    }
  }

  const canCompare = (row: IntentSignalRow) => {
    const groupN = questionGroups.get(questionKey(row))?.n ?? 0;
    return hasSample(row.mature_random_n, groupN - row.mature_random_n)
      && row.ci_high_pp > row.ci_low_pp
      && Number.isFinite(row.lift_pp);
  };
  const questionRows = signals.filter((row) => qFilter === 'all' || questionKey(row) === qFilter);
  const misleadingRows = questionRows.filter((row) => canCompare(row) && row.naive_misleading);
  const filteredIntent = (onlyMisleading ? misleadingRows : questionRows).sort((a, b) => {
    if (intentSort === 'n') return b.mature_random_n - a.mature_random_n;
    if (intentSort === 'deconf') {
      return Number(b.mature_random_n > 0) - Number(a.mature_random_n > 0) || b.deconfounded_rate - a.deconfounded_rate;
    }
    const aReady = canCompare(a);
    const bReady = canCompare(b);
    if (aReady !== bReady) return aReady ? -1 : 1;
    return aReady ? b.lift_pp - a.lift_pp : 0;
  });
  const rankedSignals = signals.filter(canCompare).sort((a, b) =>
    Number(isDecided(b)) - Number(isDecided(a)) || b.lift_pp - a.lift_pp
  );
  const topSignals = rankedSignals.slice(0, PREVIEW_ROWS).sort((a, b) => b.lift_pp - a.lift_pp);
  const topSig = rankedSignals.find((row) => row.lift_pp > 0 && strength(row) !== 'pending');

  const { leak, lowName } = onboardingFindings(rep);
  const worst = worstQuestion(rep);
  const topAd = topPaidAd(rep);
  const pauseAd = rep.ad_attribution.find((a) => adVerdict(rep, a) === 'pause');
  const perVisit = (a: AdAttributionRow) => `${fmtUsd(a.max_cac_cents ?? NaN)}/visit`;

  const { stages } = rep.funnel_dropoff;
  const hasVisits = kpis.total_visits > 0;
  const metrics = buildMetrics(rep, scope);
  const metric = metrics.find((m) => m.id === metricId && m.chart) ?? metrics.find((m) => m.chart);

  // What the lead card says when the agent cannot be reached: findings the report already carries, and no overall call.
  const line = (id: string, text: string, evidence: Partial<Evidence> = {}) =>
    ({ id, text, evidence: { notes: [], bars: [], points: null, rows: [], ...evidence } });
  const signalLine = topSig && line(
    'signal',
    `“${topSig.short_tag}” buys more often (${fmtPoints(topSig.lift_pp)} points) · ${evidenceLabel[strength(topSig)]}`,
    {
      points: { significant: isDecided(topSig), liftPp: topSig.lift_pp, lowPp: topSig.ci_low_pp, highPp: topSig.ci_high_pp },
      notes: ['This predicts buying; it does not show the answer causes it.'],
    },
  );
  const fallback: VerdictLists = {
    working: signalLine && isDecided(topSig) ? [signalLine] : [],
    notWorking: worst
      ? [line('leak', `Biggest Leak: ${worst.name} (${fmtInt(worst.dropped)} lost)`, {
          bars: [
            { label: 'Reached it', value: worst.reached },
            { label: 'Answered', value: worst.reached - worst.dropped, hot: 'Biggest drop' },
          ],
        })]
      : [],
    uncertain: signalLine
      ? isDecided(topSig) ? [] : [signalLine]
      : [line('signal', TOO_EARLY, { notes: [needMore([holdout.mature_offers])] })],
    next: [
      pauseAd
        ? line('next', `Pause ${channelName(pauseAd.source)} (${displayTag(pauseAd.campaign)})`, {
            bars: topAd && pauseAd !== topAd && pauseAd.max_cac_cents != null
              ? [topAd, pauseAd].map((ad) => ({
                  label: channelName(ad.source), value: ad.max_cac_cents ?? 0, text: perVisit(ad), hot: ad === pauseAd ? 'Pause' : undefined,
                }))
              : [],
          })
        : line('next', lowName ? `Simplify ${lowName}` : 'Wait for 7-day results'),
    ],
  };

  // Closing the long list from its end would otherwise leave the reader somewhere further down the page.
  const toggleSignals = () => {
    setExpanded(!expanded);
    requestAnimationFrame(() => {
      if (expanded) signalsPane.current?.scrollIntoView({ block: 'start' });
      else firstFilter.current?.focus();
    });
  };

  return (
    <div className="ix">
      <Verdict verdict={verdict} key={scope} rep={rep} fallback={fallback} />

      <div className="ci-controls ix-actions">
        <button
          type="button"
          className="ci-btn-silver ci-btn-xs"
          aria-label="Details for Insights"
          aria-expanded={showStats}
          onClick={() => setShowStats(!showStats)}
        >
          Details
        </button>
        <button
          type="button"
          className="ci-btn-silver ci-btn-xs"
          aria-disabled={blocked}
          aria-busy={busyAction}
          onClick={() => { if (!blocked) void (scope === 'synthetic' ? handleSimulateStep() : handleManualRefit()); }}
        >
          {scope === 'synthetic'
            ? busyAction ? 'Simulating…' : simulationFull ? 'Restart Simulation' : '+ Simulate 500'
            : busyAction ? 'Updating…' : 'Update Live Pricing'}
        </button>
        <button type="button" className="ci-btn-ink ci-btn-xs" onClick={() => setTab('pricing')}>
          Pricing →
        </button>
        <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('people')}>
          Hot Leads ({fmtInt(rep.hot_leads.length)})
        </button>
        <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('acquisition')}>
          {topAd ? `Top Paid Channel: ${channelName(topAd.source)} (${perVisit(topAd)})` : 'Funnel & Ads →'}
        </button>
      </div>

      {showStats && (
        <>
          <MetricTiles metrics={metrics} selected={metric?.id ?? null} onSelect={setMetricId} />

          <section className="ix-section" aria-label={metric?.chart?.title ?? 'Visits'}>
            {metric?.chart
              ? <MetricChart key={metric.id} metric={metric} chart={metric.chart} simulated={scope === 'synthetic'} />
              : <div className="ix-empty" role="status">{scope === 'real' ? 'No live visits yet' : 'No visits yet'}</div>}
          </section>

          {hasVisits && (
            <section className="ix-section" aria-label="Funnel">
              <div className="ix-head"><h2>Funnel</h2></div>
              <FunnelShape stages={stages} leakLabel={leak?.label} />
            </section>
          )}

          {hasVisits && (
            <section ref={signalsPane} className="ix-section ci-signals" aria-label="Quiz Answers vs Buying">
              <div className="ix-head">
                <h2>Quiz Answers vs Buying</h2>
                {topSignals.length > 0 && !expanded && (
                  <span className="ix-legend">
                    <span><i data-tone="good" /><i data-tone="bad" />Proven / Likely</span>
                    <span><i />Could be luck</span>
                    <span><i data-range />Likely range</span>
                  </span>
                )}
                {topSignals.length > 0 && !expanded && <span className="ix-reading">Points vs other answers</span>}
              </div>
              <div id="ci-quiz-signals">
                {expanded ? (
                  <>
                    <div className="ci-controls ix-filters">
                      <select
                        className="ci-select"
                        ref={firstFilter}
                        value={qFilter}
                        aria-label="Filter by question"
                        onChange={(e) => setQFilter(e.target.value)}
                      >
                        <option value="all">All Questions ({signals.length})</option>
                        {Array.from(questionGroups, ([k, { label }]) => (
                          <option key={k} value={k}>{label}</option>
                        ))}
                      </select>
                      <select
                        className="ci-select"
                        value={intentSort}
                        aria-label="Sort signals"
                        onChange={(e) => setIntentSort(e.target.value as IntentSort)}
                      >
                        <option value="lift">Sort: Points vs other answers</option>
                        <option value="deconf">Sort: Buying rate</option>
                        <option value="n">Sort: Most people</option>
                      </select>
                      <button
                        type="button"
                        className="ci-btn-silver"
                        data-active={onlyMisleading}
                        aria-pressed={onlyMisleading}
                        title="Show only answers whose buying rate is skewed by the discount people got"
                        onClick={() => setOnlyMisleading((v) => !v)}
                      >
                        Skewed by discount ({misleadingRows.length})
                      </button>
                    </div>
                    <div className="ci-table-wrap">
                      {filteredIntent.length === 0 ? (
                        <div className="ci-empty-state" role="status">No matching answers</div>
                      ) : (
                        <table className="ci-table">
                          <caption className="ci-sr-only">
                            Quiz Answers vs Buying, sorted by {intentSort === 'n' ? 'random discount sample size'
                              : intentSort === 'deconf' ? 'random discount buying rate' : 'points vs other answers'}, descending.
                          </caption>
                          <thead>
                            <tr>
                              <th scope="col">Answer</th>
                              <th scope="col" className="ci-num">Bought, everyone</th>
                              <th scope="col" className="ci-num" aria-sort={intentSort !== 'lift' ? 'descending' : undefined}>Bought, random discount</th>
                              <th scope="col" aria-sort={intentSort === 'lift' ? 'descending' : undefined}>Points vs other answers</th>
                              <th scope="col">Evidence</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredIntent.map((row) => (
                              <tr key={signalKey(row)}>
                                <th scope="row">
                                  <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{row.short_tag}</div>
                                  <div className="ci-muted" style={{ fontSize: 11.5 }}>
                                    {row.step_index === 1
                                      ? `Q2 ${BRANCH_LABELS[row.branch_key] ?? row.branch_key}`
                                      : `Q${row.step_index + 1}`}
                                  </div>
                                </th>
                                <td className="ci-num ci-muted" data-label="Bought, everyone">
                                  {fmtRate(row.naive_rate, row.sample_n)}
                                  <div className="ci-sample">{fmtPeople(row.sample_n)}</div>
                                </td>
                                <td className="ci-num" data-label="Bought, random discount">
                                  <strong>{fmtRate(row.deconfounded_rate, row.mature_random_n)}</strong>
                                  <div className="ci-sample">{fmtPeople(row.mature_random_n)}</div>
                                </td>
                                <td className="ci-signal-lift">
                                  {canCompare(row) ? (
                                    <ConfidenceWhisker significant={isDecided(row)} liftPp={row.lift_pp} lowPp={row.ci_low_pp} highPp={row.ci_high_pp} />
                                  ) : <span className="ci-muted">n/a</span>}
                                </td>
                                <td className="ci-signal-status">
                                  <div className="ci-chips">
                                    {!canCompare(row) ? (
                                      <span className="ci-pill ci-pill-neutral">{TOO_EARLY}</span>
                                    ) : (
                                      <span className={`ci-pill ci-pill-${isDecided(row) ? 'green' : 'neutral'}`}>
                                        {evidenceLabel[strength(row)]}
                                      </span>
                                    )}
                                    {canCompare(row) && row.naive_misleading && (
                                      <span className="ci-pill ci-pill-amber">Skewed by discount</span>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </>
                ) : topSignals.length > 0 ? (
                  <SignalBars rows={topSignals} strength={strength} />
                ) : (
                  <div className="ix-empty"><NeedMore counts={[holdout.mature_offers]} /></div>
                )}
              </div>
              {(expanded ? filteredIntent : topSignals).length > 0 && (
                <Details context="Quiz Answers vs Buying"
                  rows={(expanded ? filteredIntent : topSignals).map((row) => [
                    `Q${row.step_index + 1} ${row.short_tag}`,
                    canCompare(row)
                      ? `${row.lift_pp.toFixed(1)} pp, 95% CI ${row.ci_low_pp.toFixed(1)} to ${row.ci_high_pp.toFixed(1)} · BH-FDR ${fmtP(row.fdr_q_value, 'q')} · n=${fmtInt(row.mature_random_n)}`
                      : `n=${fmtInt(row.mature_random_n)}`,
                  ])}
                  note={`${RANDOM_GROUP} group only, discounts weighted equally. Strong evidence means q ≤ 0.05. This predicts buying; it does not show the answer causes it.`}
                />
              )}
              <div className="ci-signals-footer">
                <button
                  type="button"
                  className="ci-btn-silver"
                  aria-controls="ci-quiz-signals"
                  aria-expanded={expanded}
                  onClick={toggleSignals}
                >
                  {expanded ? 'Show fewer' : `Show all ${signals.length}`}
                </button>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}
