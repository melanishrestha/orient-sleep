import type { SrmCheck } from '../../api/types';

export type IntentSort = 'lift' | 'deconf' | 'n';
export type SrmStatus = { state: 'pending' | 'pass' | 'fail'; minP: number };

export const fmtInt = (n: number) => Math.round(Number.isFinite(n) ? n : 0).toLocaleString('en-US');
export const fmtPct = (v: number, digits = 1) => `${((Number.isFinite(v) ? v : 0) * 100).toFixed(digits)}%`;
export const fmtUsd = (cents: number, signed = false) => {
  const n = Number.isFinite(cents) ? cents : 0;
  const sign = signed && n > 0 ? '+' : n < 0 ? '-' : '';
  return `${sign}$${(Math.abs(n) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};
export const fmtP = (p: number) => (p < 0.001 ? '<0.001' : p.toFixed(3));
export const srmTotalN = (s: SrmCheck) => s.total_n ?? s.observed.reduce((a, b) => a + b, 0);
export const srmIsAlert = (s: SrmCheck) => {
  const totalN = srmTotalN(s);
  return s.is_alert ?? (!s.passed && totalN >= 20);
};

export const BRANCH_LABELS: Record<string, string> = {
  heat_trap: 'Heat Trap',
  wake_3am: '3 AM Wake',
  sleep_onset: 'Slow Onset',
  morning_fog: 'Morning Fog',
};
