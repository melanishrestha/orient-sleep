import { useMemo } from 'react';
import type { AdAttributionRow, TeamReport } from '../../api/types';
import { LiveAdLinkCard } from '../../components/LiveAdLinkCard';
import { BRANCH_LABELS, fmtInt, fmtPct, fmtUsd } from './shared';

interface Props {
  rep: TeamReport;
  adSort: keyof AdAttributionRow;
  setAdSort: (sort: keyof AdAttributionRow) => void;
}

const fmtLatency = (ms: number | null | undefined) =>
  ms == null || ms <= 0 ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

type ChannelAction = 'organic' | 'scale' | 'hold' | 'pause';

const adMaxCacCents = (a: AdAttributionRow): number => {
  if (typeof a.max_cac_cents === 'number' && Number.isFinite(a.max_cac_cents)) {
    return Math.max(0, Math.round(a.max_cac_cents));
  }
  const fallback = Number.isFinite(a.net_rev_per_visitor_cents) ? a.net_rev_per_visitor_cents : 0;
  return Math.max(0, Math.round(fallback));
};

const adIsZeroCac = (a: AdAttributionRow): boolean => {
  if (typeof a.is_zero_cac === 'boolean') return a.is_zero_cac;
  const src = a.source.trim().toLowerCase();
  return src === 'referral' || src === 'direct' || src === 'organic';
};

const adChannelAction = (a: AdAttributionRow): ChannelAction => {
  if (
    a.channel_action === 'organic' ||
    a.channel_action === 'scale' ||
    a.channel_action === 'hold' ||
    a.channel_action === 'pause'
  ) {
    return a.channel_action;
  }
  if (adIsZeroCac(a)) return 'organic';
  if (a.visits >= 40 && a.net_rev_per_visitor_cents < 50) return 'pause';
  return 'hold';
};

const CHANNEL_ACTION_META: Record<ChannelAction, { label: string; cls: string }> = {
  organic: { label: 'ZERO-CAC', cls: 'is-organic' },
  scale: { label: 'SCALE', cls: 'is-scale' },
  hold: { label: 'HOLD', cls: 'is-hold' },
  pause: { label: 'PAUSE', cls: 'is-pause' },
};

export function AcquisitionTab({ rep, adSort, setAdSort }: Props) {
  const sortedAds = useMemo(() => {
    if (!rep) return [];
    return [...rep.ad_attribution].sort((a, b) => {
      if (adSort === 'max_cac_cents') return adMaxCacCents(b) - adMaxCacCents(a);
      const av = a[adSort];
      const bv = b[adSort];
      if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv);
      return Number(bv ?? 0) - Number(av ?? 0);
    });
  }, [rep, adSort]);

  const q2Branches = rep.funnel_dropoff.steps.filter((s) => s.step_index === 1);
  const ads = rep.ad_attribution;
  const totalAdVisits = ads.reduce((sum, a) => sum + (Number.isFinite(a.visits) ? a.visits : 0), 0);
  const zeroCacRows = ads.filter(adIsZeroCac);
  const zeroCacVisits = zeroCacRows.reduce((sum, a) => sum + (Number.isFinite(a.visits) ? a.visits : 0), 0);
  const zeroCacOrders = zeroCacRows.reduce((sum, a) => sum + (Number.isFinite(a.orders) ? a.orders : 0), 0);
  const zeroCacShare = totalAdVisits > 0 ? zeroCacVisits / totalAdVisits : 0;

  const paidAds = ads.filter((a) => !adIsZeroCac(a));
  let topPaidAd: AdAttributionRow | null = null;
  for (const a of paidAds) {
    if (!topPaidAd || adMaxCacCents(a) > adMaxCacCents(topPaidAd)) {
      topPaidAd = a;
    }
  }
  const topPaidActionMeta = topPaidAd ? CHANNEL_ACTION_META[adChannelAction(topPaidAd)] : null;
  const pauseAds = ads.filter((a) => adChannelAction(a) === 'pause');
  const pauseVisits = pauseAds.reduce((sum, a) => sum + (Number.isFinite(a.visits) ? a.visits : 0), 0);
  const scaleCount = ads.filter((a) => adChannelAction(a) === 'scale').length;

  return (
    <>
      <section className="ci-cac-strip" aria-label="CAC-to-Zero Control Strip">
        <article className="ci-kpi">
          <span className="ci-kpi-label">Zero-CAC Organic/Referral Share</span>
          <div className="ci-kpi-row">
            <span className={`ci-kpi-val ${zeroCacShare >= 0.1 ? 'good' : ''}`}>
              {totalAdVisits > 0 ? fmtPct(zeroCacShare) : '—'}
            </span>
            <span className="ci-act-pill is-organic">ZERO-CAC</span>
          </div>
          <span className="ci-kpi-sub">
            {fmtInt(zeroCacVisits)}/{fmtInt(totalAdVisits)} visits · {fmtInt(zeroCacOrders)}{' '}
            {zeroCacOrders === 1 ? 'order' : 'orders'} from referral/organic
          </span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Top Paid Break-Even Max CPA</span>
          <div className="ci-kpi-row">
            <span className="ci-kpi-val">
              {topPaidAd ? fmtUsd(adMaxCacCents(topPaidAd)) : '—'}
            </span>
            {topPaidActionMeta && (
              <span className={`ci-act-pill ${topPaidActionMeta.cls}`}>{topPaidActionMeta.label}</span>
            )}
          </div>
          <span className="ci-kpi-sub">
            {topPaidAd
              ? `${topPaidAd.source} · ${topPaidAd.campaign} (${scaleCount} ready to scale)`
              : 'No paid ad traffic recorded yet'}
          </span>
        </article>

        <article className="ci-kpi">
          <span className="ci-kpi-label">Channels Flagged to Pause</span>
          <div className="ci-kpi-row">
            <span className={`ci-kpi-val ${pauseAds.length > 0 ? 'bad' : 'good'}`}>
              {fmtInt(pauseAds.length)}
            </span>
            {pauseAds.length > 0 ? (
              <span className="ci-act-pill is-pause">PAUSE</span>
            ) : (
              <span className="ci-pill ci-pill-green">Clean</span>
            )}
          </div>
          <span className="ci-kpi-sub">
            {pauseAds.length > 0
              ? `${fmtInt(pauseVisits)} low-yield paid visits (<$0.50/vis, n≥40)`
              : 'No paid channels below $0.50/vis (n≥40)'}
          </span>
        </article>
      </section>

      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">Conversion Waterfall</h3>
            <p className="ci-card-sub">End-to-end progression from landing visit to redeemed order.</p>
          </div>
        </div>
        <div className="ci-waterfall">
          {rep.funnel_dropoff.stages.map((st) => (
            <div key={st.stage_key} className="ci-wf-row">
              <span className="ci-wf-label">{st.label}</span>
              <div className="ci-wf-track">
                <div
                  className="ci-wf-fill"
                  style={{ width: `${Math.min(100, Math.max(1.5, st.pct_of_visits))}%` }}
                />
              </div>
              <span className="ci-wf-num mono">
                <strong>{fmtInt(st.count)}</strong>{' '}
                <span className="ci-muted">({st.pct_of_visits.toFixed(1)}%)</span>
              </span>
            </div>
          ))}
        </div>
      </section>

      {/* 4-Card Adaptive Q2 Branch Grid */}
      {q2Branches.length > 0 && (
        <section className="ci-branch-grid">
          {q2Branches.map((b) => (
            <article key={b.branch_key} className="ci-card ci-branch-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="ci-branch-name">{BRANCH_LABELS[b.branch_key] ?? b.branch_key}</span>
                <span
                  className={`ci-pill mono ${
                    b.dropoff_rate > 0.12
                      ? 'ci-pill-red'
                      : b.dropoff_rate > 0.06
                        ? 'ci-pill-amber'
                        : 'ci-pill-neutral'
                  }`}
                >
                  {fmtPct(b.dropoff_rate)} drop
                </span>
              </div>
              <div className="ci-branch-stat">
                <span className="ci-kpi-val" style={{ fontSize: 22 }}>{fmtPct(b.completion_rate)}</span>
                <span className="ci-muted mono" style={{ fontSize: 11.5 }}>
                  {fmtInt(b.answered)}/{fmtInt(b.shown)} · {fmtLatency(b.median_latency_ms)}
                </span>
              </div>
            </article>
          ))}
        </section>
      )}

      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">Step-by-Step Drop-Off</h3>
            <p className="ci-card-sub">Branch-isolated exposure counts so skipped Q2 paths never inflate drop-off.</p>
          </div>
        </div>
        <div className="ci-table-wrap">
          <table className="ci-table">
            <thead>
              <tr>
                <th>Question</th>
                <th className="ci-num">Shown → Answered</th>
                <th>Drop-Off</th>
                <th className="ci-num">Median Time</th>
              </tr>
            </thead>
            <tbody>
              {rep.funnel_dropoff.steps.map((s) => (
                <tr key={`${s.step_index}-${s.branch_key}`}>
                  <td>
                    <span className="ci-step-tag mono">
                      {s.step_index === 1 ? `Q2 · ${BRANCH_LABELS[s.branch_key] ?? s.branch_key}` : `Q${s.step_index + 1}`}
                    </span>{' '}
                    <span style={{ fontWeight: 500 }}>{s.title}</span>
                  </td>
                  <td className="ci-num">
                    {fmtInt(s.shown)} → <strong>{fmtInt(s.answered)}</strong>
                  </td>
                  <td style={{ width: 170 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <div className="ci-bar-track" style={{ width: 88 }}>
                        <div
                          className={`ci-bar-fill ${s.dropoff_rate > 0.15 ? 'bad' : ''}`}
                          style={{ width: `${Math.min(100, s.dropoff_rate * 100)}%` }}
                        />
                      </div>
                      <span className={`mono ${s.dropoff_rate > 0.15 ? 'ci-bad' : ''}`}>{fmtPct(s.dropoff_rate)}</span>
                    </div>
                  </td>
                  <td className="ci-num ci-muted">{fmtLatency(s.median_latency_ms)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="ci-card">
        <div className="ci-card-head">
          <div>
            <h3 className="ci-card-title">Ad Link Attribution</h3>
            <p className="ci-card-sub">First-touch UTM source, campaign &amp; ad ID carried intact through checkout.</p>
          </div>
          <select className="ci-select" value={adSort} onChange={(e) => setAdSort(e.target.value as keyof AdAttributionRow)} aria-label="Sort ads">
            <option value="net_rev_per_visitor_cents">Sort: Net Rev / Visitor</option>
            <option value="max_cac_cents">Sort: Max CPA</option>
            <option value="intent_index">Sort: Intent Index</option>
            <option value="orders">Sort: Orders</option>
            <option value="visits">Sort: Visits</option>
          </select>
        </div>
        <div className="ci-table-wrap">
          <table className="ci-table">
            <thead>
              <tr>
                <th>Source · Campaign · Ad</th>
                <th className="ci-num">Visits</th>
                <th className="ci-num">Offers</th>
                <th className="ci-num">Orders</th>
                <th className="ci-num">Net Rev</th>
                <th className="ci-num">Rev / Vis</th>
                <th className="ci-num">Max CPA</th>
                <th className="ci-num">Intent Index</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {sortedAds.length === 0 ? (
                <tr><td colSpan={9} className="ci-empty-state">No attributed ad links recorded yet.</td></tr>
              ) : (
                sortedAds.map((a) => {
                  const actionMeta = CHANNEL_ACTION_META[adChannelAction(a)];
                  return (
                    <tr key={`${a.source}-${a.campaign}-${a.ad_id}`}>
                      <td>
                        <span style={{ fontWeight: 600 }}>{a.source}</span>
                        <span className="ci-muted mono" style={{ fontSize: 11.5 }}> · {a.campaign} · {a.ad_id}</span>
                      </td>
                      <td className="ci-num">{fmtInt(a.visits)}</td>
                      <td className="ci-num">{fmtInt(a.offers)}</td>
                      <td className="ci-num" style={{ fontWeight: 600 }}>{fmtInt(a.orders)}</td>
                      <td className="ci-num">{fmtUsd(a.net_revenue_cents)}</td>
                      <td className="ci-num" style={{ fontWeight: 600 }}>{fmtUsd(a.net_rev_per_visitor_cents)}</td>
                      <td className="ci-num" style={{ fontWeight: 600 }}>{fmtUsd(adMaxCacCents(a))}</td>
                      <td className="ci-num">
                        <span className={`ci-pill mono ${a.intent_index >= 105 ? 'ci-pill-green' : a.intent_index < 90 ? 'ci-pill-amber' : 'ci-pill-neutral'}`}>
                          {a.intent_index.toFixed(0)}
                        </span>
                      </td>
                      <td>
                        <span className={`ci-act-pill ${actionMeta.cls}`}>{actionMeta.label}</span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      <LiveAdLinkCard />
    </>
  );
}
