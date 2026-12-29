import { useSyncExternalStore } from 'react';
import type { AdAttributionRow, CalibrationMetrics, SrmCheck, TeamReport } from '../../api/types';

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
export const collecting = (n: number) => `Collecting · n=${fmtInt(n)}`;

export const liftReadable = ({ bandit_comparison: { bandit, random_holdout } }: TeamReport) =>
  hasSample(bandit.mature_offers, random_holdout.mature_offers);

export const trainedModel = (cal?: CalibrationMetrics): cal is CalibrationMetrics =>
  cal?.method === 'l2_logistic_cv5' && hasSample(cal.sample_n);

export function subsetReadable(subset: number, ...groups: number[]) {
  const omitted = groups.reduce((sum, n) => sum + n, 0) - subset;
  return omitted >= 0 && hasSample(...groups.map(n => n - omitted));
}

export const adReadable = (rep: TeamReport, ad: AdAttributionRow) =>
  hasSample(ad.offers - rep.kpis.immature_offers);

function split(name: string, check: SrmCheck, mature: number[]) {
  const total = check.total_n ?? check.observed.reduce((a, b) => a + b, 0);
  const minN = check.min_n ?? MIN_SAMPLE;
  const ran = check.status ? check.status !== 'pending' : total >= minN;
  const alert = ran && (check.status ? check.status === 'failed' : check.is_alert ?? !check.passed);
  const ready = ran && mature.length === check.observed.length && hasSample(...mature);
  const status = alert ? 'ALERT' : ready ? 'Healthy' : 'Collecting';
  const n = ran && !ready && mature.length ? Math.min(...mature) : total;
  return { name, check, mature, total, minN, n, ran, status } as const;
}

export function srmSummary(rep: TeamReport) {
  const { arm_split, random_price_split } = rep.srm;
  const { bandit, random_holdout, price_tiers } = rep.bandit_comparison;
  const splits = [
    split('30/70 Arm SRM', arm_split, [random_holdout.mature_offers, bandit.mature_offers]),
    split('Holdout Tier SRM', random_price_split, price_tiers.map(tier => tier.random_mature_offers)),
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
