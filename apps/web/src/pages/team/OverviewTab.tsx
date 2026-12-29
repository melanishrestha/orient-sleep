import { useState, type Dispatch, type SetStateAction } from 'react';
import type { AdAttributionRow, IntentSignalRow, Scope, TeamReport, TeamTab } from '../../api/types';
import { ConfidenceWhisker } from '../../components/ConfidenceWhisker';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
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
  fmtRate,
  fmtUsd,
  hasSample,
  liftReadable,
  onboardingFindings,
  trainedModel,
  type IntentSort,
} from './shared';

const PREVIEW_ROWS = 10;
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
  const { intent_leaderboard: signals, kpis, bandit_comparison: comparison } = rep;
  const { bandit, random_holdout: holdout } = comparison;
  const hasMature = kpis.mature_offers > 0;
  const liftCents = kpis.bandit_lift_cents;
  const hasLift = liftReadable(rep) && Number.isFinite(liftCents);
  const armCounts = `Bandit n=${fmtInt(bandit.mature_offers)} · Holdout n=${fmtInt(holdout.mature_offers)}`;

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
  const visibleRows = expanded ? filteredIntent : filteredIntent.slice(0, PREVIEW_ROWS);
  const rankedSignals = signals.filter(canCompare).sort((a, b) =>
    Number(b.fdr_significant) - Number(a.fdr_significant) || b.lift_pp - a.lift_pp
  );
  const topSignals = rankedSignals.slice(0, 6);
  const fdrSig = rankedSignals.filter((row) => row.fdr_significant).length;
  const topSig = rankedSignals.find((row) => row.lift_pp > 0);
  const misleadingCount = signals.filter((row) => canCompare(row) && row.naive_misleading).length;

  const found = onboardingFindings(rep);
  const { leak, drop, slow, dropName, slowName, highName, lowName } = found;
  const rankedAds = rep.ad_attribution
    .filter((a) => a.visits > 0 && a.max_cac_cents != null && adReadable(rep, a))
    .sort((a, b) => (b.max_cac_cents ?? 0) - (a.max_cac_cents ?? 0));
  const topAd = rankedAds[0];
  const zeroCacAd = rankedAds.find(adIsZeroCac);
  const pauseAd = rep.ad_attribution.find((a) => adVerdict(rep, a) === 'pause');
  const perVisit = (a: AdAttributionRow) => `${fmtUsd(a.max_cac_cents ?? NaN)}/vis`;

  const workingHeadline = topSig
    ? `“${topSig.short_tag}” (+${topSig.lift_pp.toFixed(1)}pp)`
    : kpis.total_orders > 0
      ? `${fmtInt(kpis.total_orders)} ${scope === 'real' ? 'live' : 'simulated'} ${kpis.total_orders === 1 ? 'order' : 'orders'} (${fmtUsd(kpis.total_net_revenue_cents)})`
      : scope === 'real' ? 'Collecting live signals' : 'Collecting';
  const channelNote = zeroCacAd
    ? `${displayTag(zeroCacAd.source)} drives $0-CAC traffic at ${perVisit(zeroCacAd)}.`
    : topAd
      ? `${displayTag(topAd.source)} leads channels at ${perVisit(topAd)}.`
      : 'Share a link to rank channel value.';
  const workingDetail = topSig
    ? `${topSig.fdr_significant ? 'Top proven buyer answer after price adjustment' : 'Directional lift after price adjustment, not proven'}${topSig.step_index === 1 ? ' (within-branch)' : ''}, and ${channelNote}`
    : `${fmtInt(kpis.total_offers)} ${kpis.total_offers === 1 ? 'offer' : 'offers'} claimed so far; ${channelNote}`;

  const stepLeak = drop && `${dropName} (${fmtPct(drop.dropoff_rate)} drop)`;
  const leakHeadline = leak
    ? `${leak.label} (-${leak.dropPct.toFixed(0)}%)`
    : stepLeak
      ?? (slow
        ? `${slowName} (${fmtLatency(slow.median_latency_ms)} wait)`
        : hasSample(kpis.total_visits) ? 'No drop-off leak yet' : 'Collecting');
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
        ? 'Collect 7-day purchase maturity'
        : hasLift && liftCents > 0
          ? 'Keep smart pricing live'
          : hasLift && liftCents < 0
            ? 'Hold discounts & collect sample'
            : 'Grow $0-CAC partner referrals';
  const nextDetail = !highName
    ? pauseAd
      ? `Cut low-yield ${pauseSource} spend and grow ${zeroCacAd ? 'free referral shares' : 'top ads'}; waiting for 7-day purchase maturity to rank question signal.`
      : 'Waiting for 7-day purchase maturity to rank question signal.'
    : pauseAd
      ? `Cut low-yield ${pauseSource} spend, shift focus to ${zeroCacAd ? 'free referral shares' : 'top ads'}${lowName ? `, and trim ${lowName}` : ''}; ${pricingSummary}.`
      : lowName
        ? `Keep ${highName}, tighten weak ${lowName}, and grow ${zeroCacAd ? 'free partner shares' : 'top ads'} while ${pricingSummary}.`
        : `Grow ${zeroCacAd ? 'free partner shares' : 'top-converting ads'} to lower acquisition cost while ${pricingSummary}.`;

  return (
    <>
      {/* 3 Plain-English Executive Decision Cards */}
      <section className="ci-plain-grid" aria-label="Executive Decision Summary">
        {[
          { kicker: 'What’s Working', headline: workingHeadline, detail: workingDetail },
          { kicker: 'Biggest Onboarding Leak', headline: leakHeadline, detail: leakDetail },
          { kicker: 'What To Do Next', headline: nextHeadline, detail: nextDetail },
        ].map(({ kicker, headline, detail }) => (
          <article key={kicker} className="ci-plain-card">
            <span className="ci-plain-kicker">{kicker}</span>
            <strong className="ci-plain-headline">{headline}</strong>
            <p className="ci-plain-detail">{detail}</p>
          </article>
        ))}
      </section>

      {/* Compact Quick Actions Bar */}
      <div className="ci-controls" style={{ justifyContent: 'space-between' }}>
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
              : busyAction ? 'Refitting…' : 'Refit Live Policy'}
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

      {/* 4 Elevated Studio KPIs */}
      <section className="ci-kpi-grid">
        <article className="ci-kpi">
          <span className="ci-kpi-label">{scope === 'real' ? 'Live Orders' : '30d Simulated Orders'}</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">{fmtInt(kpis.total_orders)}</span>
            {kpis.total_offers > 0 && (
              <span className="ci-pill ci-pill-neutral mono">{fmtUsd(kpis.total_net_revenue_cents)}</span>
            )}
          </div>
          <span className="ci-kpi-sub">{fmtInt(kpis.total_offers)} codes claimed · {fmtInt(kpis.total_visits)} visits</span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">{hasMature ? '7-Day Conversion' : 'Overall Conversion'}</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">
              {hasMature ? fmtRate(kpis.conv_rate_7d, kpis.mature_offers) : fmtRate(kpis.overall_conv_rate, kpis.total_offers)}
            </span>
            <span className="ci-pill ci-pill-blue mono">{fmtInt(kpis.mature_offers)} mature</span>
          </div>
          <span className="ci-kpi-sub">{fmtInt(kpis.immature_offers)} offers inside 7d window</span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Net Profit / Offer</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">{hasMature ? fmtUsd(kpis.net_contribution_per_claimant_cents) : 'n/a'}</span>
          </div>
          <span className="ci-kpi-sub">$25 kit − $11 COGS − applied credit</span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Smart Pricing Lift</span>
          <div className="ci-kpi-row">
            <span
              className={`ci-kpi-val ${
                !hasLift ? '' : liftCents > 1 ? 'good' : liftCents < -1 ? 'bad' : ''
              }`}
            >
              {hasLift ? fmtUsd(liftCents, true) : 'Collecting'}
            </span>
            {hasLift && trainedModel(rep.model_calibration) && (
              <span className="ci-pill ci-pill-green mono">AUC {rep.model_calibration.roc_auc.toFixed(2)}</span>
            )}
          </div>
          <span className="ci-kpi-sub">{hasLift ? '70% smart pricing vs 30% random holdout' : armCounts}</span>
        </article>
      </section>

      {/* 2-Column Executive Spotlight: Top Signals + Policy Learning */}
      <section className="ci-grid-2 ci-overview-spotlights">
        <article className="ci-card">
          <div className="ci-card-head">
            <h3 className="ci-card-title">Proven Signals</h3>
            <div className="ci-controls">
              {rankedSignals.length > 0 && (
                <span
                  className="ci-pill ci-pill-green mono"
                  title="BH-FDR adjusted statistically significant buying signals"
                >
                  {fdrSig} Proven
                </span>
              )}
              {misleadingCount > 0 && (
                <span
                  className="ci-pill ci-pill-amber"
                  title="Signals where raw conversion is confounded by personalized discounts"
                >
                  {misleadingCount} discount effect
                </span>
              )}
            </div>
          </div>
          <div className="ci-spotlight-list">
            {topSignals.length === 0 ? (
              <div className="ci-empty-state">Collecting · Holdout n={fmtInt(holdout.mature_offers)}</div>
            ) : (
              topSignals.map((sig) => (
                <div key={`${sig.question_key}-${sig.branch_key}-${sig.answer_index}`} className="ci-spotlight-row">
                  <div style={{ minWidth: 0 }}>
                    <div className="ci-spotlight-name">{sig.short_tag}</div>
                    <div className="ci-muted" style={{ fontSize: 11.5 }}>
                      {sig.step_index === 1
                        ? `Q2 · ${BRANCH_LABELS[sig.branch_key] ?? sig.branch_key} (within-branch)`
                        : `Q${sig.step_index + 1}`}{' '}
                      · n={fmtInt(sig.mature_random_n)}
                    </div>
                  </div>
                  <ConfidenceWhisker significant={sig.fdr_significant} liftPp={sig.lift_pp} lowPp={sig.ci_low_pp} highPp={sig.ci_high_pp} />
                  <span
                    className={`ci-pill mono ${sig.fdr_significant ? 'ci-pill-green' : 'ci-pill-neutral'}`}
                    title={`BH-FDR ${fmtP(sig.fdr_q_value, 'q')}`}
                  >
                    {sig.fdr_significant ? 'Proven' : 'Not proven'}
                  </span>
                </div>
              ))
            )}
          </div>
        </article>

        <article className="ci-card">
          <div className="ci-card-head">
            <h3 className="ci-card-title">Bandit Learning Trajectory</h3>
          </div>
          <PolicyEvolutionChart rep={rep} />
        </article>
      </section>

      <section className="ci-card ci-signals">
        <div className="ci-card-head">
          <h3 className="ci-card-title">All Quiz Signals ({filteredIntent.length})</h3>
          <div className="ci-controls">
            <select
              className="ci-select"
              value={qFilter}
              aria-label="Filter by question"
              onChange={(e) => {
                setExpanded(false);
                setQFilter(e.target.value);
              }}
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
              onChange={(e) => {
                setExpanded(false);
                setIntentSort(e.target.value as IntentSort);
              }}
            >
              <option value="lift">Sort: Lift (pp)</option>
              <option value="deconf">Sort: True Rate</option>
              <option value="n">Sort: Sample n</option>
            </select>
            <button
              type="button"
              className="ci-btn-silver"
              data-active={onlyMisleading}
              aria-pressed={onlyMisleading}
              title="Show only answers where raw conversion is confounded by personalized discounts"
              onClick={() => {
                setExpanded(false);
                setOnlyMisleading((v) => !v);
              }}
            >
              Discount effect ({misleadingRows.length})
            </button>
          </div>
        </div>
        <div className="ci-table-wrap">
          {visibleRows.length === 0 ? (
            <div className="ci-empty-state" role="status">No matching signals.</div>
          ) : (
            <table className="ci-table" id="ci-quiz-signals">
              <thead>
                <tr>
                  <th>Answer</th>
                  <th className="ci-num" title="Raw unadjusted conversion rate (naive)">Raw</th>
                  <th className="ci-num" title="Price-deconfounded conversion rate on 30% random holdout">Price-Adjusted</th>
                  <th>Lift (95% CI)</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row) => (
                  <tr key={`${row.question_key}-${row.branch_key}-${row.answer_index}`}>
                    <td>
                      <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{row.short_tag}</div>
                      <div className="ci-muted" style={{ fontSize: 11.5 }}>
                        {row.step_index === 1
                          ? `Q2 · ${BRANCH_LABELS[row.branch_key] ?? row.branch_key} (within-branch)`
                          : `Q${row.step_index + 1}`}{' '}
                        · {row.answer_label}
                      </div>
                    </td>
                    <td className="ci-num ci-muted" data-label="Raw">
                      {fmtRate(row.naive_rate, row.sample_n)}
                      <div className="ci-sample">n={fmtInt(row.sample_n)}</div>
                    </td>
                    <td className="ci-num" data-label="Price-Adjusted">
                      <strong>{fmtRate(row.deconfounded_rate, row.mature_random_n)}</strong>
                      <div className="ci-sample">Holdout n={fmtInt(row.mature_random_n)}</div>
                    </td>
                    <td className="ci-signal-lift" data-label="Lift (95% CI)">
                      {canCompare(row) ? (
                        <ConfidenceWhisker significant={row.fdr_significant} liftPp={row.lift_pp} lowPp={row.ci_low_pp} highPp={row.ci_high_pp} />
                      ) : 'n/a'}
                    </td>
                    <td className="ci-signal-status">
                      <div className="ci-chips">
                        {!canCompare(row) ? (
                          <span className="ci-pill ci-pill-neutral">Collecting</span>
                        ) : row.fdr_significant ? (
                          <span className="ci-pill ci-pill-green mono" title={`BH-FDR ${fmtP(row.fdr_q_value, 'q')}`}>
                            Proven
                          </span>
                        ) : (
                          <span className="ci-pill ci-pill-neutral" title={`Not statistically significant (BH-FDR ${fmtP(row.fdr_q_value, 'q')})`}>
                            Not proven
                          </span>
                        )}
                        {canCompare(row) && row.naive_misleading && (
                          <span className="ci-pill ci-pill-amber" title={row.misleading_reason ?? 'Confounded by personalized discounts'}>
                            Discount effect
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
        {filteredIntent.length > PREVIEW_ROWS && (
          <div className="ci-signals-footer">
            <button
              type="button"
              className="ci-btn-silver"
              aria-controls="ci-quiz-signals"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? 'Show fewer' : `Show all ${filteredIntent.length}`}
            </button>
          </div>
        )}
      </section>
    </>
  );
}
