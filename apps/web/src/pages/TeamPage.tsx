import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { ApiError, apiError, errorText } from '../api/client';
import { session } from '../api/session';
import {
  assertNever,
  type AdAttributionRow,
  type QuizSchemaResponse,
  type Scope,
  type TeamAiMemoResponse,
  type TeamReport,
  type TeamTab as ReportTab,
  type VisitorListMatch,
  type VisitorXRay,
} from '../api/types';
import { answerEvidence } from '../components/insights/evidence';
import { useVerdict } from '../components/insights/verdictData';
import { OrientMark } from '../components/OrientMark';
import {
  IconArrowUpRight,
  IconDownload,
  IconFunnel,
  IconLock,
  IconRefresh,
  IconShield,
  IconSliders,
  IconSpark,
  IconSteps,
  IconUsers,
} from '../components/TeamIcons';
import { AcquisitionTab } from './team/AcquisitionTab';
import { MethodTab } from './team/MethodTab';
import { OnboardingTab } from './team/OnboardingTab';
import { OverviewTab } from './team/OverviewTab';
import { PeopleStudio } from './team/PeopleStudio';
import { Details } from './team/Plain';
import { PricingTab } from './team/PricingTab';
import { ProofTab } from './team/ProofTab';
import { fmtInt, fmtP, mediaQuery, needMore, SPLIT_LABELS, splitNeeds, srmSummary, useCompactHeader, type IntentSort } from './team/shared';
import '../styles/team.css';

const useShortSplitLabel = mediaQuery('(max-width: 1180px)');

type TeamTab = ReportTab | 'proof';

type LoadState =
  | { kind: 'auth' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; report: TeamReport };

const NAV_ITEMS: Array<{
  id: TeamTab;
  title: string;
  subtitle: string;
  group: 'Analyze' | 'Operate';
  icon: typeof IconSpark;
}> = [
  { id: 'overview', title: 'Insights', subtitle: 'Signals & profit lift', group: 'Analyze', icon: IconSpark },
  { id: 'pricing', title: 'Pricing', subtitle: 'Smart discounts', group: 'Analyze', icon: IconSliders },
  { id: 'acquisition', title: 'Funnel & Ads', subtitle: 'Where people drop and which ads pay', group: 'Analyze', icon: IconFunnel },
  { id: 'onboarding', title: 'Onboarding', subtitle: 'Where the quiz wins and loses people', group: 'Analyze', icon: IconSteps },
  { id: 'proof', title: 'Proof', subtitle: 'Which answers predict buying', group: 'Analyze', icon: IconShield },
  { id: 'people', title: 'People & X-Ray', subtitle: 'Hot leads & timelines', group: 'Operate', icon: IconUsers },
  { id: 'method', title: 'Method & Health', subtitle: 'Can we trust this?', group: 'Operate', icon: IconShield },
];

function PageSubtitle({ text }: { text: string }) {
  const slot = useRef<HTMLSpanElement>(null);
  const label = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const container = slot.current;
    const content = label.current;
    if (!container || !content) return;
    const observer = new ResizeObserver(() => {
      content.style.visibility = content.offsetWidth <= container.clientWidth ? 'visible' : 'hidden';
    });
    observer.observe(container);
    observer.observe(content);
    return () => observer.disconnect();
  }, []);

  return (
    <span className="ci-page-sub" ref={slot}>
      <span ref={label}>{text}</span>
    </span>
  );
}

export function TeamPage() {
  const compact = useCompactHeader();
  const shortSplitLabel = useShortSplitLabel();
  const [searchParams, setSearchParams] = useSearchParams();
  // The receipt hands over its buyer in router state, so an email never sits in the address bar.
  const linkedEmail = ((useLocation().state as { email?: string } | null)?.email ?? '').trim();
  const tabParam = searchParams.get('tab');
  const scopeParam = searchParams.get('scope');
  const validTab = (v: string | null): v is TeamTab =>
    v === 'overview' || v === 'pricing' || v === 'acquisition' || v === 'onboarding' || v === 'proof' || v === 'people' || v === 'method';

  const scope: Scope =
    scopeParam === 'real' ? 'real' : scopeParam === 'synthetic' ? 'synthetic' : linkedEmail ? 'real' : 'synthetic';
  const tab = validTab(tabParam) ? tabParam : linkedEmail ? 'people' : 'overview';
  const [teamKey, setTeamKey] = useState<string>(() => session.getItem('orient_team_key') || '');
  const [keyDraft, setKeyDraft] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [authChecking, setAuthChecking] = useState(false);
  const [state, setState] = useState<LoadState>({ kind: teamKey ? 'loading' : 'auth' });
  const [schema, setSchema] = useState<QuizSchemaResponse | null>(null);
  const [toast, setToast] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [srmOpen, setSrmOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  // Signal explorer filters
  const [qFilter, setQFilter] = useState('all');
  const [onlyMisleading, setOnlyMisleading] = useState(false);
  const [intentSort, setIntentSort] = useState<IntentSort>('lift');

  // Attribution sort
  const [adSort, setAdSort] = useState<keyof AdAttributionRow>('max_cac_cents');

  // Claude 3-bullet analyst readout state
  const [aiMemo, setAiMemo] = useState<TeamAiMemoResponse | null>(null);
  const [aiMemoLoading, setAiMemoLoading] = useState(false);
  const [aiMemoError, setAiMemoError] = useState<string | null>(null);

  // People & X-Ray state
  const [sendingEmail, setSendingEmail] = useState<string | null>(null);
  const [sentOverrides, setSentOverrides] = useState<Record<string, string>>({});
  const [searchQ, setSearchQ] = useState(linkedEmail);
  const [visitors, setVisitors] = useState<VisitorListMatch[]>([]);
  const [visitorState, setVisitorState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [visitorsTotal, setVisitorsTotal] = useState(0);
  const [selectedEmail, setSelectedEmail] = useState<string | null>(linkedEmail || null);
  const [xray, setXray] = useState<VisitorXRay | null>(null);
  const [xrayLoading, setXrayLoading] = useState(false);
  const [xrayError, setXrayError] = useState<string | null>(null);
  const [xrayRetryNonce, setXrayRetryNonce] = useState(0);

  const popRef = useRef<HTMLDivElement | null>(null);
  const srmButton = useRef<HTMLButtonElement>(null);
  const readoutButton = useRef<HTMLButtonElement>(null);
  const keyInput = useRef<HTMLInputElement>(null);
  const shownScope = useRef(scope);
  const scopeEpoch = useRef(0);
  const reportReqRef = useRef(0);
  const visitorsReqRef = useRef(0);
  const aiMemoReqRef = useRef(0);
  const navRef = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusHeading = useRef(false);
  const [announcement, setAnnouncement] = useState('');

  const report = state.kind === 'ready' && state.report.scope === scope ? state.report : null;
  const hasReport = report !== null;
  const verdict = useVerdict(report, tab === 'overview');

  useEffect(() => {
    const nav = navRef.current;
    const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (nav && active && nav.scrollWidth > nav.clientWidth) {
      nav.scrollLeft = active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2;
    }
  }, [tab, teamKey, compact, report?.hot_leads.length]);

  useEffect(() => {
    if (focusHeading.current) {
      heading.current?.focus({ preventScroll: true });
      focusHeading.current = false;
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
    setSrmOpen(false);
  }, [tab, teamKey]);

  useEffect(() => {
    if (aiMemo || aiMemoError) window.scrollTo({ top: 0, behavior: 'auto' });
  }, [aiMemo, aiMemoError]);

  useEffect(() => {
    if (toast?.tone !== 'ok') return;
    const t = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [toast]);

  const handleDismissAiMemo = useCallback(() => {
    aiMemoReqRef.current += 1;
    setAiMemo(null);
    setAiMemoError(null);
    setAiMemoLoading(false);
  }, []);

  const resetScope = useCallback(() => {
    scopeEpoch.current += 1;
    reportReqRef.current += 1;
    visitorsReqRef.current += 1;
    handleDismissAiMemo();
    setToast(null);
    setSrmOpen(false);
    setBusyAction(false);
    setSendingEmail(null);
    setSentOverrides({});
    setSearchQ('');
    setXray(null);
    setXrayError(null);
    setXrayLoading(false);
    setSelectedEmail(null);
    setVisitors([]);
    setVisitorsTotal(0);
    setVisitorState('loading');
    setRefreshing(false);
    setAuthChecking(false);
  }, [handleDismissAiMemo]);

  // The URL owns the scope, so the toggle, deep links and browser back all land here before paint.
  useLayoutEffect(() => {
    if (shownScope.current === scope) return;
    shownScope.current = scope;
    resetScope();
    setSearchQ(linkedEmail);
    setSelectedEmail(linkedEmail || null);
    setState((prev) => (prev.kind === 'auth' ? prev : { kind: 'loading' }));
  }, [scope, linkedEmail, resetScope]);

  const navigate = (nextTab: TeamTab, nextScope = scope) => {
    if (nextTab === tab && nextScope === scope) return;
    const params = new URLSearchParams(searchParams);
    params.set('tab', nextTab);
    params.set('scope', nextScope);
    setSearchParams(params);
  };

  const headers = useCallback(
    (extra?: Record<string, string>): Record<string, string> => {
      const h: Record<string, string> = { ...(extra ?? {}) };
      if (teamKey) h['Authorization'] = `Bearer ${teamKey}`;
      return h;
    },
    [teamKey]
  );

  const handleUnauthorized = useCallback((showError: boolean) => {
    session.removeItem('orient_team_key');
    resetScope();
    setTeamKey('');
    setKeyDraft('');
    setAuthError(showError ? 'Your key stopped working. Enter it again.' : null);
    setState({ kind: 'auth' });
  }, [resetScope]);

  const acceptReport = useCallback((report: TeamReport) => {
    if (report.scope !== scope) throw new Error('Report scope mismatch.');
    handleDismissAiMemo();
    setState({ kind: 'ready', report: scope === 'real' ? report : { ...report, telemetry: undefined } });
  }, [scope, handleDismissAiMemo]);

  const loadReport = useCallback(
    async (unlockKey?: string) => {
      setRefreshing(true);
      setToast(null);
      const reqId = ++reportReqRef.current;
      try {
        const res = await fetch(`/api/team/report?scope=${scope}`, {
          cache: 'no-store',
          headers: { Authorization: `Bearer ${unlockKey ?? teamKey}` },
        });
        if (reqId !== reportReqRef.current) return;
        if (res.status === 401 || res.status === 403) {
          if (unlockKey) {
            setAuthError('That key did not work.');
            keyInput.current?.select();
          } else handleUnauthorized(true);
          return;
        }
        if (!res.ok) throw await apiError(res);
        const report = (await res.json()) as TeamReport;
        if (reqId !== reportReqRef.current) return;
        acceptReport(report);
        if (unlockKey) {
          session.setItem('orient_team_key', unlockKey);
          setTeamKey(unlockKey);
          setKeyDraft('');
          setAuthError(null);
        }
        return report;
      } catch (err) {
        if (reqId !== reportReqRef.current) return;
        const message = errorText(err, 'The server had a problem. Try again.');
        if (unlockKey) setAuthError(message);
        else if (state.kind === 'ready') setToast({ tone: 'error', text: `Not refreshed, showing the last numbers. ${message}` });
        else setState({ kind: 'error', message });
        return;
      } finally {
        if (reqId === reportReqRef.current) {
          setRefreshing(false);
          if (unlockKey) setAuthChecking(false);
        }
      }
    },
    [scope, teamKey, state.kind, handleUnauthorized, acceptReport]
  );

  useEffect(() => {
    if (state.kind === 'loading' && teamKey) void loadReport();
  }, [state.kind, teamKey, loadReport]);

  const handleUnlock = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (authChecking) return;
    const clean = keyDraft.trim();
    if (!clean) {
      setAuthError('Enter your team key.');
      return;
    }
    setAuthChecking(true);
    setAuthError(null);
    void loadReport(clean);
  };

  useEffect(() => {
    if (state.kind !== 'ready' || tab !== 'people' || schema) return;
    const epoch = scopeEpoch.current;
    fetch('/api/quiz/schema')
      .then((r) => (r.ok ? (r.json() as Promise<QuizSchemaResponse>) : null))
      .then((s) => {
        if (s && epoch === scopeEpoch.current) setSchema(s);
      })
      .catch(() => {});
  }, [schema, scope, state.kind, tab]);

  useEffect(() => {
    if (!srmOpen) return;
    popRef.current?.querySelector('button')?.focus({ preventScroll: true });
    const onDown = (e: MouseEvent) => {
      if (!popRef.current?.contains(e.target as Node) && !srmButton.current?.contains(e.target as Node)) {
        setSrmOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSrmOpen(false);
        srmButton.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [srmOpen]);

  const loadVisitors = useCallback(
    async (targetScope: Scope, q: string) => {
      const reqId = ++visitorsReqRef.current;
      setVisitorState('loading');
      try {
        const res = await fetch('/api/team/visitors', {
          method: 'POST',
          cache: 'no-store',
          headers: headers({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({ scope: targetScope, q }),
        });
        if (reqId !== visitorsReqRef.current) return;
        if (res.status === 401) {
          handleUnauthorized(true);
          return;
        }
        if (!res.ok) throw await apiError(res);
        const data = (await res.json()) as { total: number; matches: VisitorListMatch[] };
        if (reqId !== visitorsReqRef.current) return;
        setVisitors(data.matches);
        setVisitorsTotal(data.total);
        setVisitorState('ready');
      } catch {
        if (reqId === visitorsReqRef.current) setVisitorState('error');
      }
    },
    [headers, handleUnauthorized]
  );

  useEffect(() => {
    if (tab !== 'people' || !hasReport) return;
    setVisitorState('loading');
    const t = window.setTimeout(() => void loadVisitors(scope, searchQ), 140);
    return () => {
      window.clearTimeout(t);
      visitorsReqRef.current += 1;
    };
  }, [tab, scope, searchQ, loadVisitors, hasReport, report?.generated_at]);

  useEffect(() => {
    if (!selectedEmail) {
      setXray(null);
      setXrayError(null);
      setXrayLoading(false);
      return;
    }
    if (tab !== 'people' || !hasReport) return;
    const epoch = scopeEpoch.current;
    let cancelled = false;
    const current = () => !cancelled && epoch === scopeEpoch.current;
    setXrayLoading(true);
    setXrayError(null);
    fetch('/api/team/visitor', {
      method: 'POST',
      cache: 'no-store',
      headers: headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ email: selectedEmail, scope }),
    })
      .then(async (r) => {
        if (r.status === 401) {
          if (current()) handleUnauthorized(true);
          return null;
        }
        if (!r.ok) throw await apiError(r);
        return (await r.json()) as VisitorXRay;
      })
      .then((data) => {
        if (current()) setXray(data);
      })
      .catch((err) => {
        if (current()) {
          setXray(null);
          setXrayError(errorText(err, 'Try again.'));
        }
      })
      .finally(() => {
        if (current()) setXrayLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, scope, selectedEmail, headers, handleUnauthorized, hasReport, xrayRetryNonce, report?.generated_at]);

  const handleSimulateStep = async () => {
    const epoch = scopeEpoch.current;
    const before = state.kind === 'ready' ? state.report.simulation : undefined;
    setBusyAction(true);
    setToast(null);
    try {
      const res = await fetch('/api/team/simulate-step', { method: 'POST', headers: headers() });
      if (epoch !== scopeEpoch.current) return;
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw await apiError(res);
      const report = (await res.json()) as TeamReport;
      if (epoch !== scopeEpoch.current) return;
      reportReqRef.current += 1;
      acceptReport(report);
      const restarted = Boolean(before && report.simulation && before.batches >= before.max_batches && report.simulation.batches < before.batches);
      setToast({ tone: 'ok', text: `Simulation ${restarted ? 'restarted' : 'updated'}: ${fmtInt(report.kpis.total_visits)} visitors.` });
    } catch (err) {
      if (epoch !== scopeEpoch.current) return;
      const full = err instanceof ApiError && err.status === 400;
      setToast({ tone: 'error', text: full ? 'Simulation is full (15,000 visitors).' : errorText(err, 'Simulation failed.') });
    } finally {
      if (epoch === scopeEpoch.current) setBusyAction(false);
    }
  };

  const handleManualRefit = async () => {
    const epoch = scopeEpoch.current;
    setBusyAction(true);
    setToast(null);
    try {
      const res = await fetch('/api/team/refit', { method: 'POST', headers: headers() });
      if (epoch !== scopeEpoch.current) return;
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw await apiError(res);
      const data = (await res.json()) as {
        promoted: boolean;
        policy_version?: string;
        mature_observations?: number;
        srm_blocked?: boolean;
      };
      if (epoch !== scopeEpoch.current) return;
      const refreshed = await loadReport();
      if (!refreshed || epoch !== scopeEpoch.current) return;
      if (data.srm_blocked) {
        setToast({ tone: 'error', text: 'Price updates paused. The visitor split is off.' });
      } else if (data.mature_observations === 0) {
        setToast({ tone: 'ok', text: 'Not enough data yet.' });
      } else if (data.promoted && data.policy_version && data.mature_observations) {
        setToast({ tone: 'ok', text: `Live pricing updated (${data.mature_observations} people).` });
      } else {
        setToast({ tone: 'ok', text: 'Pricing checked. No change.' });
      }
    } catch (err) {
      if (epoch !== scopeEpoch.current) return;
      setToast({ tone: 'error', text: errorText(err, 'Pricing update failed.') });
    } finally {
      if (epoch === scopeEpoch.current) setBusyAction(false);
    }
  };

  const handleSendReminder = async (email: string) => {
    if (scope !== 'real') return;
    const epoch = scopeEpoch.current;
    setSendingEmail(email);
    setToast(null);
    try {
      const res = await fetch('/api/team/trigger-reminder', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ email }),
      });
      if (epoch !== scopeEpoch.current) return;
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw await apiError(res);
      const data = (await res.json()) as {
        checked_eligible?: number;
        sent?: number;
        preview?: number;
        failed?: number;
        status?: 'sent' | 'preview' | 'skipped' | 'failed';
        reason?: string | null;
      };
      if (epoch !== scopeEpoch.current) return;
      const sent = data.status === 'sent';
      const previewed = data.status === 'preview';
      const failed = data.status === 'failed';
      // Only a reminder that went out, or was previewed, is remembered. For the rest the reloaded record decides.
      if (sent || previewed) setSentOverrides((prev) => ({ ...prev, [email]: sent ? 'sent' : 'preview' }));
      setToast(failed ? { tone: 'error', text: 'Reminder failed.' } : {
        tone: 'ok',
        text: sent
          ? 'Reminder sent.'
          : previewed
            ? 'Reminder previewed, not sent.'
            : data.reason === 'too_many_failures'
              ? 'Not sent. Earlier tries failed.'
              : data.reason === 'not_eligible'
                ? 'Not sent. They already bought or opted out.'
                : 'No new reminder sent. One is already on file.',
      });
      if (selectedEmail === email) setXrayRetryNonce((n) => n + 1);
    } catch (err) {
      if (epoch !== scopeEpoch.current) return;
      setToast({ tone: 'error', text: errorText(err, 'Reminder failed.') });
    } finally {
      if (epoch === scopeEpoch.current) setSendingEmail(null);
    }
  };

  const handleExportCsv = async () => {
    const epoch = scopeEpoch.current;
    const dataset = tab === 'people' ? 'visitors' : 'intent';
    try {
      const res = await fetch(`/api/team/export?scope=${scope}&dataset=${dataset}&format=csv`, { headers: headers() });
      if (epoch !== scopeEpoch.current) return;
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw await apiError(res);
      const blob = await res.blob();
      if (epoch !== scopeEpoch.current) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `orient-${scope}-${dataset}.csv`;
      document.body.append(a);
      try {
        a.click();
      } finally {
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch (err) {
      if (epoch !== scopeEpoch.current) return;
      setToast({ tone: 'error', text: errorText(err, 'Export failed.') });
    }
  };

  const handleGenerateAiMemo = useCallback(async () => {
    const targetScope = scope;
    const reqId = ++aiMemoReqRef.current;
    setAiMemoLoading(true);
    setAiMemoError(null);
    try {
      const res = await fetch('/api/team/ai-memo', {
        method: 'POST',
        cache: 'no-store',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ scope: targetScope }),
      });
      if (reqId !== aiMemoReqRef.current) return;
      if (res.status === 401 || res.status === 403) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw await apiError(res);
      const data = (await res.json()) as TeamAiMemoResponse;
      if (reqId !== aiMemoReqRef.current) return;
      if (data.scope !== targetScope || !data.ok || !Array.isArray(data.bullets)) {
        throw new Error('Unexpected readout payload from server.');
      }
      setAiMemo(data);
    } catch (err) {
      if (reqId !== aiMemoReqRef.current) return;
      setAiMemoError(errorText(err, 'Try again.'));
    } finally {
      if (reqId === aiMemoReqRef.current) {
        setAiMemoLoading(false);
      }
    }
  }, [scope, headers, handleUnauthorized]);

  const activeNav = NAV_ITEMS.find((n) => n.id === tab) ?? NAV_ITEMS[0]!;

  const srmStatus = report ? srmSummary(report) : null;

  useEffect(() => {
    if (state.kind === 'auth' || state.kind === 'error') setAnnouncement('');
    else if (!report) setAnnouncement('Loading…');
    else if (refreshing) setAnnouncement('Refreshing…');
    else setAnnouncement(`${activeNav.title} loaded.`);
  }, [state.kind, report, refreshing, activeNav]);

  useEffect(() => {
    if (!toast) return;
    setAnnouncement(toast.text);
    return () => setAnnouncement('');
  }, [toast]);

  if (state.kind === 'auth') {
    return (
      <div className="ci-auth-shell">
        <div className="ci-auth-card">
          <div className="ci-auth-top">
            <span className="ci-brand-link">
              <span className="ci-brand-mark"><OrientMark size={13} /></span>
              <span>Orient Insights</span>
            </span>
            <Link to="/" className="ci-rail-back">
              Storefront <IconArrowUpRight width={12} height={12} />
            </Link>
          </div>
          <h1 className="ci-auth-title">Team dashboard</h1>
          <form onSubmit={handleUnlock} className="ci-auth-form" noValidate>
            <label htmlFor="team-key">Team key</label>
            <input
              id="team-key"
              ref={keyInput}
              autoFocus
              aria-describedby={authError ? 'team-key-error' : undefined}
              type="password"
              className="ci-input ci-input-lg"
              autoComplete="current-password"
              aria-invalid={Boolean(authError)}
              value={keyDraft}
              onChange={(e) => {
                setKeyDraft(e.target.value);
                if (authError) setAuthError(null);
              }}
              readOnly={authChecking}
              required
            />
            {authError && (
              <div id="team-key-error" className="ci-toast" data-tone="error" role="alert">
                <span>{authError}</span>
              </div>
            )}
            <button type="submit" className="ci-btn-ink ci-btn-lg" disabled={authChecking}>
              {authChecking ? 'Checking…' : 'Unlock →'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const renderMain = () => {
    switch (state.kind) {
      case 'loading':
        return <div className="ci-card ci-empty-state ci-loading">Loading…</div>;
      case 'error':
        return (
          <div className="ci-toast" data-tone="error" role="alert">
            <span>{state.message}</span>
            <button type="button" className="ci-btn-silver ci-btn-xs" disabled={refreshing} onClick={() => void loadReport()}>
              {refreshing ? 'Trying…' : 'Retry'}
            </button>
          </div>
        );
      case 'ready': {
        const rep = state.report;
        if (!srmStatus || rep.scope !== scope) return <div className="ci-card ci-empty-state ci-loading">Loading…</div>;
        switch (tab) {
          case 'overview': {
            const activeAiMemo = aiMemo && aiMemo.scope === scope ? aiMemo : null;

            return (
              <>
                {aiMemoError && (
                  <div className="ci-toast ci-ai-memo-error" data-tone="error" role="alert">
                    <span>No readout. {aiMemoError}</span>
                    <div className="ci-controls">
                      <button
                        type="button"
                        className="ci-btn-silver ci-btn-xs"
                        disabled={aiMemoLoading}
                        onClick={() => void handleGenerateAiMemo()}
                      >
                        Retry
                      </button>
                      <button
                        type="button"
                        className="ci-btn-silver ci-btn-xs"
                        onClick={() => setAiMemoError(null)}
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}

                {activeAiMemo && (
                  <section className="ci-card ci-ai-memo" aria-label="Claude 3-bullet funnel readout">
                    <div className="ci-ai-memo-head">
                      <div className="ci-controls">
                        <span className="ci-pill ci-ai-memo-pill" title={activeAiMemo.model_id} data-source={activeAiMemo.source}>
                          {activeAiMemo.source === 'claude' ? 'Claude' : 'Auto summary, no AI'}
                        </span>
                        <span className="ci-muted">{activeAiMemo.scope === 'real' ? 'Live' : 'Simulated (FAKE)'}</span>
                      </div>
                      <button
                        type="button"
                        className="ci-ai-memo-close"
                        aria-label="Dismiss readout"
                        onClick={() => {
                          handleDismissAiMemo();
                          readoutButton.current?.focus();
                        }}
                      >
                        Dismiss
                      </button>
                    </div>
                    <h2 className="ci-card-title ci-ai-memo-title">{activeAiMemo.headline}</h2>
                    <ul className="ci-ai-memo-list">
                      {activeAiMemo.bullets.slice(0, 3).map((bullet, idx) => (
                        <li key={idx}>{bullet}</li>
                      ))}
                    </ul>
                    <div className="ci-ai-memo-next">
                      <strong>Next move</strong>
                      <span>{activeAiMemo.next_action}</span>
                    </div>
                  </section>
                )}

                <OverviewTab
                  rep={rep}
                  scope={scope}
                  verdict={verdict}
                  setTab={(next) => { focusHeading.current = true; navigate(next); }}
                  qFilter={qFilter}
                  setQFilter={setQFilter}
                  onlyMisleading={onlyMisleading}
                  setOnlyMisleading={setOnlyMisleading}
                  intentSort={intentSort}
                  setIntentSort={setIntentSort}
                  busyAction={busyAction}
                  refreshing={refreshing}
                  handleSimulateStep={handleSimulateStep}
                  handleManualRefit={handleManualRefit}
                />
              </>
            );
          }

          case 'pricing':
            return (
              <PricingTab
                rep={rep}
                scope={scope}
                busyAction={busyAction}
                refreshing={refreshing}
                handleSimulateStep={handleSimulateStep}
                handleManualRefit={handleManualRefit}
              />
            );

          case 'acquisition':
            return <AcquisitionTab rep={rep} adSort={adSort} setAdSort={setAdSort} />;

          case 'onboarding':
            return <OnboardingTab rep={rep} items={verdict.view?.items} />;

          case 'proof':
            return <ProofTab rep={rep} strength={answerEvidence(rep.proof, verdict.view?.items)} />;

          case 'people':
            return (
              <PeopleStudio
                scope={scope}
                hotLeads={rep.hot_leads}
                calibration={rep.model_calibration}
                visitors={visitors}
                visitorsTotal={visitorsTotal}
                visitorState={visitorState}
                onRetryVisitors={() => void loadVisitors(scope, searchQ)}
                searchQ={searchQ}
                onSearchChange={setSearchQ}
                selectedEmail={selectedEmail}
                onSelectEmail={setSelectedEmail}
                xray={xray && xray.scope === scope ? xray : null}
                xrayLoading={xrayLoading}
                xrayError={xrayError}
                onRetryXray={() => setXrayRetryNonce((n) => n + 1)}
                schema={schema}
                sendingEmail={sendingEmail}
                sentOverrides={sentOverrides}
                onSendReminder={(email) => void handleSendReminder(email)}
              />
            );

          case 'method':
            return <MethodTab rep={rep} />;

          default:
            return assertNever(tab);
        }
      }
      default:
        return assertNever(state);
    }
  };

  const readout = tab === 'overview' && report && (
    <button
      type="button"
      className="ci-ai-btn"
      ref={readoutButton}
      aria-disabled={aiMemoLoading || refreshing || busyAction}
      aria-label="Claude 3-Bullet Readout"
      aria-busy={aiMemoLoading}
      onClick={() => {
        if (!aiMemoLoading && !refreshing && !busyAction) void handleGenerateAiMemo();
      }}
    >
      <IconSpark width={13} height={13} />
      <span>{aiMemoLoading ? 'Reading…' : compact ? 'Readout' : 'Claude 3-Bullet Readout'}</span>
    </button>
  );
  const lock = (
    <button
      type="button"
      className="ci-btn-icon"
      title="Lock workspace"
      aria-label="Lock workspace"
      onClick={() => handleUnauthorized(false)}
    >
      <IconLock />
    </button>
  );

  const scopeToggle = (
    <div className="ci-seg" role="group" aria-label="Traffic scope">
      <button
        type="button"
        className="ci-seg-btn"
        aria-pressed={scope === 'synthetic'}
        onClick={() => navigate(tab, 'synthetic')}
      >
        <span className="ci-dot ci-dot-amber" />
        Simulated (FAKE)
      </button>
      <button
        type="button"
        className="ci-seg-btn"
        aria-pressed={scope === 'real'}
        onClick={() => navigate(tab, 'real')}
      >
        <span className="ci-dot ci-dot-green" />
        Live
      </button>
    </div>
  );

  return (
    <div className="ci-shell">
      <div className="ci-sr-only" role="status" aria-atomic="true">{announcement}</div>
      <aside className="ci-rail">
        <div className="ci-rail-inner">
          <div className="ci-rail-brand">
            <Link to="/" className="ci-brand-link">
              <span className="ci-brand-mark"><OrientMark size={13} /></span>
              <span>Orient Insights</span>
            </Link>
            <Link to="/" className="ci-rail-back" title="Open consumer storefront">
              Site <IconArrowUpRight width={12} height={12} />
            </Link>
            {compact && readout}
            {compact && lock}
          </div>

          <nav className="ci-nav" aria-label="Workspace" ref={navRef}>
            {(['Analyze', 'Operate'] as const).map((group) => (
              <div key={group} className="ci-nav-group">
                <div className="ci-nav-label">{group}</div>
                {NAV_ITEMS.filter((i) => i.group === group).map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="ci-nav-btn"
                      aria-current={tab === item.id ? 'page' : undefined}
                      onClick={() => navigate(item.id)}
                    >
                      <span className="ci-nav-btn-left">
                        <Icon />
                        <span>{item.title}</span>
                      </span>
                      {item.id === 'people' && report && report.hot_leads.length > 0 && (
                        <span className="ci-nav-count mono">{fmtInt(report.hot_leads.length)}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>

          {report?.telemetry && (
            <div className="ci-rail-status">
              <div className="ci-rail-status-head">
                <span>Live engine</span>
              </div>
              <div className="ci-tele-row">
                <span>Pricing version</span>
                <span>{report.telemetry.policy_version}</span>
              </div>
              <div className="ci-tele-row">
                <span>Emails sent / failed</span>
                <span>
                  {report.telemetry.email_counts['sent'] ?? 'n/a'} / {report.telemetry.email_counts['failed'] ?? 'n/a'}
                </span>
              </div>
              <div className="ci-tele-row">
                <span>Test payments</span>
                <span>{report.telemetry.stripe_webhooks.find((r) => r.outcome === 'fulfilled_v2')?.count ?? 'n/a'}</span>
              </div>
            </div>
          )}
        </div>
      </aside>

      <div className="ci-workspace">
        <header className="ci-topbar">
          <div className="ci-topbar-left">
            <h1 ref={heading} tabIndex={-1} className="ci-page-title">{activeNav.title}</h1>
            {!compact && readout}
            <PageSubtitle text={activeNav.subtitle} />
          </div>

          <div className="ci-topbar-right">
            {compact && scopeToggle}
            {tab !== 'method' && srmStatus && (
              <button
                type="button"
                className="ci-btn-silver ci-srm-btn"
                ref={srmButton}
                aria-haspopup="dialog"
                onClick={() => setSrmOpen((o) => !o)}
                aria-expanded={srmOpen}
              >
                <span
                  className={`ci-dot ${
                    srmStatus.state === 'pass' ? 'ci-dot-green' : srmStatus.state === 'fail' ? 'ci-dot-red' : 'ci-dot-amber'
                  }`}
                />
                {srmStatus.state === 'pass' ? 'Fair split' : srmStatus.state === 'fail' ? 'Split is off'
                  : shortSplitLabel ? 'Too early' : 'Fair split? Too early'}
              </button>
            )}

            {report && (tab === 'overview' || tab === 'people') && (
              <button type="button" className="ci-btn-icon" title="Export CSV" aria-label="Export CSV" onClick={() => void handleExportCsv()}>
                <IconDownload />
              </button>
            )}
            {!compact && scopeToggle}
            <button
              type="button"
              className="ci-btn-icon"
              title="Refresh"
              aria-label="Refresh"
              aria-busy={refreshing}
              aria-disabled={refreshing || busyAction}
              onClick={() => {
                if (!refreshing && !busyAction) void loadReport();
              }}
            >
              <IconRefresh />
            </button>

            {tab !== 'method' && srmOpen && srmStatus && (
              <div className="ci-popover" ref={popRef} role="dialog" aria-label="Are visitors split fairly?">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <strong style={{ fontSize: 12.5 }}>Are visitors split fairly?</strong>
                  <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => {
                    setSrmOpen(false);
                    srmButton.current?.focus();
                  }}>
                    Close
                  </button>
                </div>
                {srmStatus.splits.map((split, i) => {
                  const { status } = split;
                  const { counts, need } = splitNeeds(split);
                  return (
                    <div key={SPLIT_LABELS[i]} className="ci-pop-row">
                      <span>{SPLIT_LABELS[i]}</span>
                      <span className={`ci-pill ${status === 'Collecting' ? 'ci-pill-neutral' : status === 'ALERT' ? 'ci-pill-red' : 'ci-pill-green'}`}>
                        {status === 'Collecting' ? needMore(counts, need) : status === 'ALERT' ? '✕ Off plan' : '✓ On plan'}
                      </span>
                    </div>
                  );
                })}
                <Details context="Are visitors split fairly?"
                  rows={srmStatus.splits.map(({ check: s, ran }, i) => [
                    SPLIT_LABELS[i]!,
                    `${s.observed.join(' / ')}${ran ? ` · SRM ${fmtP(s.p_value)}, χ²=${s.chi_square.toFixed(2)}` : ''}`,
                  ])}
                />
              </div>
            )}
          </div>
          {!compact && lock}
          {toast && (
            <div className="ci-toast ci-toast-float" data-tone={toast.tone}>
              <span>{toast.text}</span>
              <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setToast(null)}>
                Dismiss
              </button>
            </div>
          )}
        </header>

        <main className="ci-main">
          {renderMain()}
        </main>
      </div>
    </div>
  );
}
