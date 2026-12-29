import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BRANCH_LABELS, fmtInt, fmtLatency, fmtPct, fmtUsd, trainedModel } from './shared';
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
  visitorState: 'loading' | 'ready' | 'error';
  onRetryVisitors: () => void;
  searchQ: string;
  onSearchChange: (q: string) => void;
  selectedEmail: string | null;
  onSelectEmail: (email: string | null) => void;
  xray: VisitorXRay | null;
  xrayLoading: boolean;
  xrayError: string | null;
  onRetryXray: () => void;
  schema: QuizSchemaResponse | null;
  sendingEmail: string | null;
  sentOverrides: Record<string, string>;
  onSendReminder: (email: string) => void;
}

const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
function formatEventDetail(detail: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (k === 'synthetic' || v === null || v === undefined || v === '') continue;
    parts.push(`${k}: ${String(v)}`);
  }
  return parts.slice(0, 4).join(' · ');
}

function FakeBadge() {
  return <span className="ci-pill ci-pill-amber">FAKE</span>;
}

export function PeopleStudio({
  scope,
  hotLeads,
  calibration,
  visitors,
  visitorsTotal,
  visitorState,
  onRetryVisitors,
  searchQ,
  onSearchChange,
  selectedEmail,
  onSelectEmail,
  xray: detail,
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

  const [params, setParams] = useSearchParams();
  const searchInput = useRef<HTMLInputElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const simulated = scope === 'synthetic';
  const trained: boolean = trainedModel(calibration);
  const people = listMode === 'leads' ? hotLeads : visitorState === 'ready' ? visitors : [];
  const xray =
    detail?.scope === scope && detail.is_synthetic === simulated && detail.email === selectedEmail?.toLowerCase()
      ? detail
      : null;

  useEffect(() => {
    if (!params.has('email')) return;
    const next = new URLSearchParams(params);
    next.delete('email');
    next.set('tab', 'people');
    next.set('scope', scope);
    setParams(next, { replace: true });
  }, [params, scope, setParams]);

  useEffect(() => {
    if (listMode === 'all' && visitorState === 'loading') return;
    if (!people.some((person) => person.email === selectedEmail)) {
      onSelectEmail(people[0]?.email ?? null);
    }
  }, [people, selectedEmail, onSelectEmail, listMode, visitorState]);

  function selectPerson(email: string) {
    onSelectEmail(email);
    if (backButton.current?.offsetHeight) {
      backButton.current.focus({ preventScroll: true });
      backButton.current.scrollIntoView({ block: 'start' });
    }
  }

  function backToList() {
    const row = activeRow.current ?? searchInput.current;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'center' });
  }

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
    <section
      className="ci-people-grid"
      onCopy={(event) => {
        if (!simulated) return;
        const text = window.getSelection()?.toString();
        if (!text || text.includes('FAKE')) return;
        if (event.target === searchInput.current && !text.includes('@')) return;
        event.clipboardData.setData('text/plain', `FAKE · ${text}`);
        event.preventDefault();
      }}
    >
      <aside className="ci-card ci-people-rail">
        <div className="ci-people-head">
          <div className="ci-seg ci-seg-full" role="group" aria-label="People list mode">
            <button
              type="button"
              aria-pressed={listMode === 'leads'}
              className="ci-seg-btn"
              onClick={() => setListMode('leads')}
            >
              Hot Leads <span className="ci-inline-badge">{fmtInt(hotLeads.length)}</span>
            </button>
            <button
              type="button"
              aria-pressed={listMode === 'all'}
              className="ci-seg-btn"
              onClick={() => setListMode('all')}
            >
              {searchQ.trim() ? 'Matches' : 'All Claimants'}
              {visitorState === 'ready' && <span className="ci-inline-badge">
                {visitors.length < visitorsTotal && `${fmtInt(visitors.length)} / `}
                {fmtInt(visitorsTotal)}
              </span>}
            </button>
          </div>

          {listMode === 'all' ? (
            <div className="ci-people-search">
              <input
                ref={searchInput}
                type="search"
                className="ci-input"
                aria-label="Search email, code, or source"
                placeholder="Search email, code, or source…"
                autoComplete="off"
                value={searchQ}
                onChange={(e) => onSearchChange(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.preventDefault();
                }}
              />
              {searchQ && (
                <button
                  type="button"
                  className="ci-btn-silver"
                  onClick={() => {
                    onSearchChange('');
                    searchInput.current?.focus();
                  }}
                >
                  Clear
                </button>
              )}
            </div>
          ) : (
            calibration && (
              <div
                className="ci-cal-strip mono"
                title={trained ? 'Calibration of the base L2 logistic model (before live behavioral boosts)' : undefined}
              >
                <span>{trained ? 'L2 CV (base)' : 'Prior · untrained'}</span>
                <span>
                  {trained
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
                  Browse All Claimants →
                </button>
              </div>
            ) : (
              hotLeads.map((lead, idx) => {
                const active = selectedEmail === lead.email;
                return (
                  <button
                    key={lead.person_id}
                    ref={active ? activeRow : null}
                    aria-current={active}
                    type="button"
                    className="ci-person-row"
                    onClick={() => selectPerson(lead.email)}
                  >
                    <div className="ci-person-top">
                      <span className="ci-person-rank mono">#{idx + 1}</span>
                      <strong className="ci-person-email">{lead.email}</strong>
                      {(simulated || lead.is_synthetic) && <FakeBadge />}
                      <span className="ci-prob-num mono">{!trained && 'Prior '}{fmtPct(lead.buy_probability, trained ? 1 : 0)}</span>
                    </div>
                    <div className="ci-prob-track">
                      <div
                        className="ci-prob-fill"
                        style={{ width: `${lead.buy_probability * 100}%` }}
                      />
                    </div>
                    <div className="ci-person-meta mono">{lead.source} · -{fmtUsd(lead.discount_cents)}</div>
                    <div className="ci-person-meta">
                      <span>Est. margin after unsubscribe penalty</span>
                      <span className="mono">{fmtUsd(lead.expected_test_margin_cents)}</span>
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
          ) : visitorState === 'loading' ? (
            <div className="ci-empty-state" role="status">Loading…</div>
          ) : visitorState === 'error' ? (
            <div className="ci-empty-state" role="alert">
              Unable to load visitors.
              <button type="button" className="ci-btn-silver" onClick={onRetryVisitors}>Retry</button>
            </div>
          ) : visitors.length === 0 ? (
            <div className="ci-empty-state" role="status">
              {searchQ.trim() ? 'No matching claimants.' : 'No claimants.'}
            </div>
          ) : (
            visitors.map((v) => (
              <button
                key={v.person_id}
                ref={selectedEmail === v.email ? activeRow : null}
                aria-current={selectedEmail === v.email}
                type="button"
                className="ci-person-row"
                onClick={() => selectPerson(v.email)}
              >
                <div className="ci-person-top">
                  <strong className="ci-person-email">{v.email}</strong>
                  {(simulated || v.is_synthetic) && <FakeBadge />}
                  <span className={`ci-pill ${v.purchased ? 'ci-pill-green' : v.unsubscribed ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                    {v.purchased ? 'Paid' : v.unsubscribed ? 'Unsub' : fmtUsd(-v.discount_cents)}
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

      <div className="ci-xray-pane">
        {people.length > 0 && (
          <button ref={backButton} className="ci-btn-silver ci-people-back" type="button" onClick={backToList}>
            ↑ Back to list
          </button>
        )}
        {xrayLoading ? (
          <div className="ci-card ci-empty-state">Loading complete visitor timeline…</div>
        ) : xrayError ? (
          <div className="ci-card ci-empty-state">
            <span role="alert">Unable to load visitor X-Ray.</span>
            <button type="button" className="ci-btn-silver ci-btn-xs" onClick={onRetryXray}>
              Retry
            </button>
          </div>
        ) : !xray ? (
          <div className="ci-card ci-empty-state">
            Select a hot lead or claimant.
          </div>
        ) : (
          <>
            <article className="ci-card">
              <div className="ci-card-head">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h2 className="ci-card-title ci-xray-email">{xray.email}</h2>
                    {simulated && <FakeBadge />}
                    <span className={`ci-pill ${xray.order ? 'ci-pill-green' : xray.unsubscribed_at ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                      {xray.order ? `Paid ${fmtUsd(xray.order.net_cents)}` : xray.unsubscribed_at ? 'Unsubscribed' : 'Unpurchased'}
                    </span>
                    {selectedLead && (
                      <span className="ci-pill ci-pill-blue mono">
                        {trained ? 'Buy Prob' : 'Prior'} {fmtPct(selectedLead.buy_probability, trained ? 1 : 0)}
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
              <article className="ci-card ci-card-head ci-brief-obsidian">
                <div className="ci-brief-meta">
                  <span className="ci-obs-eyebrow">PERSONALIZED SLEEP BRIEF · {xray.ai_result.result_source.toUpperCase()}</span>
                  <span className="ci-obs-mono">{xray.ai_result.model_id}</span>
                </div>
                <h3 className="ci-card-title">{xray.ai_result.headline}</h3>
                <p className="ci-obs-body">{xray.ai_result.pattern_summary}</p>
              </article>
            )}

            <article className="ci-card">
              <div className="ci-card-head">
                <div>
                  <h3 className="ci-card-title">Quiz Journey &amp; Response Latency</h3>
                  <p className="ci-card-sub">Every recorded answer and measured time-to-tap across the adaptive funnel.</p>
                </div>
                {xray.branch_key && <span className="ci-pill ci-pill-blue mono">Q2: {BRANCH_LABELS[xray.branch_key] ?? xray.branch_key}</span>}
              </div>
              <div className="ci-table-wrap">
                <table className="ci-table ci-quiz-table">
                  <thead>
                    <tr>
                      <th>Step</th>
                      <th>Selected Answer</th>
                      <th className="ci-num">Latency</th>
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
                  <h3 className="ci-card-title">Delivery &amp; Event Timeline {simulated && <FakeBadge />}</h3>
                  <p className="ci-card-sub">{xray.events.length} chronological events recorded for this person.</p>
                </div>
              </div>
              {xray.email_jobs.length > 0 && (
                <div className="ci-table-wrap">
                  <table className="ci-table ci-jobs-table">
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
                          <td className="mono ci-muted"><span>Sent </span>{fmtTime(j.sent_at)}</td>
                          <td className="mono ci-muted">
                            {[j.opened_at && 'Opened', j.clicked_at && 'Clicked'].filter(Boolean).join(' / ') || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="ci-timeline">
                {xray.events.map((ev) => {
                  const detailText = formatEventDetail(ev.detail);
                  return (
                    <div key={ev.id} className="ci-timeline-row">
                      <span className="ci-tl-dot" aria-hidden="true" />
                      <span className="mono ci-muted">{fmtTime(ev.occurred_at)}</span>
                      <span className="mono ci-tl-type">{ev.event_type}</span>
                      {detailText && <span className="ci-muted ci-tl-detail">{detailText}</span>}
                    </div>
                  );
                })}
              </div>
            </article>
            <button className="ci-btn-silver ci-people-back" type="button" onClick={backToList}>
              ↑ Back to list
            </button>
          </>
        )}
      </div>
    </section>
  );
}
