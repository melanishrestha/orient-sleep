import type { CSSProperties } from 'react';
import type { OnboardingReport } from '../../api/types';
import { fmtInt, fmtPct, needMore, questionName, stepLabel, TOO_EARLY } from '../../pages/team/shared';
import { HoverTips, type Tip } from './HoverTips';
import { fmtSpan } from './onboardingMetrics';

const ADVICE = {
  keep: ['Keep', 'neutral'],
  shorten: ['Shorten', 'amber'],
  move_later: ['Move later', 'blue'],
} as const;

const secs = (ms: number | null) => (ms == null ? 'n/a' : `${(ms / 1000).toFixed(1)} sec`);

/** What each question tells us per minute it takes, beside the people it loses. */
export function QuestionValue({ ob }: { ob: OnboardingReport }) {
  const rows = [...ob.question_value].sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99));
  const most = Math.max(...rows.map((r) => r.bits_per_minute ?? 0)) || 1;
  const mostLeft = Math.max(...rows.map((r) => r.left_here.rate ?? 0)) || 1;
  const tips: Record<string, Tip> = {};
  for (const r of rows) {
    const key = r.question.question_key;
    const time = ob.hesitation.find((h) => h.question.question_key === key);
    const changed = ob.second_thoughts.questions.find((q) => q.question.question_key === key)?.changed;
    tips[key] = {
      head: questionName(r.question),
      note: r.status === 'pending' ? TOO_EARLY : r.signal_proven ? 'Strong evidence' : 'Could be luck',
      rows: [
        ...(r.left_here.rate == null ? [] : [{ label: 'Left here', value: `${fmtInt(r.left_here.count)} · ${fmtPct(r.left_here.rate)}`, color: '#ed636e' }]),
        ...(r.median_ms == null ? [] : [{ label: 'Typical time', value: fmtSpan(r.median_ms) }]),
        ...(time?.buyers.median_ms == null || time.non_buyers.median_ms == null ? [] : [
          { label: 'Buyers', value: secs(time.buyers.median_ms) }, { label: 'Did not buy', value: secs(time.non_buyers.median_ms) },
        ]),
        ...(changed?.rate == null ? [] : [{ label: 'Changed their answer', value: fmtPct(changed.rate) }]),
      ],
    };
  }
  const summary = `Question value. ${rows.map((r) => `${questionName(r.question)}: ${
    r.advice ? `${r.signal_proven ? 'predicts buying' : 'could be luck'}, ${ADVICE[r.advice][0].toLowerCase()}` : needMore([r.n], r.min_n)}`).join('. ')}`;

  return (
    <HoverTips className="ix-worth" label={summary} tips={tips}>
      {(active) => rows.map((r) => {
        const key = r.question.question_key;
        const advice = r.advice && ADVICE[r.advice];
        return (
          <div
            key={key}
            className="ix-worth-row"
            data-tip={key}
            data-on={active === key || undefined}
            data-proven={r.signal_proven || undefined}
            style={{
              '--signal': `${(100 * (r.bits_per_minute ?? 0)) / most}%`,
              '--left': `${(100 * (r.left_here.rate ?? 0)) / mostLeft}%`,
            } as CSSProperties}
          >
            <span className="ix-worth-name"><b>{r.question.number}</b> {stepLabel(r.question.step_index, r.question.branch_key)}</span>
            <span className="ix-worth-bars">{r.bits_per_minute != null && <i />}</span>
            <span className="ix-worth-loss"><u /></span>
            <span className="ix-worth-left">{r.left_here.rate == null ? '' : fmtPct(r.left_here.rate, 0)}</span>
            <span className={`ci-pill ci-pill-${advice ? advice[1] : 'neutral'}`}>{advice ? advice[0] : 'Too early'}</span>
          </div>
        );
      })}
    </HoverTips>
  );
}
