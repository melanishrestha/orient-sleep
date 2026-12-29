import { useState, type Dispatch, type SetStateAction } from 'react';
import type { AdAttributionRow, IntentSignalRow, Scope, TeamReport, TeamTab } from '../../api/types';
import { ConfidenceWhisker } from '../../components/ConfidenceWhisker';
import { FunnelShape } from '../../components/insights/FunnelShape';
import { MetricChart } from '../../components/insights/MetricChart';
import { buildMetrics } from '../../components/insights/metrics';
import { MetricTiles } from '../../components/insights/MetricTiles';
import { RankedBars, type RankedRow } from '../../components/insights/RankedBars';
import { SignalBars, signalKey } from '../../components/insights/SignalBars';
import { Details, NeedMore } from './Plain';
import {
  adIsZeroCac,
  adReadable,
  adVerdict,
  BRANCH_LABELS,
  displayTag,
  fmtInt,
  fmtLatency,
  fmtP,
  fmtPct,
  fmtPeople,
  fmtPoints,
  fmtRate,
  fmtUsd,
  hasSample,
  liftReadable,
  onboardingFindings,
  RANDOM_GROUP,
  TOO_EARLY,
  type IntentSort,
} from './shared';

const PREVIEW_ROWS = 8;
const questionKey = (row: IntentSignalRow) => `${row.question_key}:${row.branch_key}`;
interface Props {
  rep: TeamReport;
  scope: Scope;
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
  onRefresh: () => void;
}

export function OverviewTab({
  rep,
  scope,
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
  onRefresh,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const [metricId, setMetricId] = useState('profit');
  const { intent_leaderboard: signals, kpis, bandit_comparison: comparison } = rep;
  const { random_holdout: holdout } = comparison;
  const liftCents = kpis.bandit_lift_cents;
  const hasLift = liftReadable(rep) && Number.isFinite(liftCents);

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
    Number(b.fdr_significant) - Number(a.fdr_significant) || b.lift_pp - a.lift_pp
  );
  const topSignals = rankedSignals.slice(0, PREVIEW_ROWS).sort((a, b) => b.lift_pp - a.lift_pp);
  const topSig = rankedSignals.find((row) => row.lift_pp > 0);

  const found = onboardingFindings(rep);
  const { leak, drop, slow, dropName, slowName, highName, lowName } = found;
  const rankedAds = rep.ad_attribution
    .filter((a) => a.visits > 0 && a.max_cac_cents != null && adReadable(rep, a))
    .sort((a, b) => (b.max_cac_cents ?? 0) - (a.max_cac_cents ?? 0));
  const topAd = rankedAds[0];
  const zeroCacAd = rankedAds.find(adIsZeroCac);
  const pauseAd = rep.ad_attribution.find((a) => adVerdict(rep, a) === 'pause');
  const perVisit = (a: AdAttributionRow) => `${fmtUsd(a.max_cac_cents ?? NaN)}/visit`;

  const workingHeadline = topSig
    ? `“${topSig.short_tag}” buys more often (${fmtPoints(topSig.lift_pp)} points)`
    : kpis.total_orders > 0
      ? `${fmtInt(kpis.total_orders)} ${scope === 'real' ? 'live' : 'simulated'} ${kpis.total_orders === 1 ? 'order' : 'orders'} (${fmtUsd(kpis.total_net_revenue_cents)})`
      : TOO_EARLY;
  const channelNote = zeroCacAd
    ? `${displayTag(zeroCacAd.source)} brings free traffic at ${perVisit(zeroCacAd)}.`
    : topAd
      ? `${displayTag(topAd.source)} leads channels at ${perVisit(topAd)}.`
      : 'Share a link to rank channel value.';
  const workingDetail = topSig
    ? `${topSig.fdr_significant ? 'Strongest buying answer with price held fair' : 'Leans toward buying, could be luck'}${topSig.step_index === 1 ? ' (within the same sleep type)' : ''}, and ${channelNote}`
    : `${fmtInt(kpis.total_offers)} ${kpis.total_offers === 1 ? 'offer' : 'offers'} claimed so far; ${channelNote}`;

  const stepLeak = drop && `${dropName} (${fmtPct(drop.dropoff_rate)} drop)`;
  const leakHeadline = leak
    ? `${leak.label} (-${leak.dropPct.toFixed(0)}%)`
    : stepLeak
      ?? (slow
        ? `${slowName} (${fmtLatency(slow.median_latency_ms)} wait)`
        : hasSample(kpis.total_visits) ? 'No drop-off leak yet' : TOO_EARLY);
  const leakDetail = leak && stepLeak
    ? `Biggest stage drop is ${leak.label} (${leak.dropPct.toFixed(1)}% lost); top quiz-step drop is ${stepLeak}.`
    : found.headline
      ?? (leak
        ? `${leak.dropPct.toFixed(1)}% of visitors drop between ${leak.label}.`
        : drop
          ? `${fmtInt(drop.dropped)} of ${fmtInt(drop.shown)} people left on this question.`
          : 'Drop-off and hesitation alerts populate as visitors answer the quiz.');

  const pricingSummary = !hasLift
    ? '7-day outcomes keep building'
    : liftCents >= 0
      ? `smart pricing adds ${fmtUsd(liftCents, true)}/offer`
      : `smart pricing trails by ${fmtUsd(Math.abs(liftCents))}/offer`;
  const pauseSource = pauseAd && displayTag(pauseAd.source);
  const nextHeadline = pauseAd
    ? `Pause ${pauseSource} (${displayTag(pauseAd.campaign)})`
    : lowName
      ? `Simplify ${lowName}`
      : !highName
        ? 'Wait for 7-day results'
        : hasLift && liftCents > 0
          ? 'Keep smart pricing live'
          : hasLift && liftCents < 0
            ? 'Hold discounts, gather more data'
            : 'Grow free partner referrals';
  const nextDetail = !highName
    ? pauseAd
      ? `Cut low-yield ${pauseSource} spend and grow ${zeroCacAd ? 'free referral shares' : 'top ads'}; waiting for 7-day results to rank the questions.`
      : 'Waiting for 7-day results to rank the questions.'
    : pauseAd
      ? `Cut low-yield ${pauseSource} spend, shift focus to ${zeroCacAd ? 'free referral shares' : 'top ads'}${lowName ? `, and trim ${lowName}` : ''}; ${pricingSummary}.`
      : lowName
        ? `Keep ${highName}, tighten weak ${lowName}, and grow ${zeroCacAd ? 'free partner shares' : 'top ads'} while ${pricingSummary}.`
        : `Grow ${zeroCacAd ? 'free partner shares' : 'top-converting ads'} to lower acquisition cost while ${pricingSummary}.`;

  const { stages } = rep.funnel_dropoff;
  const hasVisits = kpis.total_visits > 0;
  const metrics = buildMetrics(rep, scope);
  const metric = metrics.find((m) => m.id === metricId && m.chart) ?? metrics.find((m) => m.chart);

  const leakAt = leak ? stages.findIndex((stage, i) => i > 0 && `${stages[i - 1]!.label} → ${stage.label}` === leak.label) : -1;
  const leakCue: RankedRow[] = leakAt > 0
    ? stages.slice(leakAt - 1, leakAt + 1).map((stage, i) => ({ label: stage.label, value: stage.count, hot: i === 1 }))
    : [];
  const nextCue: RankedRow[] = pauseAd && topAd && pauseAd !== topAd && pauseAd.max_cac_cents != null
    ? [topAd, pauseAd].map((ad) => ({
        label: displayTag(ad.source), value: ad.max_cac_cents ?? 0, text: perVisit(ad), hot: ad === pauseAd,
      }))
    : [];

  return (
    <div className="ix">
      <MetricTiles metrics={metrics} selected={metric?.id ?? null} onSelect={setMetricId} />

      {metric?.chart && <MetricChart key={metric.id} metric={metric} chart={metric.chart} simulated={scope === 'synthetic'} />}

      {hasVisits ? (
        <section className="ix-section" aria-label="Funnel">
          <div className="ix-head"><h2>Funnel</h2></div>
          <FunnelShape stages={stages} leakLabel={leak?.label} />
        </section>
      ) : (
        <div className="ix-empty" role="status">{scope === 'real' ? 'No live visits yet' : 'No visits yet'}</div>
      )}

      {hasVisits && (
        <section className="ix-section ci-signals">
          <div className="ix-head">
            <h2>Quiz Answers vs Buying</h2>
            {topSignals.length > 0 && !expanded && (
              <span className="ix-legend">
                <span><i data-tone="good" /><i data-tone="bad" />Strong evidence</span>
                <span><i />Could be luck</span>
              </span>
            )}
            <span className="ix-reading">Points vs other answers</span>
          </div>
          <div id="ci-quiz-signals">
            {expanded ? (
              <>
                <div className="ci-controls ix-filters">
                  <select
                    className="ci-select"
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
                    <option value="lift">Sort: Points vs others</option>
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
                    <div className="ci-empty-state" role="status">No matching signals.</div>
                  ) : (
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Answer</th>
                          <th className="ci-num" >Everyone</th>
                          <th className="ci-num" >{RANDOM_GROUP}</th>
                          <th>Points vs other answers</th>
                          <th>Evidence</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredIntent.map((row) => (
                          <tr key={signalKey(row)}>
                            <td>
                              <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{row.short_tag}</div>
                              <div className="ci-muted" style={{ fontSize: 11.5 }}>
                                {row.step_index === 1
                                  ? `Q2 · ${BRANCH_LABELS[row.branch_key] ?? row.branch_key} only`
                                  : `Q${row.step_index + 1}`}
                              </div>
                            </td>
                            <td className="ci-num ci-muted" data-label="Everyone">
                              {fmtRate(row.naive_rate, row.sample_n)}
                              <div className="ci-sample">{fmtPeople(row.sample_n)}</div>
                            </td>
                            <td className="ci-num" data-label={RANDOM_GROUP}>
                              <strong>{fmtRate(row.deconfounded_rate, row.mature_random_n)}</strong>
                              <div className="ci-sample">{fmtPeople(row.mature_random_n)}</div>
                            </td>
                            <td className="ci-signal-lift" data-label="Points vs other answers">
                              {canCompare(row) ? (
                                <ConfidenceWhisker significant={row.fdr_significant} liftPp={row.lift_pp} lowPp={row.ci_low_pp} highPp={row.ci_high_pp} />
                              ) : 'n/a'}
                            </td>
                            <td className="ci-signal-status">
                              <div className="ci-chips">
                                {!canCompare(row) ? (
                                  <span className="ci-pill ci-pill-neutral">{TOO_EARLY}</span>
                                ) : row.fdr_significant ? (
                                  <span className="ci-pill ci-pill-green" title={`BH-FDR ${fmtP(row.fdr_q_value, 'q')}`}>
                                    Strong evidence
                                  </span>
                                ) : (
                                  <span className="ci-pill ci-pill-neutral" title={`Not statistically significant (BH-FDR ${fmtP(row.fdr_q_value, 'q')})`}>
                                    Could be luck
                                  </span>
                                )}
                                {canCompare(row) && row.naive_misleading && (
                                  <span className="ci-pill ci-pill-amber" title={row.misleading_reason ?? 'Confounded by personalized discounts'}>
                                    Skewed by discount
                                  </span>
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
              <SignalBars rows={topSignals} />
            ) : (
              <div className="ix-empty"><NeedMore counts={[holdout.mature_offers]} /></div>
            )}
          </div>
          {(expanded ? filteredIntent : topSignals).length > 0 && (
            <Details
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
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? 'Show fewer' : `Show all ${signals.length}`}
            </button>
          </div>
        </section>
      )}

      <section className="ix-moves" aria-label="Executive Decision Summary">
        <article title={workingDetail}>
          <span>What’s Working{topSig && !topSig.fdr_significant && ' · Could be luck'}</span>
          <strong>{workingHeadline}</strong>
          {topSig && (
            <ConfidenceWhisker significant={topSig.fdr_significant} liftPp={topSig.lift_pp} lowPp={topSig.ci_low_pp} highPp={topSig.ci_high_pp} />
          )}
        </article>
        <article title={leakDetail}>
          <span>Biggest Onboarding Leak</span>
          <strong>{leakHeadline}</strong>
          {leakCue.length > 0 && <RankedBars rows={leakCue} label={leakHeadline} />}
        </article>
        <article title={nextDetail}>
          <span>What To Do Next</span>
          <strong>{nextHeadline}</strong>
          {nextCue.length > 0 && <RankedBars rows={nextCue} label={nextHeadline} />}
        </article>
      </section>

      <div className="ci-controls ix-actions">
        <div className="ci-controls">
          <button type="button" className="ci-btn-ink ci-btn-xs" onClick={() => setTab('pricing')}>
            Pricing Studio →
          </button>
          <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('people')}>
            Hot Leads ({fmtInt(rep.hot_leads.length)})
          </button>
          <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('acquisition')}>
            {topAd ? `Top Channel: ${displayTag(topAd.source)} (${perVisit(topAd)})` : 'Funnel & Ads →'}
          </button>
        </div>
        <div className="ci-controls">
          <button
            type="button"
            className="ci-btn-silver ci-btn-xs"
            disabled={busyAction || refreshing}
            onClick={() => void (scope === 'synthetic' ? handleSimulateStep() : handleManualRefit())}
          >
            {scope === 'synthetic'
              ? busyAction ? 'Simulating…' : '+ Simulate 500'
              : busyAction ? 'Updating…' : 'Update Live Pricing'}
          </button>
          <button
            type="button"
            className="ci-btn-silver ci-btn-xs"
            disabled={busyAction || refreshing}
            onClick={onRefresh}
          >
            Refresh
          </button>
        </div>
      </div>
    </div>
  );
}
