import { useState, type Dispatch, type SetStateAction } from 'react';
import type { IntentSignalRow, Scope, TeamReport, TeamTab } from '../../api/types';
import { ConfidenceWhisker } from '../../components/ConfidenceWhisker';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { BRANCH_LABELS, fmtInt, fmtP, fmtPct, fmtUsd, type IntentSort, type SrmStatus } from './shared';

const MIN_MATURE = 20;
const PREVIEW_ROWS = 10;
const questionKey = (row: IntentSignalRow) => `${row.question_key}:${row.branch_key}`;
const fmtRate = (rate: number, n: number) => n > 0 && Number.isFinite(rate) ? fmtPct(rate) : 'n/a';
const fmtQ = (q: number) => {
  const value = fmtP(q);
  return value.startsWith('<') ? `q${value}` : `q=${value}`;
};

interface Props {
  rep: TeamReport;
  scope: Scope;
  srmStatus: SrmStatus;
  setTab: (tab: TeamTab) => void;
  qFilter: string;
  setQFilter: (filter: string) => void;
  onlyMisleading: boolean;
  setOnlyMisleading: Dispatch<SetStateAction<boolean>>;
  intentSort: IntentSort;
  setIntentSort: (sort: IntentSort) => void;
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
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const { intent_leaderboard: signals, kpis, bandit_comparison: comparison } = rep;
  const { bandit, random_holdout: holdout } = comparison;
  const hasMature = kpis.mature_offers > 0;
  const liftCents = kpis.bandit_lift_cents;
  const hasLift = bandit.mature_offers >= MIN_MATURE && holdout.mature_offers >= MIN_MATURE && Number.isFinite(liftCents);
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
    return row.mature_random_n >= MIN_MATURE
      && groupN - row.mature_random_n >= MIN_MATURE
      && row.ci_high_pp > row.ci_low_pp
      && Number.isFinite(row.lift_pp);
  };
  const questionRows = signals.filter((row) => qFilter === 'all' || questionKey(row) === qFilter);
  const misleadingRows = questionRows.filter((row) => row.naive_misleading);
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
  const misleadingCount = signals.filter((row) => row.naive_misleading).length;
  const topSig = rankedSignals.find((row) => row.lift_pp > 0);
  const verifiedTop = topSig?.fdr_significant ? topSig : null;
  const topAd = rep.ad_attribution[0];
  const banditVerdictClause =
    liftCents < 0 ? (
      <>
        trails by{' '}
        <span className="ci-verdict-accent" style={{ color: '#fca5a5' }}>
          {fmtUsd(Math.abs(liftCents))}/offer
        </span>{' '}
        vs uniform random pricing
      </>
    ) : (
      <>
        adds <span className="ci-verdict-accent">{fmtUsd(liftCents, true)}/offer</span> over uniform random pricing
      </>
    );

  return (
    <>
      {/* Executive Obsidian Verdict Card */}
      <section className="ci-verdict">
        <span className="ci-obs-eyebrow">
          {scope === 'synthetic'
            ? '30-DAY CAUSAL BRIEF · SIMULATED COHORT (FAKE DATA)'
            : 'LIVE FUNNEL BRIEF · REAL TRAFFIC'}
        </span>
        <h2 className="ci-verdict-headline">
          {hasLift && verifiedTop ? (
            <>
              &ldquo;{verifiedTop.short_tag}&rdquo; (+{verifiedTop.lift_pp.toFixed(1)}pp, {fmtQ(verifiedTop.fdr_q_value)}
              {verifiedTop.step_index === 1 ? ', within-branch' : ''}) is the strongest BH-FDR verified
              price-deconfounded buying signal, while Thompson Sampling {banditVerdictClause}.
            </>
          ) : hasLift && topSig ? (
            <>
              &ldquo;{topSig.short_tag}&rdquo; (+{topSig.lift_pp.toFixed(1)}pp, n={fmtInt(topSig.mature_random_n)}
              {topSig.step_index === 1 ? ', within-branch' : ''}) leads directional price-deconfounded
              holdout lift while Thompson Sampling {banditVerdictClause}.
            </>
          ) : (
            <>
              {scope === 'real' && 'Live funnel captured '}{fmtInt(kpis.total_offers)}{' '}
              {kpis.total_offers === 1 ? 'offer' : 'offers'} and{' '}
              {fmtInt(kpis.total_orders)} Stripe test {kpis.total_orders === 1 ? 'order' : 'orders'}
              {kpis.total_offers > 0 && ` (${fmtUsd(kpis.total_net_revenue_cents)} net)`}.{!hasMature && ' Causal rankings mature after 7 days.'}
            </>
          )}
        </h2>
        <div className="ci-verdict-actions">
          <button type="button" className="ci-obs-btn" onClick={() => setTab('pricing')}>
            Pricing &amp; Bandit Studio →
          </button>
          <button type="button" className="ci-obs-btn-ghost" onClick={() => setTab('people')}>
            Hot Leads ({fmtInt(rep.hot_leads.length)})
          </button>
          {hasLift && topAd && topAd.visits > 0 && (
            <button type="button" className="ci-obs-btn-ghost" onClick={() => setTab('acquisition')}>
              Top Channel: {topAd.source} ({fmtUsd(topAd.net_rev_per_visitor_cents)}/vis)
            </button>
          )}
        </div>
      </section>

      {/* 4 Elevated Studio KPIs */}
      <section className="ci-kpi-grid ci-overview-kpis">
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
          <span className="ci-kpi-label">Bandit Lift vs Random</span>
          <div className="ci-kpi-row">
            <span
              className={`ci-kpi-val ${
                !hasLift ? '' : liftCents > 1 ? 'good' : liftCents < -1 ? 'bad' : ''
              }`}
            >
              {hasLift ? fmtUsd(liftCents, true) : 'Collecting'}
            </span>
            {hasLift && rep.model_calibration?.method === 'l2_logistic_cv5' && (
              <span className="ci-pill ci-pill-green mono">AUC {rep.model_calibration.roc_auc.toFixed(2)}</span>
            )}
          </div>
          <span className="ci-kpi-sub">{hasLift ? '70% Thompson Sampling vs 30% holdout' : armCounts}</span>
        </article>
      </section>

      {/* 2-Column Executive Spotlight: Top Signals + Policy Learning */}
      <section className="ci-grid-2 ci-overview-spotlights">
        <article className="ci-card">
          <div className="ci-card-head">
            <div>
              <h3 className="ci-card-title">Strongest Buying Signals</h3>
              <p className="ci-card-sub">
                Price-deconfounded lift on the 30% random holdout ({rankedSignals.length > 0 && `${fdrSig} BH-FDR significant · `}Q2 rows compare within-branch).
              </p>
            </div>
            {misleadingCount > 0 && (
              <span className="ci-pill ci-pill-amber">{misleadingCount} naive-confounded</span>
            )}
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
                  <ConfidenceWhisker liftPp={sig.lift_pp} lowPp={sig.ci_low_pp} highPp={sig.ci_high_pp} />
                  <span className={`ci-pill mono ${sig.fdr_significant ? 'ci-pill-green' : 'ci-pill-neutral'}`}>
                    {sig.fdr_significant ? fmtQ(sig.fdr_q_value) : 'n.s.'}
                  </span>
                </div>
              ))
            )}
          </div>
        </article>

        <article className="ci-card">
          <div className="ci-card-head">
            <div>
              <h3 className="ci-card-title">Bandit Learning Trajectory</h3>
              <p className="ci-card-sub">Discount mix adaptation vs uniform random profit baseline.</p>
            </div>
            <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('pricing')}>
              Open Pricing Studio →
            </button>
          </div>
          {hasLift ? (
            <PolicyEvolutionChart points={comparison.policy_history} />
          ) : (
            <div className="ci-empty-state">Collecting · {armCounts}</div>
          )}
        </article>
      </section>

      <section className="ci-card ci-signals">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">All Quiz Signals ({filteredIntent.length})</h3>
            <p className="ci-card-sub">
              Compare naive conversion (distorted by personalized discounts) against price-deconfounded holdout lift (Q2 rows compare within-branch).
            </p>
          </div>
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
              onClick={() => {
                setExpanded(false);
                setOnlyMisleading((v) => !v);
              }}
            >
              Confounded Only ({misleadingRows.length})
            </button>
          </div>
        </div>
        <div className="ci-table-wrap">
          <table className="ci-table" id="ci-quiz-signals">
            <thead>
              <tr>
                <th>Answer</th>
                <th className="ci-num">Naive</th>
                <th className="ci-num">Price-Deconfounded</th>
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
                  <td className="ci-num ci-muted" data-label="Naive">
                    {fmtRate(row.naive_rate, row.sample_n)}
                    <div className="ci-sample">n={fmtInt(row.sample_n)}</div>
                  </td>
                  <td className="ci-num" data-label="Price-Deconfounded">
                    <strong>{fmtRate(row.deconfounded_rate, row.mature_random_n)}</strong>
                    <div className="ci-sample">Holdout n={fmtInt(row.mature_random_n)}</div>
                  </td>
                  <td className="ci-signal-lift" data-label="Lift (95% CI)">
                    {canCompare(row) ? (
                      <ConfidenceWhisker liftPp={row.lift_pp} lowPp={row.ci_low_pp} highPp={row.ci_high_pp} />
                    ) : 'n/a'}
                  </td>
                  <td className="ci-signal-status">
                    <div className="ci-chips">
                      {!canCompare(row) ? (
                        <span className="ci-pill ci-pill-neutral">Collecting</span>
                      ) : row.fdr_significant ? (
                        <span className="ci-pill ci-pill-green mono">{fmtQ(row.fdr_q_value)}</span>
                      ) : (
                        <span className="ci-pill ci-pill-neutral">n.s.</span>
                      )}
                      {row.naive_misleading && (
                        <span className="ci-pill ci-pill-amber" title={row.misleading_reason ?? 'Confounded by bandit'}>
                          Confounded
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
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
