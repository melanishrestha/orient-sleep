import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  assertNever,
  type AdAttributionRow,
  type QuizSchemaResponse,
  type Scope,
  type SrmCheck,
  type TeamAiMemoResponse,
  type TeamReport,
  type TeamTab,
  type VisitorListMatch,
  type VisitorXRay,
} from '../api/types';
import { ConfidenceWhisker } from '../components/ConfidenceWhisker';
import { ElasticityCurve } from '../components/ElasticityCurve';
import { LiveAdLinkCard } from '../components/LiveAdLinkCard';
import { OrientMark } from '../components/OrientMark';
import { PolicyEvolutionChart } from '../components/PolicyEvolutionChart';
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
import { PeopleStudio } from './team/PeopleStudio';
import '../styles/team.css';

type LoadState =
  | { kind: 'auth' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; report: TeamReport };

const fmtInt = (n: number) => Math.round(Number.isFinite(n) ? n : 0).toLocaleString('en-US');
const fmtPct = (v: number, digits = 1) => `${((Number.isFinite(v) ? v : 0) * 100).toFixed(digits)}%`;
const fmtUsd = (cents: number, signed = false) => {
  const n = Number.isFinite(cents) ? cents : 0;
  const sign = signed && n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}$${(Math.abs(n) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};
const fmtP = (p: number) => (p < 0.001 ? '<0.001' : p.toFixed(3));
const fmtLatency = (ms: number | null | undefined) =>
  ms == null || ms <= 0 ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
const fmtSeconds = (sec: number | null | undefined): string =>
  sec == null || !Number.isFinite(sec) || sec <= 0
    ? '—'
    : sec < 10
      ? `${sec.toFixed(1)}s`
      : `${Math.round(sec)}s`;
const srmTotalN = (s: SrmCheck) => s.total_n ?? s.observed.reduce((a, b) => a + b, 0);
const srmIsAlert = (s: SrmCheck) => {
  const totalN = srmTotalN(s);
  return s.is_alert ?? (!s.passed && totalN >= 20);
};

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

type FrictionSlug = 'drop' | 'slow' | 'high' | 'low' | 'healthy';

const frictionMeta = (label: string | undefined): { label: string; slug: FrictionSlug } => {
  const clean = (label ?? '').trim();
  if (!clean) return { label: 'Healthy', slug: 'healthy' };
  const lower = clean.toLowerCase();
  if (lower.includes('drop')) return { label: clean, slug: 'drop' };
  if (lower.includes('slow') || lower.includes('hesit')) return { label: clean, slug: 'slow' };
  if (lower.includes('high')) return { label: clean, slug: 'high' };
  if (lower.includes('low')) return { label: clean, slug: 'low' };
  return { label: clean, slug: 'healthy' };
};

const infoGainMeta = (
  bits: number | null | undefined
): { label: string; cls: string; bitsText: string } | null => {
  if (bits == null || !Number.isFinite(bits) || bits <= 0) return null;
  const bitsText = `${bits.toFixed(3)} bits`;
  if (bits >= 0.015) return { label: 'Strong', cls: 'ci-pill-green', bitsText };
  if (bits >= 0.004) return { label: 'Moderate', cls: 'ci-pill-blue', bitsText };
  return { label: 'Weak', cls: 'ci-pill-neutral', bitsText };
};

const BRANCH_LABELS: Record<string, string> = {
  heat_trap: 'Heat Trap',
  wake_3am: '3 AM Wake',
  sleep_onset: 'Slow Onset',
  morning_fog: 'Morning Fog',
};

const NAV_ITEMS: Array<{
  id: TeamTab;
  title: string;
  subtitle: string;
  group: 'Analyze' | 'Operate';
  icon: typeof IconSpark;
}> = [
  { id: 'overview', title: 'Insights', subtitle: 'Plain-English verdict, price-adjusted signals & profit lift', group: 'Analyze', icon: IconSpark },
  { id: 'pricing', title: 'Pricing & Bandit', subtitle: 'Smart discounts & what-if net profit', group: 'Analyze', icon: IconSliders },
  { id: 'acquisition', title: 'Funnel & Ads', subtitle: 'Onboarding pulse, CAC-to-Zero & UTM ROI', group: 'Analyze', icon: IconFunnel },
  { id: 'people', title: 'People & X-Ray', subtitle: 'Ranked hot leads & visitor timelines', group: 'Operate', icon: IconUsers },
  { id: 'method', title: 'Method & Health', subtitle: 'Fair Split Check (SRM), calibration & caveats', group: 'Operate', icon: IconShield },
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
  const [intentSort, setIntentSort] = useState<'lift' | 'deconf' | 'n'>('lift');

  // Attribution sort
  const [adSort, setAdSort] = useState<keyof AdAttributionRow>('max_cac_cents');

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

  const questionGroups = useMemo(() => {
    if (!report) return [];
    const seen = new Map<string, string>();
    for (const row of report.intent_leaderboard) {
      const k = `${row.question_key}:${row.branch_key}`;
      if (!seen.has(k)) {
        const prefix = row.step_index === 1 ? `Q2 (${BRANCH_LABELS[row.branch_key] ?? row.branch_key})` : `Q${row.step_index + 1}`;
        seen.set(k, `${prefix} · ${row.question_title.slice(0, 34)}`);
      }
    }
    return Array.from(seen.entries());
  }, [report]);

  const filteredIntent = useMemo(() => {
    if (!report) return [];
    let rows = report.intent_leaderboard;
    if (qFilter !== 'all') rows = rows.filter((r) => `${r.question_key}:${r.branch_key}` === qFilter);
    if (onlyMisleading) rows = rows.filter((r) => r.naive_misleading);
    return [...rows].sort((a, b) => {
      if (intentSort === 'deconf') return b.deconfounded_rate - a.deconfounded_rate;
      if (intentSort === 'n') return b.mature_random_n - a.mature_random_n;
      return b.lift_pp - a.lift_pp;
    });
  }, [report, qFilter, onlyMisleading, intentSort]);

  const sortedAds = useMemo(() => {
    if (!report) return [];
    return [...report.ad_attribution].sort((a, b) => {
      if (adSort === 'max_cac_cents') return adMaxCacCents(b) - adMaxCacCents(a);
      const av = a[adSort];
      const bv = b[adSort];
      if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv);
      return Number(bv ?? 0) - Number(av ?? 0);
    });
  }, [report, adSort]);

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
              <span className="ci-brand-mark"><OrientMark size={13} /></span>
              <span>Orient Insights</span>
            </span>
            <Link to="/" className="ci-rail-back">
              Storefront <IconArrowUpRight width={12} height={12} />
            </Link>
          </div>
          <h1 className="ci-auth-title">Workspace Access</h1>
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
            const topSignals = [...rep.intent_leaderboard]
              .filter((r) => r.mature_random_n > 0)
              .sort((a, b) => {
                if (a.fdr_significant !== b.fdr_significant) return a.fdr_significant ? -1 : 1;
                const aLow = a.mature_random_n < 20;
                const bLow = b.mature_random_n < 20;
                if (aLow !== bLow) return aLow ? 1 : -1;
                return b.lift_pp - a.lift_pp;
              })
              .slice(0, 6);
            const fdrSig = rep.intent_leaderboard.filter((r) => r.fdr_significant).length;
            const misleadingCount = rep.intent_leaderboard.filter((r) => r.naive_misleading).length;
            const verifiedTop = topSignals.find((r) => r.fdr_significant && r.lift_pp > 0) ?? null;
            const topSig = verifiedTop ?? topSignals[0] ?? null;
            const topAd = rep.ad_attribution[0];
            const hasMature = rep.kpis.mature_offers > 0;
            const liftCents = Number.isFinite(rep.kpis.bandit_lift_cents) ? rep.kpis.bandit_lift_cents : 0;

            const activeAiMemo = aiMemo && aiMemo.scope === scope ? aiMemo : null;
            const obSummary = rep.funnel_dropoff.onboarding_summary;
            const zeroCacAd = rep.ad_attribution.find((a) => adIsZeroCac(a) && a.visits > 0) ?? null;
            const winningAd =
              [...rep.ad_attribution]
                .filter((a) => a.visits > 0)
                .sort((a, b) => adMaxCacCents(b) - adMaxCacCents(a))[0] ??
              topAd ??
              null;
            const pauseAd = rep.ad_attribution.find((a) => adChannelAction(a) === 'pause') ?? null;
            const fallbackDropStep =
              [...rep.funnel_dropoff.steps]
                .filter((s) => s.shown > 0 && s.dropped > 0)
                .sort((a, b) => b.dropoff_rate - a.dropoff_rate)[0] ?? null;
            const fallbackSlowStep =
              [...rep.funnel_dropoff.steps]
                .filter((s) => s.median_latency_ms > 0)
                .sort((a, b) => b.median_latency_ms - a.median_latency_ms)[0] ?? null;

            const stageMacroLeak = (() => {
              if (
                obSummary?.biggest_macro_leak_label &&
                typeof obSummary.biggest_macro_leak_drop_pct === 'number' &&
                Number.isFinite(obSummary.biggest_macro_leak_drop_pct) &&
                obSummary.biggest_macro_leak_drop_pct > 0
              ) {
                return {
                  label: obSummary.biggest_macro_leak_label,
                  dropPct: obSummary.biggest_macro_leak_drop_pct,
                };
              }
              let worst: { label: string; dropPct: number } | null = null;
              const stages = rep.funnel_dropoff.stages;
              for (let i = 1; i < stages.length; i += 1) {
                const prev = stages[i - 1];
                const cur = stages[i];
                if (!prev || !cur || prev.count <= 0) continue;
                const pass = Number.isFinite(cur.step_conversion_pct)
                  ? Math.max(0, Math.min(100, cur.step_conversion_pct))
                  : (cur.count / prev.count) * 100;
                const drop = Math.max(0, 100 - pass);
                if (drop > 0 && (!worst || drop > worst.dropPct)) {
                  worst = { label: `${prev.label} → ${cur.label}`, dropPct: drop };
                }
              }
              return worst;
            })();

            const hasSignalRanking = (obSummary?.highest_signal_bits ?? 0) > 0;
            const highSignalQ =
              hasSignalRanking &&
              obSummary?.highest_signal_question &&
              !/pending/i.test(obSummary.highest_signal_question)
                ? obSummary.highest_signal_question
                : null;
            const lowSignalQ =
              hasSignalRanking &&
              obSummary?.lowest_signal_question &&
              !/pending/i.test(obSummary.lowest_signal_question)
                ? obSummary.lowest_signal_question
                : null;

            const workingHeadline =
              hasMature && verifiedTop
                ? `“${verifiedTop.short_tag}” (+${verifiedTop.lift_pp.toFixed(1)}pp)`
                : hasMature && topSig
                  ? `“${topSig.short_tag}” (${topSig.lift_pp >= 0 ? '+' : ''}${topSig.lift_pp.toFixed(1)}pp)`
                  : rep.kpis.total_orders > 0
                    ? `${fmtInt(rep.kpis.total_orders)} live ${rep.kpis.total_orders === 1 ? 'order' : 'orders'} (${fmtUsd(rep.kpis.total_net_revenue_cents)})`
                    : 'Collecting live signals';
            const workingChannelNote = zeroCacAd
              ? `${zeroCacAd.source} drives $0-CAC traffic at ${fmtUsd(adMaxCacCents(zeroCacAd))}/vis.`
              : winningAd
                ? `${winningAd.source} leads channels at ${fmtUsd(adMaxCacCents(winningAd))}/vis.`
                : 'Share a link to rank channel value.';
            const workingDetail =
              hasMature && (verifiedTop || topSig)
                ? `Top proven buyer answer after price adjustment, and ${workingChannelNote}`
                : `${fmtInt(rep.kpis.total_offers)} offers claimed so far; ${workingChannelNote}`;

            const topQuizStepLeak =
              obSummary && obSummary.biggest_drop_step && obSummary.biggest_drop_rate > 0
                ? `${obSummary.biggest_drop_step} (${fmtPct(obSummary.biggest_drop_rate)} drop)`
                : fallbackDropStep
                  ? `Q${fallbackDropStep.step_index + 1} (${fmtPct(fallbackDropStep.dropoff_rate)} drop)`
                  : null;
            const leakHeadline = stageMacroLeak
              ? `${stageMacroLeak.label} (-${stageMacroLeak.dropPct.toFixed(0)}%)`
              : topQuizStepLeak
                ? topQuizStepLeak
                : obSummary && obSummary.slowest_step && obSummary.slowest_step_seconds > 0
                  ? `${obSummary.slowest_step} (${fmtSeconds(obSummary.slowest_step_seconds)} wait)`
                  : fallbackSlowStep
                    ? `Q${fallbackSlowStep.step_index + 1} (${fmtLatency(fallbackSlowStep.median_latency_ms)} wait)`
                    : 'No drop-off leak yet';
            const leakDetail = stageMacroLeak
              ? topQuizStepLeak
                ? `Biggest stage drop is ${stageMacroLeak.label} (${stageMacroLeak.dropPct.toFixed(1)}% lost); top quiz-step drop is ${topQuizStepLeak}.`
                : obSummary?.plain_english_headline
                  ? obSummary.plain_english_headline
                  : `${stageMacroLeak.dropPct.toFixed(1)}% of visitors drop between ${stageMacroLeak.label}.`
              : obSummary?.plain_english_headline
                ? obSummary.plain_english_headline
                : fallbackDropStep
                  ? `${fmtInt(fallbackDropStep.dropped)} of ${fmtInt(fallbackDropStep.shown)} people left on this question.`
                  : 'Drop-off and hesitation alerts populate as visitors answer the quiz.';

            const pricingSummary = hasMature
              ? liftCents >= 0
                ? `smart pricing adds ${fmtUsd(liftCents, true)}/offer`
                : `smart pricing trails by ${fmtUsd(Math.abs(liftCents))}/offer`
              : '7-day outcomes keep building';
            const nextHeadline = pauseAd
              ? `Pause ${pauseAd.source} (${pauseAd.campaign})`
              : lowSignalQ
                ? `Simplify ${lowSignalQ}`
                : !hasSignalRanking
                  ? 'Collect 7-day purchase maturity'
                  : hasMature && liftCents > 0
                    ? 'Keep smart pricing live'
                    : hasMature && liftCents < 0
                      ? 'Hold discounts & collect sample'
                      : 'Grow $0-CAC partner referrals';
            const nextDetail = !hasSignalRanking
              ? pauseAd
                ? `Cut low-yield ${pauseAd.source} spend and grow ${zeroCacAd ? 'free referral shares' : 'top ads'}; waiting for 7-day purchase maturity to rank question signal.`
                : 'Waiting for 7-day purchase maturity to rank question signal.'
              : pauseAd
                ? `Cut low-yield ${pauseAd.source} spend, shift focus to ${zeroCacAd ? 'free referral shares' : 'top ads'}${lowSignalQ ? `, and trim ${lowSignalQ}` : ''}; ${pricingSummary}.`
                : highSignalQ && lowSignalQ
                  ? `Keep ${highSignalQ}, tighten weak ${lowSignalQ}, and grow ${zeroCacAd ? 'free partner shares' : 'top ads'} while ${pricingSummary}.`
                  : `Grow ${zeroCacAd ? 'free partner shares' : 'top-converting ads'} to lower acquisition cost while ${pricingSummary}.`;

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

                {/* 3 Plain-English Executive Decision Cards */}
                <div className="ci-plain-grid" aria-label="Executive Decision Summary">
                  <article className="ci-plain-card">
                    <span className="ci-plain-kicker">What&rsquo;s Working</span>
                    <strong className="ci-plain-headline">{workingHeadline}</strong>
                    <p className="ci-plain-detail">{workingDetail}</p>
                  </article>

                  <article className="ci-plain-card">
                    <span className="ci-plain-kicker">Biggest Onboarding Leak</span>
                    <strong className="ci-plain-headline">{leakHeadline}</strong>
                    <p className="ci-plain-detail">{leakDetail}</p>
                  </article>

                  <article className="ci-plain-card">
                    <span className="ci-plain-kicker">What To Do Next</span>
                    <strong className="ci-plain-headline">{nextHeadline}</strong>
                    <p className="ci-plain-detail">{nextDetail}</p>
                  </article>
                </div>

                {/* Compact Quick Actions Bar */}
                <div className="ci-controls" style={{ justifyContent: 'space-between' }}>
                  <div className="ci-controls">
                    <button type="button" className="ci-btn-ink ci-btn-xs" onClick={() => setTab('pricing')}>
                      Pricing Studio →
                    </button>
                    <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('people')}>
                      Hot Leads ({fmtInt(rep.hot_leads.length)})
                    </button>
                    <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('acquisition')}>
                      {topAd
                        ? `Top Channel: ${topAd.source} (${fmtUsd(adMaxCacCents(topAd))}/vis)`
                        : 'Funnel & Ads →'}
                    </button>
                  </div>
                  <div className="ci-controls">
                    {scope === 'synthetic' ? (
                      <button
                        type="button"
                        className="ci-btn-silver ci-btn-xs"
                        disabled={busyAction}
                        onClick={() => void handleSimulateStep()}
                      >
                        {busyAction ? 'Simulating…' : '+ Simulate 500'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ci-btn-silver ci-btn-xs"
                        disabled={busyAction}
                        onClick={() => void handleManualRefit()}
                      >
                        {busyAction ? 'Refitting…' : 'Refit Live Policy'}
                      </button>
                    )}
                    <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => void loadReport(scope)}>
                      Refresh
                    </button>
                  </div>
                </div>

                {/* 4 Elevated Studio KPIs */}
                <section className="ci-kpi-grid">
                  <article className="ci-kpi">
                    <span className="ci-kpi-label">{scope === 'real' ? 'Live Orders' : '30d Simulated Orders'}</span>
                    <div className="ci-kpi-row">
                      <span className="ci-kpi-val">{fmtInt(rep.kpis.total_orders)}</span>
                      <span className="ci-pill ci-pill-neutral mono">{fmtUsd(rep.kpis.total_net_revenue_cents)}</span>
                    </div>
                    <span className="ci-kpi-sub">{fmtInt(rep.kpis.total_offers)} codes claimed · {fmtInt(rep.kpis.total_visits)} visits</span>
                  </article>

                  <article className="ci-kpi">
                    <span className="ci-kpi-label">{hasMature ? '7-Day Conversion' : 'Overall Conversion'}</span>
                    <div className="ci-kpi-row">
                      <span className="ci-kpi-val">
                        {fmtPct(hasMature ? rep.kpis.conv_rate_7d : rep.kpis.overall_conv_rate)}
                      </span>
                      <span className="ci-pill ci-pill-blue mono">{fmtInt(rep.kpis.mature_offers)} mature</span>
                    </div>
                    <span className="ci-kpi-sub">{fmtInt(rep.kpis.immature_offers)} offers inside 7d window</span>
                  </article>

                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Net Profit / Offer</span>
                    <div className="ci-kpi-row">
                      <span className="ci-kpi-val">{fmtUsd(rep.kpis.net_contribution_per_claimant_cents)}</span>
                      <span className="ci-pill ci-pill-neutral mono">avg -{fmtUsd(rep.kpis.avg_discount_cents)}</span>
                    </div>
                    <span className="ci-kpi-sub">$25 kit − $11 COGS − applied credit</span>
                  </article>

                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Smart Pricing Lift</span>
                    <div className="ci-kpi-row">
                      <span
                        className={`ci-kpi-val ${
                          rep.kpis.bandit_lift_cents > 1 ? 'good' : rep.kpis.bandit_lift_cents < -1 ? 'bad' : ''
                        }`}
                      >
                        {hasMature ? fmtUsd(rep.kpis.bandit_lift_cents, true) : 'Collecting'}
                      </span>
                      {rep.model_calibration && rep.model_calibration.method.startsWith('l2_logistic_cv') && (
                        <span className="ci-pill ci-pill-green mono">AUC {rep.model_calibration.roc_auc.toFixed(2)}</span>
                      )}
                    </div>
                    <span className="ci-kpi-sub">70% smart pricing vs 30% random holdout</span>
                  </article>
                </section>

                {/* 2-Column Executive Spotlight: Top Signals + Policy Learning */}
                <section className="ci-grid-2">
                  <article className="ci-card">
                    <div className="ci-card-head">
                      <h3 className="ci-card-title">Proven Signals</h3>
                      <div className="ci-controls">
                        <span
                          className="ci-pill ci-pill-green mono"
                          title="BH-FDR adjusted statistically significant buying signals"
                        >
                          {fdrSig} Proven
                        </span>
                        {misleadingCount > 0 && (
                          <span
                            className="ci-pill ci-pill-amber"
                            title="Signals where raw conversion is confounded by personalized discounts"
                          >
                            {misleadingCount} discount effect
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="ci-spotlight-list">
                      {topSignals.length === 0 ? (
                        <div className="ci-empty-state">Waiting for mature 7-day holdout observations.</div>
                      ) : (
                        topSignals.map((sig) => (
                          <div key={`${sig.question_key}-${sig.branch_key}-${sig.answer_index}`} className="ci-spotlight-row">
                            <div style={{ minWidth: 0 }}>
                              <div className="ci-spotlight-name">{sig.short_tag}</div>
                              <div className="ci-muted" style={{ fontSize: 11.5 }}>
                                {sig.step_index === 1
                                  ? `Q2 · ${BRANCH_LABELS[sig.branch_key] ?? sig.branch_key} (within-branch)`
                                  : `Q${sig.step_index + 1}`}{' '}
                                · n={fmtInt(sig.mature_random_n)}
                              </div>
                            </div>
                            <ConfidenceWhisker liftPp={sig.lift_pp} lowPp={sig.ci_low_pp} highPp={sig.ci_high_pp} />
                            <span
                              className={`ci-pill mono ${sig.fdr_significant ? 'ci-pill-green' : 'ci-pill-neutral'}`}
                              title={`BH-FDR q=${fmtP(sig.fdr_q_value)}`}
                            >
                              {sig.fdr_significant ? 'Proven' : 'Not proven'}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </article>

                  <article className="ci-card">
                    <div className="ci-card-head">
                      <h3 className="ci-card-title">Bandit Learning Trajectory</h3>
                      <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setTab('pricing')}>
                        Open Pricing Studio →
                      </button>
                    </div>
                    <PolicyEvolutionChart points={rep.bandit_comparison.policy_history} />
                  </article>
                </section>

                {/* Full 40-Signal Causal Explorer */}
                <section className="ci-card">
                  <div className="ci-card-head">
                    <h3 className="ci-card-title">All Quiz Signals ({filteredIntent.length})</h3>
                    <div className="ci-controls">
                      <select className="ci-select" value={qFilter} onChange={(e) => setQFilter(e.target.value)} aria-label="Filter by question">
                        <option value="all">All Questions (40)</option>
                        {questionGroups.map(([k, label]) => (
                          <option key={k} value={k}>{label}</option>
                        ))}
                      </select>
                      <select className="ci-select" value={intentSort} onChange={(e) => setIntentSort(e.target.value as 'lift' | 'deconf' | 'n')} aria-label="Sort signals">
                        <option value="lift">Sort: Lift (pp)</option>
                        <option value="deconf">Sort: True Rate</option>
                        <option value="n">Sort: Sample n</option>
                      </select>
                      <button
                        type="button"
                        className="ci-btn-silver"
                        data-active={onlyMisleading}
                        title="Show only answers where raw conversion is confounded by personalized discounts"
                        onClick={() => setOnlyMisleading((v) => !v)}
                      >
                        Discount effect ({misleadingCount})
                      </button>
                    </div>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Answer</th>
                          <th className="ci-num" title="Raw unadjusted conversion rate (naive)">Raw</th>
                          <th className="ci-num" title="Price-deconfounded conversion rate on 30% random holdout">Price-Adjusted</th>
                          <th>Lift (95% CI)</th>
                          <th className="ci-num">Holdout n</th>
                          <th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredIntent.map((row) => (
                          <tr key={`${row.question_key}-${row.branch_key}-${row.answer_index}`}>
                            <td>
                              <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{row.short_tag}</div>
                              <div className="ci-muted" style={{ fontSize: 11.5 }}>
                                {row.step_index === 1
                                  ? `Q2 · ${BRANCH_LABELS[row.branch_key] ?? row.branch_key} (within-branch)`
                                  : `Q${row.step_index + 1}`}{' '}
                                · {row.answer_label}
                              </div>
                            </td>
                            <td className="ci-num ci-muted">{fmtPct(row.naive_rate)}</td>
                            <td className="ci-num" style={{ fontWeight: 600 }}>{fmtPct(row.deconfounded_rate)}</td>
                            <td>
                              <ConfidenceWhisker liftPp={row.lift_pp} lowPp={row.ci_low_pp} highPp={row.ci_high_pp} />
                            </td>
                            <td className="ci-num">{fmtInt(row.mature_random_n)}</td>
                            <td>
                              <div className="ci-chips">
                                {row.fdr_significant ? (
                                  <span className="ci-pill ci-pill-green mono" title={`BH-FDR q=${fmtP(row.fdr_q_value)}`}>
                                    Proven
                                  </span>
                                ) : (
                                  <span className="ci-pill ci-pill-neutral" title={`Not statistically significant (BH-FDR q=${fmtP(row.fdr_q_value)})`}>
                                    Not proven
                                  </span>
                                )}
                                {row.naive_misleading && (
                                  <span className="ci-pill ci-pill-amber" title={row.misleading_reason ?? 'Confounded by personalized discounts'}>
                                    Discount effect
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            );
          }

          case 'pricing': {
            const { bandit, random_holdout, price_tiers, elasticity_segments, policy_history, off_policy_eval } =
              rep.bandit_comparison;
            const gate = rep.telemetry?.refit_gate;
            return (
              <>
                <section className="ci-grid-2">
                  {[
                    { title: '70% Smart Pricing (Bandit)', m: bandit, accent: true },
                    { title: '30% Fair Random Holdout', m: random_holdout, accent: false },
                  ].map(({ title, m, accent }) => (
                    <article key={title} className="ci-card ci-arm-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
                        <span className="ci-card-title">{title}</span>
                        <span className={`ci-pill mono ${accent ? 'ci-pill-blue' : 'ci-pill-neutral'}`}>
                          {fmtInt(m.mature_offers)} mature
                        </span>
                      </div>
                      <div className="ci-arm-metrics">
                        <div>
                          <div className="ci-kv-label">Net Profit / Offer</div>
                          <div className="ci-kpi-val" style={{ fontSize: 26 }}>
                            {fmtUsd(m.net_contribution_per_claimant_cents)}
                          </div>
                        </div>
                        <div>
                          <div className="ci-kv-label">7d Conversion</div>
                          <div className="ci-arm-sub mono">{fmtPct(m.conv_rate_7d)}</div>
                        </div>
                        <div>
                          <div className="ci-kv-label">Avg Credit</div>
                          <div className="ci-arm-sub mono">-{fmtUsd(m.avg_discount_cents)}</div>
                        </div>
                      </div>
                      <div>
                        <div className="ci-split-bar" title="Discount mix: $3 / $6 / $10">
                          <div style={{ width: `${m.discount_share_300 * 100}%`, background: '#1874ce' }} />
                          <div style={{ width: `${m.discount_share_600 * 100}%`, background: '#078eac' }} />
                          <div style={{ width: `${m.discount_share_1000 * 100}%`, background: '#cc457f' }} />
                        </div>
                        <div className="ci-muted mono" style={{ fontSize: 11, marginTop: 6, display: 'flex', gap: 12 }}>
                          <span>$3: {fmtPct(m.discount_share_300, 0)}</span>
                          <span>$6: {fmtPct(m.discount_share_600, 0)}</span>
                          <span>$10: {fmtPct(m.discount_share_1000, 0)}</span>
                        </div>
                      </div>
                    </article>
                  ))}
                </section>

                <section className="ci-grid-2">
                  <article className="ci-card">
                    <div className="ci-card-head">
                      <h3 className="ci-card-title">Price Elasticity Curve (Random Holdout)</h3>
                    </div>
                    <ElasticityCurve tiers={price_tiers} />
                  </article>

                  <article className="ci-card">
                    <div className="ci-card-head">
                      <h3 className="ci-card-title">Policy Evolution</h3>
                      {scope === 'synthetic' ? (
                        <button type="button" className="ci-btn-ink" disabled={busyAction} onClick={() => void handleSimulateStep()}>
                          {busyAction ? 'Simulating…' : '+ Simulate 500'}
                        </button>
                      ) : (
                        <button type="button" className="ci-btn-ink" disabled={busyAction} onClick={() => void handleManualRefit()}>
                          {busyAction ? 'Refitting…' : 'Refit Live Policy'}
                        </button>
                      )}
                    </div>
                    <PolicyEvolutionChart points={policy_history} />
                  </article>
                </section>

                {scope === 'real' && gate?.srm_blocked && (
                  <div className="ci-toast" data-tone="error">
                    <span><strong>Fair Split Check Gate Active (SRM):</strong> {gate.srm_reason}</span>
                  </div>
                )}

                <section className="ci-card">
                  <div className="ci-card-head">
                    <h3 className="ci-card-title">Commercial Segment Allocation</h3>
                    <span className="ci-pill ci-pill-green mono">Q3·Q5·Q6·Q7 only · 16,384-path exclusion</span>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Commercial Segment</th>
                          <th className="ci-num">$22 (-$3)</th>
                          <th className="ci-num">$19 (-$6)</th>
                          <th className="ci-num">$15 (-$10)</th>
                          <th>Learned Mix</th>
                          <th className="ci-num">Optimal Tier</th>
                        </tr>
                      </thead>
                      <tbody>
                        {elasticity_segments.map((seg) => (
                          <tr key={seg.segment}>
                            <td>
                              <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{seg.segment_label}</div>
                              <div className="ci-muted" style={{ fontSize: 11.5 }}>{seg.archetype}</div>
                            </td>
                            <td className="ci-num">{fmtPct(seg.conv_300)}</td>
                            <td className="ci-num">{fmtPct(seg.conv_600)}</td>
                            <td className="ci-num">{fmtPct(seg.conv_1000)}</td>
                            <td style={{ width: 160 }}>
                              <div className="ci-split-bar" title={`$3 ${fmtPct(seg.bandit_share_300, 0)} · $6 ${fmtPct(seg.bandit_share_600, 0)} · $10 ${fmtPct(seg.bandit_share_1000, 0)}`}>
                                <div style={{ width: `${seg.bandit_share_300 * 100}%`, background: '#1874ce' }} />
                                <div style={{ width: `${seg.bandit_share_600 * 100}%`, background: '#078eac' }} />
                                <div style={{ width: `${seg.bandit_share_1000 * 100}%`, background: '#cc457f' }} />
                              </div>
                            </td>
                            <td className="ci-num">
                              {seg.recommended_discount_cents > 0 ? (
                                <span className="ci-pill ci-pill-blue mono">-${seg.recommended_discount_cents / 100}</span>
                              ) : (
                                <span className="ci-pill ci-pill-neutral">Collecting</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>

                <section className="ci-card">
                  <div className="ci-card-head">
                    <h3 className="ci-card-title">What If We Changed Discounts?</h3>
                    <div className="ci-controls">
                      <span
                        className="ci-pill ci-pill-blue mono"
                        title="Doubly Robust (DR / AIPW) & Inverse Propensity Weighting (IPW) off-policy evaluation"
                      >
                        What-If Est.
                      </span>
                      <span className="ci-pill ci-pill-neutral mono">n={fmtInt(off_policy_eval.mature_observations)}</span>
                    </div>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Policy</th>
                          <th className="ci-num" title="Doubly Robust (DR / AIPW) expected net contribution with 95% confidence interval">
                            Expected Net (95% CI)
                          </th>
                          <th className="ci-num" title="Self-Normalized Inverse Propensity Scoring (SNIPS) estimate">
                            Weighted Est.
                          </th>
                          <th className="ci-num" title="Kish Effective Sample Size (ESS)">
                            Effective n
                          </th>
                          <th className="ci-num" title="Lift vs best static fixed-discount policy">
                            vs Fixed Discount
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {off_policy_eval.policies.map((p) => (
                          <tr key={p.policy_key}>
                            <td style={{ fontWeight: p.policy_key === 'current_bandit' ? 600 : 400 }}>{p.label}</td>
                            <td className="ci-num">
                              <strong>{fmtUsd(p.dr_ev_cents)}</strong>{' '}
                              <span className="ci-muted">[{fmtUsd(p.dr_ci_low_cents)}, {fmtUsd(p.dr_ci_high_cents)}]</span>
                            </td>
                            <td className="ci-num ci-muted">{fmtUsd(p.snips_ev_cents)}</td>
                            <td className="ci-num ci-muted">{Math.round(p.effective_sample_size)}</td>
                            <td className={`ci-num ${p.lift_vs_best_static_cents > 0.5 ? 'ci-good' : ''}`}>
                              {fmtUsd(p.lift_vs_best_static_cents, true)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            );
          }

          case 'acquisition': {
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
            const ob = rep.funnel_dropoff.onboarding_summary;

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

                {ob && (
                  <section className="ci-card ci-pulse-wrap" aria-label="Onboarding Pulse">
                    <div className="ci-pulse-strip">
                      <div className="ci-pulse-item">
                        <span className="ci-pulse-label">Median Quiz Time</span>
                        <strong className="ci-pulse-val mono">{fmtSeconds(ob.median_quiz_seconds)}</strong>
                        {typeof ob.preview_taps_count === 'number' && ob.preview_taps_count > 0 && (
                          <span className="ci-pulse-sub mono">{fmtInt(ob.preview_taps_count)} preview taps</span>
                        )}
                      </div>
                      <div className="ci-pulse-item">
                        <span className="ci-pulse-label">Top Drop-off</span>
                        <strong className="ci-pulse-val">{ob.biggest_drop_step || 'None'}</strong>
                        {ob.biggest_drop_rate > 0 && (
                          <span className="ci-pulse-sub mono">{fmtPct(ob.biggest_drop_rate)} drop</span>
                        )}
                      </div>
                      <div className="ci-pulse-item">
                        <span className="ci-pulse-label">Top Signal Question</span>
                        <strong className="ci-pulse-val">
                          {ob.highest_signal_bits > 0 &&
                          ob.highest_signal_question &&
                          !/pending/i.test(ob.highest_signal_question)
                            ? ob.highest_signal_question
                            : 'Waiting for 7d maturity'}
                        </strong>
                        {ob.highest_signal_bits > 0 && (
                          <span className="ci-pulse-sub mono">{ob.highest_signal_bits.toFixed(3)} bits</span>
                        )}
                      </div>
                      <div className="ci-pulse-item">
                        <span className="ci-pulse-label">Partner Shares</span>
                        <strong className="ci-pulse-val mono">{fmtInt(ob.partner_shares_count)}</strong>
                      </div>
                      <div className="ci-pulse-item">
                        <span className="ci-pulse-label">Heatmap Taps</span>
                        <strong className="ci-pulse-val mono">{fmtInt(ob.heatmap_interactions_count)}</strong>
                        {typeof ob.heatmap_claim_lift_pp === 'number' &&
                          Number.isFinite(ob.heatmap_claim_lift_pp) &&
                          Math.abs(ob.heatmap_claim_lift_pp) >= 0.05 && (
                            <span
                              className={`ci-pulse-sub mono ${ob.heatmap_claim_lift_pp > 0 ? 'ci-good' : 'ci-bad'}`}
                              title="Offer-claim rate lift for heatmap tappers vs non-tappers"
                            >
                              {ob.heatmap_claim_lift_pp > 0 ? '+' : ''}
                              {ob.heatmap_claim_lift_pp.toFixed(1)} pp claim
                            </span>
                          )}
                      </div>
                    </div>
                    {ob.plain_english_headline && (
                      <p className="ci-pulse-headline">{ob.plain_english_headline}</p>
                    )}
                  </section>
                )}

                <section className="ci-card">
                  <div className="ci-card-head">
                    <h3 className="ci-card-title">Conversion Waterfall</h3>
                  </div>
                  <div className="ci-waterfall">
                    {rep.funnel_dropoff.stages.map((st, idx) => {
                      const passPct = Math.max(
                        0,
                        Math.min(100, Number.isFinite(st.step_conversion_pct) ? st.step_conversion_pct : 0)
                      );
                      const dropPct = Math.max(0, 100 - passPct);
                      return (
                        <div key={st.stage_key} className="ci-wf-row">
                          <span className="ci-wf-label">{st.label}</span>
                          <div className="ci-wf-track">
                            <div
                              className="ci-wf-fill"
                              style={{ width: `${Math.min(100, Math.max(1.5, st.pct_of_visits))}%` }}
                            />
                          </div>
                          <div className="ci-wf-num mono">
                            <div>
                              <strong>{fmtInt(st.count)}</strong>{' '}
                              <span className="ci-muted">({st.pct_of_visits.toFixed(1)}%)</span>
                            </div>
                            <div
                              className={idx > 0 && dropPct >= 40 ? 'ci-bad' : 'ci-muted'}
                              style={{ fontSize: 10.5, fontWeight: idx > 0 && dropPct >= 40 ? 600 : 400 }}
                              title={
                                idx === 0
                                  ? 'Entry stage (100%)'
                                  : `Stage-to-stage: ${passPct.toFixed(1)}% passed, ${dropPct.toFixed(1)}% dropped`
                              }
                            >
                              {idx === 0 ? '100% entry' : `${passPct.toFixed(0)}% pass · -${dropPct.toFixed(0)}%`}
                            </div>
                          </div>
                        </div>
                      );
                    })}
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
                    <h3 className="ci-card-title">Step-by-Step Drop-Off</h3>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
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
                        {rep.funnel_dropoff.steps.map((s) => {
                          const fm = frictionMeta(s.friction_label);
                          const ig = infoGainMeta(s.info_gain_bits);
                          return (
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
                              <td
                                className="ci-num"
                                title={ig ? `Shannon information gain: ${ig.bitsText}` : 'No mature holdout signal yet'}
                              >
                                {ig ? (
                                  <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
                                    <span className={`ci-pill ${ig.cls}`}>{ig.label}</span>
                                    <span className="ci-muted mono" style={{ fontSize: 10.5 }}>{ig.bitsText}</span>
                                  </div>
                                ) : (
                                  <span className="ci-muted mono">—</span>
                                )}
                              </td>
                              <td>
                                <span className={`ci-friction-pill ci-friction-${fm.slug}`}>{fm.label}</span>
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
                    <select className="ci-select" value={adSort} onChange={(e) => setAdSort(e.target.value as keyof AdAttributionRow)} aria-label="Sort ads">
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
                          <th className="ci-num" title="Share of visitors who started the quiz (landing pass rate)">Start %</th>
                          <th className="ci-num" title="Share of visitors who finished all 7 quiz questions">Quiz %</th>
                          <th className="ci-num">Offers</th>
                          <th className="ci-num">Orders</th>
                          <th className="ci-num">Net Rev</th>
                          <th className="ci-num" title="Break-even Max CPA per visitor (net revenue per visit)">Max CPA</th>
                          <th className="ci-num">Intent Index</th>
                          <th>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedAds.length === 0 ? (
                          <tr><td colSpan={10} className="ci-empty-state">No attributed ad links recorded yet.</td></tr>
                        ) : (
                          sortedAds.map((a) => {
                            const actionMeta = CHANNEL_ACTION_META[adChannelAction(a)];
                            const hasStart = typeof a.quiz_started === 'number' && Number.isFinite(a.quiz_started);
                            const startRate = a.visits > 0 && hasStart ? (a.quiz_started ?? 0) / a.visits : null;
                            const quizRate = a.visits > 0 ? a.quiz_completed / a.visits : 0;
                            return (
                              <tr key={`${a.source}-${a.campaign}-${a.ad_id}`}>
                                <td>
                                  <span style={{ fontWeight: 600 }}>{a.source}</span>
                                  <span className="ci-muted mono" style={{ fontSize: 11.5 }}> · {a.campaign} · {a.ad_id}</span>
                                </td>
                                <td className="ci-num">{fmtInt(a.visits)}</td>
                                <td
                                  className="ci-num ci-muted"
                                  title={
                                    hasStart
                                      ? `${fmtInt(a.quiz_started ?? 0)} of ${fmtInt(a.visits)} started quiz`
                                      : 'Quiz start count pending'
                                  }
                                >
                                  {startRate != null ? fmtPct(startRate) : '—'}
                                </td>
                                <td className="ci-num" title={`${fmtInt(a.quiz_completed)} of ${fmtInt(a.visits)} completed quiz`}>
                                  {a.visits > 0 ? fmtPct(quizRate) : '—'}
                                </td>
                                <td className="ci-num">{fmtInt(a.offers)}</td>
                                <td className="ci-num" style={{ fontWeight: 600 }}>{fmtInt(a.orders)}</td>
                                <td className="ci-num">{fmtUsd(a.net_revenue_cents)}</td>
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

          case 'method': {
            const cal = rep.model_calibration;
            const gate = rep.telemetry?.refit_gate;
            const armSrm = rep.srm.arm_split;
            const armTotalN = srmTotalN(armSrm);
            const armAlert = srmIsAlert(armSrm);
            const priceSrm = rep.srm.random_price_split;
            const priceTotalN = srmTotalN(priceSrm);
            const priceAlert = srmIsAlert(priceSrm);
            return (
              <>
                <section className="ci-kpi-grid">
                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Fair Split Check (30/70)</span>
                    <div className="ci-kpi-row">
                      <span className={`ci-kpi-val ${armTotalN < 20 ? '' : armAlert ? 'bad' : 'good'}`}>
                        {armTotalN < 20 ? `n=${armTotalN}` : `p=${fmtP(armSrm.p_value)}`}
                      </span>
                      <span className={`ci-pill ${armTotalN < 20 ? 'ci-pill-neutral' : armAlert ? 'ci-pill-red' : 'ci-pill-green'}`}>
                        {armTotalN < 20 ? 'Warming' : armAlert ? 'ALERT' : 'Healthy'}
                      </span>
                    </div>
                    <span className="ci-kpi-sub mono">
                      SRM · χ²={armSrm.chi_square.toFixed(2)} · obs [{armSrm.observed.join(' / ')}]
                    </span>
                  </article>

                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Fair Split Check ($3/$6/$10)</span>
                    <div className="ci-kpi-row">
                      <span className={`ci-kpi-val ${priceTotalN < 20 ? '' : priceAlert ? 'bad' : 'good'}`}>
                        {priceTotalN < 20 ? `n=${priceTotalN}` : `p=${fmtP(priceSrm.p_value)}`}
                      </span>
                      <span className={`ci-pill ${priceTotalN < 20 ? 'ci-pill-neutral' : priceAlert ? 'ci-pill-red' : 'ci-pill-green'}`}>
                        {priceTotalN < 20 ? 'Warming' : priceAlert ? 'ALERT' : 'Healthy'}
                      </span>
                    </div>
                    <span className="ci-kpi-sub mono">
                      SRM · χ²={priceSrm.chi_square.toFixed(2)} · obs [{priceSrm.observed.join(' / ')}]
                    </span>
                  </article>

                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Buyer Score Accuracy</span>
                    <div className="ci-kpi-row">
                      <span className="ci-kpi-val">
                        {cal && cal.method.startsWith('l2_logistic_cv') ? cal.roc_auc.toFixed(3) : 'Prior'}
                      </span>
                      <span className="ci-pill ci-pill-blue mono">
                        {cal && cal.method.startsWith('l2_logistic_cv') ? 'ROC-AUC · 5-fold' : `n=${cal?.sample_n ?? 0}`}
                      </span>
                    </div>
                    <span className="ci-kpi-sub mono">
                      {cal && cal.method.startsWith('l2_logistic_cv')
                        ? `Brier ${cal.brier_score.toFixed(3)} · ECE ${cal.ece.toFixed(3)}`
                        : 'Trains automatically at ≥30 mature holdout'}
                    </span>
                  </article>

                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Auto-Safety Gate</span>
                    <div className="ci-kpi-row">
                      <span className={`ci-kpi-val ${gate?.srm_blocked ? 'bad' : 'good'}`}>
                        {gate?.srm_blocked ? 'Frozen' : 'Armed'}
                      </span>
                      <span className="ci-pill ci-pill-neutral mono">{rep.telemetry?.policy_version ?? 'v1-prior'}</span>
                    </div>
                    <span className="ci-kpi-sub mono">
                      {gate?.srm_reason ?? 'Blocks pricing updates if SRM p < 0.01'}
                    </span>
                  </article>
                </section>

                <section className="ci-plan-grid">
                  <article className="ci-card ci-plan-card">
                    <h3 className="ci-card-title">1. Discount Assignment</h3>
                    <ul>
                      <li><strong>30% Random Holdout:</strong> Uniform $3/$6/$10 off $25 (propensity 1/3); price-adjusted intent.</li>
                      <li><strong>70% Smart Pricing:</strong> Profit-optimal ($25 − $11 − credit), 10% exploration, SRM-gated.</li>
                      <li><strong>Direct Exclusion:</strong> Q3/Q5/Q6/Q7 only; clinical Q1/Q2/Q4 excluded across 16,384 paths.</li>
                      <li><strong>First-Claim Lock:</strong> One immutable code per normalized email across retakes.</li>
                    </ul>
                  </article>

                  <article className="ci-card ci-plan-card">
                    <h3 className="ci-card-title">2. Data Logged</h3>
                    <ul>
                      <li>First-touch UTM (<code className="mono">utm_source</code>, <code className="mono">utm_campaign</code>, <code className="mono">ad_id</code>) through Stripe Test checkout.</li>
                      <li>Branch-isolated exposures &amp; tap latencies across 7 steps, 4 Q2 branches.</li>
                      <li>Zero-PII briefs, arm, policy version, propensity, email status, single-use orders.</li>
                      <li>Hard <code className="mono">is_synthetic</code> separation between seeded simulation and live traffic.</li>
                    </ul>
                  </article>

                  <article className="ci-card ci-plan-card">
                    <h3 className="ci-card-title">3. Valid After 30 Days</h3>
                    <ul>
                      <li>Price-adjusted buying signals across 40 answers (holdout + BH-FDR).</li>
                      <li>Elasticity across $22/$19/$15 and what-if policy value (IPW / DR, SNIPS).</li>
                      <li>Smart pricing vs random net profit lift, verified by Fair Split Check (SRM).</li>
                      <li>Question drop-off bottlenecks, break-even Max CPA, and ad-channel verdicts.</li>
                    </ul>
                  </article>

                  <article className="ci-card ci-plan-card">
                    <h3 className="ci-card-title">4. Out of Scope (Month 1)</h3>
                    <ul>
                      <li><strong>Predictive ≠ Causal Copy:</strong> Quiz copy lift requires randomized A/B tests.</li>
                      <li><strong>No $0 / No-Quiz Cell:</strong> Measures relative $3/$6/$10 discount lift only.</li>
                      <li><strong>Sparse Slices:</strong> Multi-way ad × branch × price needs Month 2 volume.</li>
                    </ul>
                  </article>
                </section>
              </>
            );
          }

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
            <span className="ci-brand-mark"><OrientMark size={13} /></span>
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
              {srmStatus.state === 'pending'
                ? 'Fair Split Check · n<20'
                : `Fair Split Check · ${srmStatus.state === 'pass' ? 'OK' : 'ALERT'}`}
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
              <div className="ci-popover" role="dialog" aria-label="Fair Split Check (SRM)">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <strong style={{ fontSize: 12.5 }}>Fair Split Check</strong>
                    <span className="ci-pill ci-pill-neutral mono">SRM</span>
                  </div>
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
                        SRM · χ²={s.chi_square.toFixed(2)} · obs [{s.observed.join(' / ')}]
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
