import { useEffect, useMemo, useState } from 'react';
import type { AdAttributionRow, TeamReport } from '../../api/types';
import {
  adIsZeroCac,
  adReadable,
  adVerdict,
  BRANCH_LABELS,
  displayTag,
  fmtInt,
  fmtLatency,
  fmtPct,
  fmtRate,
  fmtSeconds,
  fmtUsd,
  hasSample,
  onboardingFindings,
  stepHoldoutN,
} from './shared';

interface Props {
  rep: TeamReport;
  adSort: keyof AdAttributionRow;
  setAdSort: (sort: keyof AdAttributionRow) => void;
}

const adLink = (a: AdAttributionRow): string | null => {
  const tags = [['utm_source', a.source], ['utm_campaign', a.campaign], ['ad_id', a.ad_id]] as const;
  const source = a.source.trim().toLowerCase();
  if (!source || source === 'direct' || source === 'organic') return null;
  if (tags.some(([, value]) => displayTag(value) === 'redacted')) return null;
  const url = new URL('https://orientsleep.com');
  for (const [name, value] of tags) if (value.trim()) url.searchParams.set(name, value.trim());
  return url.href;
};

function CopyLink({ href }: { href: string }) {
  const [status, setStatus] = useState('');

  useEffect(() => {
    if (!status) return;
    const timer = window.setTimeout(() => setStatus(''), status === 'Copied' ? 1800 : 4000);
    return () => window.clearTimeout(timer);
  }, [status]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(href);
      setStatus('Copied');
    } catch {
      setStatus('Copy failed');
    }
  }

  return (
    <button type="button" className="ci-btn-silver ci-btn-xs" title={href} onClick={copy}>
      <span aria-live="polite">{status || 'Copy Link'}</span>
    </button>
  );
}

const frictionSlug = (label: string) => {
  const lower = label.toLowerCase();
  if (lower.includes('drop')) return 'drop';
  if (lower.includes('slow') || lower.includes('hesit')) return 'slow';
  if (lower.includes('high')) return 'high';
  if (lower.includes('low')) return 'low';
  return 'healthy';
};

const infoGainMeta = (bits: number) =>
  bits >= 0.015 ? { label: 'Strong', cls: 'ci-pill-green' }
    : bits >= 0.004 ? { label: 'Moderate', cls: 'ci-pill-blue' }
      : { label: 'Weak', cls: 'ci-pill-neutral' };

const ACTIONS = {
  scale: { label: 'Scale', cls: 'ci-pill-blue' },
  hold: { label: 'Hold', cls: 'ci-pill-neutral' },
  pause: { label: 'Pause', cls: 'ci-pill-red' },
};

export function AcquisitionTab({ rep, adSort, setAdSort }: Props) {
  const sortedAds = useMemo(() => {
    return [...rep.ad_attribution].sort((a, b) => {
      if (adSort === 'intent_index' && (!a.offers || !b.offers)) return b.offers - a.offers;
      if (adSort === 'max_cac_cents') return (b.max_cac_cents ?? -1) - (a.max_cac_cents ?? -1);
      const av = a[adSort];
      const bv = b[adSort];
      if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv);
      return Number(bv ?? 0) - Number(av ?? 0);
    });
  }, [rep, adSort]);

  const { stages, steps, onboarding_summary: ob } = rep.funnel_dropoff;
  const found = onboardingFindings(rep);
  const claimLift = ob?.heatmap_claim_lift_pp ?? 0;

  const ads = rep.ad_attribution;
  const totalAdVisits = ads.reduce((sum, a) => sum + a.visits, 0);
  const unpaid = ads.filter(adIsZeroCac);
  const unpaidVisits = unpaid.reduce((sum, a) => sum + a.visits, 0);
  const unpaidOrders = unpaid.reduce((sum, a) => sum + a.orders, 0);
  const paidAds = ads.filter((a) => !adIsZeroCac(a));
  const readablePaid = paidAds.filter((a) => adReadable(rep, a));
  const topPaidAd = (readablePaid.length ? readablePaid : paidAds).reduce<AdAttributionRow | undefined>((top, a) =>
    a.visits > 0 && (a.max_cac_cents ?? -1) > (top?.max_cac_cents ?? -1) ? a : top, undefined);
  const eligible = paidAds.filter((a) =>
    a.visits >= 40 && adReadable(rep, a) && a.channel_action && a.channel_action !== 'organic'
  );
  const pauseAds = eligible.filter((a) => a.channel_action === 'pause');
  const pauseVisits = pauseAds.reduce((sum, a) => sum + a.visits, 0);
  const canJudgePause = paidAds.length > 0 && eligible.length === paidAds.length;
  const paidVisits = totalAdVisits - unpaidVisits;

  return (
    <>
      <section className="ci-card">
        {ob && (
          <div className="ci-pulse-wrap" role="group" aria-label="Onboarding Pulse">
            <div className="ci-pulse-strip">
              <div className="ci-pulse-item">
                <span className="ci-pulse-label">Median Quiz Time</span>
                <strong className="ci-pulse-val mono">{fmtSeconds(ob.median_quiz_seconds)}</strong>
                {(ob.preview_taps_count ?? 0) > 0 && (
                  <span className="ci-pulse-sub mono">{fmtInt(ob.preview_taps_count ?? 0)} preview taps</span>
                )}
              </div>
              <div className="ci-pulse-item">
                <span className="ci-pulse-label">Top Drop-off</span>
                <strong className="ci-pulse-val">
                  {found.dropName ?? (hasSample(rep.kpis.quiz_completed) && steps.every((s) => s.dropped === 0) ? 'None' : 'Collecting')}
                </strong>
                {found.drop && (
                  <span className="ci-pulse-sub mono">{fmtPct(found.drop.dropoff_rate)} drop</span>
                )}
              </div>
              <div className="ci-pulse-item">
                <span className="ci-pulse-label">Top Signal Question</span>
                <strong className="ci-pulse-val">{found.highName ?? 'Waiting for 7d maturity'}</strong>
                {found.high && (
                  <span className="ci-pulse-sub mono">{(found.high.info_gain_bits ?? 0).toFixed(3)} bits</span>
                )}
              </div>
              <div className="ci-pulse-item">
                <span className="ci-pulse-label">Partner Shares</span>
                <strong className="ci-pulse-val mono">{fmtInt(ob.partner_shares_count)}</strong>
              </div>
              <div className="ci-pulse-item">
                <span className="ci-pulse-label">Heatmap Taps</span>
                <strong className="ci-pulse-val mono">{fmtInt(ob.heatmap_interactions_count)}</strong>
                {hasSample(ob.heatmap_interactions_count, rep.kpis.quiz_completed - ob.heatmap_interactions_count)
                  && Math.abs(claimLift) >= 0.05 && (
                  <span
                    className={`ci-pulse-sub mono ${claimLift > 0 ? 'ci-val-good' : 'ci-val-bad'}`}
                    title="Offer-claim rate lift for heatmap tappers vs non-tappers"
                  >
                    {claimLift > 0 ? '+' : ''}{claimLift.toFixed(1)} pp claim
                  </span>
                )}
              </div>
            </div>
            {found.headline && <p className="ci-pulse-headline">{found.headline}</p>}
          </div>
        )}
        <div className={`ci-card-head ${ob ? 'ci-card-head-mid' : ''}`}>
          <h3 className="ci-card-title">Conversion Waterfall</h3>
        </div>
        <div className="ci-waterfall">
          {stages.map((st, i) => {
            const entered = i > 0 ? stages[i - 1]!.count : 0;
            const passPct = entered > 0 ? Math.min(100, (st.count / entered) * 100) : 0;
            const dropPct = 100 - passPct;
            const leaking = hasSample(entered) && dropPct >= 40;
            return (
              <div key={st.stage_key} className="ci-wf-row">
                <span className="ci-wf-label">{st.label}</span>
                <div className="ci-wf-track">
                  <div
                    className="ci-wf-fill"
                    style={{ width: `${st.count > 0 ? Math.min(100, st.pct_of_visits) : 0}%` }}
                  />
                </div>
                <strong className="mono">{fmtInt(st.count)}</strong>
                <div className="ci-muted mono">
                  {fmtRate(st.pct_of_visits / 100, rep.kpis.total_visits)}
                  {(i === 0 ? st.count > 0 : entered > 0) && (
                    <div
                      className={leaking ? 'ci-bad' : undefined}
                      style={{ fontSize: 11 }}
                      title={i === 0
                        ? 'Entry stage (100%)'
                        : `Stage-to-stage: ${passPct.toFixed(1)}% passed, ${dropPct.toFixed(1)}% dropped`}
                    >
                      {i === 0 ? '100% entry' : `${passPct.toFixed(0)}% pass · -${dropPct.toFixed(0)}%`}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="ci-card-head ci-card-head-mid">
          <h3 className="ci-card-title">Step-by-Step Drop-Off</h3>
        </div>
        <div className="ci-table-wrap ci-acquisition-table">
          <table className="ci-table ci-steps">
            <thead>
              <tr>
                <th>Question</th>
                <th className="ci-num">Shown → Answered</th>
                <th>Drop-Off</th>
                <th className="ci-num">Median Time</th>
                <th className="ci-num">Info Gain</th>
                <th>Signal / Friction</th>
              </tr>
            </thead>
            <tbody>
              {steps.map((s) => {
                const resolved = s.answered + s.dropped;
                const highDrop = hasSample(resolved) && s.dropoff_rate > 0.15;
                const bits = hasSample(stepHoldoutN(rep, s)) ? s.info_gain_bits ?? 0 : 0;
                const gain = bits > 0 ? infoGainMeta(bits) : null;
                const engineLabel = s === found.drop ? 'Top drop-off' : s.friction_label?.trim() || 'Healthy';
                const slug = frictionSlug(engineLabel);
                const labelReady = hasSample(slug === 'high' || slug === 'low' ? stepHoldoutN(rep, s) : resolved);
                return (
                  <tr key={`${s.step_index}-${s.branch_key}`}>
                    <td>
                      <span className="ci-step-tag mono">
                        {s.step_index === 1 ? `Q2 · ${BRANCH_LABELS[s.branch_key] ?? s.branch_key}` : `Q${s.step_index + 1}`}
                      </span>{' '}
                      <span style={{ fontWeight: 500 }}>{s.title}</span>
                    </td>
                    <td className="ci-num" data-label="Shown → Answered">
                      {fmtInt(s.shown)} → <strong>{fmtInt(s.answered)}</strong>
                      {s.pending > 0 && <div className="ci-muted">{fmtInt(s.pending)} pending</div>}
                    </td>
                    <td data-label="Drop-Off">
                      <div className="ci-drop-rate">
                        <div className="ci-bar-track">
                          <div
                            className={`ci-bar-fill ${highDrop ? 'bad' : ''}`}
                            style={{ width: `${Math.min(100, s.dropoff_rate * 100)}%` }}
                          />
                        </div>
                        <span className={`mono ${highDrop ? 'ci-bad' : ''}`}>{fmtRate(s.dropoff_rate, resolved)}</span>
                      </div>
                    </td>
                    <td className="ci-num ci-muted" data-label="Median Time">{fmtLatency(s.median_latency_ms)}</td>
                    <td
                      className="ci-num"
                      data-label="Info Gain"
                      title={gain ? `Shannon information gain: ${bits.toFixed(3)} bits` : 'No mature holdout signal yet'}
                    >
                      {gain ? (
                        <>
                          <span className={`ci-pill ${gain.cls}`}>{gain.label}</span>
                          <div className="ci-muted" style={{ fontSize: 11 }}>{bits.toFixed(3)} bits</div>
                        </>
                      ) : <span className="ci-muted">n/a</span>}
                    </td>
                    <td data-label="Signal / Friction">
                      <span className={`ci-friction-pill ci-friction-${labelReady ? slug : 'low'}`}>
                        {labelReady ? engineLabel : 'Collecting'}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <section className="ci-card">
        <div className="ci-card-head">
          <h3 className="ci-card-title">Ad Link Attribution</h3>
          <select className="ci-select ci-ad-sort" value={adSort} onChange={(e) => setAdSort(e.target.value as keyof AdAttributionRow)} aria-label="Sort ads">
            <option value="max_cac_cents">Sort: Max Cost / Visit</option>
            <option value="intent_index">Sort: Intent Index</option>
            <option value="orders">Sort: Orders</option>
            <option value="visits">Sort: Visits</option>
          </select>
        </div>
        <div className="ci-ad-stats">
          <div>
            <span className="ci-kpi-label">Direct / Organic / Referral Share</span>
            <span className="ci-kpi-val">
              {fmtRate(unpaidVisits / totalAdVisits, totalAdVisits)}
            </span>
            <span className="ci-kpi-sub">
              {totalAdVisits > 0
                ? `${fmtInt(unpaidVisits)}/${fmtInt(totalAdVisits)} visits · ${fmtInt(unpaidOrders)} ${unpaidOrders === 1 ? 'order' : 'orders'} from direct / organic / referral`
                : `${fmtInt(totalAdVisits)} direct / organic / referral visits`}
            </span>
          </div>

          <div>
            <span className="ci-kpi-label">Top Paid Break-Even Cost / Visit</span>
            <span className="ci-kpi-val">
              {topPaidAd?.max_cac_cents == null ? 'n/a' : adReadable(rep, topPaidAd) ? fmtUsd(topPaidAd.max_cac_cents) : 'Collecting'}
            </span>
            <span className="ci-kpi-sub">
              {topPaidAd
                ? <>
                    <bdi>{displayTag(topPaidAd.source)}</bdi> · <bdi>{displayTag(topPaidAd.campaign)}</bdi>
                    {' · '}{fmtInt(topPaidAd.visits)} visits
                  </>
                : `${fmtInt(paidVisits)} paid visits`}
            </span>
          </div>

          <div>
            <span className="ci-kpi-label">Channels Flagged to Pause</span>
            <div className="ci-kpi-row">
              {pauseAds.length > 0 || canJudgePause ? (
                <span className={`ci-kpi-val ${pauseAds.length ? 'bad' : 'good'}`}>{fmtInt(pauseAds.length)}</span>
              ) : <span className="ci-pill ci-pill-neutral">Collecting</span>}
            </div>
            <span className="ci-kpi-sub">
              {pauseAds.length > 0
                ? `${fmtInt(pauseVisits)} low-yield paid visits (<$0.50/vis, n≥40)`
                : canJudgePause
                  ? 'No paid channels below $0.50/vis (n≥40)'
                  : `${fmtInt(paidVisits)} paid visits · ${fmtInt(paidAds.length)} paid ${paidAds.length === 1 ? 'channel' : 'channels'}`}
            </span>
          </div>
        </div>
        <div className="ci-table-wrap ci-acquisition-table">
          <table className="ci-table ci-ads">
            <thead>
              <tr>
                <th>Source · Campaign · Ad</th>
                <th className="ci-num">Visits</th>
                <th className="ci-num" title="Share of visitors who started the quiz (landing pass rate)">Start %</th>
                <th className="ci-num" title="Share of visitors who finished all 7 quiz questions">Quiz %</th>
                <th className="ci-num">Offers</th>
                <th className="ci-num">Orders</th>
                <th className="ci-num">Net Rev</th>
                <th className="ci-num">Max / Vis</th>
                <th className="ci-num">Intent Index</th>
                <th>Action</th>
                <th>Link</th>
              </tr>
            </thead>
            <tbody>
              {sortedAds.length === 0 ? (
                <tr><td colSpan={11}><div className="ci-empty-state">No attributed ad links recorded yet.</div></td></tr>
              ) : (
                sortedAds.map((a) => {
                  const mature = adReadable(rep, a);
                  const verdict = adVerdict(rep, a);
                  const meta = verdict && ACTIONS[verdict];
                  const href = adLink(a);
                  const intentTone = !mature ? 'neutral' : a.intent_index >= 105 ? 'green' : a.intent_index < 90 ? 'amber' : 'neutral';
                  return (
                    <tr key={JSON.stringify([a.source, a.campaign, a.ad_id])}>
                      <td>
                        <strong><bdi>{displayTag(a.source)}</bdi></strong>
                        <span className="ci-muted mono"> · <bdi>{displayTag(a.campaign)}</bdi> · <bdi>{displayTag(a.ad_id)}</bdi></span>
                      </td>
                      <td data-label="Visits" className="ci-num">{fmtInt(a.visits)}</td>
                      <td
                        data-label="Start %"
                        className="ci-num ci-muted"
                        title={a.quiz_started == null
                          ? 'Quiz start count pending'
                          : `${fmtInt(a.quiz_started)} of ${fmtInt(a.visits)} started quiz`}
                      >
                        {a.quiz_started == null ? 'n/a' : fmtRate(a.quiz_started / a.visits, a.visits)}
                      </td>
                      <td
                        data-label="Quiz %"
                        className="ci-num"
                        title={`${fmtInt(a.quiz_completed)} of ${fmtInt(a.visits)} completed quiz`}
                      >
                        {fmtRate(a.quiz_completed / a.visits, a.visits)}
                      </td>
                      <td data-label="Offers" className="ci-num">{fmtInt(a.offers)}</td>
                      <td data-label="Orders" className="ci-num"><strong>{fmtInt(a.orders)}</strong></td>
                      <td data-label="Net Rev" className="ci-num">{fmtUsd(a.net_revenue_cents)}</td>
                      <td data-label="Max / Vis" className="ci-num">
                        {a.visits && a.max_cac_cents != null ? fmtUsd(a.max_cac_cents) : 'n/a'}
                      </td>
                      <td data-label="Intent Index" className="ci-num">
                        <span className={`ci-pill mono ci-pill-${intentTone}`}>
                          {a.offers > 0 ? a.intent_index.toFixed(0) : 'n/a'}
                        </span>
                      </td>
                      <td data-label="Action">
                        <span className={`ci-pill ${meta?.cls ?? 'ci-pill-neutral'}`}>
                          {adIsZeroCac(a) ? 'n/a' : meta?.label ?? 'Collecting'}
                        </span>
                      </td>
                      <td>{href && <CopyLink href={href} />}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

    </>
  );
}
