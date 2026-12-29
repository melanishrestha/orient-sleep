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
const fmtUsdCompact = (cents: number) => {
  const abs = Math.abs(Number.isFinite(cents) ? cents : 0);
  return abs % 100 === 0 ? `$${(abs / 100).toLocaleString('en-US')}` : fmtUsd(abs);
};
const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
const fmtLatency = (ms: number | null | undefined) =>
  ms == null || ms <= 0 ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

type JourneyStatus = 'done' | 'stopped' | 'pending';

interface JourneyStep {
  key: string;
  label: string;
  status: JourneyStatus;
  title?: string;
}

const EVENT_LABELS: Record<string, string> = {
  visit_started: 'Landed on site',
  landing_viewed: 'Landed on site',
  preview_pattern_tapped: 'Tapped preview curve',
  quiz_started: 'Started quiz',
  quiz_answer: 'Answered quiz',
  question_answered: 'Answered quiz',
  quiz_completed: 'Finished quiz',
  result_viewed: 'Viewed sleep profile',
  result_heatmap_tapped: 'Tapped heat map',
  result_details_toggled: 'Opened patch details',
  partner_link_shared: 'Shared partner link',
  email_submitted: 'Submitted email',
  offer_claimed: 'Unlocked kit code',
  discount_assigned: 'Unlocked kit code',
  offer_code_copied: 'Copied kit code',
  retake_detected: 'Retook quiz (same code)',
  code_applied: 'Applied kit code',
  checkout_started: 'Opened checkout',
  checkout_page_viewed: 'Opened checkout',
  checkout_declined: 'Test card declined',
  order_completed: 'Paid (Stripe test)',
  purchase_completed: 'Paid (Stripe test)',
  unsubscribe: 'Unsubscribed',
  unsubscribed: 'Unsubscribed',
  email_sent: 'Email sent',
  email_delivered: 'Email delivered',
  email_opened: 'Opened email',
  email_clicked: 'Clicked email link',
  email_failed: 'Email failed',
  email_preview: 'Email previewed',
  reminder_sent: '48h reminder sent',
  reminder_preview: '48h reminder preview',
  reminder_failed: '48h reminder failed',
};

function formatEventLabel(eventType: string): string {
  const mapped = EVENT_LABELS[eventType];
  if (mapped) return mapped;
  const cleaned = eventType.replace(/[_-]+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : eventType;
}

const JOURNEY_STEP_STYLES: Record<
  JourneyStatus,
  { background: string; color: string; border: string; glyph: string }
> = {
  done: {
    background: 'var(--status-green-bg)',
    color: 'var(--status-green-ink)',
    border: '1px solid rgba(34, 100, 70, 0.18)',
    glyph: '✓',
  },
  stopped: {
    background: 'var(--status-amber-bg)',
    color: 'var(--status-amber-ink)',
    border: '1px solid rgba(129, 80, 22, 0.22)',
    glyph: '●',
  },
  pending: {
    background: '#f4f4f6',
    color: 'var(--color-muted)',
    border: '1px solid rgba(15, 23, 42, 0.06)',
    glyph: '○',
  },
};

function buildJourneySteps(xray: VisitorXRay): JourneyStep[] {
  const eventTypes = new Set(xray.events.map((e) => e.event_type));
  const answeredCount = Math.min(7, Object.keys(xray.answers).length);
  const totalQuizMs = (xray.exposures ?? []).reduce(
    (sum, e) => sum + (e.latency_ms != null && Number.isFinite(e.latency_ms) && e.latency_ms > 0 ? e.latency_ms : 0),
    0
  );
  const quizDuration = totalQuizMs > 0 ? ` (${Math.max(1, Math.round(totalQuizMs / 1000))}s)` : '';

  const hasOrder = Boolean(xray.order) || eventTypes.has('order_completed') || eventTypes.has('purchase_completed');
  const checkoutTouched =
    hasOrder ||
    eventTypes.has('checkout_started') ||
    eventTypes.has('checkout_page_viewed') ||
    eventTypes.has('code_applied') ||
    eventTypes.has('checkout_declined');
  const hasOffer =
    Boolean(xray.offer) ||
    hasOrder ||
    eventTypes.has('offer_claimed') ||
    eventTypes.has('discount_assigned');
  const emailTouched = hasOffer || eventTypes.has('email_submitted');
  const viewedProfile =
    Boolean(xray.ai_result) ||
    emailTouched ||
    eventTypes.has('result_viewed') ||
    eventTypes.has('result_heatmap_tapped') ||
    eventTypes.has('result_details_toggled');
  const quizDone = answeredCount >= 7 || viewedProfile || eventTypes.has('quiz_completed');
  const quizStarted =
    quizDone ||
    answeredCount > 0 ||
    eventTypes.has('quiz_started') ||
    eventTypes.has('question_answered') ||
    eventTypes.has('quiz_answer');

  const sourceHint = xray.attribution.utm_source || 'direct';

  return [
    {
      key: 'ad_click',
      label: 'Ad Click',
      status: 'done',
      title: `Source: ${sourceHint}`,
    },
    {
      key: 'quiz',
      label: `Quiz ${answeredCount}/7${quizDuration}`,
      status: quizDone ? 'done' : quizStarted ? 'stopped' : 'pending',
    },
    {
      key: 'profile',
      label: 'Sleep Profile',
      status: viewedProfile ? 'done' : 'pending',
    },
    {
      key: 'offer',
      label: 'Email + Code',
      status: hasOffer ? 'done' : emailTouched ? 'stopped' : 'pending',
    },
    {
      key: 'checkout',
      label: 'Checkout',
      status: hasOrder ? 'done' : checkoutTouched ? 'stopped' : 'pending',
    },
    {
      key: 'paid',
      label: xray.order ? `Paid ${fmtUsdCompact(xray.order.net_cents)}` : 'Paid',
      status: hasOrder ? 'done' : 'pending',
    },
  ];
}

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
  const journeySteps = xray ? buildJourneySteps(xray) : [];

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
              placeholder="Search email, code, source…"
              value={searchQ}
              onChange={(e) => onSearchChange(e.target.value)}
            />
          ) : (
            calibration && (
              <div
                className="ci-cal-strip mono"
                style={{ flexWrap: 'wrap', gap: '2px 8px' }}
                title="Base L2 5-fold CV calibration"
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
                <span>No 24h hot leads.</span>
                <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setListMode('all')}>
                  All Visitors →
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
                        <span className="ci-pill ci-pill-amber" title="Synthetic visitor">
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
            <div className="ci-empty-state">No matches ({fmtInt(visitorsTotal)} total).</div>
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
                    <span className="ci-pill ci-pill-amber" title="Synthetic visitor">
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
          <div className="ci-card ci-empty-state">Loading X-Ray…</div>
        ) : xrayError ? (
          <div className="ci-card ci-empty-state">
            <span>X-Ray error: {xrayError}</span>
            <button type="button" className="ci-btn-silver ci-btn-xs" onClick={onRetryXray}>
              Retry
            </button>
          </div>
        ) : !xray ? (
          <div className="ci-card ci-empty-state">Select a visitor to inspect.</div>
        ) : (
          <>
            <nav
              className="ci-card"
              aria-label="Onboarding journey"
              style={{
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 6,
              }}
            >
              {journeySteps.map((step, idx) => {
                const st = JOURNEY_STEP_STYLES[step.status];
                return (
                  <span
                    key={step.key}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}
                  >
                    {idx > 0 && (
                      <span
                        aria-hidden="true"
                        style={{ color: '#a1a1aa', fontSize: 11, userSelect: 'none' }}
                      >
                        →
                      </span>
                    )}
                    <span
                      title={step.title}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        padding: '3px 9px',
                        borderRadius: 999,
                        fontSize: 11.5,
                        fontWeight: step.status === 'pending' ? 500 : 600,
                        lineHeight: 1.35,
                        whiteSpace: 'nowrap',
                        fontVariantNumeric: 'tabular-nums',
                        background: st.background,
                        color: st.color,
                        border: st.border,
                      }}
                    >
                      <span aria-hidden="true" style={{ fontSize: 10 }}>
                        {st.glyph}
                      </span>
                      <span>{step.label}</span>
                    </span>
                  </span>
                );
              })}
            </nav>

            <article className="ci-card">
              <div className="ci-card-head">
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h2 className="ci-xray-email">{xray.email}</h2>
                    {isSyntheticXray && (
                      <span className="ci-pill ci-pill-amber" title="Synthetic visitor">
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
                    {xray.visitor_id || '—'} · {xray.person_id} · {fmtTime(xray.created_at)}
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
                  <span className="ci-kv-label">Attribution</span>
                  <span className="ci-kv-val mono">
                    {xray.attribution.utm_source || 'direct'} · {xray.attribution.utm_campaign || '—'} · {xray.attribution.ad_id || '—'}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Offer &amp; Arm</span>
                  <span className="ci-kv-val mono">
                    {xray.offer
                      ? `${xray.offer.code} (-${fmtUsd(xray.offer.discount_cents)}) · ${xray.offer.arm} · p=${xray.offer.propensity_score.toFixed(2)}`
                      : '—'}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Order</span>
                  <span className="ci-kv-val mono">
                    {xray.order ? `${xray.order.payment_mode} · ${xray.order.payment_ref || xray.order.order_id}` : 'Not redeemed'}
                  </span>
                </div>
              </div>
            </article>

            {xray.ai_result && (
              <article className="ci-card ci-brief-obsidian">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                  <span className="ci-obs-eyebrow">SLEEP BRIEF · {xray.ai_result.result_source.toUpperCase()}</span>
                  <span className="ci-obs-mono">{xray.ai_result.model_id}</span>
                </div>
                <h3 className="ci-obs-title">{xray.ai_result.headline}</h3>
                <p className="ci-obs-body">{xray.ai_result.pattern_summary}</p>
              </article>
            )}

            <article className="ci-card">
              <div className="ci-card-head">
                <h3 className="ci-card-title">Quiz Answers &amp; Latency</h3>
                {xray.branch_key && <span className="ci-pill ci-pill-blue mono">Q2: {xray.branch_key}</span>}
              </div>
              <div className="ci-table-wrap">
                <table className="ci-table">
                  <thead>
                    <tr>
                      <th>Step</th>
                      <th>Answer</th>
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
                <h3 className="ci-card-title">Delivery &amp; Timeline</h3>
                <span className="ci-pill ci-pill-neutral mono">{fmtInt(xray.events.length)} events</span>
              </div>
              {xray.email_jobs.length > 0 && (
                <div className="ci-table-wrap" style={{ borderBottom: '1px solid rgba(15,23,42,0.06)' }}>
                  <table className="ci-table">
                    <thead>
                      <tr><th>Job</th><th>Status</th><th>Sent</th><th>Open / Click</th></tr>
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
                    <span className="ci-tl-type" title={ev.event_type}>
                      {formatEventLabel(ev.event_type)}
                    </span>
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
