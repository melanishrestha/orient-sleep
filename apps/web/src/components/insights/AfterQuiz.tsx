import type { CSSProperties } from 'react';
import type { OnboardingReport, VerdictItem } from '../../api/types';
import { channelName, fmtInt, fmtPct, fmtPeople, fmtPoints } from '../../pages/team/shared';
import { comparisonEvidence } from './evidence';
import { HoverTips, type Tip } from './HoverTips';
import { fmtSpan, GAPS, stepTag } from './onboardingMetrics';

/** Channel by step. A coloured cell loses clearly more, or fewer, people than the other channels. */
export function ChannelGrid({ ob, channels, leakItem }: {
  ob: OnboardingReport;
  channels: OnboardingReport['channels'];
  leakItem?: VerdictItem;
}) {
  const leak = ob.findings.find((f) => f.kind === 'channel_leak' && f.detected);
  const steps = channels[0]!.steps.map((s) => s.step_key);
  const most = Math.max(1, ...channels.flatMap((c) => c.steps.map((s) => Math.abs(s.vs_others_pp ?? 0))));
  const tips: Record<string, Tip> = {};
  for (const c of channels) for (const s of c.steps) {
    tips[`${c.channel}:${s.step_key}`] = {
      head: `${channelName(c.channel)} · ${stepTag(s.step_key)}`,
      note: comparisonEvidence(s.verdict, leak?.subject_key === c.channel && leak.segment_key === s.step_key ? leakItem : undefined),
      rows: [
        ...(s.left.rate == null ? [] : [{ label: 'Left here', value: `${fmtPct(s.left.rate)} of ${fmtInt(s.left.n)}` }]),
        ...(s.vs_others_pp == null ? [] : [{ label: 'Against the rest', value: `${fmtPoints(s.vs_others_pp)} points` }]),
      ],
    };
  }
  const flagged = channels.flatMap((c) => c.steps.filter((s) => s.verdict === 'higher')
    .map((s) => `${channelName(c.channel)} at ${stepTag(s.step_key)} ${fmtPoints(s.vs_others_pp ?? 0)} points`));
  return (
    <HoverTips
      className="ix-grid"
      columns={steps.length}
      tips={tips}
      label={`Channels by step. Loses more people than the rest: ${flagged.join(', ') || 'none found'}.`}
    >
      {(active) => (
        <div className="ix-grid-cells" style={{ '--steps': steps.length } as CSSProperties}>
          <span />
          {steps.map((s) => <span key={s} className="ix-grid-head">{stepTag(s)}</span>)}
          {channels.map((c) => [
            <span key={c.channel} className="ix-grid-name">{channelName(c.channel)}</span>,
            ...c.steps.map((s) => {
              const key = `${c.channel}:${s.step_key}`;
              const told = s.verdict === 'higher' || s.verdict === 'lower';
              return (
                <span
                  key={key}
                  className="ix-cell"
                  data-tip={key}
                  data-on={active === key || undefined}
                  data-verdict={told ? s.verdict : undefined}
                  style={{ '--heat': `${told ? 14 + (56 * Math.abs(s.vs_others_pp ?? 0)) / most : 0}%` } as CSSProperties}
                >
                  {told && fmtPoints(s.vs_others_pp ?? 0)}
                </span>
              );
            }),
          ])}
        </div>
      )}
    </HoverTips>
  );
}

const EDGES = ['1m', '5m', '30m', '2h', '1d', '3d', '7d', '7d+'];
const SPANS = ['Under 1 min', '1 to 5 min', '5 to 30 min', '30 min to 2 hr', '2 to 24 hr', '1 to 3 days', '3 to 7 days', 'Over 7 days'];

/** The three waits after the last question: who moved on, and how long it took them. */
export function GapWaits({ gaps }: { gaps: OnboardingReport['gaps'] }) {
  return (
    <div className="ix-gaps">
      {gaps.map((g) => {
        const timed = g.buckets.reduce((sum, b) => sum + b.count, 0);
        const most = Math.max(1, ...g.buckets.map((b) => b.count));
        const name = GAPS[g.key].label;
        const tips = Object.fromEntries(g.buckets.map((b, i): [string, Tip] => [`b${i}`, {
          head: SPANS[i]!, note: fmtPeople(b.count), rows: [{ label: 'Of those who moved on', value: fmtPct(b.count / Math.max(1, timed)) }],
        }]));
        return (
          <div key={g.key} className="ix-gap">
            <span className="ix-tile-name">{name}</span>
            <span className="ix-tile-reading">
              <span className="ix-tile-value">{fmtPct(g.moved_on.rate ?? 0, 0)}</span>
              <span className="ix-delta">moved on</span>
            </span>
            <span className="ix-gap-share" aria-hidden="true"><i style={{ width: fmtPct(g.moved_on.rate ?? 0) }} /></span>
            {g.time.status === 'ready' && (
              <HoverTips
                className="ix-gap-bars"
                tips={tips}
                label={`${name}, how long it took. Typical ${fmtSpan(g.time.median_ms)}. ${g.buckets.map((b, i) => `${SPANS[i]} ${b.count}`).join(', ')}`}
              >
                {(active) => g.buckets.map((b, i) => (
                  <span key={i} data-tip={`b${i}`} data-on={active === `b${i}` || undefined}>
                    <i><b style={{ height: `${(100 * b.count) / most}%`, minHeight: b.count ? 3 : 0 }} /></i>
                    <em>{EDGES[i]}</em>
                  </span>
                ))}
              </HoverTips>
            )}
          </div>
        );
      })}
    </div>
  );
}

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const clock = (hour: number) => `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`;

/** When people start the quiz, by weekday and hour in Pacific time. */
export function ArrivalGrid({ arrivals }: { arrivals: OnboardingReport['arrivals'] }) {
  const { cells, timezone_label: zone } = arrivals;
  const most = Math.max(1, ...cells.map((c) => c.starts));
  const key = (c: { day: number; hour: number }) => `d${c.day}h${c.hour}`;
  const tips = Object.fromEntries(cells.map((c): [string, Tip] => [key(c), {
    head: `${DAYS[c.day]} ${clock(c.hour)} ${zone}`,
    note: `${fmtPeople(c.starts)} started`,
    rows: c.finish_rate == null ? [] : [{ label: 'Finished the quiz', value: fmtPct(c.finish_rate, 0) }],
  }]));
  const peak = cells.reduce((best, c) => (c.starts > best.starts ? c : best));
  return (
    <HoverTips
      className="ix-hours"
      columns={24}
      tips={tips}
      label={`People starting the quiz by weekday and hour, ${zone}. ${arrivals.follows_clock && arrivals.busiest_hour != null
        ? `Busiest around ${clock(arrivals.busiest_hour)}` : 'No busy hour found'}. Fullest square: ${DAYS[peak.day]} ${clock(peak.hour)}, ${fmtPeople(peak.starts)}.`}
    >
      {(active) => (
        <div className="ix-hours-cells">
          {DAYS.map((d, day) => [
            <span key={d} className="ix-grid-name">{d}</span>,
            ...cells.filter((c) => c.day === day).map((c) => (
              <span
                key={key(c)}
                className="ix-hour"
                data-tip={key(c)}
                data-on={active === key(c) || undefined}
                style={{ '--heat': `${6 + (80 * c.starts) / most}%` } as CSSProperties}
              />
            )),
          ])}
          <span />
          {[0, 6, 12, 18].map((h) => <span key={h} className="ix-hours-tick">{clock(h)}</span>)}
        </div>
      )}
    </HoverTips>
  );
}
