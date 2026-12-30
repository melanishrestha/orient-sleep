import type { OnboardingReport, OnboardingVerdict, ProofReport, VerdictEvidence, VerdictItem } from '../../api/types';
import { TOO_EARLY } from '../../pages/team/shared';

type Answer = ProofReport['answers'][number];
type Strength = NonNullable<Answer['result']>['verdict'] | 'pending';
type AnswerKey = Pick<Answer, 'question_key' | 'answer_index'>;

export const evidenceLabel: Record<Strength, string> = {
  proven: 'Proven', likely: 'Likely', could_be_luck: 'Could be luck',
  no_large_difference: 'No large difference', no_difference_yet: 'No clear difference yet', pending: TOO_EARLY,
};

export const verdictStrength = {
  strong: 'proven', likely: 'likely', suggestive: 'could_be_luck', none: 'could_be_luck',
} as const satisfies Record<VerdictEvidence, Strength>;

export const decided = (strength: Strength) => strength === 'proven' || strength === 'likely';

// The worker keys each Q2 branch by its own question_key. The older leaderboard
// has a lower sample gate and its FDR flag cannot establish an answer verdict.
const answerId = (a: AnswerKey) => `answer_predicts_buying:${a.question_key}:${a.answer_index}`;

export function answerEvidence(proof: ProofReport, items?: ReadonlyMap<string, VerdictItem>) {
  const strengths = new Map<string, Strength>();
  for (const answer of proof.answers) {
    const { result } = answer;
    if (!result || answer.status !== 'ready' || answer.n < proof.min_sample || answer.more_needed > 0) continue;
    const id = answerId(answer);
    const item = items?.get(id);
    // Match the verdict's split and repeat checks even for a direct visit to Proof
    // or an answer outside the verdict's short list.
    let strength = result.verdict;
    if (item) {
      strength = verdictStrength[item.evidence];
    } else if (decided(strength) && (proof.randomization !== 'passed' || result.stability.label === 'not_stable_yet')) {
      strength = 'could_be_luck';
    }
    strengths.set(id, strength);
  }
  return (answer: AnswerKey): Strength => strengths.get(answerId(answer)) ?? 'pending';
}

export type AnswerEvidence = ReturnType<typeof answerEvidence>;

// Whole-question and behaviour tests are distinct from single-answer predictions.
export function questionEvidence(q: OnboardingReport['question_value'][number]) {
  return q.status === 'pending' ? TOO_EARLY : q.signal_proven ? 'Strong evidence' : 'Could be luck';
}

export function comparisonEvidence(verdict: OnboardingVerdict | null, finding?: VerdictItem) {
  if (finding) return evidenceLabel[verdictStrength[finding.evidence]];
  return verdict == null ? TOO_EARLY : verdict === 'no_clear_difference' ? 'Could be luck' : 'Likely';
}
