import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { fmtInt, fmtLatency, fmtPct, fmtUsd, trainedModel } from './shared';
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

const fmtUsdCompact = (cents: number) => {
  const abs = Math.abs(Number.isFinite(cents) ? cents : 0);
  return abs % 100 === 0 ? `$${(abs / 100).toLocaleString('en-US')}` : fmtUsd(abs);
};
const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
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

const ARM_LABELS: Record<string, string> = {
  random_holdout: 'Fair Split (30% control)',
  bandit_exploit: 'Smart Pricing',
  bandit: 'Smart Pricing',
  bandit_explore: 'Smart Pricing (Explore)',
};

const FOCUS_LABELS: Record<string, string> = {
  heat_trap: 'Heat Trap',
  wake_3am: '3 AM Wake-Up',
  sleep_onset: 'Slow Fall-Asleep',
  morning_fog: 'Morning Fog',
};

const JOB_LABELS: Record<string, string> = {
  welcome_code: 'Welcome Code Email',
  reminder_48h: '48h Reminder Email',
};

const PAYMENT_MODE_LABELS: Record<string, string> = {
  stripe_test: 'Stripe Test',
  'stripe-test': 'Stripe Test',
  simulated: 'Simulated',
};

const RESULT_SOURCE_LABELS: Record<string, string> = {
  claude: 'CLAUDE',
  rules_fallback: 'PATTERN MATCH',
};

function humanizeToken(map: Record<string, string>, raw: string): string {
  const mapped = map[raw];
  if (mapped) return mapped;
  const cleaned = raw.replace(/[_-]+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : raw;
}

const formatArmLabel = (arm: string) => humanizeToken(ARM_LABELS, arm);
const formatBranchLabel = (branch: string) => humanizeToken(FOCUS_LABELS, branch);
const formatJobLabel = (jobType: string) => humanizeToken(JOB_LABELS, jobType);
const formatPaymentMode = (mode: string) => humanizeToken(PAYMENT_MODE_LABELS, mode);
const formatResultSource = (src: string) => RESULT_SOURCE_LABELS[src] ?? src.toUpperCase();

type DiagnosisTone = 'good' | 'warn' | 'info' | 'muted';

interface VisitorDiagnosis {
  tone: DiagnosisTone;
  tag: string;
  summary: string;
  nextMove: string;
}

const DIAGNOSIS_STYLES: Record<
  DiagnosisTone,
  { accent: string; background: string; pillClass: string }
> = {
  good: { accent: 'var(--delta-good)', background: '#f6fcf8', pillClass: 'ci-pill ci-pill-green' },
  warn: { accent: '#d97706', background: '#fffdf7', pillClass: 'ci-pill ci-pill-amber' },
  info: { accent: '#1874ce', background: '#f8fbff', pillClass: 'ci-pill ci-pill-blue' },
  muted: { accent: '#a1a1aa', background: '#fafafa', pillClass: 'ci-pill ci-pill-neutral' },
};

const BARRIER_INFO: Record<number, { label: string; short: string; action: string }> = {
  0: { label: 'paying $25 up front', short: 'price sensitivity', action: 'highlight their single-use discount' },
  1: { label: 'unsure what 1 night proves', short: 'proof skepticism', action: 'point to the overnight heat curve + 30m advisor call' },
  2: { label: 'wearing an overnight patch', short: 'patch comfort', action: 'reassure 1-night skin-safe wear' },
  3: { label: 'no stated barrier', short: 'checkout friction', action: 'send a direct 1-click checkout link' },
};

const TIMELINE_INFO: Record<number, { label: string; urgent: boolean }> = {
  0: { label: 'testing this week', urgent: true },
  1: { label: 'testing this month', urgent: true },
  2: { label: 'comparing options', urgent: false },
  3: { label: 'just researching', urgent: false },
};

function buildVisitorDiagnosis(xray: VisitorXRay, canSendReminder: boolean): VisitorDiagnosis {
  const eventTypes = new Set(xray.events.map((e) => e.event_type));
  const q6 = xray.answers['5'];
  const q7 = xray.answers['6'];
  const barrier = q6 !== undefined ? BARRIER_INFO[q6] : undefined;
  const timeline = q7 !== undefined ? TIMELINE_INFO[q7] : undefined;
  const barrierAction = barrier?.action ?? 'nudge with their personal sleep brief';

  const clickedEmail = eventTypes.has('email_clicked') || xray.email_jobs.some((j) => Boolean(j.clicked_at));
  const openedEmail = clickedEmail || eventTypes.has('email_opened') || xray.email_jobs.some((j) => Boolean(j.opened_at));
  const openedCheckout =
    eventTypes.has('checkout_started') ||
    eventTypes.has('checkout_page_viewed') ||
    eventTypes.has('code_applied');
  const declined = eventTypes.has('checkout_declined');
  const sharedPartner = eventTypes.has('partner_link_shared');
  const failedEmail = xray.email_jobs.some((j) => j.status === 'failed');
  const reminderSent = xray.email_jobs.some((j) => j.job_type === 'reminder_48h' && j.status !== 'failed');
  const answeredCount = Object.keys(xray.answers).length;

  const qContext = [
    barrier ? `hesitation: ${barrier.label}` : null,
    timeline ? `timeline: ${timeline.label}` : null,
  ]
    .filter((v): v is string => Boolean(v))
    .join(' · ');

  if (xray.order) {
    const source = xray.attribution.utm_source || 'direct';
    const discountPart = xray.offer
      ? ` with ${xray.offer.code} (-${fmtUsdCompact(xray.offer.discount_cents)})`
      : '';
    return {
      tone: 'good',
      tag: 'Converted',
      summary: `Paid ${fmtUsdCompact(xray.order.net_cents)} via ${source}${discountPart}${timeline ? ` (${timeline.label})` : ''}.`,
      nextMove: sharedPartner
        ? 'Already shared a $0-CAC partner link.'
        : 'Prompt post-order partner referral ($0 CAC).',
    };
  }

  if (xray.unsubscribed_at) {
    return {
      tone: 'muted',
      tag: 'Unsubscribed',
      summary: `Opted out of reminders${qContext ? ` (${qContext})` : ''}.`,
      nextMove: 'Do not email; code remains usable if they return directly.',
    };
  }

  if (declined) {
    return {
      tone: 'warn',
      tag: 'Payment declined',
      summary: `Card declined at checkout${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: canSendReminder
        ? 'Send 48h reminder to retry — single-use code is still unburned.'
        : 'Code stayed unburned so they can retry anytime.',
    };
  }

  if (openedCheckout) {
    return {
      tone: 'warn',
      tag: "Why they haven't bought",
      summary: `Opened checkout without paying${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: canSendReminder
        ? `Send 48h reminder — ${barrierAction}.`
        : reminderSent
          ? '48h reminder already sent; monitor for checkout completion.'
          : `Remove ${barrier?.short ?? 'checkout friction'} to close.`,
    };
  }

  if (failedEmail && xray.offer) {
    return {
      tone: 'warn',
      tag: "Why they haven't bought",
      summary: `Unlocked ${xray.offer.code} but welcome email failed to deliver${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: 'Verify email deliverability; visitor still saw code on-screen.',
    };
  }

  if (xray.offer) {
    const eng = clickedEmail
      ? 'Clicked email link, has not opened checkout'
      : openedEmail
        ? 'Opened email, has not clicked through'
        : 'Unlocked code, has not opened email yet';
    return {
      tone: timeline?.urgent || clickedEmail || openedEmail ? 'warn' : 'info',
      tag: "Why they haven't bought",
      summary: `${eng}${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: canSendReminder
        ? `Send 48h reminder — ${barrierAction}.`
        : reminderSent
          ? '48h reminder sent; wait for return.'
          : !xray.reminder_opt_in
            ? 'No reminder opt-in; wait for direct return.'
            : `Follow up in 48h — ${barrierAction}.`,
    };
  }

  return {
    tone: 'info',
    tag: "Why they haven't bought",
    summary:
      answeredCount < 7
        ? `Stopped mid-quiz (${answeredCount}/7 answered).`
        : `Viewed sleep profile without claiming code${qContext ? ` · ${qContext}` : ''}.`,
    nextMove:
      answeredCount < 7
        ? 'Tighten drop-off step friction.'
        : `Sharpen email gate value — ${barrierAction}.`,
  };
}

function formatEventDetail(detail: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (k === 'synthetic' || v === null || v === undefined || v === '') continue;
    const raw = String(v);
    const val =
      k === 'arm'
        ? formatArmLabel(raw)
        : k === 'branch_key'
          ? formatBranchLabel(raw)
          : k === 'job_type'
            ? formatJobLabel(raw)
            : k === 'payment_mode'
              ? formatPaymentMode(raw)
              : raw;
    parts.push(`${k}: ${val}`);
  }
  return parts.slice(0, 4).join(' · ');
}

function FakeBadge() {
  return <span className="ci-pill ci-pill-amber" title="Synthetic visitor">FAKE</span>;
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
  const journeySteps = xray ? buildJourneySteps(xray) : [];
  const diagnosis = xray ? buildVisitorDiagnosis(xray, canSendReminder) : null;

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
                placeholder="Search email, code, source…"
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
                className="ci-cal-strip"
                title={
                  trained
                    ? `L2 CV5 (base) · ROC-AUC ${calibration.roc_auc.toFixed(3)} · Brier ${calibration.brier_score.toFixed(3)} · ECE ${calibration.ece.toFixed(3)}`
                    : `Prior scoring (n=${calibration.sample_n}, trains at ≥30 mature holdout)`
                }
              >
                <span>Buyer Score Model</span>
                <span className="mono">
                  {trained
                    ? `Accuracy ${Math.round(calibration.roc_auc * 100)}%`
                    : `Warming (n=${calibration.sample_n})`}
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
                  All Claimants →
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
          <div className="ci-card ci-empty-state">Loading X-Ray…</div>
        ) : xrayError ? (
          <div className="ci-card ci-empty-state">
            <span role="alert">X-Ray error: {xrayError}</span>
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
                      <span aria-hidden="true" style={{ fontSize: 11 }}>
                        {st.glyph}
                      </span>
                      <span>{step.label}</span>
                    </span>
                  </span>
                );
              })}
            </nav>

            {diagnosis && (() => {
              const ds = DIAGNOSIS_STYLES[diagnosis.tone];
              return (
                <div
                  className="ci-card"
                  role="status"
                  aria-label="Visitor diagnosis"
                  style={{
                    padding: '9px 14px',
                    borderLeft: `3px solid ${ds.accent}`,
                    background: ds.background,
                    display: 'flex',
                    alignItems: 'baseline',
                    flexWrap: 'wrap',
                    gap: '4px 10px',
                    fontSize: 12.5,
                    lineHeight: 1.45,
                    minWidth: 0,
                  }}
                >
                  <span className={ds.pillClass}>{diagnosis.tag}</span>
                  <span style={{ color: 'var(--color-app-text)', minWidth: 0, overflowWrap: 'break-word' }}>
                    {diagnosis.summary}
                  </span>
                  <span style={{ color: 'var(--color-ink)', minWidth: 0, overflowWrap: 'break-word' }}>
                    <strong>Next move:</strong> {diagnosis.nextMove}
                  </span>
                </div>
              );
            })()}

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
                  <span className="ci-kv-label">Offer &amp; Pricing</span>
                  <span
                    className="ci-kv-val"
                    title={
                      xray.offer
                        ? `Arm: ${xray.offer.arm} · Propensity: ${xray.offer.propensity_score.toFixed(2)} · Policy: ${xray.offer.policy_version}`
                        : undefined
                    }
                  >
                    {xray.offer
                      ? `${xray.offer.code} (-${fmtUsd(xray.offer.discount_cents)}) · ${formatArmLabel(xray.offer.arm)}`
                      : '—'}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Order</span>
                  <span className="ci-kv-val mono">
                    {xray.order
                      ? `${formatPaymentMode(xray.order.payment_mode)} · ${xray.order.payment_ref || xray.order.order_id}`
                      : 'Not redeemed'}
                  </span>
                </div>
              </div>
            </article>

            {xray.ai_result && (
              <article className="ci-card ci-card-head ci-brief-obsidian">
                <div className="ci-brief-meta">
                  <span className="ci-obs-eyebrow" title={xray.ai_result.result_source}>
                    SLEEP BRIEF · {formatResultSource(xray.ai_result.result_source)}
                  </span>
                  <span className="ci-obs-mono">{xray.ai_result.model_id}</span>
                </div>
                <h3 className="ci-card-title">{xray.ai_result.headline}</h3>
                <p className="ci-obs-body">{xray.ai_result.pattern_summary}</p>
              </article>
            )}

            <article className="ci-card">
              <div className="ci-card-head">
                <h3 className="ci-card-title">Quiz Answers &amp; Latency</h3>
                {xray.branch_key && (
                  <span className="ci-pill ci-pill-blue" title={`Q2 branch: ${xray.branch_key}`}>
                    Focus: {formatBranchLabel(xray.branch_key)}
                  </span>
                )}
              </div>
              <div className="ci-table-wrap">
                <table className="ci-table ci-quiz-table">
                  <thead>
                    <tr>
                      <th>Step</th>
                      <th>Answer</th>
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
                <h3 className="ci-card-title">Delivery &amp; Timeline {simulated && <FakeBadge />}</h3>
                <span className="ci-pill ci-pill-neutral mono">{fmtInt(xray.events.length)} events</span>
              </div>
              {xray.email_jobs.length > 0 && (
                <div className="ci-table-wrap">
                  <table className="ci-table ci-jobs-table">
                    <thead>
                      <tr><th>Email</th><th>Status</th><th>Sent</th><th>Open / Click</th></tr>
                    </thead>
                    <tbody>
                      {xray.email_jobs.map((j) => (
                        <tr key={j.id}>
                          <td style={{ fontWeight: 500, color: 'var(--color-ink)' }} title={j.job_type}>
                            {formatJobLabel(j.job_type)}
                          </td>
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
                      <span className="ci-tl-type" title={ev.event_type}>
                        {formatEventLabel(ev.event_type)}
                      </span>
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
