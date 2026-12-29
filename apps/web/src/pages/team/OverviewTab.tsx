import { useMemo, type Dispatch, type SetStateAction } from 'react';
import type { Scope, TeamReport, TeamTab } from '../../api/types';
import { ConfidenceWhisker } from '../../components/ConfidenceWhisker';
import { PolicyEvolutionChart } from '../../components/PolicyEvolutionChart';
import { BRANCH_LABELS, fmtInt, fmtP, fmtPct, fmtUsd, srmTotalN, type IntentSort, type SrmStatus } from './shared';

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
  srmStatus,
  setTab,
  qFilter,
  setQFilter,
  onlyMisleading,
  setOnlyMisleading,
  intentSort,
  setIntentSort,
}: Props) {
  const questionGroups = useMemo(() => {
    if (!rep) return [];
    const seen = new Map<string, string>();
    for (const row of rep.intent_leaderboard) {
      const k = `${row.question_key}:${row.branch_key}`;
      if (!seen.has(k)) {
        const prefix = row.step_index === 1 ? `Q2 (${BRANCH_LABELS[row.branch_key] ?? row.branch_key})` : `Q${row.step_index + 1}`;
        seen.set(k, `${prefix} · ${row.question_title.slice(0, 34)}`);
      }
    }
    return Array.from(seen.entries());
  }, [rep]);

  const filteredIntent = useMemo(() => {
    if (!rep) return [];
    let rows = rep.intent_leaderboard;
    if (qFilter !== 'all') rows = rows.filter((r) => `${r.question_key}:${r.branch_key}` === qFilter);
    if (onlyMisleading) rows = rows.filter((r) => r.naive_misleading);
    return [...rows].sort((a, b) => {
      if (intentSort === 'deconf') return b.deconfounded_rate - a.deconfounded_rate;
      if (intentSort === 'n') return b.mature_random_n - a.mature_random_n;
      return b.lift_pp - a.lift_pp;
    });
  }, [rep, qFilter, onlyMisleading, intentSort]);

  const topSignals = [...rep.intent_leaderboard]
    .filter((r) => r.mature_random_n > 0)
    .sort((a, b) => {
      if (a.fdr_significant !== b.fdr_significant) return a.fdr_significant ? -1 : 1;
      const aLow = a.mature_random_n < 20;
      const bLow = b.mature_random_n < 20;
      if (aLow !== bLow) return aLow ? 1 : -1;
      return b.lift_pp - a.lift_pp;
    })
    .slice(0, 6);
  const fdrSig = rep.intent_leaderboard.filter((r) => r.fdr_significant).length;
  const misleadingCount = rep.intent_leaderboard.filter((r) => r.naive_misleading).length;
  const verifiedTop = topSignals.find((r) => r.fdr_significant && r.lift_pp > 0) ?? null;
  const topSig = verifiedTop ?? topSignals[0] ?? null;
  const topAd = rep.ad_attribution[0];
  const hasMature = rep.kpis.mature_offers > 0;
  const liftCents = Number.isFinite(rep.kpis.bandit_lift_cents) ? rep.kpis.bandit_lift_cents : 0;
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
        <div className="ci-verdict-top">
          <span className="ci-obs-eyebrow">
            {scope === 'synthetic'
              ? '30-DAY CAUSAL BRIEF · SIMULATED COHORT (FAKE DATA)'
              : 'LIVE FUNNEL BRIEF · REAL TRAFFIC'}
          </span>
          <span className="ci-obs-mono">
            {srmStatus.state === 'pending'
              ? `SRM warming (n=${srmTotalN(rep.srm.arm_split)})`
              : srmStatus.state === 'pass'
                ? `SRM verified (p=${fmtP(srmStatus.minP)})`
                : `SRM ALERT (p=${fmtP(srmStatus.minP)})`}
          </span>
        </div>
        <h2 className="ci-verdict-headline">
          {hasMature && verifiedTop ? (
            <>
              &ldquo;{verifiedTop.short_tag}&rdquo; (+{verifiedTop.lift_pp.toFixed(1)}pp, q={fmtP(verifiedTop.fdr_q_value)}
              {verifiedTop.step_index === 1 ? ', within-branch' : ''}) is the strongest BH-FDR verified
              price-deconfounded buying signal, while Thompson Sampling {banditVerdictClause}.
            </>
          ) : hasMature && topSig ? (
            <>
              &ldquo;{topSig.short_tag}&rdquo; ({topSig.lift_pp >= 0 ? '+' : ''}{topSig.lift_pp.toFixed(1)}pp, n={fmtInt(topSig.mature_random_n)}
              {topSig.step_index === 1 ? ', within-branch' : ''}) leads directional price-deconfounded
              holdout lift while Thompson Sampling {banditVerdictClause}.
            </>
          ) : (
            <>
              Live funnel captured {fmtInt(rep.kpis.total_offers)} offers and{' '}
              {fmtInt(rep.kpis.total_orders)} Stripe test {rep.kpis.total_orders === 1 ? 'order' : 'orders'}{' '}
              ({fmtUsd(rep.kpis.total_net_revenue_cents)} net). Causal rankings mature after 7 days.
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
          {topAd && (
            <button type="button" className="ci-obs-btn-ghost" onClick={() => setTab('acquisition')}>
              Top Channel: {topAd.source} ({fmtUsd(topAd.net_rev_per_visitor_cents)}/vis)
            </button>
          )}
        </div>
      </section>

      {/* 4 Elevated Studio KPIs */}
      <section className="ci-kpi-grid">
        <article className="ci-kpi">
          <span className="ci-kpi-label">{scope === 'real' ? 'Live Orders' : '30d Simulated Orders'}</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">{fmtInt(rep.kpis.total_orders)}</span>
            <span className="ci-pill ci-pill-neutral mono">{fmtUsd(rep.kpis.total_net_revenue_cents)}</span>
          </div>
          <span className="ci-kpi-sub">{fmtInt(rep.kpis.total_offers)} codes claimed · {fmtInt(rep.kpis.total_visits)} visits</span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">{hasMature ? '7-Day Conversion' : 'Overall Conversion'}</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">
              {fmtPct(hasMature ? rep.kpis.conv_rate_7d : rep.kpis.overall_conv_rate)}
            </span>
            <span className="ci-pill ci-pill-blue mono">{fmtInt(rep.kpis.mature_offers)} mature</span>
          </div>
          <span className="ci-kpi-sub">{fmtInt(rep.kpis.immature_offers)} offers inside 7d window</span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Net Profit / Offer</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">{fmtUsd(rep.kpis.net_contribution_per_claimant_cents)}</span>
            <span className="ci-pill ci-pill-neutral mono">avg -{fmtUsd(rep.kpis.avg_discount_cents)}</span>
          </div>
          <span className="ci-kpi-sub">$25 kit − $11 COGS − applied credit</span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Bandit Lift vs Random</span>
          <div className="ci-kpi-row">
            <span
              className={`ci-kpi-val ${
                rep.kpis.bandit_lift_cents > 1 ? 'good' : rep.kpis.bandit_lift_cents < -1 ? 'bad' : ''
              }`}
            >
              {hasMature ? fmtUsd(rep.kpis.bandit_lift_cents, true) : 'Collecting'}
            </span>
            {rep.model_calibration?.method === 'l2_logistic_cv5' && (
              <span className="ci-pill ci-pill-green mono">AUC {rep.model_calibration.roc_auc.toFixed(2)}</span>
            )}
          </div>
          <span className="ci-kpi-sub">70% Thompson Sampling vs 30% holdout</span>
        </article>
      </section>

      {/* 2-Column Executive Spotlight: Top Signals + Policy Learning */}
      <section className="ci-grid-2">
        <article className="ci-card">
          <div className="ci-card-head">
            <div>
              <h3 className="ci-card-title">Strongest Buying Signals</h3>
              <p className="ci-card-sub">
                Price-deconfounded lift on the 30% random holdout ({fdrSig} BH-FDR significant; Q2 rows compare within-branch).
              </p>
            </div>
            {misleadingCount > 0 && (
              <span className="ci-pill ci-pill-amber">{misleadingCount} naive-confounded</span>
            )}
          </div>
          <div className="ci-spotlight-list">
            {topSignals.length === 0 ? (
              <div className="ci-empty-state">Waiting for mature 7-day holdout observations.</div>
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
                    {sig.fdr_significant ? `q=${fmtP(sig.fdr_q_value)}` : 'n.s.'}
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
          <PolicyEvolutionChart points={rep.bandit_comparison.policy_history} />
        </article>
      </section>

      {/* Full 40-Signal Causal Explorer */}
      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">All Quiz Signals ({filteredIntent.length})</h3>
            <p className="ci-card-sub">
              Compare naive conversion (distorted by personalized discounts) against price-deconfounded holdout lift (Q2 rows compare within-branch).
            </p>
          </div>
          <div className="ci-controls">
            <select className="ci-select" value={qFilter} onChange={(e) => setQFilter(e.target.value)} aria-label="Filter by question">
              <option value="all">All Questions (40)</option>
              {questionGroups.map(([k, label]) => (
                <option key={k} value={k}>{label}</option>
              ))}
            </select>
            <select className="ci-select" value={intentSort} onChange={(e) => setIntentSort(e.target.value as 'lift' | 'deconf' | 'n')} aria-label="Sort signals">
              <option value="lift">Sort: Lift (pp)</option>
              <option value="deconf">Sort: True Rate</option>
              <option value="n">Sort: Sample n</option>
            </select>
            <button
              type="button"
              className="ci-btn-silver"
              data-active={onlyMisleading}
              onClick={() => setOnlyMisleading((v) => !v)}
            >
              Confounded Only ({misleadingCount})
            </button>
          </div>
        </div>
        <div className="ci-table-wrap">
          <table className="ci-table">
            <thead>
              <tr>
                <th>Answer</th>
                <th className="ci-num">Naive</th>
                <th className="ci-num">Price-Deconfounded</th>
                <th>Lift (95% CI)</th>
                <th className="ci-num">Holdout n</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {filteredIntent.map((row) => (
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
                  <td className="ci-num ci-muted">{fmtPct(row.naive_rate)}</td>
                  <td className="ci-num" style={{ fontWeight: 600 }}>{fmtPct(row.deconfounded_rate)}</td>
                  <td>
                    <ConfidenceWhisker liftPp={row.lift_pp} lowPp={row.ci_low_pp} highPp={row.ci_high_pp} />
                  </td>
                  <td className="ci-num">{fmtInt(row.mature_random_n)}</td>
                  <td>
                    <div className="ci-chips">
                      {row.fdr_significant ? (
                        <span className="ci-pill ci-pill-green mono">q={fmtP(row.fdr_q_value)}</span>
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
      </section>
    </>
  );
}
