import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  assertNever,
  type AdAttributionRow,
  type QuizSchemaResponse,
  type Scope,
  type TeamReport,
  type TeamTab,
  type VisitorListMatch,
  type VisitorXRay,
} from '../api/types';
import { ConfidenceWhisker } from '../components/ConfidenceWhisker';
import { LiveAdLinkCard } from '../components/LiveAdLinkCard';
import { PolicyEvolutionChart } from '../components/PolicyEvolutionChart';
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
  return `${sign}$${(Math.abs(n) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtP = (p: number) => (p < 0.001 ? '<0.001' : p.toFixed(3));
const fmtTime = (ms: number | null | undefined) =>
  ms ? new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '—';
const fmtLatency = (ms: number | null | undefined) =>
  ms == null || ms <= 0 ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;

const NAV_GROUPS: Array<{ label: string; items: Array<{ id: TeamTab; title: string }> }> = [
  {
    label: 'Analytics',
    items: [
      { id: 'overview', title: 'Intent Signals' },
      { id: 'pricing', title: 'Discounts & Bandit' },
      { id: 'funnel', title: 'Funnel Drop-Off' },
      { id: 'attribution', title: 'Ad Attribution' },
    ],
  },
  {
    label: 'Operations',
    items: [
      { id: 'leads', title: "Today's Hot Leads" },
      { id: 'xray', title: 'Visitor X-Ray' },
    ],
  },
  {
    label: 'Method',
    items: [{ id: 'plan', title: 'Learning Plan' }],
  },
];

const TAB_TITLES: Record<TeamTab, string> = {
  overview: 'Intent Signals',
  pricing: 'Discounts & Bandit',
  funnel: 'Funnel Drop-Off',
  attribution: 'Ad Attribution',
  leads: "Today's Hot Leads",
  xray: 'Visitor X-Ray',
  plan: 'Learning Plan',
};

function formatEventDetail(detail: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(detail)) {
    if (k === 'synthetic' || v === null || v === undefined || v === '') continue;
    parts.push(`${k}: ${String(v)}`);
  }
  return parts.length > 0 ? parts.slice(0, 4).join(' · ') : '—';
}

export function TeamPage() {
  const [searchParams] = useSearchParams();
  const emailParam = (searchParams.get('email') || '').trim();

  const [scope, setScope] = useState<Scope>(() => (emailParam ? 'real' : 'synthetic'));
  const [tab, setTab] = useState<TeamTab>(() => (emailParam ? 'xray' : 'overview'));
  const [teamKey, setTeamKey] = useState<string>(() => sessionStorage.getItem('orient_team_key') || '');
  const [keyDraft, setKeyDraft] = useState('');
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [schema, setSchema] = useState<QuizSchemaResponse | null>(null);
  const [toast, setToast] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [srmOpen, setSrmOpen] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  // Overview filters
  const [qFilter, setQFilter] = useState('all');
  const [onlyMisleading, setOnlyMisleading] = useState(false);
  const [intentSort, setIntentSort] = useState<'lift' | 'deconf' | 'n'>('lift');

  // Attribution sort
  const [adSort, setAdSort] = useState<keyof AdAttributionRow>('net_rev_per_visitor_cents');

  // Hot leads reminder state
  const [sendingEmail, setSendingEmail] = useState<string | null>(null);
  const [sentOverrides, setSentOverrides] = useState<Record<string, string>>({});

  // X-Ray state
  const [searchQ, setSearchQ] = useState(emailParam);
  const [visitors, setVisitors] = useState<VisitorListMatch[]>([]);
  const [visitorsTotal, setVisitorsTotal] = useState(0);
  const [selectedEmail, setSelectedEmail] = useState<string | null>(emailParam || null);
  const [xray, setXray] = useState<VisitorXRay | null>(null);
  const [xrayLoading, setXrayLoading] = useState(false);

  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }, [tab]);

  const headers = useCallback(
    (extra?: Record<string, string>): Record<string, string> => {
      const h: Record<string, string> = { ...(extra ?? {}) };
      if (teamKey.trim()) h['Authorization'] = `Bearer ${teamKey.trim()}`;
      return h;
    },
    [teamKey]
  );

  useEffect(() => {
    fetch('/api/quiz/schema')
      .then((r) => (r.ok ? (r.json() as Promise<QuizSchemaResponse>) : null))
      .then((d) => { if (d) setSchema(d); })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!srmOpen) return;
    const onClick = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) setSrmOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [srmOpen]);

  const loadReport = useCallback(
    async (targetScope: Scope) => {
      setState((prev) => (prev.kind === 'ready' ? prev : { kind: 'loading' }));
      try {
        const res = await fetch(`/api/team/report?scope=${targetScope}`, {
          cache: 'no-store',
          headers: headers(),
        });
        if (res.status === 401) {
          setState({ kind: 'auth' });
          return;
        }
        if (!res.ok) {
          const msg = await res.text();
          setState({ kind: 'error', message: msg || `HTTP ${res.status}` });
          return;
        }
        const report = (await res.json()) as TeamReport;
        setState({ kind: 'ready', report });
      } catch (err) {
        setState({ kind: 'error', message: err instanceof Error ? err.message : 'Unable to load report.' });
      }
    },
    [headers]
  );

  useEffect(() => {
    void loadReport(scope);
  }, [scope, loadReport]);

  const loadVisitors = useCallback(
    async (targetScope: Scope, q: string) => {
      try {
        const res = await fetch(
          `/api/team/visitors?scope=${targetScope}&q=${encodeURIComponent(q.trim())}`,
          { cache: 'no-store', headers: headers() }
        );
        if (res.status === 401) {
          setState({ kind: 'auth' });
          return;
        }
        if (!res.ok) return;
        const data = (await res.json()) as { total: number; matches: VisitorListMatch[] };
        setVisitors(data.matches);
        setVisitorsTotal(data.total);
        if (data.matches.length > 0) {
          setSelectedEmail((prev) =>
            prev && data.matches.some((m) => m.email === prev) ? prev : (data.matches[0]?.email ?? null)
          );
        } else {
          setSelectedEmail(null);
          setXray(null);
        }
      } catch {
        // handled via empty list
      }
    },
    [headers]
  );

  useEffect(() => {
    if (tab !== 'xray' || state.kind === 'auth') return;
    const t = window.setTimeout(() => void loadVisitors(scope, searchQ), 160);
    return () => window.clearTimeout(t);
  }, [tab, scope, searchQ, loadVisitors, state.kind]);

  useEffect(() => {
    if (tab !== 'xray' || !selectedEmail || state.kind === 'auth') return;
    let cancelled = false;
    setXrayLoading(true);
    fetch(`/api/team/visitor/${encodeURIComponent(selectedEmail)}?scope=${scope}`, {
      cache: 'no-store',
      headers: headers(),
    })
      .then((r) => (r.ok ? (r.json() as Promise<VisitorXRay>) : null))
      .then((data) => {
        if (!cancelled) setXray(data);
      })
      .catch(() => {
        if (!cancelled) setXray(null);
      })
      .finally(() => {
        if (!cancelled) setXrayLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, scope, selectedEmail, headers, state.kind]);

  const handleSimulateStep = async () => {
    setBusyAction(true);
    setToast(null);
    try {
      const res = await fetch('/api/team/simulate-step', { method: 'POST', headers: headers() });
      if (res.status === 401) {
        setState({ kind: 'auth' });
        return;
      }
      if (!res.ok) throw new Error(await res.text());
      const report = (await res.json()) as TeamReport;
      setState({ kind: 'ready', report });
      setToast({ tone: 'ok', text: `Simulated +500 visitors (${fmtInt(report.kpis.total_visits)} total). Bandit refit complete.` });
    } catch (err) {
      setToast({ tone: 'error', text: err instanceof Error ? err.message : 'Simulation step failed.' });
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
        setState({ kind: 'auth' });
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
        setState({ kind: 'auth' });
        return;
      }
      const data = (await res.json()) as { sent?: number; preview?: number; failed?: number; skipped_already_queued?: number; error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const status =
        (data.sent ?? 0) > 0
          ? 'sent'
          : (data.preview ?? 0) > 0
            ? 'preview'
            : (data.skipped_already_queued ?? 0) > 0
              ? 'sent'
              : 'failed';
      setSentOverrides((prev) => ({ ...prev, [email]: status }));
      setToast({
        tone: status === 'failed' ? 'error' : 'ok',
        text:
          status === 'sent'
            ? `Reminder sent to ${email}.`
            : status === 'preview'
              ? `Reminder preview generated for ${email} (preview mode).`
              : `Reminder delivery failed for ${email}.`,
      });
    } catch (err) {
      setToast({ tone: 'error', text: err instanceof Error ? err.message : 'Reminder request failed.' });
    } finally {
      setSendingEmail(null);
    }
  };

  const handleExportCsv = async () => {
    const dataset = tab === 'xray' ? 'visitors' : 'intent';
    try {
      const res = await fetch(`/api/team/export?scope=${scope}&dataset=${dataset}&format=csv`, {
        headers: headers(),
      });
      if (!res.ok) return;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `orient-${scope}-${dataset}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  };

  const report = state.kind === 'ready' ? state.report : null;

  const questionGroups = useMemo(() => {
    if (!report) return [];
    const seen = new Map<string, string>();
    for (const row of report.intent_leaderboard) {
      const k = `${row.question_key}:${row.branch_key}`;
      if (!seen.has(k)) {
        const prefix = row.step_index === 1 ? `Q2 (${row.branch_key})` : `Q${row.step_index + 1}`;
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
      const av = a[adSort];
      const bv = b[adSort];
      if (typeof av === 'string' && typeof bv === 'string') return av.localeCompare(bv);
      return Number(bv) - Number(av);
    });
  }, [report, adSort]);

  const srmStatus = useMemo(() => {
    if (!report) return { state: 'pending' as const, minP: 1 };
    const { arm_split, random_price_split } = report.srm;
    if (arm_split.total_n < 20) return { state: 'pending' as const, minP: 1 };
    const minP = Math.min(arm_split.p_value, random_price_split.p_value);
    const alert = arm_split.is_alert || random_price_split.is_alert;
    return { state: alert ? ('fail' as const) : ('pass' as const), minP };
  }, [report]);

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

  if (state.kind === 'auth') {
    return (
      <div className="ci-auth-shell">
        <div className="ci-auth-card">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <span className="ci-brand-link">
              <span className="ci-brand-mark">O</span> Orient Insights
            </span>
            <Link to="/" className="ci-rail-back">← Storefront</Link>
          </div>
          <div>
            <h1 className="ci-page-title" style={{ fontSize: 18 }}>Team Access Required</h1>
            <p className="ci-panel-sub" style={{ marginTop: 4 }}>
              Enter your workspace <code className="mono">TEAM_KEY</code> to unlock funnel analytics and Visitor X-Ray.
            </p>
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const clean = keyDraft.trim();
              if (!clean) return;
              try { sessionStorage.setItem('orient_team_key', clean); } catch { /* ignore */ }
              setTeamKey(clean);
              setKeyDraft('');
              setState({ kind: 'loading' });
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 10 }}
          >
            <input
              type="password"
              className="ci-input"
              placeholder="Paste TEAM_KEY"
              autoComplete="off"
              value={keyDraft}
              onChange={(e) => setKeyDraft(e.target.value)}
              style={{ height: 36 }}
              required
            />
            <button type="submit" className="ci-btn-ink" style={{ height: 36 }}>
              Unlock Insights →
            </button>
          </form>
        </div>
      </div>
    );
  }

  const renderMainContent = () => {
    switch (state.kind) {
      case 'loading':
        return <div className="ci-panel ci-empty-chart">Loading Orient Insights…</div>;
      case 'error':
        return (
          <div className="ci-toast" data-tone="error">
            <span>Failed to load report: {state.message}</span>
            <button type="button" className="ci-btn-silver" onClick={() => void loadReport(scope)}>Retry</button>
          </div>
        );
      case 'ready': {
        const rep = state.report;
        switch (tab) {
          case 'overview': {
            const fdrSig = rep.intent_leaderboard.filter((r) => r.fdr_significant).length;
            const misleadingCount = rep.intent_leaderboard.filter((r) => r.naive_misleading).length;
            return (
              <>
                <section className="ci-kpi-grid">
                  <article className="ci-kpi">
                    <span className="ci-kpi-label">{scope === 'real' ? 'Orders · Live' : 'Orders · 30d Sim'}</span>
                    <span className="ci-kpi-val">{fmtInt(rep.kpis.total_orders)}</span>
                    <span className="ci-kpi-sub">
                      {fmtUsd(rep.kpis.total_net_revenue_cents)} net rev · {fmtInt(rep.kpis.total_offers)} offers claimed
                    </span>
                  </article>
                  <article className="ci-kpi">
                    <span className="ci-kpi-label">
                      {rep.kpis.mature_offers > 0 ? '7-Day Conversion' : 'Overall Conversion'}
                    </span>
                    <span className="ci-kpi-val">
                      {fmtPct(rep.kpis.mature_offers > 0 ? rep.kpis.conv_rate_7d : rep.kpis.overall_conv_rate)}
                    </span>
                    <span className="ci-kpi-sub">
                      {fmtInt(rep.kpis.mature_offers)} mature (≥7d) · {fmtInt(rep.kpis.immature_offers)} recent (&lt;7d)
                    </span>
                  </article>
                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Net Contribution / Offer</span>
                    <span className="ci-kpi-val">{fmtUsd(rep.kpis.net_contribution_per_claimant_cents)}</span>
                    <span className="ci-kpi-sub">
                      $25 list − $11 COGS − {fmtUsd(rep.kpis.avg_discount_cents)} avg credit
                    </span>
                  </article>
                  <article className="ci-kpi">
                    <span className="ci-kpi-label">Bandit Lift vs Random</span>
                    <span
                      className={`ci-kpi-val ${
                        rep.kpis.bandit_lift_cents > 1 ? 'good' : rep.kpis.bandit_lift_cents < -1 ? 'bad' : ''
                      }`}
                    >
                      {rep.kpis.mature_offers > 0 ? fmtUsd(rep.kpis.bandit_lift_cents, true) : 'Collecting'}
                    </span>
                    <span className="ci-kpi-sub">70% Thompson Sampling vs 30% holdout</span>
                  </article>
                </section>

                <section className="ci-panel">
                  <div className="ci-panel-head">
                    <div>
                      <h2 className="ci-panel-title">De-Confounded Intent Signals</h2>
                      <p className="ci-panel-sub">
                        Price-stratified conversion on the 30% uniform random holdout · {fdrSig} BH-FDR significant · {misleadingCount} naive-confounded
                      </p>
                    </div>
                    <div className="ci-controls">
                      <select className="ci-select" value={qFilter} onChange={(e) => setQFilter(e.target.value)} aria-label="Filter question">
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
                        onClick={() => setOnlyMisleading((v) => !v)}
                      >
                        Misleading Only ({misleadingCount})
                      </button>
                    </div>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Answer</th>
                          <th className="ci-num">Naive</th>
                          <th className="ci-num">De-Confounded</th>
                          <th>Lift (95% CI)</th>
                          <th className="ci-num">Holdout n</th>
                          <th>Signal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredIntent.map((row) => (
                          <tr key={`${row.question_key}-${row.branch_key}-${row.answer_index}`}>
                            <td>
                              <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{row.short_tag}</div>
                              <div className="ci-muted" style={{ fontSize: 11 }}>
                                {row.step_index === 1 ? `Q2 · ${row.branch_key}` : `Q${row.step_index + 1}`} · {row.answer_label}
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
                                  <span className="ci-pill ci-pill-green" title={`BH-FDR q = ${fmtP(row.fdr_q_value)}`}>
                                    FDR q={fmtP(row.fdr_q_value)}
                                  </span>
                                ) : (
                                  <span className="ci-pill ci-pill-neutral">n.s.</span>
                                )}
                                {row.naive_misleading && (
                                  <span className="ci-pill ci-pill-amber" title={row.misleading_reason ?? 'Confounded by bandit'}>
                                    Misleading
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
            return (
              <>
                <section className="ci-grid-2">
                  {[
                    { title: '70% Thompson Sampling Bandit', m: bandit, tone: 'blue' as const },
                    { title: '30% Uniform Random Holdout', m: random_holdout, tone: 'neutral' as const },
                  ].map(({ title, m, tone }) => (
                    <article key={title} className="ci-panel" style={{ padding: 16 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                        <span className="ci-panel-title">{title}</span>
                        <span className={`ci-pill ci-pill-${tone === 'blue' ? 'blue' : 'neutral'}`}>
                          {fmtInt(m.mature_offers)} mature
                        </span>
                      </div>
                      <div className="ci-grid-2" style={{ gap: 8 }}>
                        <div>
                          <div className="ci-kv-label">Net Contribution / Offer</div>
                          <div className="ci-kpi-val" style={{ fontSize: 22 }}>
                            {fmtUsd(m.net_contribution_per_claimant_cents)}
                          </div>
                        </div>
                        <div>
                          <div className="ci-kv-label">7d Conv · Avg Credit</div>
                          <div className="ci-kv-val mono" style={{ fontSize: 15, marginTop: 4 }}>
                            {fmtPct(m.conv_rate_7d)} · {fmtUsd(m.avg_discount_cents)}
                          </div>
                        </div>
                      </div>
                      <div style={{ marginTop: 12 }}>
                        <div className="ci-split-bar" title="Discount mix: $3 / $6 / $10">
                          <div style={{ width: `${m.discount_share_300 * 100}%`, background: '#93c5fd' }} />
                          <div style={{ width: `${m.discount_share_600 * 100}%`, background: '#6ee7b7' }} />
                          <div style={{ width: `${m.discount_share_1000 * 100}%`, background: '#fca5a5' }} />
                        </div>
                        <div className="ci-muted mono" style={{ fontSize: 11, marginTop: 4 }}>
                          $3: {fmtPct(m.discount_share_300, 0)} · $6: {fmtPct(m.discount_share_600, 0)} · $10: {fmtPct(m.discount_share_1000, 0)}
                        </div>
                      </div>
                    </article>
                  ))}
                </section>

                <section className="ci-panel">
                  <div className="ci-panel-head">
                    <div>
                      <h2 className="ci-panel-title">Policy Evolution</h2>
                      <p className="ci-panel-sub">Learned discount mix and net contribution vs uniform random over time.</p>
                    </div>
                    <div className="ci-controls">
                      {scope === 'synthetic' ? (
                        <button type="button" className="ci-btn-ink" disabled={busyAction} onClick={() => void handleSimulateStep()}>
                          {busyAction ? 'Simulating…' : '+ Simulate 500 Visitors'}
                        </button>
                      ) : (
                        <button type="button" className="ci-btn-ink" disabled={busyAction} onClick={() => void handleManualRefit()}>
                          {busyAction ? 'Refitting…' : 'Refit Live Policy'}
                        </button>
                      )}
                    </div>
                  </div>
                  <PolicyEvolutionChart points={policy_history} />
                </section>

                <section className="ci-grid-2">
                  <article className="ci-panel">
                    <div className="ci-panel-head">
                      <div>
                        <h3 className="ci-panel-title">Price Elasticity (Random Holdout)</h3>
                        <p className="ci-panel-sub">Unbiased conversion and margin per claimant by test price.</p>
                      </div>
                    </div>
                    <div className="ci-table-wrap">
                      <table className="ci-table">
                        <thead>
                          <tr>
                            <th>Price</th>
                            <th className="ci-num">Margin</th>
                            <th className="ci-num">7d Conv</th>
                            <th className="ci-num">Net / Offer</th>
                          </tr>
                        </thead>
                        <tbody>
                          {price_tiers.map((t) => (
                            <tr key={t.discount_cents}>
                              <td className="mono" style={{ fontWeight: 600 }}>
                                {fmtUsd(t.final_price_cents)} <span className="ci-muted">(-{fmtUsd(t.discount_cents)})</span>
                              </td>
                              <td className="ci-num">{fmtUsd(t.margin_per_order_cents)}</td>
                              <td className="ci-num">
                                {fmtPct(t.deconfounded_conv_rate)}{' '}
                                <span className="ci-muted">({fmtInt(t.random_mature_offers)})</span>
                              </td>
                              <td className="ci-num" style={{ fontWeight: 600 }}>{fmtUsd(t.expected_net_contribution_cents)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </article>

                  <article className="ci-panel">
                    <div className="ci-panel-head">
                      <div>
                        <h3 className="ci-panel-title">Counterfactual Policy Value (DR / SNIPS)</h3>
                        <p className="ci-panel-sub">Estimated net contribution per claimant across static vs bandit policies.</p>
                      </div>
                    </div>
                    <div className="ci-table-wrap">
                      <table className="ci-table">
                        <thead>
                          <tr>
                            <th>Policy</th>
                            <th className="ci-num">DR Est.</th>
                            <th className="ci-num">vs Best Static</th>
                          </tr>
                        </thead>
                        <tbody>
                          {off_policy_eval.policies.map((p) => (
                            <tr key={p.policy_key}>
                              <td style={{ fontWeight: p.policy_key === 'current_bandit' ? 600 : 400 }}>{p.label}</td>
                              <td className="ci-num">
                                {fmtUsd(p.dr_ev_cents)}{' '}
                                <span className="ci-muted">[{fmtUsd(p.dr_ci_low_cents)}, {fmtUsd(p.dr_ci_high_cents)}]</span>
                              </td>
                              <td className={`ci-num ${p.lift_vs_best_static_cents > 0.5 ? 'ci-good' : ''}`}>
                                {fmtUsd(p.lift_vs_best_static_cents, true)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <details className="ci-disclosure">
                      <summary>Estimator details (IPS · SNIPS · Kish ESS)</summary>
                      <div className="ci-table-wrap" style={{ marginTop: 8 }}>
                        <table className="ci-table">
                          <thead>
                            <tr><th>Policy</th><th className="ci-num">IPS</th><th className="ci-num">SNIPS</th><th className="ci-num">ESS</th></tr>
                          </thead>
                          <tbody>
                            {off_policy_eval.policies.map((p) => (
                              <tr key={p.policy_key}>
                                <td>{p.label}</td>
                                <td className="ci-num">{fmtUsd(p.ips_ev_cents)}</td>
                                <td className="ci-num">{fmtUsd(p.snips_ev_cents)}</td>
                                <td className="ci-num">{Math.round(p.effective_sample_size)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  </article>
                </section>

                <section className="ci-panel">
                  <div className="ci-panel-head">
                    <div>
                      <h3 className="ci-panel-title">Commercial Segment Elasticity &amp; Learned Allocation</h3>
                      <p className="ci-panel-sub">Only commercial context (Q3, Q5, Q6, Q7) informs pricing — clinical symptoms never raise price.</p>
                    </div>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Segment</th>
                          <th className="ci-num">$22 ($3 off)</th>
                          <th className="ci-num">$19 ($6 off)</th>
                          <th className="ci-num">$15 ($10 off)</th>
                          <th>Learned Mix</th>
                          <th>Optimal</th>
                        </tr>
                      </thead>
                      <tbody>
                        {elasticity_segments.map((seg) => (
                          <tr key={seg.segment}>
                            <td>
                              <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>{seg.segment_label}</div>
                              <div className="ci-muted" style={{ fontSize: 11 }}>{seg.archetype}</div>
                            </td>
                            <td className="ci-num">{fmtPct(seg.conv_300)}</td>
                            <td className="ci-num">{fmtPct(seg.conv_600)}</td>
                            <td className="ci-num">{fmtPct(seg.conv_1000)}</td>
                            <td>
                              <div className="ci-split-bar" title={`$3 ${fmtPct(seg.bandit_share_300, 0)} / $6 ${fmtPct(seg.bandit_share_600, 0)} / $10 ${fmtPct(seg.bandit_share_1000, 0)}`}>
                                <div style={{ width: `${seg.bandit_share_300 * 100}%`, background: '#93c5fd' }} />
                                <div style={{ width: `${seg.bandit_share_600 * 100}%`, background: '#6ee7b7' }} />
                                <div style={{ width: `${seg.bandit_share_1000 * 100}%`, background: '#fca5a5' }} />
                              </div>
                            </td>
                            <td>
                              {seg.recommended_discount_cents > 0 ? (
                                <span className="ci-pill ci-pill-blue">-${seg.recommended_discount_cents / 100}</span>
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
              </>
            );
          }

          case 'funnel':
            return (
              <>
                <section className="ci-panel">
                  <div className="ci-panel-head">
                    <div>
                      <h2 className="ci-panel-title">End-to-End Funnel Conversion</h2>
                      <p className="ci-panel-sub">Visit to test kit purchase progression.</p>
                    </div>
                  </div>
                  <div className="ci-funnel-bars">
                    {rep.funnel_dropoff.stages.map((st) => (
                      <div key={st.stage_key} className="ci-funnel-row">
                        <span style={{ fontWeight: 500 }}>{st.label}</span>
                        <div className="ci-bar-track" style={{ height: 10 }}>
                          <div className="ci-bar-fill blue" style={{ width: `${Math.min(100, Math.max(1, st.pct_of_visits))}%` }} />
                        </div>
                        <span className="ci-num">
                          <strong>{fmtInt(st.count)}</strong>{' '}
                          <span className="ci-muted">({st.pct_of_visits.toFixed(1)}%)</span>
                        </span>
                      </div>
                    ))}
                  </div>
                </section>

                <section className="ci-panel">
                  <div className="ci-panel-head">
                    <div>
                      <h3 className="ci-panel-title">Question &amp; Adaptive Branch Drop-Off</h3>
                      <p className="ci-panel-sub">Isolated by Q2 branch so skipped branches never inflate drop-off.</p>
                    </div>
                  </div>
                  <div className="ci-table-wrap">
                    <table className="ci-table">
                      <thead>
                        <tr>
                          <th>Step</th>
                          <th className="ci-num">Shown → Answered</th>
                          <th>Drop-Off</th>
                          <th className="ci-num">Median Time</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rep.funnel_dropoff.steps.map((s) => (
                          <tr key={`${s.step_index}-${s.branch_key}`}>
                            <td>
                              <div style={{ fontWeight: 500, color: 'var(--color-ink)' }}>
                                {s.step_index === 1 ? `Q2 · ${s.branch_key}` : `Q${s.step_index + 1}`} — {s.title}
                              </div>
                              {(s.bypassed > 0 || s.pending > 0) && (
                                <div className="ci-muted" style={{ fontSize: 11 }}>
                                  {s.bypassed > 0 ? `${fmtInt(s.bypassed)} bypassed` : ''}
                                  {s.bypassed > 0 && s.pending > 0 ? ' · ' : ''}
                                  {s.pending > 0 ? `${fmtInt(s.pending)} active <30m` : ''}
                                </div>
                              )}
                            </td>
                            <td className="ci-num">
                              {fmtInt(s.shown)} → <strong>{fmtInt(s.answered)}</strong>
                            </td>
                            <td>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                                <div className="ci-bar-track" style={{ width: 90 }}>
                                  <div
                                    className={`ci-bar-fill ${s.dropoff_rate > 0.15 ? 'bad' : ''}`}
                                    style={{ width: `${Math.min(100, s.dropoff_rate * 100)}%` }}
                                  />
                                </div>
                                <span className={`mono ${s.dropoff_rate > 0.15 ? 'ci-bad' : ''}`}>
                                  {fmtPct(s.dropoff_rate)}
                                </span>
                              </div>
                            </td>
                            <td className="ci-num ci-muted">{fmtLatency(s.median_latency_ms)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </section>
              </>
            );

          case 'attribution':
            return (
              <>
                <section className="ci-panel">
                  <div className="ci-panel-head">
                    <div>
                      <h2 className="ci-panel-title">Ad Link Attribution</h2>
                      <p className="ci-panel-sub">First-touch UTM and ad ID carried through quiz to purchase.</p>
                    </div>
                    <select className="ci-select" value={adSort} onChange={(e) => setAdSort(e.target.value as keyof AdAttributionRow)}>
                      <option value="net_rev_per_visitor_cents">Sort: Rev / Visit</option>
                      <option value="orders">Sort: Orders</option>
                      <option value="intent_index">Sort: Intent Index</option>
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
                          <th className="ci-num">Rev / Visit</th>
                          <th className="ci-num">Intent Index</th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedAds.length === 0 ? (
                          <tr><td colSpan={7} className="ci-empty-chart">No attributed visits recorded yet.</td></tr>
                        ) : (
                          sortedAds.map((a) => (
                            <tr key={`${a.source}-${a.campaign}-${a.ad_id}`}>
                              <td>
                                <span style={{ fontWeight: 600 }}>{a.source || 'direct'}</span>
                                <span className="ci-muted"> · {a.campaign || 'none'} · {a.ad_id || 'none'}</span>
                              </td>
                              <td className="ci-num">{fmtInt(a.visits)}</td>
                              <td className="ci-num">{fmtInt(a.offers)}</td>
                              <td className="ci-num" style={{ fontWeight: 600 }}>{fmtInt(a.orders)}</td>
                              <td className="ci-num">{fmtUsd(a.net_revenue_cents)}</td>
                              <td className="ci-num" style={{ fontWeight: 600 }}>{fmtUsd(a.net_rev_per_visitor_cents)}</td>
                              <td className="ci-num">
                                <span className={`ci-pill ${a.intent_index >= 105 ? 'ci-pill-green' : a.intent_index < 90 ? 'ci-pill-amber' : 'ci-pill-neutral'}`}>
                                  {a.intent_index.toFixed(0)}
                                </span>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </section>
                <LiveAdLinkCard />
              </>
            );

          case 'leads': {
            const cal = rep.model_calibration;
            return (
              <section className="ci-panel">
                <div className="ci-panel-head">
                  <div>
                    <h2 className="ci-panel-title">Today&rsquo;s Hot Leads</h2>
                    <p className="ci-panel-sub">
                      Unpurchased, opted-in visitors from the last 24h ranked by L2-regularized logistic propensity.
                    </p>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    {cal && cal.method === 'l2_logistic_cv5' && (
                      <>
                        <span className="ci-pill ci-pill-green mono" title="5-fold out-of-sample ROC-AUC on mature holdout">
                          AUC {cal.roc_auc.toFixed(3)}
                        </span>
                        <span className="ci-pill ci-pill-neutral mono" title="5-fold out-of-sample Brier score & Expected Calibration Error">
                          Brier {cal.brier_score.toFixed(3)} · ECE {cal.ece.toFixed(3)}
                        </span>
                      </>
                    )}
                    {cal && cal.method !== 'l2_logistic_cv5' && (
                      <span className="ci-pill ci-pill-neutral mono">Prior (n={cal.sample_n})</span>
                    )}
                    <span className="ci-pill ci-pill-neutral">{fmtInt(rep.hot_leads.length)} leads</span>
                  </div>
                </div>
                <div className="ci-table-wrap">
                  <table className="ci-table">
                    <thead>
                      <tr>
                        <th>Visitor</th>
                        <th className="ci-num">Buy Prob</th>
                        <th className="ci-num">Est. Margin</th>
                        <th>Top Reasons</th>
                        <th>Offer</th>
                        <th>Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rep.hot_leads.length === 0 ? (
                        <tr><td colSpan={6} className="ci-empty-chart">No unpurchased leads in the last 24 hours.</td></tr>
                      ) : (
                        rep.hot_leads.map((lead) => {
                          const remState = sentOverrides[lead.email] ?? lead.reminder_status;
                          const canSend = scope === 'real' && lead.reminder_opt_in && remState !== 'sent' && remState !== 'preview' && remState !== 'unsubscribed';
                          return (
                            <tr key={lead.person_id}>
                              <td>
                                <button
                                  type="button"
                                  style={{ border: 0, background: 'none', padding: 0, fontWeight: 600, cursor: 'pointer', color: 'var(--color-ink)' }}
                                  onClick={() => {
                                    setSelectedEmail(lead.email);
                                    setSearchQ(lead.email);
                                    setTab('xray');
                                  }}
                                >
                                  {lead.email}
                                </button>
                                <div className="ci-muted" style={{ fontSize: 11 }}>
                                  {lead.source} · {lead.arm === 'random_holdout' ? 'holdout' : 'bandit'} · {fmtTime(lead.offered_at)}
                                </div>
                              </td>
                              <td className="ci-num" style={{ fontWeight: 600 }}>{fmtPct(lead.buy_probability)}</td>
                              <td className="ci-num">{fmtUsd(lead.expected_test_margin_cents)}</td>
                              <td>
                                <div className="ci-chips">
                                  {lead.reasons.slice(0, 3).map((r) => (
                                    <span key={r.label} className="ci-pill ci-pill-blue">
                                      +{r.delta_pp.toFixed(0)}pp {r.label}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td className="mono" style={{ fontSize: 11.5 }}>
                                {lead.offer_code} <span className="ci-muted">(-${lead.discount_cents / 100})</span>
                              </td>
                              <td>
                                {scope === 'synthetic' ? (
                                  <span className="ci-pill ci-pill-neutral">Simulated</span>
                                ) : canSend ? (
                                  <button
                                    type="button"
                                    className="ci-btn-silver ci-btn-xs"
                                    disabled={sendingEmail === lead.email}
                                    onClick={() => void handleSendReminder(lead.email)}
                                  >
                                    {sendingEmail === lead.email ? 'Sending…' : 'Send Reminder'}
                                  </button>
                                ) : (
                                  <span className="ci-pill ci-pill-neutral">{remState}</span>
                                )}
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </section>
            );
          }

          case 'xray':
            return (
              <section className="ci-xray-grid">
                <aside className="ci-panel">
                  <div className="ci-panel-head" style={{ padding: 10 }}>
                    <input
                      type="search"
                      className="ci-input"
                      style={{ width: '100%' }}
                      placeholder="Search email, code, or source…"
                      value={searchQ}
                      onChange={(e) => setSearchQ(e.target.value)}
                    />
                  </div>
                  <div className="ci-xray-list">
                    {visitors.length === 0 ? (
                      <div className="ci-empty-chart">No matching visitors ({fmtInt(visitorsTotal)} total).</div>
                    ) : (
                      visitors.map((v) => (
                        <button
                          key={v.person_id}
                          type="button"
                          className="ci-xray-item"
                          data-active={selectedEmail === v.email}
                          onClick={() => setSelectedEmail(v.email)}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, width: '100%' }}>
                            <strong style={{ fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis' }}>{v.email}</strong>
                            <span className={`ci-pill ${v.purchased ? 'ci-pill-green' : v.unsubscribed ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                              {v.purchased ? 'Paid' : v.unsubscribed ? 'Unsub' : `-$${v.discount_cents / 100}`}
                            </span>
                          </div>
                          <div className="ci-muted mono" style={{ fontSize: 11 }}>
                            {v.offer_code} · {v.source || 'direct'} · {fmtTime(v.offered_at)}
                          </div>
                        </button>
                      ))
                    )}
                  </div>
                </aside>

                <div className="ci-xray-detail">
                  {xrayLoading ? (
                    <div className="ci-panel ci-empty-chart">Loading visitor timeline…</div>
                  ) : !xray ? (
                    <div className="ci-panel ci-empty-chart">Select a visitor to inspect their complete journey.</div>
                  ) : (
                    <>
                      <article className="ci-panel">
                        <div className="ci-panel-head">
                          <div>
                            <h3 className="ci-panel-title">{xray.email}</h3>
                            <p className="ci-panel-sub mono">
                              visitor {xray.visitor_id || '—'} · person {xray.person_id} · first seen {fmtTime(xray.created_at)}
                            </p>
                          </div>
                          <div className="ci-chips">
                            <span className={`ci-pill ${xray.order ? 'ci-pill-green' : 'ci-pill-neutral'}`}>
                              {xray.order ? `Purchased ${fmtUsd(xray.order.net_cents)}` : 'Not Purchased'}
                            </span>
                            {xray.unsubscribed_at && <span className="ci-pill ci-pill-red">Unsubscribed</span>}
                          </div>
                        </div>
                        <div className="ci-kv-grid">
                          <div>
                            <div className="ci-kv-label">Attribution</div>
                            <div className="ci-kv-val mono">
                              {xray.attribution.utm_source || 'direct'} · {xray.attribution.utm_campaign || '—'} · {xray.attribution.ad_id || '—'}
                            </div>
                          </div>
                          <div>
                            <div className="ci-kv-label">Offer &amp; Bandit Assignment</div>
                            <div className="ci-kv-val mono">
                              {xray.offer
                                ? `${xray.offer.code} (-${fmtUsd(xray.offer.discount_cents)}) · ${xray.offer.arm} · p=${xray.offer.propensity_score.toFixed(2)}`
                                : '—'}
                            </div>
                          </div>
                          <div>
                            <div className="ci-kv-label">Stripe / Order Ref</div>
                            <div className="ci-kv-val mono">
                              {xray.order ? `${xray.order.payment_mode} · ${xray.order.payment_ref || xray.order.order_id}` : '—'}
                            </div>
                          </div>
                        </div>
                      </article>

                      {xray.ai_result && (
                        <article className="ci-panel" style={{ padding: 16 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6 }}>
                            <span className="ci-panel-title">Sleep Brief ({xray.ai_result.result_source})</span>
                            <span className="ci-muted mono" style={{ fontSize: 11 }}>{xray.ai_result.model_id}</span>
                          </div>
                          <div style={{ fontWeight: 600, marginBottom: 4 }}>{xray.ai_result.headline}</div>
                          <p className="ci-panel-sub" style={{ color: 'var(--color-app-text)' }}>{xray.ai_result.pattern_summary}</p>
                        </article>
                      )}

                      <article className="ci-panel">
                        <div className="ci-panel-head">
                          <h3 className="ci-panel-title">Quiz Answers</h3>
                          {xray.branch_key && <span className="ci-pill ci-pill-blue">Q2 branch: {xray.branch_key}</span>}
                        </div>
                        <div className="ci-table-wrap">
                          <table className="ci-table">
                            <thead>
                              <tr><th>Step</th><th>Answer</th><th className="ci-num">Latency</th></tr>
                            </thead>
                            <tbody>
                              {Object.entries(xray.answers)
                                .sort(([a], [b]) => Number(a) - Number(b))
                                .map(([stepStr, optIdx]) => {
                                  const step = Number(stepStr);
                                  const resolved = resolveAnswerLabel(step, optIdx, xray.branch_key);
                                  const exp = xray.exposures?.find((e) => e.step_index === step);
                                  return (
                                    <tr key={step}>
                                      <td style={{ fontWeight: 500 }}>Q{step + 1} · {resolved.title}</td>
                                      <td>{resolved.answer}</td>
                                      <td className="ci-num ci-muted">{fmtLatency(exp?.latency_ms)}</td>
                                    </tr>
                                  );
                                })}
                            </tbody>
                          </table>
                        </div>
                      </article>

                      <article className="ci-panel">
                        <div className="ci-panel-head">
                          <h3 className="ci-panel-title">Email Jobs &amp; Chronological Timeline ({xray.events.length})</h3>
                        </div>
                        {xray.email_jobs.length > 0 && (
                          <div className="ci-table-wrap" style={{ borderBottom: 'var(--section-edge)' }}>
                            <table className="ci-table">
                              <thead>
                                <tr><th>Job</th><th>Status</th><th>Sent</th><th>Opened / Clicked</th></tr>
                              </thead>
                              <tbody>
                                {xray.email_jobs.map((j) => (
                                  <tr key={j.id}>
                                    <td className="mono">{j.job_type}</td>
                                    <td>
                                      <span className={`ci-pill ${j.status === 'sent' ? 'ci-pill-green' : j.status === 'failed' ? 'ci-pill-red' : 'ci-pill-neutral'}`}>
                                        {j.status}
                                      </span>
                                      {j.last_error && <span className="ci-bad" style={{ marginLeft: 6, fontSize: 11 }}>{j.last_error}</span>}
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
                            <div key={ev.id} className="ci-event-row">
                              <span className="mono ci-muted">{fmtTime(ev.occurred_at)}</span>
                              <span className="mono" style={{ fontWeight: 600 }}>{ev.event_type}</span>
                              <span className="ci-muted">{formatEventDetail(ev.detail)}</span>
                            </div>
                          ))}
                        </div>
                      </article>
                    </>
                  )}
                </div>
              </section>
            );

          case 'plan':
            return (
              <section className="ci-plan-grid">
                <article className="ci-panel ci-plan-card">
                  <h2 className="ci-panel-title">1. How Discounts Are Assigned</h2>
                  <ul>
                    <li><strong>30% Uniform Random Holdout:</strong> Equal probability ($3, $6, or $10 off the $25 test; exact logged propensity 1/3). Keeps intent measurement unconfounded.</li>
                    <li><strong>70% Contextual Thompson Sampling:</strong> Optimizes net contribution per claimant ($25 − $11 COGS − credit) with a 10% exploration floor.</li>
                    <li><strong>Ethical Pricing Lock:</strong> Only commercial context (Q3, Q5, Q6, Q7) informs pricing. Clinical symptoms (Q1, Q2, Q4) never raise price.</li>
                    <li><strong>Stable First-Claim Code:</strong> One code per email; retakes always return the original offer and code.</li>
                  </ul>
                </article>
                <article className="ci-panel ci-plan-card">
                  <h2 className="ci-panel-title">2. What We Record</h2>
                  <ul>
                    <li>First-touch attribution (<code className="mono">utm_source</code>, <code className="mono">utm_campaign</code>, <code className="mono">ad_id</code>) carried to checkout.</li>
                    <li>Branch-aware question exposures &amp; median latencies across all 7 steps + 4 Q2 branches.</li>
                    <li>Exact offer arm, policy version, propensity score, email delivery/unsubscribe state, and single-use Stripe test orders.</li>
                    <li>Strict <code className="mono">is_synthetic</code> isolation between seeded simulation and real traffic.</li>
                  </ul>
                </article>
                <article className="ci-panel ci-plan-card">
                  <h2 className="ci-panel-title">3. What We CAN Conclude After 30 Days</h2>
                  <ul>
                    <li>Which quiz answers genuinely predict buying (price-stratified holdout + BH-FDR control across all 40 options).</li>
                    <li>Price elasticity across $22, $19, and $15, plus counterfactual policy value via Doubly Robust (AIPW) &amp; SNIPS.</li>
                    <li>Whether adaptive discounts beat uniform random on net profit per claimant, audited by chi-square SRM.</li>
                    <li>Exact question drop-off bottlenecks and net revenue per visitor by ad link.</li>
                  </ul>
                </article>
                <article className="ci-panel ci-plan-card">
                  <h2 className="ci-panel-title">4. What We CANNOT Conclude Yet</h2>
                  <ul>
                    <li><strong>Predictive ≠ Causal Copy:</strong> Knowing an answer predicts purchase doesn&rsquo;t prove rewriting copy creates demand (requires A/B testing quiz variants).</li>
                    <li><strong>No $0 Full-Price / No-Quiz Cell:</strong> Every offer includes a credit ($3/$6/$10), measuring relative discount lift rather than absolute quiz incrementality.</li>
                    <li><strong>Sparse Deep Interactions:</strong> 3- and 4-way ad × branch × price slices remain exploratory until Month 2 volume.</li>
                  </ul>
                </article>
              </section>
            );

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
          <Link to="/" className="ci-rail-back">Site ↗</Link>
        </div>

        {NAV_GROUPS.map((group) => (
          <div key={group.label} className="ci-nav-group">
            <div className="ci-nav-label">{group.label}</div>
            {group.items.map((item) => (
              <button
                key={item.id}
                type="button"
                className="ci-nav-btn"
                aria-current={tab === item.id ? 'page' : undefined}
                onClick={() => setTab(item.id)}
              >
                <span>{item.title}</span>
                {item.id === 'leads' && report && (
                  <span className="ci-nav-count">{fmtInt(report.hot_leads.length)}</span>
                )}
              </button>
            ))}
          </div>
        ))}

        {report?.telemetry && (
          <div className="ci-rail-foot mono">
            <div className="ci-tele-row">
              <span>Policy</span>
              <span>{report.telemetry.policy_version}</span>
            </div>
            <div className="ci-tele-row">
              <span>Emails sent / err</span>
              <span>{report.telemetry.email_counts['sent'] ?? 0} / {report.telemetry.email_counts['failed'] ?? 0}</span>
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
            <h1 className="ci-page-title">{TAB_TITLES[tab]}</h1>
            <span className={`ci-pill ${scope === 'synthetic' ? 'ci-pill-amber' : 'ci-pill-green'}`}>
              {scope === 'synthetic' ? 'Seeded Simulation (FAKE)' : 'Live Traffic'}
            </span>
          </div>

          <div className="ci-topbar-right" ref={popRef}>
            <div className="ci-seg" role="group" aria-label="Traffic scope">
              <button
                type="button"
                className="ci-seg-btn"
                data-active={scope === 'synthetic'}
                onClick={() => setScope('synthetic')}
              >
                <span className="ci-dot ci-dot-amber" />
                Simulated (FAKE)
              </button>
              <button
                type="button"
                className="ci-seg-btn"
                data-active={scope === 'real'}
                onClick={() => setScope('real')}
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

            <button type="button" className="ci-btn-silver" onClick={() => void handleExportCsv()}>
              Export CSV
            </button>

            <button type="button" className="ci-btn-silver" onClick={() => void loadReport(scope)}>
              Refresh
            </button>

            {teamKey && (
              <button
                type="button"
                className="ci-btn-silver"
                onClick={() => {
                  try { sessionStorage.removeItem('orient_team_key'); } catch { /* ignore */ }
                  setTeamKey('');
                  setState({ kind: 'auth' });
                }}
              >
                Lock
              </button>
            )}

            {srmOpen && report && (
              <div className="ci-popover" role="dialog" aria-label="SRM audit">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 12.5 }}>Randomization Integrity (SRM)</strong>
                  <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setSrmOpen(false)}>Close</button>
                </div>
                {[
                  { name: '30/70 Arm Split', s: report.srm.arm_split },
                  { name: 'Holdout $3/$6/$10 Split', s: report.srm.random_price_split },
                ].map(({ name, s }) => (
                  <div key={name}>
                    <div className="ci-pop-row">
                      <span>{name}</span>
                      <span className={`ci-pill ${s.total_n < 20 ? 'ci-pill-neutral' : s.is_alert ? 'ci-pill-red' : 'ci-pill-green'}`}>
                        {s.total_n < 20 ? `n=${s.total_n}` : `p=${fmtP(s.p_value)}`}
                      </span>
                    </div>
                    <div className="ci-muted mono" style={{ fontSize: 11 }}>
                      obs: [{s.observed.join(', ')}] · exp: [{s.expected.map((e) => e.toFixed(0)).join(', ')}]
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </header>

        <main className="ci-main">
          {toast && (
            <div className="ci-toast" data-tone={toast.tone} role="status">
              <span>{toast.text}</span>
              <button type="button" className="ci-btn-silver ci-btn-xs" onClick={() => setToast(null)}>Dismiss</button>
            </div>
          )}
          {renderMainContent()}
        </main>
      </div>
    </div>
  );
}

export default TeamPage;
