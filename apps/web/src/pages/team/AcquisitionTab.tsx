import { useEffect, useMemo, useState } from 'react';
import type { AdAttributionRow, TeamReport } from '../../api/types';
import { adReadable, BRANCH_LABELS, fmtInt, fmtLatency, fmtRate, fmtUsd, hasSample } from './shared';

interface Props {
  rep: TeamReport;
  adSort: keyof AdAttributionRow;
  setAdSort: (sort: keyof AdAttributionRow) => void;
}

const displayTag = (value: string) => /@|%40/.test(value) ? 'redacted' : value;

const adIsZeroCac = (a: AdAttributionRow): boolean => {
  if (typeof a.is_zero_cac === 'boolean') return a.is_zero_cac;
  const src = a.source.trim().toLowerCase();
  return src === 'referral' || src === 'direct' || src === 'organic';
};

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
                  style={{ width: `${st.count > 0 ? Math.min(100, st.pct_of_visits) : 0}%` }}
                />
              </div>
              <strong className="mono">{fmtInt(st.count)}</strong>
              <span className="ci-muted mono">
                {fmtRate(st.pct_of_visits / 100, rep.kpis.total_visits)}
              </span>
            </div>
          ))}
        </div>
        <div className="ci-card-head ci-card-head-mid">
          <div>
            <h3 className="ci-card-title">Step-by-Step Drop-Off</h3>
            <p className="ci-card-sub">Branch-isolated exposure counts so skipped Q2 paths never inflate drop-off.</p>
          </div>
        </div>
        <div className="ci-table-wrap ci-acquisition-table">
          <table className="ci-table ci-steps">
            <thead>
              <tr>
                <th>Question</th>
                <th className="ci-num">Shown → Answered</th>
                <th>Drop-Off</th>
                <th className="ci-num">Median Time</th>
              </tr>
            </thead>
            <tbody>
              {rep.funnel_dropoff.steps.map((s) => {
                const resolved = s.answered + s.dropped;
                const highDrop = hasSample(resolved) && s.dropoff_rate > 0.15;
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
                  </tr>
                );
              })}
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
                <tr><td colSpan={9}><div className="ci-empty-state">No attributed ad links recorded yet.</div></td></tr>
              ) : (
                sortedAds.map((a) => {
                  const mature = adReadable(rep, a);
                  const action = a.channel_action;
                  const meta = mature && action && action !== 'organic' && (action !== 'pause' || a.visits >= 40)
                    ? ACTIONS[action] : null;
                  const href = adLink(a);
                  const intentTone = !mature ? 'neutral' : a.intent_index >= 105 ? 'green' : a.intent_index < 90 ? 'amber' : 'neutral';
                  return (
                    <tr key={JSON.stringify([a.source, a.campaign, a.ad_id])}>
                      <td>
                        <strong><bdi>{displayTag(a.source)}</bdi></strong>
                        <span className="ci-muted mono"> · <bdi>{displayTag(a.campaign)}</bdi> · <bdi>{displayTag(a.ad_id)}</bdi></span>
                      </td>
                      <td data-label="Visits" className="ci-num">{fmtInt(a.visits)}</td>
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
