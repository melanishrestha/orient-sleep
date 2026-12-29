import { useState } from 'react';
import type {
  CalibrationMetrics,
  HotLeadRow,
  QuizSchemaResponse,
  Scope,
  VisitorListMatch,
  VisitorXRay,
} from '../../api/types';

interface Props {
  scope: Scope;
  hotLeads: HotLeadRow[];
  calibration?: CalibrationMetrics;
  visitors: VisitorListMatch[];
  visitorsTotal: number;
  searchQ: string;
  onSearchChange: (q: string) => void;
  selectedEmail: string | null;
  onSelectEmail: (email: string) => void;
  xray: VisitorXRay | null;
  xrayLoading: boolean;
  xrayError: string | null;
  onRetryXray: () => void;
  schema: QuizSchemaResponse | null;
  sendingEmail: string | null;
  sentOverrides: Record<string, string>;
  onSendReminder: (email: string) => void;
}

const fmtInt = (n: number) => Math.round(Number.isFinite(n) ? n : 0).toLocaleString('en-US');
const fmtPct = (v: number) => `${((Number.isFinite(v) ? v : 0) * 100).toFixed(1)}%`;
const fmtUsd = (cents: number) =>
  `$${(Math.abs(Number.isFinite(cents) ? cents : 0) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
const fmtLatency = (ms: number | null | undefined) =>
  ms == null || ms <= 0 ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

function formatEventDetail(detail: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (k === 'synthetic' || v === null || v === undefined || v === '') continue;
    parts.push(`${k}: ${String(v)}`);
  }
  return parts.length > 0 ? parts.slice(0, 4).join(' · ') : '—';
}

export function PeopleStudio({
  scope,
  hotLeads,
  calibration,
  visitors,
  visitorsTotal,
  searchQ,
  onSearchChange,
  selectedEmail,
  onSelectEmail,
  xray,
  xrayLoading,
  xrayError,
  onRetryXray,
  schema,
  sendingEmail,
  sentOverrides,
  onSendReminder,
}: Props) {
  const [listMode, setListMode] = useState<'leads' | 'all'>(() =>
    searchQ.trim().length > 0 ? 'all' : hotLeads.length > 0 ? 'leads' : 'all'
  );

  const resolveAnswerLabel = (step: number, idx: number, branchKey: string | null) => {
    if (!schema) return { title: `Question ${step + 1}`, answer: `Option ${idx + 1}` };
    const q =
      step === 0
        ? schema.q1
        : step === 1
          ? (schema.q2_branches[branchKey || 'heat_trap'] ?? schema.q1)
          : schema.shared_questions.find((sq) => sq.step_index === step);
    const opt = q?.options.find((o) => o.index === idx);
    return { title: q?.title ?? `Question ${step + 1}`, answer: opt?.label ?? `Option ${idx + 1}` };
  };

  const selectedLead = xray ? hotLeads.find((l) => l.email === xray.email) ?? null : null;
  const isSyntheticXray = Boolean(xray && (scope === 'synthetic' || xray.is_synthetic));
  const hasReminderJob = Boolean(
    xray?.email_jobs.some((j) => j.job_type === 'reminder_48h' && j.status !== 'failed')
  );
  const overrideState = xray ? (sentOverrides[xray.email] ?? null) : null;
  const leadRemState = selectedLead?.reminder_status ?? null;
  const reminderAlreadyHandled =
    hasReminderJob ||
    (overrideState !== null && overrideState !== 'failed') ||
    (leadRemState !== null && leadRemState !== 'opted_in' && leadRemState !== 'failed');
  const canSendReminder = Boolean(
    scope === 'real' &&
      xray &&
      !xray.is_synthetic &&
      xray.offer &&
      !xray.order &&
      !xray.unsubscribed_at &&
      xray.reminder_opt_in &&
      !reminderAlreadyHandled
  );

  const maxLatency = Math.max(
    1200,
    ...(xray?.exposures?.map((e) => e.latency_ms ?? 0) ?? [0])
  );

  return (
    <section className="ci-people-grid">
      {/* Left Master List: Hot Leads & All Visitors */}
      <aside className="ci-card ci-people-rail">
        <div className="ci-people-head">
          <div className="ci-seg ci-seg-full" role="tablist" aria-label="People list mode">
            <button
              type="button"
              role="tab"
              aria-selected={listMode === 'leads'}
              className="ci-seg-btn"
              data-active={listMode === 'leads'}
              onClick={() => setListMode('leads')}
            >
              Hot Leads <span className="ci-inline-badge">{fmtInt(hotLeads.length)}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={listMode === 'all'}
              className="ci-seg-btn"
              data-active={listMode === 'all'}
              onClick={() => setListMode('all')}
            >
              All Visitors <span className="ci-inline-badge">{fmtInt(visitorsTotal)}</span>
            </button>
          </div>

          {listMode === 'all' ? (
            <input
              type="search"
              className="ci-input"
              style={{ width: '100%' }}
              placeholder="Search email, code, or source…"
              value={searchQ}
              onChange={(e) => onSearchChange(e.target.value)}
            />
          ) : (
            calibration && (
              <div
                className="ci-cal-strip mono"
                style={{ flexWrap: 'wrap', gap: '2px 8px' }}
                title="5-fold CV calibration of the base L2 logistic model (before live behavioral boosts)"
              >
                <span>
                  {calibration.method.startsWith('l2_logistic_cv') ? 'L2 CV5 (base)' : 'Prior'}
                </span>
                <span>
                  {calibration.method.startsWith('l2_logistic_cv')
                    ? `AUC ${calibration.roc_auc.toFixed(3)} · Brier ${calibration.brier_score.toFixed(3)} · ECE ${calibration.ece.toFixed(3)}`
                    : `n=${calibration.sample_n}`}
                </span>
              </div>
            )
          )}
        </div>

        <div className="ci-people-list">
          {listMode === 'leads' ? (
            hotLeads.length === 0 ? (
              <div className="ci-empty-state">
                <p>No unpurchased 24h hot leads.</p>
                <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setListMode('all')}>
                  Browse All Visitors →
                </button>
              </div>
            ) : (
              hotLeads.map((lead, idx) => {
                const active = selectedEmail === lead.email;
                return (
                  <button
                    key={lead.person_id}
                    type="button"
                    className="ci-person-row"
                    data-active={active}
                    onClick={() => onSelectEmail(lead.email)}
                  >
                    <div className="ci-person-top">
                      <span className="ci-person-rank mono">#{idx + 1}</span>
                      <strong className="ci-person-email">{lead.email}</strong>
                      {(scope === 'synthetic' || lead.is_synthetic) && (
                        <span className="ci-pill ci-pill-amber" title="Simulated synthetic visitor">
                          FAKE
                        </span>
                      )}
                      <span className="ci-prob-num mono">{fmtPct(lead.buy_probability)}</span>
                    </div>
                    <div className="ci-prob-track">
                      <div
                        className="ci-prob-fill"
                        style={{ width: `${Math.min(100, Math.max(4, lead.buy_probability * 100))}%` }}
                      />
                    </div>
                    <div className="ci-person-meta">
                      <span className="mono">{lead.source} · -{fmtUsd(lead.discount_cents)}</span>
                      <span className="mono">Est. {fmtUsd(lead.expected_test_margin_cents)}</span>
                    </div>
                    {lead.reasons[0] && (
                      <div className="ci-chips" style={{ marginTop: 4 }}>
                        {lead.reasons.slice(0, 2).map((r) => (
                          <span key={r.label} className="ci-tag ci-tag-soft">
                            +{r.delta_pp.toFixed(0)}pp {r.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })
            )
          ) : visitors.length === 0 ? (
            <div className="ci-empty-state">No matching visitors ({fmtInt(visitorsTotal)} total).</div>
          ) : (
            visitors.map((v) => (
              <button
                key={v.person_id}
                type="button"
                className="ci-person-row"
                data-active={selectedEmail === v.email}
                onClick={() => onSelectEmail(v.email)}
              >
                <div className="ci-person-top">
                  <strong className="ci-person-email">{v.email}</strong>
                  {(scope === 'synthetic' || v.is_synthetic) && (
                    <span className="ci-pill ci-pill-amber" title="Simulated synthetic visitor">
                      FAKE
                    </span>
                  )}
                  <span className={`ci-pill ${v.purchased ? 'ci-pill-green' : v.unsubscribed ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                    {v.purchased ? 'Paid' : v.unsubscribed ? 'Unsub' : `-$${v.discount_cents / 100}`}
                  </span>
                </div>
                <div className="ci-person-meta mono">
                  <span>{v.offer_code} · {v.source || 'direct'}</span>
                  <span>{fmtTime(v.offered_at)}</span>
                </div>
              </button>
            ))
          )}
        </div>
      </aside>

      {/* Right Detail Studio: Full Visitor X-Ray */}
      <div className="ci-xray-pane">
        {xrayLoading ? (
          <div className="ci-card ci-empty-state">Loading complete visitor timeline…</div>
        ) : xrayError ? (
          <div className="ci-card ci-empty-state">
            <span>Unable to load visitor X-Ray: {xrayError}</span>
            <button type="button" className="ci-btn-silver ci-btn-xs" onClick={onRetryXray}>
              Retry
            </button>
          </div>
        ) : !xray ? (
          <div className="ci-card ci-empty-state">
            Select any hot lead or visitor on the left to inspect their end-to-end journey from first ad click to order.
          </div>
        ) : (
          <>
            <article className="ci-card">
              <div className="ci-card-head">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h2 className="ci-xray-email">{xray.email}</h2>
                    {isSyntheticXray && (
                      <span className="ci-pill ci-pill-amber" title="Simulated synthetic visitor">
                        FAKE
                      </span>
                    )}
                    <span className={`ci-pill ${xray.order ? 'ci-pill-green' : xray.unsubscribed_at ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                      {xray.order ? `Paid ${fmtUsd(xray.order.net_cents)}` : xray.unsubscribed_at ? 'Unsubscribed' : 'Unpurchased'}
                    </span>
                    {selectedLead && (
                      <span className="ci-pill ci-pill-blue mono">
                        Buy Prob {fmtPct(selectedLead.buy_probability)}
                      </span>
                    )}
                  </div>
                  <p className="ci-card-sub mono" style={{ marginTop: 4 }}>
                    {xray.visitor_id || '—'} · {xray.person_id} · first seen {fmtTime(xray.created_at)}
                  </p>
                  {selectedLead && selectedLead.reasons.length > 0 && (
                    <div className="ci-chips" style={{ marginTop: 8 }}>
                      {selectedLead.reasons.map((r, idx) => (
                        <span key={`${r.label}-${idx}`} className="ci-tag ci-tag-soft">
                          {r.delta_pp >= 0 ? `+${r.delta_pp.toFixed(0)}pp` : `${r.delta_pp.toFixed(0)}pp`} {r.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {canSendReminder && (
                  <button
                    type="button"
                    className="ci-btn-ink"
                    disabled={sendingEmail === xray.email}
                    onClick={() => onSendReminder(xray.email)}
                  >
                    {sendingEmail === xray.email ? 'Sending…' : 'Send 48h Reminder'}
                  </button>
                )}
              </div>

              <div className="ci-kv-strip">
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Ad Attribution</span>
                  <span className="ci-kv-val mono">
                    {xray.attribution.utm_source || 'direct'} · {xray.attribution.utm_campaign || '—'} · {xray.attribution.ad_id || '—'}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Offer &amp; Bandit Arm</span>
                  <span className="ci-kv-val mono">
                    {xray.offer
                      ? `${xray.offer.code} (-${fmtUsd(xray.offer.discount_cents)}) · ${xray.offer.arm} · p=${xray.offer.propensity_score.toFixed(2)}`
                      : '—'}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Checkout &amp; Order Ref</span>
                  <span className="ci-kv-val mono">
                    {xray.order ? `${xray.order.payment_mode} · ${xray.order.payment_ref || xray.order.order_id}` : 'Not redeemed'}
                  </span>
                </div>
              </div>
            </article>

            {xray.ai_result && (
              <article className="ci-card ci-brief-obsidian">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span className="ci-obs-eyebrow">PERSONALIZED SLEEP BRIEF · {xray.ai_result.result_source.toUpperCase()}</span>
                  <span className="ci-obs-mono">{xray.ai_result.model_id}</span>
                </div>
                <h3 className="ci-obs-title">{xray.ai_result.headline}</h3>
                <p className="ci-obs-body">{xray.ai_result.pattern_summary}</p>
              </article>
            )}

            <article className="ci-card">
              <div className="ci-card-head">
                <div>
                  <h3 className="ci-card-title">Quiz Journey &amp; Response Latency</h3>
                  <p className="ci-card-sub">Every recorded answer and measured time-to-tap across the adaptive funnel.</p>
                </div>
                {xray.branch_key && <span className="ci-pill ci-pill-blue mono">Q2: {xray.branch_key}</span>}
              </div>
              <div className="ci-table-wrap">
                <table className="ci-table">
                  <thead>
                    <tr>
                      <th>Step</th>
                      <th>Selected Answer</th>
                      <th className="ci-num" style={{ width: 140 }}>Latency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(xray.answers)
                      .sort(([a], [b]) => Number(a) - Number(b))
                      .map(([stepStr, optIdx]) => {
                        const step = Number(stepStr);
                        const resolved = resolveAnswerLabel(step, optIdx, xray.branch_key);
                        const exp = xray.exposures?.find((e) => e.step_index === step);
                        const lat = exp?.latency_ms ?? 0;
                        return (
                          <tr key={step}>
                            <td>
                              <span className="ci-step-tag mono">Q{step + 1}</span> {resolved.title}
                            </td>
                            <td style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{resolved.answer}</td>
                            <td className="ci-num">
                              <div className="ci-lat-cell">
                                <div className="ci-lat-bar">
                                  <div style={{ width: `${Math.min(100, (lat / maxLatency) * 100)}%` }} />
                                </div>
                                <span className="mono ci-muted">{fmtLatency(exp?.latency_ms)}</span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
            </article>

            <article className="ci-card">
              <div className="ci-card-head">
                <div>
                  <h3 className="ci-card-title">Delivery &amp; Event Timeline</h3>
                  <p className="ci-card-sub">{xray.events.length} chronological events recorded for this person.</p>
                </div>
              </div>
              {xray.email_jobs.length > 0 && (
                <div className="ci-table-wrap" style={{ borderBottom: '1px solid rgba(15,23,42,0.06)' }}>
                  <table className="ci-table">
                    <thead>
                      <tr><th>Email Job</th><th>Status</th><th>Sent</th><th>Opened / Clicked</th></tr>
                    </thead>
                    <tbody>
                      {xray.email_jobs.map((j) => (
                        <tr key={j.id}>
                          <td className="mono">{j.job_type}</td>
                          <td>
                            <span className={`ci-pill ${j.status === 'sent' ? 'ci-pill-green' : j.status === 'failed' ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                              {j.status}
                            </span>
                            {j.last_error && <span className="ci-bad" style={{ marginLeft: 8, fontSize: 11 }}>{j.last_error}</span>}
                          </td>
                          <td className="mono ci-muted">{fmtTime(j.sent_at)}</td>
                          <td className="mono ci-muted">{j.opened_at ? 'Opened' : '—'} / {j.clicked_at ? 'Clicked' : '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="ci-timeline">
                {xray.events.map((ev) => (
                  <div key={ev.id} className="ci-timeline-row">
                    <span className="ci-tl-dot" aria-hidden="true" />
                    <span className="mono ci-muted">{fmtTime(ev.occurred_at)}</span>
                    <span className="mono ci-tl-type">{ev.event_type}</span>
                    <span className="ci-muted ci-tl-detail">{formatEventDetail(ev.detail)}</span>
                  </div>
                ))}
              </div>
            </article>
          </>
        )}
      </div>
    </section>
  );
}
