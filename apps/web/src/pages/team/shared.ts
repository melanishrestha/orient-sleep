import type { SrmCheck, TeamReport } from '../../api/types';

export type IntentSort = 'lift' | 'deconf' | 'n';
export type SrmStatus = { state: 'pending' | 'pass' | 'fail'; minP: number };

export const fmtInt = (n: number) => Math.round(Number.isFinite(n) ? n : 0).toLocaleString('en-US');
export const fmtPct = (v: number, digits = 1) => `${((Number.isFinite(v) ? v : 0) * 100).toFixed(digits)}%`;
export const fmtRate = (v: number, n: number, digits = 1) => (n > 0 ? fmtPct(v, digits) : 'n/a');
export const fmtUsd = (cents: number, signed = false) => {
  if (!Number.isFinite(cents)) return 'n/a';
  const n = Math.sign(cents) * Math.round(Math.abs(cents));
  const sign = signed && n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}$${(Math.abs(n) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};
export const fmtP = (p: number) => (p < 0.001 ? '<0.001' : p.toFixed(3));
export const srmTotalN = (s: SrmCheck) => s.total_n ?? s.observed.reduce((a, b) => a + b, 0);
export const srmIsAlert = (s: SrmCheck) => srmTotalN(s) >= 20 && (s.is_alert ?? !s.passed);

export const liftReadable = (rep: TeamReport) =>
  Math.min(rep.bandit_comparison.bandit.mature_offers, rep.bandit_comparison.random_holdout.mature_offers) >= 20;

export function srmSummary(rep: TeamReport) {
  const { arm_split, random_price_split } = rep.srm;
  const { bandit, random_holdout, price_tiers } = rep.bandit_comparison;
  const splits = [
    { name: '30/70 Arm Split', check: arm_split, mature: Math.min(bandit.mature_offers, random_holdout.mature_offers) },
    {
      name: 'Holdout $3/$6/$10 Split',
      check: random_price_split,
      mature: price_tiers.length === 3 ? Math.min(...price_tiers.map((tier) => tier.random_mature_offers)) : null,
    },
  ];
  const alerts = splits.filter(({ check }) => srmIsAlert(check));
  const total = Math.min(...splits.map(({ check }) => srmTotalN(check)));
  const mature = Math.min(...splits.map((split) => split.mature ?? Infinity));
  const n = total < 20 || mature >= 20 ? total : mature;
  const pending = n < 20 || splits.some((split) => split.mature === null);
  const state: SrmStatus['state'] = alerts.length ? 'fail' : pending ? 'pending' : 'pass';
  const minP = Math.min(...(alerts.length ? alerts : splits).map(({ check }) => check.p_value));
  return { state, minP, n, splits };
}

export const srmGate = (rep: TeamReport) => {
  const gate = rep.telemetry?.refit_gate;
  if (rep.scope !== 'real' || !gate?.evaluated_at) return { label: 'n/a', tone: '' };
  if (gate.srm_blocked) return { label: 'Frozen', tone: 'bad' };
  const { state, n } = srmSummary(rep);
  if (state === 'fail') return { label: 'ALERT', tone: 'bad' };
  return state === 'pass' ? { label: 'Armed', tone: 'good' } : { label: `n=${n}`, tone: '' };
};

export const BRANCH_LABELS: Record<string, string> = {
  heat_trap: 'Heat Trap',
  wake_3am: '3 AM Wake',
  sleep_onset: 'Slow Onset',
  morning_fog: 'Morning Fog',
};
