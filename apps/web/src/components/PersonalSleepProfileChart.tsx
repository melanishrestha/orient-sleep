import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { SleepBrief } from '../api/types';
import { trackOnboardingEvent } from '../api/track';
import '../styles/result-visual.css';

export interface PersonalSleepProfileChartProps {
  answers: Record<number, number> | null;
  branchKey: string | null;
  brief: SleepBrief;
  hideShareBar?: boolean;
}

type HeatLevel = 0 | 1 | 2 | 3 | 4;
type StageKind = 'onset' | 'deep' | 'rem' | 'light';
type MatchTier = 'High' | 'Moderate' | 'Mixed';

interface StageSegment {
  id: string;
  label: string;
  readoutLabel: string;
  timeSpan: string;
  kind: StageKind;
  start: number;
  span: number;
}

interface HeatSlot {
  index: number;
  timeRange: string;
  stageLabel: string;
  level: HeatLevel;
  loadLabel: string;
  explanation: string;
}

interface DriverItem {
  id: string;
  label: string;
  score: number;
  note: string;
}

interface ComputedProfile {
  signatureKey: string;
  thermalMatchPct: number;
  thermalTier: MatchTier;
  thermalMatchSub: string;
  peakWindowLabel: string;
  peakWindowSub: string;
  whatToMeasure: string;
  whatToMeasureSub: string;
  stages: StageSegment[];
  slots: HeatSlot[];
  peakSlotIdx: number;
  drivers: DriverItem[];
}

interface PeakWindowSpec {
  preferredPeakIdx: number;
  windowLabel: string;
  windowSub: string;
  baseCurve: readonly number[];
}

const TIME_RANGES: readonly string[] = [
  '10:00–10:30 PM',
  '10:30–11:00 PM',
  '11:00–11:30 PM',
  '11:30 PM–12:00 AM',
  '12:00–12:30 AM',
  '12:30–1:00 AM',
  '1:00–1:30 AM',
  '1:30–2:00 AM',
  '2:00–2:30 AM',
  '2:30–3:00 AM',
  '3:00–3:30 AM',
  '3:30–4:00 AM',
  '4:00–4:30 AM',
  '4:30–5:00 AM',
  '5:00–5:30 AM',
  '5:30–6:00 AM',
];

const TIME_AXIS_TICKS: readonly string[] = ['10 PM', '12 AM', '2 AM', '4 AM', '6 AM'];

const STANDARD_STAGES: readonly StageSegment[] = [
  { id: 'onset', label: 'Onset', readoutLabel: 'Onset', timeSpan: '10:00–11:00 PM', kind: 'onset', start: 0, span: 2 },
  { id: 'deep-1', label: 'Deep', readoutLabel: 'Deep #1', timeSpan: '11:00 PM–12:30 AM', kind: 'deep', start: 2, span: 3 },
  { id: 'rem-1', label: 'REM 1', readoutLabel: 'REM #1', timeSpan: '12:30–1:30 AM', kind: 'rem', start: 5, span: 2 },
  { id: 'deep-2', label: 'Deep', readoutLabel: 'Deep #2', timeSpan: '1:30–2:30 AM', kind: 'deep', start: 7, span: 2 },
  { id: 'rem-2', label: 'REM 2', readoutLabel: 'REM #2', timeSpan: '2:30–3:30 AM', kind: 'rem', start: 9, span: 2 },
  { id: 'rem-3', label: 'REM 3', readoutLabel: 'REM #3', timeSpan: '3:30–5:00 AM', kind: 'rem', start: 11, span: 3 },
  { id: 'light', label: 'Light', readoutLabel: 'Light', timeSpan: '5:00–6:00 AM', kind: 'light', start: 14, span: 2 },
];

const DELAYED_ONSET_STAGES: readonly StageSegment[] = [
  { id: 'onset', label: 'Onset', readoutLabel: 'Onset', timeSpan: '10:00–11:30 PM', kind: 'onset', start: 0, span: 3 },
  { id: 'deep-1', label: 'Deep', readoutLabel: 'Deep #1', timeSpan: '11:30 PM–1:00 AM', kind: 'deep', start: 3, span: 3 },
  { id: 'rem-1', label: 'REM 1', readoutLabel: 'REM #1', timeSpan: '1:00–2:00 AM', kind: 'rem', start: 6, span: 2 },
  { id: 'deep-2', label: 'Deep', readoutLabel: 'Deep #2', timeSpan: '2:00–3:00 AM', kind: 'deep', start: 8, span: 2 },
  { id: 'rem-2', label: 'REM 2', readoutLabel: 'REM #2', timeSpan: '3:00–4:00 AM', kind: 'rem', start: 10, span: 2 },
  { id: 'rem-3', label: 'REM 3', readoutLabel: 'REM #3', timeSpan: '4:00–5:00 AM', kind: 'rem', start: 12, span: 2 },
  { id: 'light', label: 'Light', readoutLabel: 'Light', timeSpan: '5:00–6:00 AM', kind: 'light', start: 14, span: 2 },
];

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function readAnswer(answers: Record<number, number> | null, step: number): number | null {
  if (!answers) return null;
  const val = answers[step];
  if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 3) {
    return val;
  }
  return null;
}

function resolveQ1(
  answers: Record<number, number> | null,
  branchKey: string | null,
  curveProfile: SleepBrief['curve_profile']
): number {
  const direct = readAnswer(answers, 0);
  if (direct !== null) return direct;

  switch (branchKey) {
    case 'heat_trap':
      return 0;
    case 'wake_3am':
      return 1;
    case 'sleep_onset':
      return 2;
    case 'morning_fog':
      return 3;
    default:
      break;
  }

  switch (curveProfile) {
    case 'heat_spike':
      return 0;
    case 'rem_3am':
      return 1;
    case 'delayed_onset':
      return 2;
    case 'flat_recovery':
      return 3;
    default:
      return 1;
  }
}

function getPeakWindowSpec(q1: number, q2: number): PeakWindowSpec {
  if (q1 === 0) {
    switch (q2) {
      case 0:
        return {
          preferredPeakIdx: 2,
          windowLabel: '10:30 PM – 12:00 AM',
          windowSub: 'Early bed buildup',
          baseCurve: [2.4, 3.4, 4.0, 3.5, 2.7, 2.0, 1.5, 1.4, 1.6, 2.0, 2.3, 2.1, 1.7, 1.4, 1.1, 0.9],
        };
      case 2:
        return {
          preferredPeakIdx: 13,
          windowLabel: '4:30 – 6:00 AM',
          windowSub: 'Pre-wake heat rise',
          baseCurve: [0.4, 0.5, 0.7, 0.9, 1.1, 1.3, 1.5, 1.8, 2.1, 2.5, 2.9, 3.3, 3.7, 4.0, 3.6, 3.0],
        };
      case 3:
        return {
          preferredPeakIdx: 10,
          windowLabel: '2:30 – 4:00 AM',
          windowSub: 'REM sweat surge',
          baseCurve: [0.8, 1.2, 1.6, 1.4, 2.2, 3.3, 3.0, 2.0, 2.5, 3.5, 4.0, 3.6, 2.6, 3.2, 2.4, 1.5],
        };
      default:
        return {
          preferredPeakIdx: 7,
          windowLabel: '1:00 – 2:30 AM',
          windowSub: 'Mid-night buildup',
          baseCurve: [0.6, 1.0, 1.5, 2.1, 2.6, 3.1, 3.6, 4.0, 3.7, 3.2, 2.8, 2.4, 2.0, 1.6, 1.2, 0.9],
        };
    }
  }

  if (q1 === 1) {
    switch (q2) {
      case 1:
        return {
          preferredPeakIdx: 11,
          windowLabel: '3:00 – 4:30 AM',
          windowSub: 'REM cooling pause',
          baseCurve: [0.7, 0.9, 0.8, 0.7, 0.9, 1.1, 1.4, 1.8, 2.3, 2.8, 3.2, 3.5, 3.1, 2.5, 1.9, 1.4],
        };
      case 2:
        return {
          preferredPeakIdx: 9,
          windowLabel: '2:00 – 3:30 AM',
          windowSub: 'Partner heat drift',
          baseCurve: [0.6, 0.8, 1.2, 1.6, 1.9, 2.2, 2.5, 2.9, 3.5, 4.0, 3.7, 3.2, 2.7, 2.1, 1.5, 1.0],
        };
      case 3:
        return {
          preferredPeakIdx: 10,
          windowLabel: '2:30 – 4:00 AM',
          windowSub: 'REM cooling pause',
          baseCurve: [0.4, 0.5, 0.7, 0.9, 1.1, 1.3, 1.6, 2.0, 2.6, 3.2, 3.7, 3.4, 2.8, 2.2, 1.5, 1.0],
        };
      default:
        return {
          preferredPeakIdx: 10,
          windowLabel: '2:30 – 4:00 AM',
          windowSub: 'REM cooling pause',
          baseCurve: [0.5, 0.6, 0.8, 1.0, 1.2, 1.4, 1.7, 2.2, 2.8, 3.5, 4.0, 3.7, 3.1, 2.4, 1.6, 1.1],
        };
    }
  }

  if (q1 === 2) {
    switch (q2) {
      case 1:
        return {
          preferredPeakIdx: 2,
          windowLabel: '10:30 PM – 12:00 AM',
          windowSub: 'Pre-sleep drop lag',
          baseCurve: [2.8, 3.5, 4.0, 3.4, 2.4, 1.5, 1.0, 0.8, 0.9, 1.2, 1.5, 1.6, 1.3, 1.0, 0.8, 0.6],
        };
      case 2:
        return {
          preferredPeakIdx: 1,
          windowLabel: '10:00 – 11:30 PM',
          windowSub: 'Pre-sleep drop lag',
          baseCurve: [2.5, 3.1, 2.7, 1.9, 1.2, 0.8, 0.6, 0.5, 0.6, 0.9, 1.2, 1.3, 1.0, 0.8, 0.6, 0.5],
        };
      case 3:
        return {
          preferredPeakIdx: 2,
          windowLabel: '10:30 PM – 12:00 AM',
          windowSub: 'Pre-sleep drop lag',
          baseCurve: [2.6, 3.2, 3.6, 2.9, 2.0, 1.4, 1.1, 1.0, 1.2, 1.6, 2.0, 2.1, 1.7, 1.3, 0.9, 0.7],
        };
      default:
        return {
          preferredPeakIdx: 1,
          windowLabel: '10:00 – 11:30 PM',
          windowSub: 'Pre-sleep drop lag',
          baseCurve: [3.4, 4.0, 3.6, 2.9, 2.0, 1.4, 1.0, 0.9, 1.0, 1.3, 1.6, 1.7, 1.4, 1.1, 0.8, 0.6],
        };
    }
  }

  switch (q2) {
    case 0:
      return {
        preferredPeakIdx: 13,
        windowLabel: '4:00 – 5:30 AM',
        windowSub: 'Shallow deep phase',
        baseCurve: [1.2, 1.5, 1.8, 2.0, 2.2, 2.3, 2.3, 2.4, 2.6, 2.9, 3.1, 3.3, 3.5, 3.8, 3.4, 2.9],
      };
    case 1:
      return {
        preferredPeakIdx: 8,
        windowLabel: '1:30 – 3:00 AM',
        windowSub: 'Shallow deep phase',
        baseCurve: [1.1, 1.5, 1.9, 2.3, 2.7, 3.0, 3.2, 3.4, 3.7, 3.3, 3.0, 2.7, 2.4, 2.1, 1.8, 1.5],
      };
    case 2:
      return {
        preferredPeakIdx: 7,
        windowLabel: '1:00 – 2:30 AM',
        windowSub: 'Shallow deep phase',
        baseCurve: [1.1, 1.6, 2.1, 2.5, 2.9, 3.2, 3.5, 3.8, 3.4, 3.0, 2.7, 2.4, 2.1, 1.8, 1.5, 1.2],
      };
    default:
      return {
        preferredPeakIdx: 10,
        windowLabel: '2:30 – 4:00 AM',
        windowSub: 'Shallow deep phase',
        baseCurve: [1.3, 1.7, 2.1, 2.4, 2.7, 2.9, 3.1, 3.2, 3.4, 3.7, 4.0, 3.6, 3.3, 3.0, 2.6, 2.2],
      };
  }
}

function quantizeHeatLevel(raw: number): HeatLevel {
  if (raw >= 3.45) return 4;
  if (raw >= 2.6) return 3;
  if (raw >= 1.75) return 2;
  if (raw >= 0.95) return 1;
  return 0;
}

function formatHeatLoad(level: HeatLevel, raw: number): string {
  switch (level) {
    case 4:
      return raw >= 4.15 ? 'Peak · +0.8°C risk' : 'Peak · +0.7°C risk';
    case 3:
      return 'Elevated · +0.5°C risk';
    case 2:
      return 'Warm · +0.3°C risk';
    case 1:
      return 'Mild · +0.1°C drift';
    case 0:
      return 'Cool · On target';
  }
}

function buildSlotExplanation(
  stageKind: StageKind,
  level: HeatLevel,
  q1: number,
  q2: number,
  q3: number
): string {
  if (stageKind === 'onset') {
    if (level >= 3) {
      if (q1 === 2 && q2 === 1) {
        return 'Cold feet slow heat release, stalling your 1°C pre-sleep core drop.';
      }
      if (q1 === 0 && q2 === 0) {
        return 'Trapped duvet heat builds early right as your body tries cooling.';
      }
      return 'Warm bedding delays the 1°C core drop needed to fall asleep.';
    }
    if (level === 2) {
      return 'Bedding holds mild warmth while your core starts dropping for sleep.';
    }
    return 'Core temperature drops steadily toward your cool pre-sleep comfort zone.';
  }

  if (stageKind === 'deep') {
    if (level >= 3) {
      if (q3 === 1) {
        return 'Shared-bed warmth traps mattress heat and cuts slow-wave deep sleep short.';
      }
      if (q1 === 3) {
        return 'Bed warmth keeps core temperature too shallow for full deep recovery.';
      }
      return 'Mattress heat builds mid-night and interrupts your deepest cooling window.';
    }
    if (level === 2) {
      return 'Mild duvet warmth starts flattening your deep-sleep cooling curve here.';
    }
    return 'Steady overnight cooling supports deep slow-wave sleep without thermal jolts.';
  }

  if (stageKind === 'rem') {
    if (level >= 3) {
      if (q3 === 1 || q3 === 2) {
        return 'Shared-duvet warmth spikes while REM pauses your body’s natural cooling.';
      }
      if (q1 === 0 && q2 === 3) {
        return 'Active cooling pauses in REM, turning sudden warmth into sweat wake-ups.';
      }
      if (q1 === 0 && q2 === 2) {
        return 'Late REM heat stacks on morning warming, causing warm early wake-ups.';
      }
      return 'REM pauses sweating, so trapped duvet heat can snap you awake.';
    }
    if (level === 2) {
      return 'Active cooling relaxes in REM, leaving this window sensitive to warmth.';
    }
    return 'Cool bed air helps you stay asleep through this lighter REM cycle.';
  }

  if (level >= 3) {
    return 'Extra duvet warmth amplifies pre-wake rise and sparks restless early waking.';
  }
  if (level === 2) {
    return 'Warm bedding speeds up morning heat rise before your alarm sounds.';
  }
  return 'Gentle natural morning warming cues a smoother, clearer wake-up transition.';
}

function findStageForSlot(stages: readonly StageSegment[], slotIdx: number): StageSegment {
  for (const seg of stages) {
    if (slotIdx >= seg.start && slotIdx < seg.start + seg.span) {
      return seg;
    }
  }
  return stages[0] ?? {
    id: 'onset',
    label: 'Onset',
    readoutLabel: 'Onset',
    timeSpan: '10:00–11:00 PM',
    kind: 'onset',
    start: 0,
    span: 2,
  };
}

function computeSleepProfile(
  answers: Record<number, number> | null,
  branchKey: string | null,
  brief: SleepBrief
): ComputedProfile {
  const q1 = resolveQ1(answers, branchKey, brief.curve_profile);
  const q2 = readAnswer(answers, 1) ?? (q1 === 0 ? 1 : 0);
  const q3 = readAnswer(answers, 2) ?? 0;
  const q4 = readAnswer(answers, 3) ?? 2;
  const q5 = readAnswer(answers, 4) ?? 3;
  const q6 = readAnswer(answers, 5) ?? 1;

  // 1. Overnight Heat Trap (0–100)
  const heatBase = q1 === 0 ? 72 : q1 === 1 ? 54 : q1 === 2 ? 42 : 46;
  let heatQ2 = 0;
  if (q1 === 0) heatQ2 = q2 === 0 ? 8 : q2 === 1 ? 12 : q2 === 2 ? 6 : 14;
  else if (q1 === 1) heatQ2 = q2 === 0 ? 22 : q2 === 1 ? -12 : q2 === 2 ? 18 : 2;
  else if (q1 === 2) heatQ2 = q2 === 0 ? 26 : q2 === 1 ? 10 : q2 === 2 ? -14 : 0;
  else heatQ2 = q2 === 0 ? 8 : q2 === 1 ? 4 : q2 === 2 ? 2 : 10;

  const heatQ3 = q3 === 1 ? 14 : q3 === 2 ? 9 : q3 === 3 ? 5 : 0;
  const heatQ4 = q4 === 0 ? -14 : q4 === 1 ? -2 : q4 === 2 ? 5 : 10;
  const heatQ5 = q5 === 2 ? 9 : q5 === 0 ? 7 : q5 === 1 ? 2 : 0;
  const heatTrapScore = clamp(heatBase + heatQ2 + heatQ3 + heatQ4 + heatQ5, 14, 96);

  const heatTrapNote =
    q3 === 1
      ? 'Opposite-temp duvet trap'
      : q1 === 0 && q2 === 3
        ? 'Sudden sweat spikes'
        : q5 === 2
          ? 'Persists past cooling bedding'
          : q5 === 0
            ? 'Beats sheets & AC'
            : heatTrapScore >= 70
              ? 'Trapped duvet warmth'
              : heatTrapScore >= 45
                ? 'Mild mattress buildup'
                : 'Low duvet heat';

  // 2. REM Wake Risk (0–100)
  const remBase = q1 === 1 ? 76 : q1 === 0 ? 62 : q1 === 3 ? 58 : 34;
  let remQ2 = 0;
  if (q1 === 0) remQ2 = q2 === 0 ? -8 : q2 === 1 ? 14 : q2 === 2 ? 16 : 12;
  else if (q1 === 1) remQ2 = q2 === 0 ? 12 : q2 === 1 ? -4 : q2 === 2 ? 8 : 6;
  else if (q1 === 2) remQ2 = q2 === 0 ? 8 : q2 === 1 ? 2 : q2 === 2 ? -6 : 4;
  else remQ2 = q2 === 0 ? 10 : q2 === 1 ? 6 : q2 === 2 ? 4 : 12;

  const remQ3 = q3 === 2 ? 10 : q3 === 1 ? 6 : q3 === 3 ? 2 : 0;
  const remQ4 = q4 === 0 ? -18 : q4 === 1 ? -4 : q4 === 2 ? 6 : 12;
  const remWakeScore = clamp(remBase + remQ2 + remQ3 + remQ4, 14, 96);

  const remWakeNote =
    q1 === 1 && q2 === 0
      ? 'Warm bed wake-ups'
      : q1 === 1 && q2 === 2
        ? 'Shared-bed REM jolts'
        : q1 === 0 && q2 === 2
          ? 'Late-REM heat spike'
          : q1 === 3
            ? 'Silent REM breaks'
            : remWakeScore >= 70
              ? 'REM cooling pause'
              : remWakeScore >= 45
                ? 'Late-night drift risk'
                : 'Stable REM window';

  // 3. Slow Cool-Down (0–100)
  const coolBase = q1 === 2 ? 78 : q1 === 3 ? 52 : q1 === 0 ? 48 : 38;
  let coolQ2 = 0;
  if (q1 === 0) coolQ2 = q2 === 0 ? 24 : q2 === 1 ? 4 : q2 === 2 ? -8 : 6;
  else if (q1 === 1) coolQ2 = q2 === 0 ? 8 : q2 === 1 ? 12 : q2 === 2 ? 4 : 2;
  else if (q1 === 2) coolQ2 = q2 === 0 ? 12 : q2 === 1 ? 14 : q2 === 2 ? 4 : 6;
  else coolQ2 = q2 === 0 ? 4 : q2 === 1 ? 8 : q2 === 2 ? 6 : 10;

  const coolQ3 = q3 === 1 ? 6 : q3 === 2 ? 4 : q3 === 3 ? 2 : 0;
  const coolQ4 = q4 === 0 ? -14 : q4 === 1 ? -3 : q4 === 2 ? 4 : 8;
  const coolQ5 = q5 === 2 ? 6 : q5 === 0 ? 4 : 0;
  const slowCooldownScore = clamp(coolBase + coolQ2 + coolQ3 + coolQ4 + coolQ5, 14, 96);

  const slowCooldownNote =
    q1 === 2 && q2 === 1
      ? 'Cold feet lag'
      : q1 === 2 && q2 === 0
        ? 'Warm bed onset'
        : q1 === 0 && q2 === 0
          ? 'Early-night heat spike'
          : slowCooldownScore >= 70
            ? 'Delayed 1°C drop'
            : slowCooldownScore >= 45
              ? 'Moderate onset lag'
              : 'Normal pre-sleep drop';

  // 4. Wearable Blind Spot (0–100)
  const blindBase = q5 === 1 ? 86 : q5 === 2 ? 68 : q5 === 0 ? 62 : 54;
  const blindQ1 = q1 === 3 ? 10 : q1 === 1 ? 6 : q1 === 0 ? 4 : 2;
  const blindQ6 = q6 === 1 ? 6 : q6 === 3 ? 4 : q6 === 0 ? 2 : 0;
  const blindQ4 = q4 === 0 ? -8 : q4 === 1 ? -2 : q4 === 2 ? 2 : 4;
  const wearableBlindSpotScore = clamp(blindBase + blindQ1 + blindQ6 + blindQ4, 18, 96);

  const wearableBlindSpotNote =
    q5 === 1
      ? 'Wrist misses core'
      : q5 === 2
        ? 'Unmeasured bed fix'
        : q5 === 0
          ? 'No overnight trace'
          : q1 === 3
            ? 'Hidden deep breaks'
            : 'Zero core baseline';

  // Band 1 KPI 1: Thermal Match %
  const thermalAxes = [heatTrapScore, remWakeScore, slowCooldownScore].sort((a, b) => b - a);
  const top1 = thermalAxes[0] ?? 60;
  const top2 = thermalAxes[1] ?? 50;
  const topTwoAvg = (top1 + top2) / 2;

  const specificityAdj =
    q1 === 2 && q2 === 2
      ? -14
      : q1 === 1 && q2 === 1
        ? -10
        : q1 === 2 && q2 === 3
          ? -6
          : q1 === 1 && q2 === 3
            ? -5
            : q1 === 0
              ? 4
              : 0;
  const thermalMatchPct = clamp(Math.round(topTwoAvg * 0.92 + specificityAdj), 34, 95);

  const thermalTier: MatchTier =
    thermalMatchPct >= 74 ? 'High' : thermalMatchPct >= 54 ? 'Moderate' : 'Mixed';

  const thermalMatchSub =
    thermalTier === 'High' && q4 === 3
      ? '6–7 nights weekly'
      : thermalTier === 'High' && q3 === 1
        ? 'Shared bed mismatch'
        : thermalTier === 'High'
          ? 'Strong heat signal'
          : thermalTier === 'Moderate'
            ? 'Likely thermal link'
            : 'Mixed non-heat clues';

  // Band 1 KPI 2 & Band 2 Heatmap
  const peakSpec = getPeakWindowSpec(q1, q2);
  const stages = q1 === 2 ? DELAYED_ONSET_STAGES : STANDARD_STAGES;
  const freqScale = q4 === 0 ? 0.72 : q4 === 1 ? 0.88 : q4 === 2 ? 1.0 : 1.14;

  const rawValues: number[] = peakSpec.baseCurve.map((base, idx) => {
    let partnerBoost = 0;
    if (q3 === 1 && idx >= 3 && idx <= 13) partnerBoost = 0.45;
    else if (q3 === 2 && idx >= 5 && idx <= 12) partnerBoost = 0.3;
    else if (q3 === 3 && idx >= 4 && idx <= 12) partnerBoost = 0.15;

    const distToPeak = Math.abs(idx - peakSpec.preferredPeakIdx);
    const fixReinforcement = (q5 === 0 || q5 === 2) && distToPeak <= 2 ? 0.14 : 0;
    const peakTieBreak = idx === peakSpec.preferredPeakIdx ? 0.04 : 0;

    return (base + partnerBoost + fixReinforcement) * freqScale + peakTieBreak;
  });

  let peakSlotIdx = peakSpec.preferredPeakIdx;
  let bestRaw = -1;
  for (let i = 0; i < rawValues.length; i += 1) {
    const val = rawValues[i] ?? 0;
    if (val > bestRaw + 1e-6) {
      bestRaw = val;
      peakSlotIdx = i;
    }
  }

  const slots: HeatSlot[] = TIME_RANGES.map((timeRange, idx) => {
    const raw = rawValues[idx] ?? 0;
    const level = quantizeHeatLevel(raw);
    const stage = findStageForSlot(stages, idx);
    return {
      index: idx,
      timeRange,
      stageLabel: stage.readoutLabel,
      level,
      loadLabel: formatHeatLoad(level, raw),
      explanation: buildSlotExplanation(stage.kind, level, q1, q2, q3),
    };
  });

  // Band 1 KPI 3: What to Measure
  const whatToMeasure =
    q5 === 1
      ? 'Core vs. Wrist'
      : q1 === 0
        ? 'Bed Heat Spike'
        : q1 === 1
          ? '2–4 AM Drift'
          : q1 === 2
            ? 'Drop Timing'
            : 'Deep-Phase Trough';

  const whatToMeasureSub =
    q6 === 2
      ? 'Thin patch, 1 night'
      : q6 === 1
        ? '1-night core trace'
        : 'Underarm patch, 1 night';

  const drivers: DriverItem[] = [
    {
      id: 'heat-trap',
      label: 'Overnight Heat Trap',
      score: heatTrapScore,
      note: heatTrapNote,
    },
    {
      id: 'rem-wake',
      label: 'REM Wake Risk',
      score: remWakeScore,
      note: remWakeNote,
    },
    {
      id: 'slow-cooldown',
      label: 'Slow Cool-Down',
      score: slowCooldownScore,
      note: slowCooldownNote,
    },
    {
      id: 'wearable-blind-spot',
      label: 'Wearable Blind Spot',
      score: wearableBlindSpotScore,
      note: wearableBlindSpotNote,
    },
  ];

  return {
    signatureKey: `${q1}-${q2}-${q3}-${q4}-${q5}-${q6}`,
    thermalMatchPct,
    thermalTier,
    thermalMatchSub,
    peakWindowLabel: peakSpec.windowLabel,
    peakWindowSub: peakSpec.windowSub,
    whatToMeasure,
    whatToMeasureSub,
    stages: [...stages],
    slots,
    peakSlotIdx,
    drivers,
  };
}

function tierPillClass(tier: MatchTier): string {
  switch (tier) {
    case 'High':
      return 'is-high';
    case 'Moderate':
      return 'is-med';
    case 'Mixed':
      return 'is-low';
  }
}

function driverBarColor(score: number): string {
  if (score >= 70) return '#dc4a1f';
  if (score >= 45) return '#d97706';
  return '#1874ce';
}

function loadLabelColor(level: HeatLevel): string {
  if (level >= 3) return '#c23f18';
  if (level === 2) return '#a16207';
  return '#1565b8';
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy selection copy
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  try {
    textarea.focus();
    textarea.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

export interface PartnerShareBarProps {
  profileKey: string;
}

export function PartnerShareBar({ profileKey }: PartnerShareBarProps) {
  const safeProfile = profileKey.trim() || 'rem_3am';
  const [shareStatus, setShareStatus] = useState<'idle' | 'copied' | 'shared'>('idle');
  const shareTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setShareStatus('idle');
    if (shareTimerRef.current !== null) {
      window.clearTimeout(shareTimerRef.current);
      shareTimerRef.current = null;
    }
  }, [safeProfile]);

  useEffect(() => {
    return () => {
      if (shareTimerRef.current !== null) {
        window.clearTimeout(shareTimerRef.current);
      }
    };
  }, []);

  function markShareFeedback(status: 'copied' | 'shared') {
    trackOnboardingEvent('partner_link_shared', {
      surface: 'result',
      profile: safeProfile,
    });
    setShareStatus(status);
    if (shareTimerRef.current !== null) {
      window.clearTimeout(shareTimerRef.current);
    }
    shareTimerRef.current = window.setTimeout(() => {
      setShareStatus('idle');
      shareTimerRef.current = null;
    }, 2600);
  }

  async function handleSharePartnerLink() {
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const shareUrl = `${origin}/?utm_source=referral&utm_medium=profile_share&utm_campaign=partner_invite&ad_id=profile_share`;

    const isTouchDevice =
      typeof window !== 'undefined' &&
      ((typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches) ||
        (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0));

    if (isTouchDevice && typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: 'Orient 45-Second Sleep Check',
          text: 'Check if overnight bed heat is behind your wake-ups (45s quiz).',
          url: shareUrl,
        });
        markShareFeedback('shared');
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        // Fall through to clipboard copy if Web Share API fails or is unavailable
      }
    }

    const copied = await copyTextToClipboard(shareUrl);
    if (copied) {
      markShareFeedback('copied');
    }
  }

  return (
    <div className="rp-share-bar">
      <div className="rp-share-copy">
        <strong>Share 45s check with a partner</strong>
        <span>Zero personal info · Free 45s check</span>
      </div>
      <button
        type="button"
        className={`rp-share-btn${shareStatus !== 'idle' ? ' is-copied' : ''}`}
        onClick={() => {
          void handleSharePartnerLink();
        }}
        aria-live="polite"
      >
        {shareStatus === 'idle' && (
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M10.5 2.5h3v3M13.2 2.8L7.5 8.5M12.5 8.8v3.7a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1h3.7"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )}
        {shareStatus === 'copied'
          ? 'Copied partner link ✓'
          : shareStatus === 'shared'
            ? 'Shared partner link ✓'
            : 'Copy partner link'}
      </button>
    </div>
  );
}

export function PersonalSleepProfileChart({
  answers,
  branchKey,
  brief,
  hideShareBar = false,
}: PersonalSleepProfileChartProps) {
  const profile = useMemo(
    () => computeSleepProfile(answers, branchKey, brief),
    [answers, branchKey, brief]
  );

  const [activeSlotIdx, setActiveSlotIdx] = useState<number>(profile.peakSlotIdx);
  const cellRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const timelineRef = useRef<HTMLDivElement>(null);
  const heatGridRef = useRef<HTMLDivElement | null>(null);
  const scrubbingPointerRef = useRef<number | null>(null);
  const scrubStartSlotRef = useRef<number | null>(null);
  const didScrubRef = useRef<boolean>(false);

  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    const peak = cellRefs.current[profile.peakSlotIdx];
    if (timeline && peak && timeline.scrollWidth > timeline.clientWidth) {
      timeline.scrollLeft = peak.offsetLeft + (peak.offsetWidth - timeline.clientWidth) / 2;
    }
    setActiveSlotIdx(profile.peakSlotIdx);
    scrubbingPointerRef.current = null;
    scrubStartSlotRef.current = null;
    didScrubRef.current = false;
  }, [profile.peakSlotIdx, profile.signatureKey]);

  const activeSlot = profile.slots[activeSlotIdx] ?? profile.slots[profile.peakSlotIdx] ?? profile.slots[0];

  function slotIndexFromClientX(clientX: number): number | null {
    const grid = heatGridRef.current;
    const count = profile.slots.length;
    if (!grid || count <= 0) return null;
    const rect = grid.getBoundingClientRect();
    if (rect.width <= 0) return null;
    const ratio = (clientX - rect.left) / rect.width;
    return clamp(Math.floor(ratio * count), 0, count - 1);
  }

  function handleHeatGridPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    // On phones the timeline scrolls sideways, so a drag must pan it instead of scrubbing
    const timeline = timelineRef.current;
    if (
      event.pointerType !== 'mouse' &&
      timeline &&
      timeline.scrollWidth > timeline.clientWidth
    ) {
      return;
    }
    const idx = slotIndexFromClientX(event.clientX);
    scrubbingPointerRef.current = event.pointerId;
    scrubStartSlotRef.current = idx;
    didScrubRef.current = false;
    if (idx !== null) {
      setActiveSlotIdx(idx);
    }
  }

  function handleHeatGridPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbingPointerRef.current !== event.pointerId) return;
    if (event.pointerType === 'mouse' && (event.buttons & 1) === 0) {
      scrubbingPointerRef.current = null;
      scrubStartSlotRef.current = null;
      return;
    }
    const idx = slotIndexFromClientX(event.clientX);
    if (idx === null) return;
    if (scrubStartSlotRef.current !== null && idx !== scrubStartSlotRef.current) {
      didScrubRef.current = true;
      try {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.setPointerCapture(event.pointerId);
        }
      } catch {
        // Ignore pointer capture failures on unsupported environments
      }
    }
    setActiveSlotIdx(idx);
  }

  function handleHeatGridPointerEnd(event: ReactPointerEvent<HTMLDivElement>) {
    if (scrubbingPointerRef.current !== event.pointerId) return;
    const wasScrub = didScrubRef.current;
    const idx = slotIndexFromClientX(event.clientX);
    scrubbingPointerRef.current = null;
    scrubStartSlotRef.current = null;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Ignore release failures on unsupported environments
    }
    if (wasScrub && event.type === 'pointerup' && idx !== null) {
      setActiveSlotIdx(idx);
      trackOnboardingEvent('result_heatmap_tapped', { slot: idx });
      if (typeof window !== 'undefined') {
        window.setTimeout(() => {
          didScrubRef.current = false;
        }, 0);
      } else {
        didScrubRef.current = false;
      }
    } else {
      didScrubRef.current = false;
    }
  }

  function handleCellKeyDown(event: KeyboardEvent<HTMLButtonElement>, idx: number) {
    let nextIdx: number | null = null;
    if (event.key === 'ArrowRight') {
      nextIdx = Math.min(profile.slots.length - 1, idx + 1);
    } else if (event.key === 'ArrowLeft') {
      nextIdx = Math.max(0, idx - 1);
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = profile.slots.length - 1;
    }

    if (nextIdx !== null) {
      event.preventDefault();
      setActiveSlotIdx(nextIdx);
      cellRefs.current[nextIdx]?.focus();
    }
  }

  return (
    <section className="rp-viz" aria-label="Personalized overnight sleep heat risk profile">
      {/* Band 1: 3-Column Personalized Signal KPIs */}
      <div className="rp-signals">
        <div className="rp-sig">
          <span className="rp-sig-label">Thermal Match</span>
          <div className="rp-sig-val">
            <span>{profile.thermalMatchPct}%</span>
            <span className={`rp-sig-pill ${tierPillClass(profile.thermalTier)}`}>
              {profile.thermalTier}
            </span>
          </div>
          <span className="rp-sig-sub">{profile.thermalMatchSub}</span>
        </div>

        <div className="rp-sig">
          <span className="rp-sig-label">Peak Risk Window</span>
          <div className="rp-sig-val">{profile.peakWindowLabel}</div>
          <span className="rp-sig-sub">{profile.peakWindowSub}</span>
        </div>

        <div className="rp-sig">
          <span className="rp-sig-label">What to Measure</span>
          <div className="rp-sig-val">{profile.whatToMeasure}</div>
          <span className="rp-sig-sub">{profile.whatToMeasureSub}</span>
        </div>
      </div>

      {/* Band 2: Interactive 16-Slot 10 PM -> 6 AM Sleep-Stage x Bed-Heat Matrix */}
      <div className="rp-heatmap-card">
        <div className="rp-heatmap-head">
          <h2 className="rp-heatmap-title">Your Predicted 8-Hour Heat Risk Map</h2>
          <div className="rp-heatmap-legend" aria-label="Heat risk scale">
            <span className="rp-legend-item">
              <span className="rp-swatch-cool" aria-hidden="true" />
              Cool
            </span>
            <span className="rp-legend-item">
              <span className="rp-swatch-warm" aria-hidden="true" />
              Warm
            </span>
            <span className="rp-legend-item">
              <span className="rp-swatch-peak" aria-hidden="true" />
              Peak
            </span>
          </div>
          <span className="rp-scroll-hint" aria-hidden="true">↔ Swipe</span>
        </div>

        {activeSlot && (
          <div className="rp-slot-readout" role="status" aria-live="polite">
            <span className="rp-slot-time">{activeSlot.timeRange}</span>
            <span className="rp-slot-stage">{activeSlot.stageLabel}</span>
            <span
              className="rp-slot-load"
              style={{ color: loadLabelColor(activeSlot.level) }}
            >
              {activeSlot.loadLabel}
            </span>
            <span className="rp-slot-note">{activeSlot.explanation}</span>
          </div>
        )}

        <div className="rp-timeline" ref={timelineRef}>
          <span className="rp-track-label">STAGE</span>
          <div className="rp-stage-grid" aria-label="Sleep stages from 10 PM to 6 AM">
            {profile.stages.map((seg) => {
              const containsActive =
                activeSlotIdx >= seg.start && activeSlotIdx < seg.start + seg.span;
              return (
                <div
                  key={seg.id}
                  className={`rp-stage-seg is-${seg.kind}`}
                  style={{
                    gridColumn: `span ${seg.span} / span ${seg.span}`,
                    fontWeight: containsActive ? 600 : undefined,
                    boxShadow: containsActive
                      ? 'inset 0 0 0 1px rgba(10, 10, 10, 0.24)'
                      : undefined,
                  }}
                  title={`${seg.readoutLabel} · ${seg.timeSpan}`}
                >
                  <span>{seg.label}</span>
                </div>
              );
            })}
          </div>

          <span className="rp-track-label">HEAT RISK</span>
          <div
            ref={heatGridRef}
            className="rp-heat-grid"
            role="group"
            aria-label="Half-hour overnight heat risk slots"
            onPointerDown={handleHeatGridPointerDown}
            onPointerMove={handleHeatGridPointerMove}
            onPointerUp={handleHeatGridPointerEnd}
            onPointerCancel={handleHeatGridPointerEnd}
          >
            {profile.slots.map((slot) => {
              const isActive = slot.index === activeSlotIdx;
              const isPeak = slot.index === profile.peakSlotIdx;
              return (
                <button
                  key={slot.index}
                  ref={(el) => {
                    cellRefs.current[slot.index] = el;
                  }}
                  type="button"
                  className="rp-heat-cell"
                  data-level={String(slot.level)}
                  data-active={isActive ? 'true' : 'false'}
                  aria-pressed={isActive}
                  aria-label={`${slot.timeRange}, ${slot.stageLabel}, ${slot.loadLabel}. ${slot.explanation}`}
                  onMouseEnter={() => setActiveSlotIdx(slot.index)}
                  onFocus={() => setActiveSlotIdx(slot.index)}
                  onClick={() => {
                    if (didScrubRef.current) {
                      didScrubRef.current = false;
                      return;
                    }
                    setActiveSlotIdx(slot.index);
                    trackOnboardingEvent('result_heatmap_tapped', { slot: slot.index });
                  }}
                  onKeyDown={(e) => handleCellKeyDown(e, slot.index)}
                >
                  {isPeak && (
                    <span
                      aria-hidden="true"
                      style={{
                        width: 4,
                        height: 4,
                        borderRadius: '999px',
                        backgroundColor:
                          slot.level >= 3
                            ? 'rgba(255, 255, 255, 0.92)'
                            : 'rgba(10, 10, 10, 0.45)',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div className="rp-time-axis" aria-hidden="true">
            {TIME_AXIS_TICKS.map((tick) => (
              <span key={tick}>{tick}</span>
            ))}
          </div>
        </div>
      </div>

      {/* Band 3: 4-Axis Personalized Driver Bars */}
      <div className="rp-drivers" aria-label="Personalized thermal driver scores">
        {profile.drivers.map((driver) => (
          <div key={driver.id} className="rp-driver">
            <div className="rp-driver-head">
              <span>{driver.label}</span>
              <span className="rp-driver-score">{driver.score}</span>
            </div>
            <div
              className="rp-driver-track"
              role="progressbar"
              aria-valuenow={driver.score}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={driver.label}
            >
              <div
                className="rp-driver-fill"
                style={{
                  width: `${driver.score}%`,
                  backgroundColor: driverBarColor(driver.score),
                }}
              />
            </div>
            <span className="rp-driver-note">{driver.note}</span>
          </div>
        ))}
      </div>

      {!hideShareBar && <PartnerShareBar profileKey={brief.curve_profile} />}
    </section>
  );
}

export default PersonalSleepProfileChart;
