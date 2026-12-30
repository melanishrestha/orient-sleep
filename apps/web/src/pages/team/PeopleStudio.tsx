import { useEffect, useRef, useState } from 'react';
import { Details } from './Plain';
import { buyerPicks, channelName, fmtInt, fmtLatency, fmtPct, fmtPoints, fmtUsd, RANDOM_GROUP, SMART_GROUP, stepLabel, TOO_EARLY, trainedModel } from './shared';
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
const fmtOff = (cents: number) => `${fmtUsdCompact(cents)} off`;
const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'n/a';
type JourneyStatus = 'done' | 'stopped' | 'pending';

interface JourneyStep {
  key: string;
  label: string;
  status: JourneyStatus;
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
  offer_claimed: 'Unlocked code',
  discount_assigned: 'Unlocked code',
  offer_code_copied: 'Copied code',
  retake_detected: 'Retook quiz (same code)',
  code_applied: 'Applied code',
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
  email_preview: 'Email previewed, not sent',
  reminder_sent: 'Reminder sent',
  reminder_preview: 'Reminder previewed, not sent',
  reminder_failed: 'Reminder failed',
};

function formatEventLabel(eventType: string): string {
  const mapped = EVENT_LABELS[eventType];
  if (mapped) return mapped;
  const cleaned = eventType.replace(/[_-]+/g, ' ').trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : eventType;
}

const JOURNEY_GLYPHS: Record<JourneyStatus, string> = { done: '✓', stopped: '●', pending: '○' };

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

  const { utm_source, ad_id } = xray.attribution;
  const cameFromAd = Boolean(ad_id) || !['', 'direct', 'referral', 'organic'].includes(utm_source);

  return [
    {
      key: 'ad_click',
      label: cameFromAd ? 'Ad Click' : 'Visit',
      status: 'done',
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
  random_holdout: RANDOM_GROUP,
  bandit_exploit: SMART_GROUP,
  bandit: SMART_GROUP,
  bandit_explore: `${SMART_GROUP} (trying options)`,
};

const FOCUS_LABELS: Record<string, string> = {
  heat_trap: 'Heat Trap',
  wake_3am: '3 AM Wake-Up',
  sleep_onset: 'Slow Fall-Asleep',
  morning_fog: 'Morning Fog',
};

const JOB_LABELS: Record<string, string> = {
  welcome_code: 'Welcome email',
  reminder_48h: 'Reminder email',
};

const PAYMENT_MODE_LABELS: Record<string, string> = {
  stripe_test: 'Stripe test',
  'stripe-test': 'Stripe test',
  simulated: 'Simulated',
};

const MAIL_STATUS_LABELS: Record<string, string> = {
  preview: 'Preview only',
  suppressed: 'Stopped',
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

const DIAGNOSIS_PILLS: Record<DiagnosisTone, string> = {
  good: 'ci-pill ci-pill-green',
  warn: 'ci-pill ci-pill-amber',
  info: 'ci-pill ci-pill-blue',
  muted: 'ci-pill ci-pill-neutral',
};

const BARRIER_INFO: Record<number, { label: string; action: string }> = {
  0: { label: 'paying $25 up front', action: 'Lead with the discount' },
  1: { label: 'unsure what 1 night proves', action: 'Show what one night reveals' },
  2: { label: 'wearing an overnight patch', action: 'Reassure on patch comfort' },
  3: { label: 'no stated barrier', action: 'Share a direct checkout link' },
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
  const barrierAction = barrier?.action ?? 'Share their Sleep Brief';

  const clickedEmail = eventTypes.has('email_clicked') || xray.email_jobs.some((j) => Boolean(j.clicked_at));
  const openedEmail = clickedEmail || eventTypes.has('email_opened') || xray.email_jobs.some((j) => Boolean(j.opened_at));
  const openedCheckout =
    eventTypes.has('checkout_started') ||
    eventTypes.has('checkout_page_viewed') ||
    eventTypes.has('code_applied');
  const declined = eventTypes.has('checkout_declined');
  const sharedPartner = eventTypes.has('partner_link_shared');
  const failedJob = xray.email_jobs.find((j) => j.status === 'failed');
  const mailed = xray.email_jobs.some((j) => Boolean(j.sent_at));
  const reminder = xray.email_jobs.find((j) => j.job_type === 'reminder_48h' && j.status !== 'failed');
  const followUp = canSendReminder
    ? 'Send the reminder'
    : reminder
      ? reminder.status === 'preview'
        ? 'Reminder previewed, not sent'
        : reminder.status === 'suppressed'
          ? 'Reminder stopped'
          : reminder.status === 'queued'
            ? 'Reminder queued'
            : 'Reminder sent'
      : !xray.reminder_opt_in
        ? 'No reminder opt-in'
        : barrierAction;
  const answeredCount = Object.keys(xray.answers).length;

  const qContext = [
    barrier ? `hesitation: ${barrier.label}` : null,
    timeline ? `timeline: ${timeline.label}` : null,
  ]
    .filter((v): v is string => Boolean(v))
    .join(' · ');

  if (xray.order) {
    const source = channelName(xray.attribution.utm_source);
    const discountPart = xray.offer
      ? ` with ${xray.offer.code} (-${fmtUsdCompact(xray.offer.discount_cents)})`
      : '';
    return {
      tone: 'good',
      tag: 'Converted',
      summary: `Paid ${fmtUsdCompact(xray.order.net_cents)} via ${source}${discountPart}${timeline ? ` (${timeline.label})` : ''}.`,
      nextMove: xray.unsubscribed_at
        ? 'Do not email'
        : sharedPartner
          ? 'Partner link shared'
          : 'Invite them to share with a partner',
    };
  }

  if (xray.unsubscribed_at) {
    return {
      tone: 'muted',
      tag: 'Unsubscribed',
      summary: `Opted out of reminders${qContext ? ` (${qContext})` : ''}.`,
      nextMove: 'Do not email; code still works',
    };
  }

  if (declined) {
    return {
      tone: 'warn',
      tag: 'Payment declined',
      summary: `Card declined at checkout${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: followUp,
    };
  }

  if (openedCheckout) {
    return {
      tone: 'warn',
      tag: 'Opened checkout',
      summary: `Opened checkout without paying${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: followUp,
    };
  }

  if (failedJob && xray.offer) {
    return {
      tone: 'warn',
      tag: 'Email failed',
      summary: `Unlocked ${xray.offer.code} but the ${formatJobLabel(failedJob.job_type).toLowerCase()} failed${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: 'Check the email address',
    };
  }

  if (xray.offer) {
    const eng = clickedEmail
      ? 'Clicked email link, has not opened checkout'
      : openedEmail
        ? 'Opened email, has not clicked through'
        : mailed
          ? 'Unlocked code, has not opened email yet'
          : 'Unlocked code, no email sent yet';
    return {
      tone: timeline?.urgent || clickedEmail || openedEmail ? 'warn' : 'info',
      tag: clickedEmail ? 'Clicked email' : openedEmail ? 'Opened email' : 'Code unlocked',
      summary: `${eng}${qContext ? ` · ${qContext}` : ''}.`,
      nextMove: followUp,
    };
  }

  return {
    tone: 'info',
    tag: answeredCount < 7 ? 'Stopped mid-quiz' : 'No code claimed',
    summary:
      answeredCount < 7
        ? `Stopped mid-quiz (${answeredCount}/7 answered).`
        : `Viewed sleep profile without claiming code${qContext ? ` · ${qContext}` : ''}.`,
    nextMove:
      answeredCount < 7
        ? 'Fix the question where they left'
        : 'Make the code offer clearer',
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
              : typeof v === 'number' && !Number.isInteger(v)
                ? v.toFixed(3)
                : raw;
    parts.push(`${k.replace(/_/g, ' ')}: ${val}`);
  }
  return parts.join(' · ');
}

/** Back-to-back repeats of one event read as a single row with a count. */
function groupEvents(events: VisitorXRay['events']) {
  const rows: Array<{ id: string; label: string; at: number; count: number }> = [];
  for (const ev of events) {
    const label = formatEventLabel(ev.event_type);
    const last = rows[rows.length - 1];
    if (last && last.label === label) {
      last.count += 1;
      last.at = ev.occurred_at;
    } else {
      rows.push({ id: ev.id, label, at: ev.occurred_at, count: 1 });
    }
  }
  return rows;
}

function personDetails(xray: VisitorXRay, summary: string): Array<[string, string]> {
  const { attribution: from, offer, order, ai_result: brief } = xray;
  const rows: Array<[string, string | null | undefined]> = [
    ['Summary', summary],
    ['Channel type', from.utm_medium],
    ['Ad ID', from.ad_id],
    ['Ad version', from.utm_content],
    ['Referrer', from.referrer],
    ['Odds of this discount', offer && fmtPct(offer.propensity_score)],
    ['Pricing version', offer?.policy_version],
    ['Quiz retakes', offer && fmtInt(offer.retake_count)],
    ['Reminder opt-in', xray.reminder_opt_in ? 'Yes' : 'No'],
    ['Brief written by', brief && `${brief.result_source} · ${brief.model_id}${brief.substituted ? ' · replaces an outdated saved brief' : ''}`],
    ['Payment ref', order?.payment_ref],
    ['Order ID', order?.order_id],
    ['Offer ID', offer?.offer_id],
    ['Person ID', xray.person_id],
    ['Visitor ID', xray.visitor_id],
  ];
  return rows.filter((row): row is [string, string] => Boolean(row[1]));
}

function FakeBadge() {
  return <span className="ci-pill ci-pill-amber" title="Simulated person">FAKE</span>;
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

  const [matchCount, setMatchCount] = useState('');
  useEffect(() => {
    setMatchCount('');
    if (listMode !== 'all' || visitorState !== 'ready') return;
    const timer = window.setTimeout(() => {
      setMatchCount(`${fmtInt(visitorsTotal)} ${visitorsTotal === 1 ? 'match' : 'matches'}`);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [listMode, visitorState, searchQ, visitorsTotal]);

  const searchInput = useRef<HTMLInputElement>(null);
  const activeRow = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const simulated = scope === 'synthetic';
  const trained: boolean = trainedModel(calibration);
  const people = listMode === 'leads' ? hotLeads : visitorState === 'error' ? [] : visitors;
  const xray =
    detail?.scope === scope && detail.is_synthetic === simulated && detail.email === selectedEmail?.toLowerCase()
      ? detail
      : null;

  useEffect(() => {
    if (listMode === 'all' && visitorState !== 'ready') return;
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
  const reminderState =
    overrideState && overrideState !== 'failed'
      ? overrideState
      : xray?.email_jobs.find((j) => j.job_type === 'reminder_48h' && j.status !== 'failed')?.status;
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

  const reminderDone = scope === 'real' && !xray?.order && !xray?.unsubscribed_at
    ? reminderState === 'preview' ? 'Previewed, not sent' : reminderState === 'sent' ? 'Reminder sent' : null
    : null;
  const sending = Boolean(xray && sendingEmail === xray.email);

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
        if (!text || text.startsWith('FAKE')) return;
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
              {(visitorState === 'ready' || visitors.length > 0) && <span className="ci-inline-badge">
                {visitors.length < visitorsTotal && `${fmtInt(visitors.length)} / `}
                {fmtInt(visitorsTotal)}
              </span>}
            </button>
          </div>

          {listMode === 'all' ? (
            <div className="ci-people-search">
              <label htmlFor="ci-people-query">Search email, code, or source</label>
              <span className="ci-sr-only" role="status">{matchCount}</span>
              <input
                ref={searchInput}
                type="search"
                className="ci-input"
                id="ci-people-query"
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
              <div className="ci-cal-strip">
                <Details
                  label={
                    trained
                      ? `Buyer Score · picks the buyer ${buyerPicks(calibration)} in 100`
                      : `Buyer Score · ${TOO_EARLY.toLowerCase()}`
                  }
                  rows={
                    trained
                      ? [
                          ['People scored', fmtInt(calibration.sample_n)],
                          ['ROC-AUC', calibration.roc_auc.toFixed(3)],
                          ['Brier', calibration.brier_score.toFixed(3)],
                          ['ECE', calibration.ece.toFixed(3)],
                        ]
                      : [
                          ['Random-discount results', fmtInt(calibration.sample_n)],
                          ['Needed to start learning', '30'],
                        ]
                  }
                  note="Expected profit subtracts the risk of an unsubscribe."
                />
              </div>
            )
          )}
        </div>

        <div className="ci-people-list" aria-busy={listMode === 'all' && visitorState === 'loading'}>
          {listMode === 'leads' ? (
            hotLeads.length === 0 ? (
              <div className="ci-empty-state">
                <span>No hot leads right now.</span>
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
                      <span className="ci-prob-num mono">{!trained && 'Guess '}{fmtPct(lead.buy_probability, trained ? 1 : 0)}</span>
                    </div>
                    <div className="ci-prob-track">
                      <div
                        className="ci-prob-fill"
                        style={{ width: `${lead.buy_probability * 100}%` }}
                      />
                    </div>
                    <div className="ci-person-meta mono">
                      <span>{channelName(lead.source)} · {fmtOff(lead.discount_cents)}</span>
                      <span>
                        Expected profit {fmtUsd(lead.expected_test_margin_cents)}
                      </span>
                    </div>
                    {lead.reasons[0] && (
                      <div className="ci-chips">
                        {lead.reasons.slice(0, 1).map((r) => (
                          <span key={r.label} className="ci-tag ci-tag-soft">
                            {fmtPoints(r.delta_pp)} points {r.label}
                          </span>
                        ))}
                      </div>
                    )}
                  </button>
                );
              })
            )
          ) : visitorState === 'loading' && visitors.length === 0 ? (
            <div className="ci-empty-state">Loading…</div>
          ) : visitorState === 'error' ? (
            <div className="ci-empty-state" role="alert">
              Could not load people
              <button type="button" className="ci-btn-silver" onClick={onRetryVisitors}>Retry</button>
            </div>
          ) : visitors.length === 0 ? (
            <div className="ci-empty-state">
              {searchQ.trim() ? 'No match.' : (
                <>
                  <strong>No one here yet</strong>
                  <span>People appear once they claim a code.</span>
                </>
              )}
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
                    {v.purchased ? (simulated ? 'Paid' : 'Paid (test)') : v.unsubscribed ? 'Unsub' : fmtOff(v.discount_cents)}
                  </span>
                </div>
                <div className="ci-person-meta mono">
                  <span>{v.offer_code} · {channelName(v.source)}</span>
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
        {xrayLoading && !xray ? (
          <div className="ci-card ci-empty-state">Loading…</div>
        ) : xrayError ? (
          <div className="ci-card ci-empty-state">
            <span role="alert">Could not load this person. {xrayError}</span>
            <button type="button" className="ci-btn-silver ci-btn-xs" onClick={onRetryXray}>
              Retry
            </button>
          </div>
        ) : !xray ? (
          <div className="ci-card ci-empty-state">
            {people.length > 0 ? 'Pick a person' : <span>Their quiz, code and order will show here.</span>}
          </div>
        ) : (
          <>
            <article className="ci-card">
              <div className="ci-card-head">
                <div className="ci-xray-who">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <h2 className="ci-card-title ci-xray-email">{xray.email}</h2>
                    {simulated && <FakeBadge />}
                    {selectedLead && (
                      <span className="ci-pill ci-pill-blue mono">
                        {trained ? 'Buy chance' : 'Early guess'} {fmtPct(selectedLead.buy_probability, trained ? 1 : 0)}
                      </span>
                    )}
                  </div>
                  <p className="ci-card-sub mono">{fmtTime(xray.created_at)}</p>
                  {selectedLead && selectedLead.reasons.length > 0 && (
                    <div className="ci-chips" style={{ marginTop: 8 }}>
                      {selectedLead.reasons.map((r, idx) => (
                        <span key={`${r.label}-${idx}`} className="ci-tag ci-tag-soft">
                          {fmtPoints(r.delta_pp)} points {r.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {(canSendReminder || reminderDone) && (
                  <button
                    type="button"
                    className={reminderDone ? 'ci-btn-silver' : 'ci-btn-ink'}
                    aria-disabled={sending || Boolean(reminderDone)}
                    onClick={() => {
                      if (!sending && !reminderDone) onSendReminder(xray.email);
                    }}
                  >
                    {reminderDone ?? (sending ? 'Sending…' : 'Send Reminder')}
                  </button>
                )}
              </div>

              {!simulated && xray.order && <p className="ci-card-sub">Test mode. No real charge, nothing ships.</p>}
              <ol className="ci-journey" aria-label="Journey">
                  {journeySteps.map((step) => (
                    <li key={step.key} data-status={step.status}>
                      <span role="img" aria-label={step.status}>{JOURNEY_GLYPHS[step.status]}</span>
                      {step.label}
                    </li>
                  ))}
              </ol>

              {diagnosis && (
                <div className="ci-diagnosis">
                  <span className={DIAGNOSIS_PILLS[diagnosis.tone]}>{diagnosis.tag}</span>
                  <span>{simulated && 'Simulated '}→ {diagnosis.nextMove}</span>
                </div>
              )}

              <div className="ci-kv-strip">
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Came from</span>
                  <span className="ci-kv-val">
                    {[channelName(xray.attribution.utm_source), xray.attribution.utm_campaign].filter(Boolean).join(' · ')}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Offer</span>
                  <span className="ci-kv-val">
                    {xray.offer ? (
                      <>
                        {fmtOff(xray.offer.discount_cents)} · <span className="mono ci-nowrap">{xray.offer.code}</span>
                        <br />
                        {formatArmLabel(xray.offer.arm)}
                      </>
                    ) : 'None yet'}
                  </span>
                </div>
                <div className="ci-kv-cell">
                  <span className="ci-kv-label">Order</span>
                  <span className="ci-kv-val">
                    {xray.order
                      ? `${fmtUsdCompact(xray.order.net_cents)} · ${formatPaymentMode(xray.order.payment_mode)}`
                      : 'None yet'}
                  </span>
                </div>
              </div>
              <Details context="People & X-Ray" rows={personDetails(xray, diagnosis?.summary ?? '')} />
            </article>

            {xray.ai_result && (
              <details className="ci-card ci-brief-obsidian">
                <summary>
                  <span className="ci-obs-eyebrow">
                    SLEEP BRIEF · {formatResultSource(xray.ai_result.result_source)}
                  </span>
                  <strong className="ci-card-title">{xray.ai_result.headline}</strong>
                  {simulated && <FakeBadge />}
                </summary>
                <p className="ci-obs-body">{xray.ai_result.pattern_summary}</p>
              </details>
            )}

            <article className="ci-card">
              <div className="ci-card-head">
                <h3 className="ci-card-title">Quiz Answers {simulated && <FakeBadge />}</h3>
                {xray.branch_key && (
                  <span className="ci-pill ci-pill-blue">
                    Focus: {formatBranchLabel(xray.branch_key)}
                  </span>
                )}
              </div>
              <div className="ci-table-wrap">
                <table className="ci-table ci-quiz-table">
                  <caption className="ci-sr-only">Quiz answers in question order</caption>
                  <thead>
                    <tr>
                      <th scope="col" aria-sort="ascending">Question</th>
                      <th scope="col">Answer</th>
                      <th scope="col" className="ci-num">Time</th>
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
                            <th scope="row">
                              <span className="ci-step-tag mono">Q{step + 1}</span> {stepLabel(step, xray.branch_key) || resolved.title}
                            </th>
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
              <Details
                label="Full questions"
                rows={Object.keys(xray.answers)
                  .map(Number)
                  .sort((a, b) => a - b)
                  .map((step) => [`Q${step + 1}`, resolveAnswerLabel(step, xray.answers[step]!, xray.branch_key).title])}
              />
            </article>

            <article className="ci-card">
              <div className="ci-card-head">
                <h3 className="ci-card-title">Delivery &amp; Timeline {simulated && <FakeBadge />}</h3>
                <span className="ci-pill ci-pill-neutral mono">{fmtInt(xray.events.length)} {xray.events.length === 1 ? 'event' : 'events'}</span>
              </div>
              {xray.email_jobs.length > 0 && (
                <div className="ci-table-wrap">
                  <table className="ci-table ci-jobs-table">
                    <caption className="ci-sr-only">Email delivery in creation order</caption>
                    <thead>
                      <tr><th scope="col">Email</th><th scope="col">Status</th><th scope="col">Sent</th><th scope="col">Engagement</th></tr>
                    </thead>
                    <tbody>
                      {xray.email_jobs.map((j) => (
                        <tr key={j.id}>
                          <th scope="row" style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
                            {formatJobLabel(j.job_type)}
                          </th>
                          <td>
                            <span className={`ci-pill ${j.status === 'sent' ? 'ci-pill-green' : j.status === 'failed' ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                              {humanizeToken(MAIL_STATUS_LABELS, j.status)}
                            </span>
                          </td>
                          <td className="mono ci-muted">{j.sent_at ? <><span>Sent </span>{fmtTime(j.sent_at)}</> : 'Not sent'}</td>
                          <td>
                            <div className="ci-marks">
                              {([['Opened', j.opened_at], ['Clicked', j.clicked_at]] as const).map(([label, at]) => (
                                <span key={label} data-on={Boolean(at)}>
                                  <span role="img" aria-label={at ? 'yes' : 'no'}>{at ? '✓' : '○'}</span> {label}
                                </span>
                              ))}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <div className="ci-timeline">
                {groupEvents(xray.events).map((ev) => (
                  <div key={ev.id} className="ci-timeline-row">
                    <span className="ci-tl-dot" aria-hidden="true" />
                    <span className="mono ci-muted">{fmtTime(ev.at)}</span>
                    <span className="ci-tl-type">
                      {ev.label}{ev.count > 1 && ` ×${ev.count}`}
                    </span>
                  </div>
                ))}
              </div>
              {xray.events.length > 0 && (
                <Details
                  label="Event log"
                  rows={xray.events.filter((ev) => ev.event_type !== 'question_answered').map((ev) => [ev.event_type, formatEventDetail(ev.detail) || fmtTime(ev.occurred_at)])}
                />
              )}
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
