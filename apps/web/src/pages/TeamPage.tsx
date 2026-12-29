import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  assertNever,
  type AdAttributionRow,
  type QuizSchemaResponse,
  type Scope,
  type TeamAiMemoResponse,
  type TeamReport,
  type TeamTab,
  type VisitorListMatch,
  type VisitorXRay,
} from '../api/types';
import {
  IconArrowUpRight,
  IconDownload,
  IconFunnel,
  IconLock,
  IconRefresh,
  IconShield,
  IconSliders,
  IconSpark,
  IconUsers,
} from '../components/TeamIcons';
import { AcquisitionTab } from './team/AcquisitionTab';
import { MethodTab } from './team/MethodTab';
import { OverviewTab } from './team/OverviewTab';
import { PeopleStudio } from './team/PeopleStudio';
import { PricingTab } from './team/PricingTab';
import { fmtInt, fmtP, srmIsAlert, srmTotalN, type IntentSort } from './team/shared';
import '../styles/team.css';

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
  { id: 'overview', title: 'Insights', subtitle: 'Executive verdict, price-deconfounded buying signals & profit lift', group: 'Analyze', icon: IconSpark },
  { id: 'pricing', title: 'Pricing & Bandit', subtitle: 'Thompson Sampling elasticity, segment mix & counterfactual AIPW', group: 'Analyze', icon: IconSliders },
  { id: 'acquisition', title: 'Funnel & Ads', subtitle: 'Drop-off waterfall, adaptive Q2 branches & ad link ROI', group: 'Analyze', icon: IconFunnel },
  { id: 'people', title: 'People & X-Ray', subtitle: 'L2-ranked hot leads & end-to-end visitor timelines', group: 'Operate', icon: IconUsers },
  { id: 'method', title: 'Method & Health', subtitle: 'SRM audit, 5-fold CV calibration & 30-day learning plan', group: 'Operate', icon: IconShield },
];

export function TeamPage() {
  const [searchParams] = useSearchParams();
  const emailParam = (searchParams.get('email') || '').trim();
  const tabParam = searchParams.get('tab');
  const scopeParam = searchParams.get('scope');
  const validTab = (v: string | null): v is TeamTab =>
    v === 'overview' || v === 'pricing' || v === 'acquisition' || v === 'people' || v === 'method';

  const [scope, setScope] = useState<Scope>(() =>
    scopeParam === 'real' ? 'real' : scopeParam === 'synthetic' ? 'synthetic' : emailParam ? 'real' : 'synthetic'
  );
  const [tab, setTab] = useState<TeamTab>(() =>
    validTab(tabParam) ? tabParam : emailParam ? 'people' : 'overview'
  );
  const [teamKey, setTeamKey] = useState<string>(() => {
    try {
      return sessionStorage.getItem('orient_team_key') || '';
    } catch {
      return '';
    }
  });
  const [keyDraft, setKeyDraft] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authChecking, setAuthChecking] = useState(false);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [schema, setSchema] = useState<QuizSchemaResponse | null>(null);
  const [toast, setToast] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [srmOpen, setSrmOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  // Signal explorer filters
  const [qFilter, setQFilter] = useState('all');
  const [onlyMisleading, setOnlyMisleading] = useState(false);
  const [intentSort, setIntentSort] = useState<IntentSort>('lift');

  // Attribution sort
  const [adSort, setAdSort] = useState<keyof AdAttributionRow>('net_rev_per_visitor_cents');

  // Claude 3-bullet analyst readout state
  const [aiMemo, setAiMemo] = useState<TeamAiMemoResponse | null>(null);
  const [aiMemoLoading, setAiMemoLoading] = useState(false);
  const [aiMemoError, setAiMemoError] = useState<string | null>(null);

  // People & X-Ray state
  const [sendingEmail, setSendingEmail] = useState<string | null>(null);
  const [sentOverrides, setSentOverrides] = useState<Record<string, string>>({});
  const [searchQ, setSearchQ] = useState(emailParam);
  const [visitors, setVisitors] = useState<VisitorListMatch[]>([]);
  const [visitorsTotal, setVisitorsTotal] = useState(0);
  const [selectedEmail, setSelectedEmail] = useState<string | null>(emailParam || null);
  const [xray, setXray] = useState<VisitorXRay | null>(null);
  const [xrayLoading, setXrayLoading] = useState(false);
  const [xrayError, setXrayError] = useState<string | null>(null);
  const [xrayRetryNonce, setXrayRetryNonce] = useState(0);

  const popRef = useRef<HTMLDivElement | null>(null);
  const prevScopeRef = useRef<Scope>(scope);
  const reportReqRef = useRef(0);
  const visitorsReqRef = useRef(0);
  const aiMemoReqRef = useRef(0);
  const skipNextLoadSigRef = useRef<string | null>(null);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [tab]);

  const handleScopeChange = (nextScope: Scope) => {
    if (nextScope === scope) return;
    prevScopeRef.current = nextScope;
    visitorsReqRef.current += 1;
    aiMemoReqRef.current += 1;
    setXray(null);
    setXrayError(null);
    setXrayLoading(false);
    setAiMemo(null);
    setAiMemoError(null);
    setAiMemoLoading(false);
    setSelectedEmail(null);
    setVisitors([]);
    setVisitorsTotal(0);
    setScope(nextScope);
  };

  useEffect(() => {
    if (prevScopeRef.current === scope) return;
    prevScopeRef.current = scope;
    visitorsReqRef.current += 1;
    aiMemoReqRef.current += 1;
    setXray(null);
    setXrayError(null);
    setXrayLoading(false);
    setAiMemo(null);
    setAiMemoError(null);
    setAiMemoLoading(false);
    setSelectedEmail(null);
    setVisitors([]);
    setVisitorsTotal(0);
  }, [scope]);

  const headers = useCallback(
    (extra?: Record<string, string>): Record<string, string> => {
      const h: Record<string, string> = { ...(extra ?? {}) };
      if (teamKey) h['Authorization'] = `Bearer ${teamKey}`;
      return h;
    },
    [teamKey]
  );

  const handleUnauthorized = useCallback((showError: boolean) => {
    try {
      sessionStorage.removeItem('orient_team_key');
    } catch {
      // ignore
    }
    aiMemoReqRef.current += 1;
    setAiMemo(null);
    setAiMemoError(null);
    setAiMemoLoading(false);
    setAuthError(showError ? 'Invalid or expired TEAM_KEY (401 Unauthorized). Please re-enter your key.' : null);
    setState({ kind: 'auth' });
  }, []);

  const loadReport = useCallback(
    async (targetScope: Scope) => {
      const reqId = ++reportReqRef.current;
      setState((prev) =>
        prev.kind === 'ready' && prev.report.scope === targetScope ? prev : { kind: 'loading' }
      );
      try {
        const res = await fetch(`/api/team/report?scope=${targetScope}`, {
          cache: 'no-store',
          headers: headers(),
        });
        if (reqId !== reportReqRef.current) return;
        if (res.status === 401 || res.status === 403) {
          handleUnauthorized(Boolean(teamKey));
          return;
        }
        if (!res.ok) throw new Error((await res.text()) || `HTTP ${res.status}`);
        const report = (await res.json()) as TeamReport;
        if (reqId !== reportReqRef.current) return;
        setAuthError(null);
        setState({ kind: 'ready', report });
      } catch (err) {
        if (reqId !== reportReqRef.current) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : 'Unable to load insights.' });
      }
    },
    [headers, handleUnauthorized, teamKey]
  );

  useEffect(() => {
    const sig = `${teamKey}|${scope}`;
    if (skipNextLoadSigRef.current === sig) {
      skipNextLoadSigRef.current = null;
      return;
    }
    void loadReport(scope);
  }, [scope, teamKey, loadReport]);

  const handleUnlock = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const clean = keyDraft.trim();
    if (!clean || authChecking) return;
    setAuthChecking(true);
    setAuthError(null);
    try {
      const res = await fetch(`/api/team/report?scope=${scope}`, {
        cache: 'no-store',
        headers: { Authorization: `Bearer ${clean}` },
      });
      if (res.status === 401 || res.status === 403) {
        try {
          sessionStorage.removeItem('orient_team_key');
        } catch {
          // ignore
        }
        setAuthError('Invalid TEAM_KEY (401 Unauthorized). Check the key and try again.');
        return;
      }
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        setAuthError(msg || `Unable to verify TEAM_KEY (HTTP ${res.status}).`);
        return;
      }
      const report = (await res.json()) as TeamReport;
      reportReqRef.current += 1;
      try {
        sessionStorage.setItem('orient_team_key', clean);
      } catch {
        // ignore
      }
      if (clean !== teamKey) {
        skipNextLoadSigRef.current = `${clean}|${scope}`;
      }
      setKeyDraft('');
      setAuthError(null);
      setTeamKey(clean);
      setState({ kind: 'ready', report });
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Unable to reach server to verify TEAM_KEY.');
    } finally {
      setAuthChecking(false);
    }
  };

  useEffect(() => {
    fetch('/api/quiz/schema')
      .then((r) => (r.ok ? (r.json() as Promise<QuizSchemaResponse>) : null))
      .then((s) => {
        if (s) setSchema(s);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!srmOpen) return;
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) setSrmOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSrmOpen(false);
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
      try {
        const res = await fetch(`/api/team/visitors?scope=${targetScope}&q=${encodeURIComponent(q)}`, {
          cache: 'no-store',
          headers: headers(),
        });
        if (reqId !== visitorsReqRef.current) return;
        if (res.status === 401) {
          handleUnauthorized(true);
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { total: number; matches: VisitorListMatch[] };
        if (reqId !== visitorsReqRef.current) return;
        setVisitors(data.matches);
        setVisitorsTotal(data.total);
        setSelectedEmail((cur) => {
          if (cur && data.matches.some((m) => m.email === cur)) return cur;
          return data.matches[0]?.email ?? null;
        });
      } catch {
        // non-blocking
      }
    },
    [headers, handleUnauthorized]
  );

  useEffect(() => {
    if (tab !== 'people' || state.kind === 'auth') return;
    const t = window.setTimeout(() => void loadVisitors(scope, searchQ), 140);
    return () => window.clearTimeout(t);
  }, [tab, scope, searchQ, loadVisitors, state.kind]);

  useEffect(() => {
    if (tab !== 'people' || state.kind !== 'ready' || state.report.scope !== scope) return;
    setSelectedEmail((cur) => cur ?? state.report.hot_leads[0]?.email ?? null);
  }, [tab, state, scope]);

  useEffect(() => {
    if (!selectedEmail) {
      setXray(null);
      setXrayError(null);
      setXrayLoading(false);
      return;
    }
    if (tab !== 'people' || state.kind === 'auth') return;
    let cancelled = false;
    setXrayLoading(true);
    setXrayError(null);
    fetch(`/api/team/visitor/${encodeURIComponent(selectedEmail)}?scope=${scope}`, {
      cache: 'no-store',
      headers: headers(),
    })
      .then(async (r) => {
        if (r.status === 401) {
          if (!cancelled) handleUnauthorized(true);
          return null;
        }
        if (!r.ok) {
          const msg = await r.text().catch(() => '');
          throw new Error(msg || `HTTP ${r.status}`);
        }
        return (await r.json()) as VisitorXRay;
      })
      .then((data) => {
        if (!cancelled) setXray(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setXray(null);
          setXrayError(err instanceof Error ? err.message : 'Unable to fetch visitor X-Ray.');
        }
      })
      .finally(() => {
        if (!cancelled) setXrayLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, scope, selectedEmail, headers, handleUnauthorized, state.kind, xrayRetryNonce]);

  const handleSimulateStep = async () => {
    setBusyAction(true);
    setToast(null);
    try {
      const res = await fetch('/api/team/simulate-step', { method: 'POST', headers: headers() });
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw new Error(await res.text());
      const report = (await res.json()) as TeamReport;
      setState({ kind: 'ready', report });
      setToast({ tone: 'ok', text: `Simulated +500 visitors (${fmtInt(report.kpis.total_visits)} total). Bandit refit complete.` });
    } catch (err) {
      setToast({ tone: 'error', text: err instanceof Error ? err.message : 'Simulation failed.' });
    } finally {
      setBusyAction(false);
    }
  };

  const handleManualRefit = async () => {
    setBusyAction(true);
    setToast(null);
    try {
      const res = await fetch('/api/team/refit', { method: 'POST', headers: headers() });
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      const data = (await res.json()) as {
        policy_version?: string;
        mature_observations?: number;
        srm_blocked?: boolean;
        srm_reason?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      await loadReport('real');
      setToast(
        data.srm_blocked
          ? { tone: 'error', text: data.srm_reason || 'Policy promotion blocked by SRM gate.' }
          : { tone: 'ok', text: `Policy promoted (${data.policy_version}, ${data.mature_observations ?? 0} mature offers).` }
      );
    } catch (err) {
      setToast({ tone: 'error', text: err instanceof Error ? err.message : 'Policy refit failed.' });
    } finally {
      setBusyAction(false);
    }
  };

  const handleSendReminder = async (email: string) => {
    setSendingEmail(email);
    setToast(null);
    try {
      const res = await fetch('/api/team/trigger-reminder', {
        method: 'POST',
        headers: headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ email }),
      });
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      const data = (await res.json()) as {
        checked_eligible?: number;
        sent?: number;
        preview?: number;
        failed?: number;
        skipped_already_queued?: number;
        error?: string;
      };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if ((data.sent ?? 0) > 0) {
        setSentOverrides((prev) => ({ ...prev, [email]: 'sent' }));
        setToast({ tone: 'ok', text: `48h reminder for ${email}: sent.` });
        if (selectedEmail === email) setXrayRetryNonce((n) => n + 1);
      } else if ((data.preview ?? 0) > 0) {
        setSentOverrides((prev) => ({ ...prev, [email]: 'preview' }));
        setToast({ tone: 'ok', text: `48h reminder for ${email}: preview.` });
        if (selectedEmail === email) setXrayRetryNonce((n) => n + 1);
      } else if ((data.skipped_already_queued ?? 0) > 0) {
        setSentOverrides((prev) => ({ ...prev, [email]: 'sent' }));
        setToast({ tone: 'ok', text: `48h reminder for ${email}: already queued or sent (skipped).` });
      } else if ((data.failed ?? 0) > 0) {
        setSentOverrides((prev) => ({ ...prev, [email]: 'failed' }));
        setToast({ tone: 'error', text: `48h reminder for ${email}: failed.` });
      } else {
        setToast({ tone: 'ok', text: `48h reminder for ${email}: not eligible (already redeemed, unsubscribed, or opted out).` });
      }
    } catch (err) {
      setToast({ tone: 'error', text: err instanceof Error ? err.message : 'Reminder failed.' });
    } finally {
      setSendingEmail(null);
    }
  };

  const handleExportCsv = async () => {
    const dataset = tab === 'people' ? 'visitors' : 'intent';
    try {
      const res = await fetch(`/api/team/export?scope=${scope}&dataset=${dataset}&format=csv`, { headers: headers() });
      if (res.status === 401) {
        handleUnauthorized(true);
        return;
      }
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `orient-${scope}-${dataset}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setToast({ tone: 'error', text: err instanceof Error ? err.message : 'Export failed.' });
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
      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        if (reqId !== aiMemoReqRef.current) return;
        let msg = raw;
        try {
          const parsed = JSON.parse(raw) as { error?: unknown };
          if (typeof parsed.error === 'string' && parsed.error.trim()) msg = parsed.error;
        } catch {
          // keep plain text
        }
        throw new Error(msg || `HTTP ${res.status}`);
      }
      const data = (await res.json()) as TeamAiMemoResponse;
      if (reqId !== aiMemoReqRef.current) return;
      if (!data.ok || !Array.isArray(data.bullets)) {
        throw new Error('Unexpected readout payload from server.');
      }
      setAiMemo(data);
    } catch (err) {
      if (reqId !== aiMemoReqRef.current) return;
      setAiMemoError(err instanceof Error ? err.message : 'Unable to generate Claude readout.');
    } finally {
      if (reqId === aiMemoReqRef.current) {
        setAiMemoLoading(false);
      }
    }
  }, [scope, headers, handleUnauthorized]);

  const handleDismissAiMemo = useCallback(() => {
    aiMemoReqRef.current += 1;
    setAiMemo(null);
    setAiMemoError(null);
    setAiMemoLoading(false);
  }, []);

  const report = state.kind === 'ready' ? state.report : null;
  const activeNav = NAV_ITEMS.find((n) => n.id === tab) ?? NAV_ITEMS[0]!;

  const srmStatus = useMemo(() => {
    if (!report) return { state: 'pending' as const, minP: 1 };
    const { arm_split, random_price_split } = report.srm;
    if (srmTotalN(arm_split) < 20) return { state: 'pending' as const, minP: 1 };
    const minP = Math.min(arm_split.p_value, random_price_split.p_value);
    const alert = srmIsAlert(arm_split) || srmIsAlert(random_price_split);
    return { state: alert ? ('fail' as const) : ('pass' as const), minP };
  }, [report]);

  if (state.kind === 'auth') {
    return (
      <div className="ci-auth-shell">
        <div className="ci-auth-card">
          <div className="ci-auth-top">
            <span className="ci-brand-link">
              <span className="ci-brand-mark">O</span>
              <span>Orient Insights</span>
            </span>
            <Link to="/" className="ci-rail-back">
              Storefront <IconArrowUpRight width={12} height={12} />
            </Link>
          </div>
          <div>
            <h1 className="ci-auth-title">Workspace Access</h1>
            <p className="ci-card-sub" style={{ marginTop: 6 }}>
              Enter your team key to open causal funnel analytics, bandit controls, and Visitor X-Ray.
            </p>
          </div>
          {authError && (
            <div className="ci-toast" data-tone="error" role="alert">
              <span>{authError}</span>
            </div>
          )}
          <form onSubmit={(e) => void handleUnlock(e)} className="ci-auth-form">
            <input
              type="password"
              className="ci-input ci-input-lg"
              placeholder="Paste TEAM_KEY"
              autoComplete="off"
              aria-invalid={Boolean(authError)}
              value={keyDraft}
              onChange={(e) => {
                setKeyDraft(e.target.value);
                if (authError) setAuthError(null);
              }}
              disabled={authChecking}
              required
            />
            <button type="submit" className="ci-btn-ink ci-btn-lg" disabled={authChecking}>
              {authChecking ? 'Verifying…' : 'Unlock Insights →'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  const renderMain = () => {
    switch (state.kind) {
      case 'loading':
        return <div className="ci-card ci-empty-state">Loading Orient Insights…</div>;
      case 'error':
        return (
          <div className="ci-toast" data-tone="error">
            <span>Unable to load insights: {state.message}</span>
            <button type="button" className="ci-btn-silver" onClick={() => void loadReport(scope)}>
              Retry
            </button>
          </div>
        );
      case 'ready': {
        const rep = state.report;
        switch (tab) {
          case 'overview': {
            const activeAiMemo = aiMemo && aiMemo.scope === scope ? aiMemo : null;

            return (
              <>
                {aiMemoError && (
                  <div className="ci-toast" data-tone="error" role="alert">
                    <span>Claude readout failed: {aiMemoError}</span>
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
                  <section className="ci-ai-memo" aria-label="Claude 3-bullet funnel readout">
                    <div className="ci-ai-memo-head">
                      <div className="ci-controls">
                        <span className="ci-ai-memo-pill" data-source={activeAiMemo.source}>
                          {activeAiMemo.source === 'claude' ? 'CLAUDE' : 'FALLBACK'}
                        </span>
                        <span className="ci-muted mono" style={{ fontSize: 11 }}>
                          {activeAiMemo.scope === 'real' ? 'Live' : 'Simulated'} · {activeAiMemo.model_id}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="ci-ai-memo-close"
                        aria-label="Dismiss readout"
                        onClick={handleDismissAiMemo}
                      >
                        Dismiss
                      </button>
                    </div>
                    <h3 className="ci-ai-memo-title">{activeAiMemo.headline}</h3>
                    <ul className="ci-ai-memo-list">
                      {activeAiMemo.bullets.slice(0, 3).map((bullet, idx) => (
                        <li key={idx}>{bullet}</li>
                      ))}
                    </ul>
                    <div className="ci-ai-memo-next">
                      <strong className="mono">NEXT MOVE</strong>
                      <span>{activeAiMemo.next_action}</span>
                    </div>
                  </section>
                )}

                <OverviewTab
                  rep={rep}
                  scope={scope}
                  srmStatus={srmStatus}
                  setTab={setTab}
                  qFilter={qFilter}
                  setQFilter={setQFilter}
                  onlyMisleading={onlyMisleading}
                  setOnlyMisleading={setOnlyMisleading}
                  intentSort={intentSort}
                  setIntentSort={setIntentSort}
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
                handleSimulateStep={handleSimulateStep}
                handleManualRefit={handleManualRefit}
              />
            );

          case 'acquisition':
            return <AcquisitionTab rep={rep} adSort={adSort} setAdSort={setAdSort} />;

          case 'people':
            return (
              <PeopleStudio
                scope={scope}
                hotLeads={rep.scope === scope ? rep.hot_leads : []}
                calibration={rep.scope === scope ? rep.model_calibration : undefined}
                visitors={visitors}
                visitorsTotal={visitorsTotal}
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

  return (
    <div className="ci-shell">
      <aside className="ci-rail">
        <div className="ci-rail-brand">
          <Link to="/" className="ci-brand-link">
            <span className="ci-brand-mark">O</span>
            <span>Orient Insights</span>
          </Link>
          <Link to="/" className="ci-rail-back" title="Open consumer storefront">
            Site <IconArrowUpRight width={12} height={12} />
          </Link>
        </div>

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
                  onClick={() => setTab(item.id)}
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

        {report?.telemetry && (
          <div className="ci-rail-status mono">
            <div className="ci-rail-status-head">
              <span className="ci-dot ci-dot-green" />
              <span>Engine Telemetry</span>
            </div>
            <div className="ci-tele-row">
              <span>Policy</span>
              <span>{report.telemetry.policy_version}</span>
            </div>
            <div className="ci-tele-row">
              <span>SRM Gate</span>
              <span className={report.telemetry.refit_gate?.srm_blocked ? 'ci-bad' : 'ci-good'}>
                {report.telemetry.refit_gate?.srm_blocked ? 'Blocked' : 'Armed'}
              </span>
            </div>
            <div className="ci-tele-row">
              <span>Emails ok/err</span>
              <span>
                {report.telemetry.email_counts['sent'] ?? 0}/{report.telemetry.email_counts['failed'] ?? 0}
              </span>
            </div>
            <div className="ci-tele-row">
              <span>Stripe hooks</span>
              <span>{report.telemetry.stripe_webhooks.reduce((s, r) => s + r.count, 0)}</span>
            </div>
          </div>
        )}
      </aside>

      <div className="ci-workspace">
        <header className="ci-topbar">
          <div className="ci-topbar-left">
            <h1 className="ci-page-title">{activeNav.title}</h1>
            {tab === 'overview' && state.kind === 'ready' && (
              <button
                type="button"
                className="ci-ai-btn"
                style={{ alignSelf: 'center', flexShrink: 0 }}
                disabled={aiMemoLoading}
                aria-busy={aiMemoLoading}
                onClick={() => void handleGenerateAiMemo()}
              >
                <IconSpark width={13} height={13} />
                <span>{aiMemoLoading ? 'Reading funnel…' : 'Claude 3-Bullet Readout'}</span>
              </button>
            )}
            <span className="ci-page-sub">{activeNav.subtitle}</span>
          </div>

          <div className="ci-topbar-right" ref={popRef}>
            <div className="ci-seg" role="group" aria-label="Traffic scope">
              <button
                type="button"
                className="ci-seg-btn"
                data-active={scope === 'synthetic'}
                onClick={() => handleScopeChange('synthetic')}
              >
                <span className="ci-dot ci-dot-amber" />
                Simulated (FAKE)
              </button>
              <button
                type="button"
                className="ci-seg-btn"
                data-active={scope === 'real'}
                onClick={() => handleScopeChange('real')}
              >
                <span className="ci-dot ci-dot-green" />
                Live
              </button>
            </div>

            <button
              type="button"
              className="ci-btn-silver"
              onClick={() => setSrmOpen((o) => !o)}
              aria-expanded={srmOpen}
            >
              <span
                className={`ci-dot ${
                  srmStatus.state === 'pass' ? 'ci-dot-green' : srmStatus.state === 'fail' ? 'ci-dot-red' : 'ci-dot-amber'
                }`}
              />
              {srmStatus.state === 'pending' ? 'SRM n<20' : `SRM ${srmStatus.state === 'pass' ? 'OK' : 'ALERT'}`}
            </button>

            <button type="button" className="ci-btn-icon" title="Export CSV" aria-label="Export CSV" onClick={() => void handleExportCsv()}>
              <IconDownload />
            </button>
            <button type="button" className="ci-btn-icon" title="Refresh" aria-label="Refresh" onClick={() => void loadReport(scope)}>
              <IconRefresh />
            </button>
            {teamKey && (
              <button
                type="button"
                className="ci-btn-icon"
                title="Lock workspace"
                aria-label="Lock workspace"
                onClick={() => {
                  try {
                    sessionStorage.removeItem('orient_team_key');
                  } catch {
                    // ignore
                  }
                  skipNextLoadSigRef.current = `|${scope}`;
                  aiMemoReqRef.current += 1;
                  setAiMemo(null);
                  setAiMemoError(null);
                  setAiMemoLoading(false);
                  setAuthError(null);
                  setKeyDraft('');
                  setTeamKey('');
                  setState({ kind: 'auth' });
                }}
              >
                <IconLock />
              </button>
            )}

            {srmOpen && report && (
              <div className="ci-popover" role="dialog" aria-label="SRM audit">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 12.5 }}>Randomization Integrity (SRM)</strong>
                  <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setSrmOpen(false)}>
                    Close
                  </button>
                </div>
                {[
                  { name: '30/70 Arm Split', s: report.srm.arm_split },
                  { name: 'Holdout $3/$6/$10 Split', s: report.srm.random_price_split },
                ].map(({ name, s }) => {
                  const totalN = srmTotalN(s);
                  const isAlert = srmIsAlert(s);
                  return (
                    <div key={name}>
                      <div className="ci-pop-row">
                        <span>{name}</span>
                        <span className={`ci-pill mono ${totalN < 20 ? 'ci-pill-neutral' : isAlert ? 'ci-pill-red' : 'ci-pill-green'}`}>
                          {totalN < 20 ? `n=${totalN}` : `p=${fmtP(s.p_value)}`}
                        </span>
                      </div>
                      <div className="ci-muted mono" style={{ fontSize: 11 }}>
                        obs [{s.observed.join(' / ')}] · χ²={s.chi_square.toFixed(2)}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </header>

        <main className="ci-main">
          {toast && (
            <div className="ci-toast" data-tone={toast.tone} role="status">
              <span>{toast.text}</span>
              <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setToast(null)}>
                Dismiss
              </button>
            </div>
          )}
          {renderMain()}
        </main>
      </div>
    </div>
  );
}
