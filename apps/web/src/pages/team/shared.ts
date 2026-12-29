import { useSyncExternalStore } from 'react';
import type { AdAttributionRow, CalibrationMetrics, SrmCheck, StepDropoffRow, TeamReport } from '../../api/types';

export function mediaQuery(query: string) {
  const media = window.matchMedia(query);
  function subscribe(onChange: () => void) {
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }
  return function useMatches() {
    return useSyncExternalStore(subscribe, () => media.matches);
  };
}

export const useCompactHeader = mediaQuery('(max-width: 820px)');

export type IntentSort = 'lift' | 'deconf' | 'n';
export const MIN_SAMPLE = 20;
export const hasSample = (...counts: number[]) => counts.length > 0 && counts.every(n => n >= MIN_SAMPLE);

export const fmtInt = (n: number) => Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : 'n/a';
export const fmtPct = (v: number, digits = 1) => Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : 'n/a';
export const fmtRate = (v: number, n: number, digits = 1) => (n > 0 ? fmtPct(v, digits) : 'n/a');
export const fmtLatency = (ms: number | null | undefined) =>
  ms == null || ms <= 0 ? 'n/a' : ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
export const fmtSeconds = (sec: number | null | undefined) =>
  sec == null || !Number.isFinite(sec) || sec <= 0 ? 'n/a' : `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
export const fmtUsd = (cents: number, signed = false) => {
  if (!Number.isFinite(cents)) return 'n/a';
  const n = Math.sign(cents) * Math.round(Math.abs(cents));
  const sign = signed && n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}$${(Math.abs(n) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};
export const fmtP = (p: number, label = 'p') => `${label}${p < 0.001 ? '<0.001' : '=' + p.toFixed(3)}`;

export const liftReadable = ({ bandit_comparison: { bandit, random_holdout } }: TeamReport) =>
  hasSample(bandit.mature_offers, random_holdout.mature_offers);

export const trainedModel = (cal?: CalibrationMetrics): cal is CalibrationMetrics =>
  !!cal?.method.startsWith('l2_logistic_cv') && hasSample(cal.sample_n);

export function subsetReadable(subset: number, ...groups: number[]) {
  const omitted = groups.reduce((sum, n) => sum + n, 0) - subset;
  return omitted >= 0 && hasSample(...groups.map(n => n - omitted));
}

export const adReadable = (_rep: TeamReport, ad: AdAttributionRow) => hasSample(ad.mature_offers);

export const displayTag = (value: string) => /@|%40/.test(value) ? 'redacted' : value;

const CHANNEL_NAMES: Record<string, string> = {
  tiktok: 'TikTok',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  x: 'X',
};

/** Channel name for the screen. Links and keys keep the raw tag. */
export const channelName = (source: string) => {
  const name = displayTag(source).trim().replace(/[_-]+/g, ' ') || 'direct';
  return CHANNEL_NAMES[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1);
};

export const adIsZeroCac = (a: AdAttributionRow): boolean => {
  if (typeof a.is_zero_cac === 'boolean') return a.is_zero_cac;
  const src = a.source.trim().toLowerCase();
  return src === 'referral' || src === 'direct' || src === 'organic';
};

export function adVerdict(rep: TeamReport, a: AdAttributionRow) {
  const action = a.channel_action;
  if (!action || action === 'organic' || adIsZeroCac(a) || !adReadable(rep, a)) return null;
  return action === 'pause' && a.visits < 40 ? null : action;
}

const topBy = <T>(rows: T[], value: (row: T) => number) =>
  rows.reduce<T | null>((best, row) => (!best || value(row) > value(best) ? row : best), null);

/** The paid channel that can afford the most per visit. */
export const topPaidAd = (rep: TeamReport) =>
  topBy(
    rep.ad_attribution.filter((a) => a.visits > 0 && a.max_cac_cents != null && !adIsZeroCac(a) && adReadable(rep, a)),
    (a) => a.max_cac_cents ?? 0,
  );

/** Where the most people leave the quiz: the engine's `quiz_leak` finding. Every "biggest" drop on the dashboard is this one. */
export function worstQuestion({ onboarding: { findings, question_value } }: TeamReport) {
  const leak = findings.find((f) => f.kind === 'quiz_leak');
  const row = leak?.detected && question_value.find((q) => q.question.question_key === leak.subject_key);
  return row ? { ...row.question, dropped: row.left_here.count, reached: row.left_here.n, name: questionName(row.question) } : null;
}

const near = (a: number | undefined, b: number | undefined) =>
  Math.abs((a ?? 0) - (b ?? 0)) <= 1e-6;

/** Holdout offers behind a question's information gain. */
export const stepHoldoutN = (rep: TeamReport, step: StepDropoffRow) =>
  rep.intent_leaderboard.reduce(
    (n, row) => row.question_key === step.question_key && row.branch_key === step.branch_key ? n + row.mature_random_n : n, 0);

/** The onboarding findings that clear MIN_SAMPLE. The engine summary itself is not sample-gated. */
export function onboardingFindings(rep: TeamReport) {
  const { stages, steps, onboarding_summary: ob } = rep.funnel_dropoff;
  const slow = topBy(steps.filter(s => s.median_latency_ms > 0 && hasSample(s.answered)), s => s.median_latency_ms);
  const signals = steps.filter(s => hasSample(stepHoldoutN(rep, s)));
  const high = topBy(signals.filter(s => (s.info_gain_bits ?? 0) > 0), s => s.info_gain_bits ?? 0);
  const low = high && topBy(signals.filter(s => s !== high), s => -(s.info_gain_bits ?? 0));
  const leak = topBy(stages.slice(1).flatMap((stage, i) => {
    const prev = stages[i]!;
    const dropPct = hasSample(prev.count) ? Math.max(0, 100 * (1 - stage.count / prev.count)) : 0;
    return dropPct > 0 ? [{ label: `${prev.label} → ${stage.label}`, dropPct }] : [];
  }), l => l.dropPct);

  const name = (step: StepDropoffRow | null, engineName: string | undefined, same: boolean) => {
    if (!step) return null;
    if (same && engineName) return engineName;
    return step.step_index === 1 ? `Q2 (${BRANCH_LABELS[step.branch_key] ?? step.branch_key})` : `Q${step.step_index + 1}`;
  };
  const sameHigh = near(ob?.highest_signal_bits, high?.info_gain_bits);
  return {
    slow,
    high,
    leak,
    highName: name(high, ob?.highest_signal_question, sameHigh),
    lowName: name(low, ob?.lowest_signal_question, near(ob?.lowest_signal_bits, low?.info_gain_bits)),
  };
}

function split(name: string, shortName: string, check: SrmCheck, mature: number[]) {
  const total = check.total_n ?? check.observed.reduce((a, b) => a + b, 0);
  const minN = check.min_n ?? MIN_SAMPLE;
  const ran = check.status ? check.status !== 'pending' : total >= minN;
  const alert = ran && (check.status ? check.status === 'failed' : check.is_alert ?? !check.passed);
  const ready = ran && mature.length === check.observed.length && hasSample(...mature);
  const status = alert ? 'ALERT' : ready ? 'Healthy' : 'Collecting';
  const n = ran && !ready && mature.length ? Math.min(...mature) : total;
  return { name, shortName, check, mature, total, minN, n, ran, status } as const;
}

export function srmSummary(rep: TeamReport) {
  const { arm_split, random_price_split } = rep.srm;
  const { bandit, random_holdout, price_tiers } = rep.bandit_comparison;
  const splits = [
    split('Fair Split Check (30/70)', '30/70 Arm Split', arm_split, [random_holdout.mature_offers, bandit.mature_offers]),
    split('Fair Split Check ($3/$6/$10)', 'Holdout $3/$6/$10 Split', random_price_split, price_tiers.map(tier => tier.random_mature_offers)),
  ] as const;
  const state = splits.some(s => s.status === 'ALERT') ? 'fail'
    : splits.every(s => s.status === 'Healthy') ? 'pass' : 'pending';
  const n = Math.min(...splits.map(s => s.n));
  return { state, n, splits } as const;
}

export const srmGate = (rep: TeamReport, summary = srmSummary(rep)) => {
  const gate = rep.scope === 'real' ? rep.telemetry?.refit_gate : null;
  if (!gate?.evaluated_at) return rep.scope === 'real' ? 'Collecting' : 'n/a';
  if (gate.srm_blocked) return 'Frozen';
  if (summary.state === 'fail') return 'ALERT';
  if (rep.srm.promotion_gate?.status === 'pending') return 'Collecting';
  return summary.state === 'pass' ? 'Armed' : 'Collecting';
};

export const BRANCH_LABELS: Record<string, string> = {
  heat_trap: 'Heat Trap',
  wake_3am: '3 AM Wake',
  sleep_onset: 'Slow Onset',
  morning_fog: 'Morning Fog',
};

const STEP_LABELS = ['Sleep Pattern', '', 'Partner Bed', 'Frequency', 'Prior Solutions', '$25 Barrier', 'Timeline'];

/** Short question name shown next to its Q tag; the full wording goes in a title attribute. */
export const stepLabel = (stepIndex: number, branchKey: string | null) =>
  (stepIndex === 1 ? BRANCH_LABELS[branchKey ?? ''] ?? branchKey : STEP_LABELS[stepIndex]) || '';

export const questionName = (step: { step_index: number; branch_key: string; title: string }) =>
  `Q${step.step_index + 1} · ${stepLabel(step.step_index, step.branch_key) || step.title}`;

/* ── Plain wording, shared by every tab. Exact statistics live in each card's Details. ── */

export const SMART_GROUP = 'Smart pricing';
export const RANDOM_GROUP = 'Random discount';
export const SPLIT_LABELS = ['Random vs smart pricing', 'Random group: $3, $6 or $10 off'] as const;
export const TOO_EARLY = 'Not enough data yet';

export const fmtPeople = (n: number) => `${fmtInt(n)} ${n === 1 ? 'person' : 'people'}`;

/** Fewest extra people that would bring every group up to `need`. */
export const missingPeople = (counts: number[], need = MIN_SAMPLE) =>
  counts.reduce((sum, n) => sum + Math.max(0, need - n), 0);

export const needMore = (counts: number[], need = MIN_SAMPLE) => {
  const missing = missingPeople(counts, need);
  return missing > 0 ? `${TOO_EARLY} · ${missing}+ more ${missing === 1 ? 'person' : 'people'} needed` : TOO_EARLY;
};

/** Signed percentage points without the unit. Keeps a decimal below 1 so a small effect never reads as zero. */
export const fmtPoints = (v: number) => {
  const text = Math.abs(v) < 0.95 ? v.toFixed(1).replace(/^-?0\.0$/, '0') : v.toFixed(0);
  return v > 0 && text !== '0' ? `+${text}` : text;
};

/** What a split still has to collect: raw offers before the check runs, 7-day results after. */
export const splitNeeds = ({ ran, total, minN, mature }: ReturnType<typeof srmSummary>['splits'][number]) =>
  ran ? { counts: mature, need: MIN_SAMPLE } : { counts: [total], need: minN };

/** ROC-AUC read literally: times in 100 the score ranks a buyer above a non-buyer. */
export const buyerPicks = (cal: CalibrationMetrics) => Math.round(cal.roc_auc * 100);

/** Approximate 95% interval for ROC-AUC (Hanley-McNeil), so a lucky small sample is not called a working score. */
export function aucRange({ roc_auc, positives, sample_n }: CalibrationMetrics): [low: number, high: number] {
  const buyers = positives;
  const others = sample_n - positives;
  if (buyers < 1 || others < 1) return [0, 1];
  const a = Math.min(0.95, Math.max(0.05, roc_auc));
  const variance = (a * (1 - a) + (buyers - 1) * (a / (2 - a) - a * a) + (others - 1) * (2 * a * a / (1 + a) - a * a)) / (buyers * others);
  const half = 1.96 * Math.sqrt(variance);
  return [Math.max(0, roc_auc - half), Math.min(1, roc_auc + half)];
}
